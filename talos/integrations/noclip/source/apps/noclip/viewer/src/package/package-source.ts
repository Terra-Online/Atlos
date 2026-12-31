import {
	ARCHIVE_ID_LENGTH,
	BOOT_ARCHIVE,
	BOOT_BROTLI,
	CORE_ARCHIVE,
	CORE_BROTLI,
	SHARED_ARCHIVE,
	webArchivePath,
} from '@endfield/noclip-format/manifest';

import { openBlobCache } from './blob-cache.ts';
import { readBlobRanges, readCachedCore, warmMissing } from './cached-blob-reads.ts';
export { prepareAdapter, canWarmBlocks } from '../gfx/preferred-adapter.ts';

/** random access to a package's files by package-relative path */
export interface PackageSource {
	/** shown in the UI */
	label: string;
	/** Optional parallel range budget for a cold scene, supplied by the CDN host. */
	openingRequests?: number;
	/** Discard speculative first-view members that the stream did not claim. */
	releasePreload?(this: void): void;
	/** Host budget for a named edition. Byte windows are independent of the response slot count. */
	rangeWindow?: {
		foreground: number;
		detail: number;
		burst: number;
		batch: number;
		focusMs: number;
		foregroundMs: number;
	};
	/** Narrow the response body budget after the rendering adapter becomes known. */
	limitRequests?(this: void, count: number): void;
	/** Optional limit on speculative reads while the camera travels quickly. */
	cruise?: { requests: number; bytes: number };
	/** only set for a catalog which pins both the boot transport and the full core */
	boot?: { generation: string; coreSha256: string };
	/**
	 * @param path package-relative archive path
	 * @returns stable identity for local blob storage, or `null` for an ineligible archive
	 */
	archiveCacheKey?(path: string): string | null;
	/**
	 * @param path package-relative path, e.g. `core.czar`
	 * @param signal aborts the read; local sources ignore it
	 * @returns the whole file
	 */
	readFile(path: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
	/**
	 * @param path package-relative path
	 * @param range the bytes to read, and the file's size as the manifest records it
	 * @param signal aborts the read; local sources ignore it
	 * @returns exactly `range.length` bytes
	 * @throws {PackageChangedError} if the file's size differs from `range.fileSize`
	 * @throws {Error} if the file is shorter than the range
	 */
	readRange(path: string, range: ByteRange, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
	/**
	 * reads several ranges of one file at once, in one round trip where the source can
	 *
	 * @param path package-relative path
	 * @param ranges the bytes to read: ascending, apart from one another, each with the file's size
	 * @param signal aborts the read; local sources ignore it
	 * @returns each range's bytes, in the order given, each in a buffer of its own
	 * @throws {PackageChangedError} if the file's size differs from the ranges' `fileSize`
	 * @throws {Error} if the file is shorter than a range
	 */
	readRanges(
		path: string,
		ranges: readonly ByteRange[],
		signal?: AbortSignal,
	): Promise<Uint8Array<ArrayBuffer>[]>;
}

/** a byte range of a package file */
export interface ByteRange {
	/** first byte */
	offset: number;
	/** byte count */
	length: number;
	/** the whole file's size in the opened package's manifest */
	fileSize: number;
	/** Stored blob bytes by semantic kind; excludes coalescing gaps and HTTP overhead. */
	content?: { kind: string; bytes: number }[];
	/** Optional scheduling hint, shared by all spans of a single logical read. */
	progress?: { responding: boolean; received: number };
}

/**
 * thrown when an archive's size differs from the opened manifest; stored ranges may no longer be valid.
 * same-sized edits are not detected, and missing archives produce the source's ordinary read error
 */
export class PackageChangedError extends Error {
	override name = 'PackageChangedError';
}

/** @throws {PackageChangedError} unless `actual` is `expected` */
const checkSize = (path: string, actual: number, expected: number): void => {
	if (actual !== expected) {
		throw new PackageChangedError(
			`${path} is ${actual} bytes, but the package was opened with ${expected}; reload to read the new package`,
		);
	}
};

// A CDN can ignore Range and respond with an entire shard. Never materialize
// that response as one ArrayBuffer. Without a trustworthy length, still
// count the decoded bytes through EOF to detect a replaced archive.
const sliceResponse = async (path: string, response: Response, range: ByteRange): Promise<Uint8Array<ArrayBuffer>> => {
	const { offset, length, fileSize } = range;
	const end = offset + length;
	const reader = response.body?.getReader();
	if (!reader || end > fileSize) {
		void reader?.cancel().catch(() => {});
		throw new Error(`${path}: missing body or invalid range at ${offset}`);
	}
	const declared = response.headers.get('content-length');
	// A CORS response can expose the encoded size but hide Content-Encoding.
	// In that case only the number of decoded bytes is authoritative.
	const known = !response.headers.has('content-encoding') && declared !== null && /^\d+$/.test(declared) &&
		(response.type !== 'cors' || Number(declared) === fileSize);
	let received = 0;
	let finished = false;
	try {
		if (known) {
			checkSize(path, Number(declared), fileSize);
		}
		const result = new Uint8Array(length);
		while (!known || received < end) {
			// oxlint-disable-next-line no-await-in-loop -- the stream is sequential
			const part = await reader.read();
			if (part.done) {
				finished = true;
				if (known && received < end) {
					throw new Error(`${path}: short read at ${offset}`);
				}
				checkSize(path, received, fileSize);
				break;
			}
			const first = Math.max(received, offset);
			const next = received + part.value.byteLength;
			const last = Math.min(next, end);
			if (first < last) {
				result.set(part.value.subarray(first - received, last - received), first - offset);
			}
			received = next;
			if (received > fileSize) {
				checkSize(path, received, fileSize);
			}
		}
		return result;
	} finally {
		if (!finished) {
			void reader.cancel().catch(() => {});
		}
		reader.releaseLock();
	}
};

// #region http

/** a part of a `multipart/byteranges` body: the file's bytes from `offset`, and the file's size if stated */
interface RangePart {
	offset: number;
	bytes: Uint8Array<ArrayBuffer>;
	fileSize: number | null;
}

const CR = 0x0d;
const LF = 0x0a;

const malformed = (): Error => new Error('malformed multipart/byteranges body');

/**
 * splits a `multipart/byteranges` body (RFC 9110 §14.6) into its parts. each part's length comes from its
 * `Content-Range`, so the binary bodies are never searched for the boundary
 *
 * @param body the response body
 * @param boundary the boundary parameter of the response's content type
 * @returns the parts in body order, as views of `body`
 * @throws {Error} on a body that isn't laid out as byte range parts
 */
export const parseByteRanges = (body: Uint8Array<ArrayBuffer>, boundary: string): RangePart[] => {
	const parts: RangePart[] = [];
	const latin1 = new TextDecoder('latin1');
	/** @returns the line starting at `at`, without its line break, and where the next one starts */
	const line = (at: number): { text: string; next: number } => {
		if (at >= body.length) {
			throw malformed();
		}
		let end = at;
		while (end < body.length && body[end] !== LF) {
			end++;
		}
		const text = latin1.decode(body.subarray(at, end > at && body[end - 1] === CR ? end - 1 : end));
		return { text, next: end + 1 };
	};
	const open = `--${boundary}`;
	const close = `--${boundary}--`;
	let at = 0;
	for (;;) {
		// a preamble, and the line break after each part's body, come before a delimiter
		let delimiter = line(at);
		while (delimiter.text !== open && delimiter.text !== close) {
			delimiter = line(delimiter.next);
		}
		if (delimiter.text === close) {
			return parts;
		}
		at = delimiter.next;
		let range: RegExpExecArray | null = null;
		for (;;) {
			const header = line(at);
			at = header.next;
			if (header.text === '') {
				break;
			}
			range ??= /^content-range:\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.text.trim());
		}
		if (range === null) {
			throw malformed();
		}
		const offset = Number(range[1]);
		const end = at + Number(range[2]) - offset + 1;
		if (end > body.length) {
			throw malformed();
		}
		parts.push({
			offset,
			bytes: body.subarray(at, end),
			fileSize: range[3] === '*' ? null : Number(range[3]),
		});
		at = end;
	}
};

const IMMUTABLE_ARCHIVE = new RegExp(
	`^(?:assets|shards|irradiance)/[\\w.-]+-[a-f0-9]{${ARCHIVE_ID_LENGTH}}\\.czar$`,
);

interface Prefix {
	bytes: Uint8Array<ArrayBuffer>;
	filled: number;
	etag: string | null;
}

// A camera turn often interrupts a large mip or sky image. Keep only
// interrupted, verified ranges, never half a blob in persistent storage.
const RESUME_BYTES = 12 * 2 ** 20;
const RESUME_MIN = 512 * 1024;
const partialReads = () => {
	const saved = new Map<string, Prefix>();
	let allocated = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const take = (key: string) => {
		const entry = saved.get(key);
		if (entry) {
			saved.delete(key);
			allocated -= entry.bytes.byteLength;
			if (saved.size === 0) {
				clearTimeout(timer);
			}
		}
		return entry;
	};
	const keep = (key: string, entry: Prefix) => {
		if (entry.filled < 64 * 1024 || entry.filled >= entry.bytes.length || entry.bytes.length > RESUME_BYTES) {
			return;
		}
		if ((saved.get(key)?.filled ?? 0) >= entry.filled) {
			return;
		}
		take(key);
		for (const oldest of saved.keys()) {
			if (allocated + entry.bytes.length <= RESUME_BYTES) break;
			take(oldest);
		}
		saved.set(key, entry);
		allocated += entry.bytes.length;
		clearTimeout(timer);
		timer = setTimeout(() => {
			saved.clear();
			allocated = 0;
		}, 30_000);
	};
	return { take, keep };
};

/**
 * Reuse a streamed blob when point framing or another direct reader needs the same range.
 *
 * @param source local and unpinned sources can opt out by omitting the cache key
 * @param path package-relative archive name
 * @param range one complete blob
 * @param signal cancels the read
 * @returns independently transferable bytes
 */
export const readCachedRange = async (
	source: PackageSource,
	path: string,
	range: ByteRange & { sha256?: string },
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => {
	signal?.throwIfAborted();
	const read = () => source.readRange(path, range, signal);
	const archive = source.archiveCacheKey?.(path);
	const cache = archive ? await openBlobCache() : null;
	signal?.throwIfAborted();
	if (range.sha256) {
		return readCachedCore({
			cache,
			key: `range:${archive}:${range.fileSize}:${range.offset}:${range.length}:${range.sha256}`,
			digest: range.sha256,
			signal,
			fetchCore: read,
		});
	}
	if (!archive || !cache) {
		return read();
	}
	const [bytes] = await readBlobRanges({
		cache,
		archive,
		ranges: [range],
		signal: signal ?? new AbortController().signal,
		fetchRanges: async () => [await read()],
	});
	return bytes;
};

type RangeGroup = { path: string; ranges: ByteRange[] };
type Part = Uint8Array<ArrayBuffer>;

/**
 * Large multipart reads can hold the entire delivery window. Report their
 * progress like single ranges, keeping the body permit and parsing only at
 * EOF. Charge all framing bytes first so headers cannot earn payload credit.
 */
const multipartBytes = async (response: Response, ranges: readonly ByteRange[]): Promise<Part> => {
	const progress = ranges[0]?.progress;
	const size = Number(response.headers.get('content-length'));
	if (!progress || !response.body || !Number.isSafeInteger(size) || size < 256 * 1024 ||
		response.headers.has('content-encoding')) return new Uint8Array(await response.arrayBuffer());
	const payload = ranges.reduce((sum, range) => sum + range.length, 0);
	// A server may combine neighbours across gaps. Do not size a buffer
	// from a remote length unless it is close to our bounded request.
	const framing = size - payload;
	if (framing < 0 || framing > 1024 * ranges.length || !ranges.every(r => r.progress === progress)) {
		return new Uint8Array(await response.arrayBuffer());
	}
	const bytes = new Uint8Array(size);
	const reader = response.body.getReader();
	let offset = 0;
	try {
		for (;;) {
			// oxlint-disable-next-line no-await-in-loop -- read one contiguous response
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes.set(chunk.value, offset);
			const end = offset + chunk.value.byteLength;
			progress.received += Math.max(0, end - Math.max(framing, offset));
			offset = end;
		}
		if (offset !== size) throw new Error('Truncated multipart response');
		return bytes;
	} catch (error) {
		void reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
};

/**
 * Start a bounded set of baked geometry reads alongside the boot archive. Reserve
 * each exact member synchronously, before looking in IndexedDB. The normal
 * streaming queue owns retries, persistent writes and decoding. Unclaimed
 * members never enter the persistent cache.
 */
export const preloadRanges = (
	source: PackageSource,
	groups: Promise<RangeGroup[]>,
	signal: AbortSignal,
): PackageSource => {
	const pending = new Map<string, Promise<Part | undefined>>();
	const key = (path: string, r: ByteRange) => `${path}:${r.fileSize}:${r.offset}:${r.length}`;
	let started = false;
	const warm = async (path: string, archive: string, ranges: ByteRange[]) => {
		const cache = await openBlobCache();
		signal.throwIfAborted();
		const fetchRanges = (missing: readonly ByteRange[]) => source.readRanges(path, missing, signal);
		if (!cache) return fetchRanges(ranges);
		const known = await cache.openingKeys?.();
		signal.throwIfAborted();
		if (known) {
			return warmMissing(known, archive, ranges, fetchRanges);
		}
		return readBlobRanges({
			archive, ranges, signal, fetchRanges,
			cache: { read: (keys) => cache.read(keys), write() {} },
		});
	};
	void groups.then((items) => {
		// If the optional index arrived late, ordinary traversal already owns these reads.
		if (started || signal.aborted) return;
		for (const { path, ranges } of items) {
			const archive = source.archiveCacheKey?.(path);
			if (!archive) continue;
			const batch = warm(path, archive, ranges).catch(() => undefined);
			for (const [i, range] of ranges.entries()) {
				pending.set(key(path, range), batch.then((bytes) => bytes?.[i]));
			}
		}
	}, () => {});
	return {
		...source,
		// A weak link can spend several seconds downloading the boot alone.
		// Release at the end of selection, never on a timer started by the index.
		releasePreload() {
			started = true;
			pending.clear();
		},
		async readRanges(path, ranges, abort) {
			started = true;
			if (!pending.size) return source.readRanges(path, ranges, abort);
			abort?.throwIfAborted();
			const result: Part[] = [];
			const missing: number[] = [];
			const reuse: Promise<void>[] = [];
			for (const [i, range] of ranges.entries()) {
				const id = key(path, range);
				const job = pending.get(id);
				if (!job) {
					missing.push(i);
					continue;
				}
				// These buffers may be transferred to a worker. Give each to one caller only.
				pending.delete(id);
				reuse.push(job.then((bytes) => {
					if (bytes?.byteLength === range.length) result[i] = bytes;
				}));
			}
			if (!reuse.length) return source.readRanges(path, ranges, abort);
			const fill = async (indices: number[]) => {
				if (!indices.length) return;
				const bytes = await source.readRanges(path, indices.map((i) => ranges[i]), abort);
				for (const [j, i] of indices.entries()) result[i] = bytes[j];
			};
			await Promise.all([fill(missing), ...reuse]);
			abort?.throwIfAborted();
			await fill(ranges.flatMap((_, i) => result[i] ? [] : [i]));
			return result;
		},
	};
};

/**
 * start the chosen archive before the renderer is ready. a cancelled selection must never start a second
 * request. a missing or damaged boot transport may fall back to its independently pinned core.
 *
 * @param source selected catalog package
 * @param signal cancels this selection
 * @returns a source reusing the prefetched bytes, including on repeated opens
 */
export const preloadPackage = async (source: PackageSource, signal: AbortSignal): Promise<PackageSource> => {
	const preload = async (path: string): Promise<PackageSource> => {
		signal.throwIfAborted();
		const bytes = await source.readFile(path, signal);
		signal.throwIfAborted();
		return {
			...source,
			boot: path === BOOT_ARCHIVE ? source.boot : undefined,
			async readFile(name, readSignal) {
				readSignal?.throwIfAborted();
				return path === name ? bytes : source.readFile(name, readSignal);
			},
		};
	};
	if (source.boot) {
		try {
			return await preload(BOOT_ARCHIVE);
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof Error && error.name === 'AbortError') {
				throw error;
			}
		}
	}
	return preload(CORE_ARCHIVE);
};

/**
 * @param baseUrl the package directory's URL; a trailing slash is added if missing
 * @param fetcher host transport for both whole files and byte ranges
 * @param release identity from a trusted immutable catalog, allowing public CDN range reuse
 * @param limit simultaneous response bodies allowed by the delivery host
 * @param options opt in to strong-ETag resume or a bounded first wave on a known multipart host
 * @returns a source issuing one HTTP range request per read, or per several where the server answers
 *   multi-range requests
 */
export const httpSource = (
	baseUrl: string,
	fetcher: (url: URL, init: RequestInit, range?: Pick<ByteRange, 'content'>) => Promise<Response> = fetch,
	release?: { generation: string; coreSha256?: string; bootSha256?: string },
	limit: 4 | 8 | 32 | 48 | 96 = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches ? 4 : 8,
	options: { resumeByETag?: boolean; parallelProbe?: boolean } = {},
): PackageSource => {
	const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
	const pinned = release && /^[a-f0-9]{32}$/.test(release.generation);
	const resolveArchive = (path: string) => new URL(pinned ? webArchivePath(path) : path, new URL(base, location.href));
	const cacheUrl = (path: string): string | null => {
		if (/[?#]/.test(base)) {
			return null;
		}
		const url = resolveArchive(path);
		if (url.username || url.password) {
			return null;
		}
		if (url.origin === location.origin) {
			return url.href;
		}
		// Standalone package URLs are user-supplied. Only the host's public release can opt in to CDN caching.
		return pinned &&
			(url.protocol === 'https:' ||
				(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
			? url.href
			: null;
	};
	const fetchOk = async (path: string, init: RequestInit, range?: ByteRange): Promise<Response> => {
		const response = await fetcher(resolveArchive(path), init, range);
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new Error(`${path}: HTTP ${response.status}`);
		}
		return response;
	};
	/**
	 * whether the server answers a request for several ranges with one part each. some hosts answer with the
	 * whole file, one range or an error instead, and a cross-origin one that doesn't allow the header fails the
	 * request. Probe once on unknown hosts. A known multipart CDN can overlap its first four real reads,
	 * without extra capability requests or bypassing the body limit. Periodically recheck a refusal.
	 */
	let multiRange: 'untried' | 'answered' | 'refused' = 'untried';
	let refresh = 0;
	let probe: (PromiseWithResolvers<void> & { pending: number }) | undefined;
	// Reserve one FIFO slot per response body, including the capability probe.
	// A resume keeps its slot. A refused batch must release it before single reads.
	const waiting: (() => void)[] = [];
	let active = 0;
	let capacity: number = limit;
	const limited = async <T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> => {
		signal?.throwIfAborted();
		if (active < capacity) {
			active++;
		} else {
			await new Promise<void>((resolve, reject) => {
				const start = () => {
					signal?.removeEventListener('abort', cancel);
					resolve();
				};
				const cancel = () => {
					const index = waiting.indexOf(start);
					if (index >= 0) waiting.splice(index, 1);
					reject(signal?.reason);
				};
				signal?.addEventListener('abort', cancel, { once: true });
				waiting.push(start);
			});
		}
		try {
			signal?.throwIfAborted();
			return await read();
		} finally {
			// Reads admitted before a downgrade may finish, but do not transfer
			// their slots until we are within the new budget.
			const next = active > capacity ? undefined : waiting.shift();
			if (next) next();
			else active--;
		}
	};
	// A cancelled subscriber must not wait for another selection's slow probe.
	const waitForProbe = (pending: Promise<void>, signal?: AbortSignal) => {
		if (!signal) return pending;
		signal.throwIfAborted();
		return new Promise<void>((resolve, reject) => {
			const cancel = () => reject(signal.reason);
			signal.addEventListener('abort', cancel, { once: true });
			void pending.then(() => {
				signal.removeEventListener('abort', cancel);
				resolve();
			});
		});
	};
	const partial = partialReads();
	const source: PackageSource = {
		label: base,
		limitRequests(count) {
			if (Number.isSafeInteger(count) && count > 0) capacity = Math.min(capacity, count);
		},
		boot:
			pinned && release.bootSha256 && release.coreSha256
				? { generation: release.generation, coreSha256: release.coreSha256 }
				: undefined,
		archiveCacheKey(path) {
			return IMMUTABLE_ARCHIVE.test(path) || (pinned && SHARED_ARCHIVE.test(path)) ? cacheUrl(path) : null;
		},
		async readFile(path, signal) {
			const read = () => limited(signal, async () => {
				const response = await fetchOk(path, { signal });
				return new Uint8Array(await response.arrayBuffer());
			});
			const digest =
				path === CORE_ARCHIVE ? release?.coreSha256 : path === BOOT_ARCHIVE ? release?.bootSha256 : undefined;
			if (!pinned || !digest) {
				return read();
			}
			const url = cacheUrl(path);
			return readCachedCore({
				cache: url ? await openBlobCache() : null,
				key: `core:${url}:${release.generation}:${digest}`,
				digest,
				signal,
				fetchCore: read,
			});
		},
		async readRanges(path, ranges, signal) {
			// czar members are 16-byte aligned. merge adjacent misses on the wire, but return
			// separate transferable buffers so cache keys never depend on request grouping.
			if (ranges.some((r, i) => i > 0 && r.offset - (ranges[i - 1].offset + ranges[i - 1].length) < 16)) {
				const spans: ByteRange[] = [];
				for (const r of ranges) {
					const last = spans.at(-1);
					if (last && r.offset - (last.offset + last.length) < 16) {
						last.length = r.offset + r.length - last.offset;
						if (r.content) {
							(last.content ??= []).push(...r.content);
						}
					} else {
						spans.push({ ...r, content: r.content?.slice() });
					}
				}
				const parts = await source.readRanges(path, spans, signal);
				let i = 0;
				return ranges.map((r) => {
					if (r.offset >= spans[i].offset + spans[i].length) {
						i++;
					}
					const at = r.offset - spans[i].offset;
					return r.length === spans[i].length ? parts[i] : parts[i].slice(at, at + r.length);
				});
			}
			const single = async () => {
				const values: Uint8Array<ArrayBuffer>[] = [];
				let next = 0;
				const work = async () => {
					while (next < ranges.length) {
						const index = next++;
						// oxlint-disable-next-line no-await-in-loop -- keep the fallback bounded
						values[index] = await source.readRange(path, ranges[index], signal);
					}
				};
				await Promise.all(Array.from({ length: Math.min(capacity, ranges.length) }, work));
				return values;
			};
			signal?.throwIfAborted();
			if (ranges.length < 2) {
				return single();
			}
			while (probe && probe.pending >= (options.parallelProbe && capacity > 8 ? 4 : 1)) {
				// oxlint-disable-next-line no-await-in-loop -- a cancelled probe can be replaced
				await waitForProbe(probe.promise, signal);
				signal?.throwIfAborted();
			}
			if (multiRange === 'refused') {
				if (Date.now() < refresh) {
					return single();
				}
				multiRange = 'untried';
			}
			const checking = multiRange === 'untried'
				? (probe ??= { ...Promise.withResolvers<void>(), pending: 0 }) : null;
			if (checking) checking.pending++;
			const releaseProbe = () => {
				if (!checking || probe !== checking) return;
				// A cancellation must not release the entire queue while
				// another response can still settle the capability check.
				if (--checking.pending > 0 && multiRange === 'untried') return;
				probe = undefined;
				checking.resolve();
			};
			const multipart = async () => {
				const response = await fetcher(
					resolveArchive(path),
					{
						signal,
						headers: {
							range: `bytes=${ranges.map(({ offset, length }) => `${offset}-${offset + length - 1}`).join(',')}`,
						},
					},
					{ content: ranges.flatMap((range) => range.content ?? []) },
				).catch((err: unknown) => {
					// from a server that has answered in parts, a failure is the network's
					if (multiRange === 'answered' || signal?.aborted === true) {
						throw err;
					}
					return null;
				});
				const boundary =
					response?.status === 206
						? /^multipart\/byteranges;.*\bboundary="?([^";]+)"?/i.exec(
								response.headers.get('content-type') ?? '',
							)
						: null;
				if (response === null || boundary === null) {
					void response?.body?.cancel().catch(() => {});
					// a missing archive, overload or rate limit is not a capability refusal.
					// never turn it into a burst of per-member retries.
					if (response && ![200, 206, 400, 405, 416, 501].includes(response.status)) {
						throw new Error(`${path}: HTTP ${response.status}`);
					}
					multiRange = 'refused';
					refresh = Date.now() + 60_000;
					return null;
				}
				multiRange = 'answered';
				const progress = ranges[0]?.progress;
				if (progress) progress.responding = true;
				// Once the server confirms multipart, other batches can use spare
				// slots while this response still occupies its own body permit.
				releaseProbe();
				const parts = parseByteRanges(await multipartBytes(response, ranges), boundary[1]);
				return ranges.map(({ offset, length, fileSize }) => {
					// a server may send the ranges in another order, or merge neighbours into one part
					const part = parts.find((p) => p.offset <= offset && offset + length <= p.offset + p.bytes.length);
					if (part === undefined) {
						throw new Error(`${path}: no part of the response holds ${length} bytes at ${offset}`);
					}
					if (part.fileSize !== null) {
						checkSize(path, part.fileSize, fileSize);
					}
					return part.bytes.slice(offset - part.offset, offset - part.offset + length);
				});
			};
			try {
				const result = await limited(signal, multipart);
				return result ?? single();
			} finally {
				releaseProbe();
			}
		},
		async readRange(path, range, signal) {
			const { offset, length, fileSize } = range;
			// Physical CDN shards have no content hash in their URL. Only keep a
			// prefix in this source's bounded memory cache for a tagged representation.
			const tagged = options.resumeByETag && capacity > 8 && length >= 128 * 1024;
			const immutable = length >= RESUME_MIN && pinned && release.coreSha256 && source.archiveCacheKey?.(path);
			const key = signal && length <= RESUME_BYTES && (immutable || tagged)
				? `${path}:${fileSize}:${offset}:${length}` : null;
			const prefix = key ? partial.take(key) : undefined;
			const filled = prefix?.filled ?? 0;
			let response: Response;
			try {
				response = await fetchOk(path, {
					signal,
					headers: { range: `bytes=${offset + filled}-${offset + length - 1}` },
				}, range);
			} catch (error) {
				if (key && prefix && signal?.aborted) partial.keep(key, prefix);
				throw error;
			}
			if (response.status !== 206) {
				return sliceResponse(path, response, range);
			}
			// A stale CDN range can have the right length but the wrong offset.
			// Check both ends before caching it whenever CORS exposes the header.
			const reported = response.headers.get('content-range');
			const etag = response.headers.get('etag');
			if (prefix && prefix.etag !== null && etag !== null && prefix.etag !== etag) {
				void response.body?.cancel().catch(() => {});
				throw new PackageChangedError(`${path}: range identity changed during resume`);
			}
			if (prefix && (!reported || prefix.etag !== etag || response.headers.has('content-encoding'))) {
				void response.body?.cancel().catch(() => {});
				// The server stopped exposing range metadata. Discard the prefix
				// and retry the original interval without mixing representations.
				return networkRead(path, range, signal);
			}
			if (reported !== null) {
				const span = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(reported.trim());
				if (span && span[3] !== '*' && Number(span[3]) !== fileSize) {
					void response.body?.cancel().catch(() => {});
					checkSize(path, Number(span[3]), fileSize);
				}
				if (!span || Number(span[1]) !== offset + filled || Number(span[2]) !== offset + length - 1) {
					void response.body?.cancel().catch(() => {});
					throw new Error(`${path}: unexpected Content-Range at ${offset}`);
				}
			}
			const verified = immutable || (etag !== null && /^"[^"]+"$/.test(etag));
			const progress = range.progress;
			if (progress) progress.responding = true;
			if (key && verified && signal && reported && response.body && !response.headers.has('content-encoding')) {
				const part = prefix ?? { bytes: new Uint8Array(length), filled: 0, etag };
				if (progress) progress.received += filled;
				const reader = response.body.getReader();
				try {
					for (;;) {
						// oxlint-disable-next-line no-await-in-loop -- contiguous bytes of one partial response
						const chunk = await reader.read();
						if (chunk.done) break;
						part.bytes.set(chunk.value, part.filled);
						part.filled += chunk.value.byteLength;
						if (progress) progress.received += chunk.value.byteLength;
					}
					if (part.filled !== length) throw new Error(`${path}: truncated range at ${offset}`);
					return part.bytes;
				} catch (error) {
					if (signal.aborted) partial.keep(key, part);
					void reader.cancel().catch(() => {});
					throw error;
				} finally {
					reader.releaseLock();
				}
			}
			const bytes = new Uint8Array(await response.arrayBuffer());
			if (prefix || bytes.byteLength !== length) {
				throw new Error(`${path}: short read at ${offset} (${bytes.byteLength} of ${length} bytes)`);
			}
			return bytes;
		},
	};
	const networkRead = source.readRange;
	source.readRange = (path, range, signal) => limited(signal, () => networkRead(path, range, signal));
	return source;
};

// #endregion

// #region local files

const sliceFile = async (
	file: Blob,
	path: string,
	{ offset, length, fileSize }: ByteRange,
): Promise<Uint8Array<ArrayBuffer>> => {
	checkSize(path, file.size, fileSize);
	if (offset + length > file.size) {
		throw new Error(`${path}: range ${offset}+${length} runs past ${file.size} bytes`);
	}
	return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
};

/**
 * @param root a package directory, from `showDirectoryPicker()` or OPFS
 * @returns a source reading files lazily through the handle
 */
export const directorySource = (root: FileSystemDirectoryHandle): PackageSource => {
	const files = new Map<string, Promise<File>>();
	const open = (path: string): Promise<File> => {
		let file = files.get(path);
		if (file === undefined) {
			file = (async () => {
				const parts = path.split('/');
				let dir = root;
				for (const part of parts.slice(0, -1)) {
					// oxlint-disable-next-line eslint/no-await-in-loop -- each step needs the previous handle
					dir = await dir.getDirectoryHandle(part);
				}
				const handle = await dir.getFileHandle(parts[parts.length - 1]);
				return handle.getFile();
			})();
			files.set(path, file);
			// drop failures so a retry re-resolves
			file.catch(() => files.delete(path));
		}
		return file;
	};
	return {
		label: root.name,
		async readFile(path) {
			return new Uint8Array(await (await open(path)).arrayBuffer());
		},
		async readRange(path, range) {
			return sliceFile(await open(path), path, range);
		},
		async readRanges(path, ranges) {
			const file = await open(path);
			return Promise.all(ranges.map((range) => sliceFile(file, path, range)));
		},
	};
};

/**
 * @param files files from `<input type="file" webkitdirectory>`; their `webkitRelativePath`s start with the
 *   package directory's name
 * @returns a source over those files
 * @throws {Error} if there's no core archive among them
 */
export const fileListSource = (files: Iterable<File>): PackageSource => {
	const byPath = new Map<string, File>();
	let label = 'local files';
	for (const file of files) {
		const relative = file.webkitRelativePath === '' ? file.name : file.webkitRelativePath;
		const slash = relative.indexOf('/');
		if (slash >= 0) {
			label = relative.slice(0, slash);
		}
		byPath.set(slash >= 0 ? relative.slice(slash + 1) : relative, file);
	}
	if (!byPath.has(CORE_ARCHIVE)) {
		throw new Error(`the chosen folder has no ${CORE_ARCHIVE}`);
	}
	const get = (path: string): File => {
		const file = byPath.get(path);
		if (file === undefined) {
			throw new Error(`${path} is missing from the chosen folder`);
		}
		return file;
	};
	return {
		label,
		async readFile(path) {
			return new Uint8Array(await get(path).arrayBuffer());
		},
		readRange(path, range) {
			return sliceFile(get(path), path, range);
		},
		readRanges(path, ranges) {
			return Promise.all(ranges.map((range) => sliceFile(get(path), path, range)));
		},
	};
};

// #endregion

// #region opfs

const OPFS_DIR = 'packages';

/** @returns the names of packages imported into the origin-private file system */
export const listOpfsPackages = async (): Promise<string[]> => {
	if (navigator.storage?.getDirectory === undefined) {
		return [];
	}
	const root = await navigator.storage.getDirectory();
	const dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
	const names: string[] = [];
	for await (const [name, handle] of dir.entries()) {
		if (handle.kind === 'directory') {
			names.push(name);
		}
	}
	names.sort();
	return names;
};

/**
 * @param name a name from {@link listOpfsPackages}
 * @returns the package's directory in OPFS
 */
export const openOpfsPackage = async (name: string): Promise<FileSystemDirectoryHandle> => {
	const root = await navigator.storage.getDirectory();
	return (await root.getDirectoryHandle(OPFS_DIR)).getDirectoryHandle(name);
};

/**
 * copies a package directory into OPFS so it can be reopened without picking it again. skips `debug/`, which
 * the viewer never reads.
 *
 * @param source the package directory
 * @param onProgress called with bytes copied so far
 * @returns the imported package's name
 */
export const importToOpfs = async (
	source: FileSystemDirectoryHandle,
	onProgress: (bytes: number) => void,
): Promise<string> => {
	const root = await navigator.storage.getDirectory();
	const target = await (
		await root.getDirectoryHandle(OPFS_DIR, { create: true })
	).getDirectoryHandle(source.name, {
		create: true,
	});
	let copied = 0;
	const copyDir = async (from: FileSystemDirectoryHandle, to: FileSystemDirectoryHandle): Promise<void> => {
		for await (const [name, handle] of from.entries()) {
			if (handle.kind === 'directory') {
				if (name !== 'debug') {
					await copyDir(handle, await to.getDirectoryHandle(name, { create: true }));
				}
				continue;
			}
			if (from === source && (name === CORE_BROTLI || name === BOOT_ARCHIVE || name === BOOT_BROTLI)) {
				continue;
			}
			const file = await handle.getFile();
			const writable = await (await to.getFileHandle(name, { create: true })).createWritable();
			await file.stream().pipeTo(writable);
			copied += file.size;
			onProgress(copied);
		}
	};
	await copyDir(source, target);
	return source.name;
};

// #endregion
