import { hash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';

import {
	CLOTH_META_RECORD_BYTES,
	CLOTH_NODE_RECORD_BYTES,
	CLOTH_PAIR_RECORD_BYTES,
	clothOffsets,
	encodeClothDataBlob,
	isClothPages,
	type ClothDataBlob,
	type ClothPages,
} from '@endfield/noclip-format/cloth';
import { ARCHIVE_ID_LENGTH } from '@endfield/noclip-format/manifest';

import { encodeArchive, fromUint8Array, openArchive } from '@mary-ext/czar';

import type { ViewerPackage } from '../../../viewer/src/package/viewer-package.ts';

/**
 * Split only on original group boundaries. Cross-batch constraints and bone numbering then survive streaming
 * in any order without remapping vertices.
 */
export const splitCloth = (data: ClothDataBlob) => {
	const groups: ({ first: number } & ReturnType<typeof clothOffsets>)[] = [];
	for (let first = 0; first < data.clothCount; first++) {
		const offsets = clothOffsets(data.meta, first);
		if (groups.at(-1)?.node !== offsets.node) {
			groups.push({ first, ...offsets });
		}
	}
	const end = {
		first: data.clothCount,
		node: data.nodeCount,
		batch: data.batchVec4Count,
		cache: data.cacheVec4Count,
	};
	return groups.map(({ first, node, batch, cache }, index) => {
		const next = groups[index + 1] ?? end;
		if (
			node >= next.node ||
			!Number.isInteger(batch) ||
			!Number.isInteger(cache) ||
			batch > next.batch ||
			cache > next.cache ||
			(!index && (node || batch || cache))
		) {
			throw new Error('invalid cloth group offsets');
		}
		const raw = encodeClothDataBlob({
			clothCount: next.first - first,
			nodeCount: next.node - node,
			batchVec4Count: next.batch - batch,
			cacheVec4Count: next.cache - cache,
			meta: data.meta.subarray(first * CLOTH_META_RECORD_BYTES, next.first * CLOTH_META_RECORD_BYTES),
			nodes: data.nodes.subarray(node * CLOTH_NODE_RECORD_BYTES, next.node * CLOTH_NODE_RECORD_BYTES),
			batches: data.batches.subarray(batch * CLOTH_PAIR_RECORD_BYTES, next.batch * CLOTH_PAIR_RECORD_BYTES),
			cache: data.cache.subarray(cache * CLOTH_PAIR_RECORD_BYTES, next.cache * CLOTH_PAIR_RECORD_BYTES),
		});
		const bytes = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 15 } });
		return {
			first,
			rawLength: raw.byteLength,
			path: String(first).padStart(5, '0') + '.clth.zst',
			data: bytes,
		};
	});
};

/** Add a streaming variant beside the native simulation, leaving core.czar and its shards intact. */
export const writeClothPages = async (pkg: ViewerPackage, dest: string): Promise<ClothPages | undefined> => {
	const cloth = await pkg.readClothData();
	if (!cloth?.clothCount) {
		return undefined;
	}
	if (pkg.cloth?.cloths.length !== cloth.clothCount) {
		throw new Error('inconsistent cloth table');
	}
	const pieces = splitCloth(cloth);
	const bytes = encodeArchive(pieces);
	const archive = await openArchive(fromUint8Array(bytes));
	const head = bytes.subarray(0, archive.files[0].position);
	const id = hash('sha256', head).slice(0, ARCHIVE_ID_LENGTH);
	const pages: ClothPages = {
		name: 'assets/cloth-' + id + '.czar',
		size: bytes.byteLength,
		sha256: hash('sha256', bytes),
		clothCount: cloth.clothCount,
		nodeCount: cloth.nodeCount,
		batchVec4Count: cloth.batchVec4Count,
		cacheVec4Count: cloth.cacheVec4Count,
		groups: pieces.map(({ first, rawLength, path, data }) => ({
			first,
			rawLength,
			offset: archive.get(path)!.position,
			length: data.byteLength,
			sha256: hash('sha256', data),
		})),
	};
	if (!isClothPages(pages)) {
		throw new Error('invalid cloth page layout');
	}
	await mkdir(join(dest, 'assets'), { recursive: true });
	await writeFile(join(dest, pages.name), bytes, { flag: 'wx' });
	return pages;
};
