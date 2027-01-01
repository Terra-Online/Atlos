import { type DecodeJob, type DecodePool, type Decoded, type PackageSource, type ViewerPackage, SharedBytes, buildTileTree, decodeData } from '@endfield/noclip-viewer/offline';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chainHashMap } from '@endfield/noclip-format/instances';
import type { Point } from '@endfield/noclip-format/oem';
import { tileAt, tileId } from '@endfield/noclip-format/tiles';

export const packageSource = (dir: string, scene: string) => {
	const handles = new Map<string, ReturnType<typeof open>>();
	const handle = (path: string) => {
		let pending = handles.get(path);
		if (!pending) {
			pending = open(join(dir, path), 'r');
			handles.set(path, pending);
		}
		return pending;
	};
	const source: PackageSource = {
		label: scene,
		async readFile(path) {
			return Uint8Array.from(await readFile(join(dir, path)));
		},
		readRanges(path, ranges, signal) {
			return Promise.all(ranges.map((range) => source.readRange(path, range, signal)));
		},
		async readRange(path, range, signal) {
			signal?.throwIfAborted();
			const file = await handle(path);
			if ((await file.stat()).size !== range.fileSize) {
				throw new Error(`archive size mismatch ${scene}/${path}`);
			}
			const bytes = new Uint8Array(range.length);
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, range.offset + offset);
				if (bytesRead === 0) {
					throw new Error(`short archive read ${path}`);
				}
				offset += bytesRead;
			}
			return bytes;
		},
	};
	const close = async () => {
		for (const file of handles.values()) {
			await (await file).close();
		}
	};
	return { source, close };
};

export const offlineDecoder = (pkg: ViewerPackage) => {
	const chains = chainHashMap(pkg.chains);
	const decoder: Pick<DecodePool, 'run'> = {
		async run<J extends DecodeJob>(job: J): Promise<Extract<Decoded, { kind: J['kind'] }>> {
			const { response } = await decodeData({ ...job, id: 0, buffer: 0, last: true }, job.bytes.data, chains);
			if (response.kind === 'error' || response.kind !== job.kind) {
				throw new Error('offline decoder kind mismatch');
			}
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminant checked against the generic job above
			return response as Extract<Decoded, { kind: J['kind'] }>;
		},
	};
	return decoder;
};

// Longer obstruction probes can sample pages loaded for earlier points. Freeze
// membership in traversal order, and share the read-only samples across workers.
export const terrainPages = (pkg: ViewerPackage, source: PackageSource) => {
	const decoder = offlineDecoder(pkg);
	const tree = buildTileTree(pkg.manifest, pkg.tree);
	const heights = new Map<number, Uint16Array>();
	const terrain = pkg.manifest.terrain;
	return async (point: Point) => {
		if (!terrain) {
			return heights;
		}
		for (let level = tree.terrainRootLevel; level <= tree.terrainLeafLevel; level++) {
			const min = tileAt(pkg.manifest.tree, level, point.position[0] - 16, point.position[2] - 16),
				max = tileAt(pkg.manifest.tree, level, point.position[0] + 16, point.position[2] + 16);
			for (let x = min.x; x <= max.x; x++) {
				for (let z = min.z; z <= max.z; z++) {
					const blob = tree.byId.get(tileId({ level, x, z }))?.terrain?.blob;
					if (blob === undefined || heights.has(blob)) {
						continue;
					}
					const record = pkg.blobs[blob];
					let data: ArrayBuffer;
					if (record.archive === 0) {
						data = await pkg.readCoreBlob(blob);
					} else {
						const range = pkg.blobRange(blob);
						data = (
							await source.readRange(range.path, {
								offset: range.start,
								length: range.length,
								fileSize: range.archiveSize,
							})
						).buffer;
					}
					const decoded = await decoder.run(
						{
							kind: 'heights',
							bytes: new SharedBytes(data, 1),
							offset: 0,
							length: data.byteLength,
							codec: record.codec,
							rawLength: record.rawLength,
						},
						new AbortController().signal,
					);
					const page = new Uint16Array(new SharedArrayBuffer(decoded.samples.byteLength));
					page.set(decoded.samples);
					heights.set(blob, page);
				}
			}
		}
		const pages = new Map(heights);
		if (heights.size > 512) heights.clear();
		return pages;
	};
};
