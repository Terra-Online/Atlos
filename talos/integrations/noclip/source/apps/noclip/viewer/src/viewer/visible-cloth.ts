import {
	clothOffsets,
	decodeClothDataBlob,
	type ClothDataBlob,
	type ClothPages,
} from '@endfield/noclip-format/cloth';
import type { Vec3 } from '@endfield/noclip-format/values';

import { markClothRows, type RowCloths, ROW_WORDS } from '../content/instance-rows.ts';
import { readCachedRange } from '../package/package-source.ts';
import type { ViewerPackage } from '../package/viewer-package.ts';
import { decompressZstd } from '../package/zstd.ts';
import type { ResidentInstances } from '../render/core/resident.ts';
import type { InstanceRenderer } from '../render/instances/instance-renderer.ts';
import { boxInFrustum, type Plane } from '../scene/camera.ts';
import type { InstanceRange } from '../streaming/selection.ts';
import type { StreamVisibility } from '../streaming/stream-visibility.ts';

const readGroup = async (pkg: ViewerPackage, pages: ClothPages, group: number, signal: AbortSignal) => {
	const { offset, length, first, rawLength, sha256 } = pages.groups[group];
	const bytes = await readCachedRange(
		pkg.source,
		pages.name,
		{
			offset,
			length,
			fileSize: pages.size,
			sha256,
			content: [{ kind: 'cloth', bytes: length }],
		},
		signal,
	);
	signal.throwIfAborted();
	const data = decodeClothDataBlob(decompressZstd(bytes, rawLength));
	const { node, batch, cache } = clothOffsets(data.meta, 0);
	if (
		first + data.clothCount !== (pages.groups[group + 1]?.first ?? pages.clothCount) ||
		node + data.nodeCount > pages.nodeCount ||
		batch + data.batchVec4Count > pages.batchVec4Count ||
		cache + data.cacheVec4Count > pages.cacheVec4Count ||
		!Number.isInteger(batch) ||
		!Number.isInteger(cache)
	) {
		throw new Error('invalid cloth page bounds');
	}
	return data;
};

/**
 * Start with static meshes. Preview archives stream independent simulation groups, while a package without
 * pages loads the whole simulation. The first upload gives all rows a skeleton with identity bones, even
 * those whose group has yet to run.
 */
export const visibleCloth = (
	pkg: ViewerPackage,
	instances: InstanceRenderer,
	load: (data: ClothDataBlob, pages?: ClothPages) => void,
) => {
	const pending = new Map<ResidentInstances, RowCloths>();
	const controller = new AbortController();
	const pages = pkg.cloth?.pages;
	const groups = new Uint16Array(pkg.cloth?.cloths.length ?? 0);
	pages?.groups.forEach(({ first }, index) => groups.fill(index, first, pages.groups[index + 1]?.first));
	const total = pages?.groups.length ?? 1;
	const loading = new Set<number>();
	const loaded = new Set<number>();
	const retryAt = new Map<number, number>();
	const needsGroup = (id: number) => id < groups.length && !loaded.has(groups[id]);

	const start = async (group: number): Promise<void> => {
		loading.add(group);
		try {
			const { signal } = controller;
			const data = pages ? await readGroup(pkg, pages, group, signal) : await pkg.readClothData(signal);
			if (!data || signal.aborted) {
				return;
			}
			load(data, pages);
			loaded.add(group);
			retryAt.delete(group);
			for (const [block, cloths] of pending) {
				if (loaded.size === 1) {
					const { buffer, byteOffset, length } = block.rowsF32;
					const rows = new Uint32Array(buffer, byteOffset, length);
					markClothRows({ rows, cloths }, pkg.cloth);
					for (const row of cloths.rows) {
						instances.writeRows(
							block.alloc.start + row,
							rows.subarray(row * ROW_WORDS, (row + 1) * ROW_WORDS),
							1,
						);
					}
				}
				if (!cloths.values.some(needsGroup)) {
					pending.delete(block);
				}
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				console.warn('cloth simulation unavailable', error);
				retryAt.set(group, performance.now() + 10_000);
			}
		} finally {
			loading.delete(group);
		}
	};

	return {
		get ready() {
			return loaded.size > 0;
		},
		track(block: ResidentInstances, cloths: RowCloths | null) {
			if (loaded.size < total && cloths && pkg.cloth?.blob != null && cloths.values.some(needsGroup)) {
				pending.set(block, cloths);
			}
		},
		release(block: ResidentInstances) {
			pending.delete(block);
		},
		select(
			ranges: readonly InstanceRange[],
			planes: readonly Plane[],
			eye: Vec3,
			visibility: StreamVisibility,
		) {
			if (!pending.size || loading.size >= 2) {
				return;
			}
			const now = performance.now();
			for (const { item, first, count } of ranges) {
				const block = item.resident;
				if (block?.kind !== 'instances') {
					continue;
				}
				const cloths = pending.get(block);
				if (!cloths) {
					continue;
				}
				for (let k = 0; k < cloths.rows.length; k++) {
					const row = cloths.rows[k];
					if (row < first || row >= first + count) {
						continue;
					}
					const group = groups[cloths.values[k]];
					if (
						group === undefined ||
						loaded.has(group) ||
						loading.has(group) ||
						(retryAt.get(group) ?? 0) > now
					) {
						continue;
					}
					const i = row * ROW_WORDS;
					const coords = block.rowsF32;
					const center = block.origin.map((v, axis) => v + coords[i + 12 + axis]);
					const min = center.map((v, axis) => v - coords[i + 16 + axis]);
					const max = center.map((v, axis) => v + coords[i + 16 + axis]);
					if (!boxInFrustum(planes, min, max, eye)) {
						continue;
					}
					// A distant row seen through a not-yet-loaded wall should not
					// trigger the simulation for the entire map.
					if (visibility.deferBox(min, max, eye)) {
						continue;
					}
					void start(group);
					if (loading.size >= 2) {
						return;
					}
				}
			}
		},
		destroy() {
			controller.abort();
			pending.clear();
		},
	};
};
