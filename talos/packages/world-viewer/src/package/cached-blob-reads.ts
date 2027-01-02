import type { BlobCache } from './blob-cache.ts';
import type { ByteRange } from './package-source.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** Exact piece identity shared by the opening planner and validated reads. */
export const rangeKey = (archive: string, fileSize: number, offset: number, length: number): string =>
	`${archive}:${fileSize}:${offset}:${length}`;

/** The opening index only needs to warm network misses. Leave cached bytes for the
 * stream to read once, validate and transfer. An outdated positive is safe because
 * the ordinary stream retries missing or invalid members at their exact ranges.
 */
export const warmMissing = async (
	known: ReadonlySet<string>,
	archive: string,
	ranges: readonly ByteRange[],
	fetchRanges: (ranges: readonly ByteRange[]) => Promise<Bytes[]>,
): Promise<(Bytes | undefined)[]> => {
	const missing = ranges.filter((range) => !known.has(rangeKey(archive, range.fileSize, range.offset, range.length)));
	if (!missing.length) {
		return ranges.map(() => undefined);
	}
	if (missing.length === ranges.length) {
		return fetchRanges(ranges);
	}
	const parts = await fetchRanges(missing);
	let next = 0;
	return ranges.map((range) => range === missing[next] ? parts[next++] : undefined);
};

const matchesCore = async (bytes: Bytes, digest: string): Promise<boolean> => {
	const hash = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') === digest;
};

/**
 * the catalog pins startup archives, which in turn can pin a complete nested archive.
 *
 * @param options the archive identity, expected digest, and a fresh whole-file fetch
 * @returns the validated HTTP-decoded bytes
 */
export const readCachedCore = async ({
	cache,
	key,
	digest,
	signal,
	fetchCore,
}: {
	cache: BlobCache | null;
	key: string;
	digest: string;
	signal?: AbortSignal;
	fetchCore: () => Promise<Bytes>;
}): Promise<Bytes> => {
	signal?.throwIfAborted();
	if (cache) {
		const [hit] = await cache.read([key]).catch(() => []);
		signal?.throwIfAborted();
		if (hit && !hit.detached) {
			const bytes = new Uint8Array(hit);
			if (await matchesCore(bytes, digest)) {
				signal?.throwIfAborted();
				return bytes;
			}
		}
	}
	signal?.throwIfAborted();
	const bytes = await fetchCore();
	signal?.throwIfAborted();
	if (!(await matchesCore(bytes, digest))) {
		throw new Error('archive does not match the release digest');
	}
	signal?.throwIfAborted();
	try {
		cache?.write([{ key, bytes }]);
	} catch {
		// An unavailable store must not prevent opening an already verified archive.
	}
	return bytes;
};

/**
 * @param options one range per stored blob in an immutable archive, identified by its canonical URL.
 *   `fetchRanges` reads the misses in order, using the caller's signal
 * @returns the ranges in caller order, each in its own transferable buffer
 * @throws if aborted, or if the source fails or returns incomplete data
 */
export const readBlobRanges = async ({
	cache,
	archive,
	ranges,
	signal,
	fetchRanges,
}: {
	cache: BlobCache;
	archive: string;
	ranges: readonly ByteRange[];
	signal: AbortSignal;
	fetchRanges: (ranges: readonly ByteRange[]) => Promise<Bytes[]>;
}): Promise<Bytes[]> => {
	signal.throwIfAborted();
	if (ranges.length === 0) {
		return [];
	}
	const keys = ranges.map((range) => rangeKey(archive, range.fileSize, range.offset, range.length));
	let cached: (ArrayBuffer | undefined)[];
	try {
		cached = await cache.read(keys);
	} catch {
		cached = [];
	}
	signal.throwIfAborted();

	// transferring one blob to a decode worker must not detach another blob's bytes.
	const buffers = new Set<ArrayBuffer>();
	const independent = (bytes: Bytes): Bytes => {
		if (bytes.byteLength !== bytes.buffer.byteLength || buffers.has(bytes.buffer)) {
			return new Uint8Array(bytes);
		}
		buffers.add(bytes.buffer);
		return bytes;
	};
	const result: Bytes[] = [];
	const misses: number[] = [];
	for (const [i, range] of ranges.entries()) {
		const hit = cached[i];
		if (hit instanceof ArrayBuffer && !hit.detached && hit.byteLength === range.length) {
			result[i] = independent(new Uint8Array(hit));
		} else {
			misses.push(i);
		}
	}
	if (misses.length === 0) {
		return result;
	}

	const fetched = await fetchRanges(misses.map((i) => ranges[i]));
	signal.throwIfAborted();
	if (fetched.length !== misses.length) {
		throw new Error(`${archive}: received ${fetched.length} of ${misses.length} blob ranges`);
	}
	const entries = misses.map((i, j) => {
		const bytes = fetched[j];
		const { offset, length } = ranges[i];
		if (bytes?.byteLength !== length || bytes.buffer.detached) {
			throw new Error(`${archive}: expected ${length} blob bytes at ${offset}`);
		}
		result[i] = independent(bytes);
		return { key: keys[i], bytes: result[i] };
	});
	try {
		cache.write(entries);
	} catch {
		// storage failure must not discard a successful fetch.
	}
	signal.throwIfAborted();
	return result;
};
