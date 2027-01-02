import { rgbaMipChainBytes } from './avif-texture.ts';
import type { BlobRecord } from './blob-table.ts';
import { BlobCodec, BlobKind } from './blobs.ts';
import { CONTAINER_ALIGN } from './container.ts';
import { PackageFormatError } from './errors.ts';
import type { TextureTable } from './texture-table.ts';
import type { TerrainSplatInfo } from './terrain.ts';

export const layerKinds = ['colours', 'surfaces', 'probes'] as const;
export type LayerKind = (typeof layerKinds)[number];

/** Optional, content-addressed texture archive in ascending texture and piece order.
 * Each row is a texture id followed by its stored piece lengths. */
export interface ColourLayer {
	name: string;
	size: number;
	sha256: string;
	dataOffset: number;
	records: number[][];
	/** Texture ids whose only consumer samples the red mask channel. */
	redOnly?: number[];
}

/** Unpack the narrow rows of the original smaller levels without filtering
 * them again. The separate alpha plane has no row padding. */
export const unpackColourMips = (
	rgb: Uint8ClampedArray,
	alpha: Uint8Array,
	width: number,
	height: number,
	levels: number,
): Uint8Array<ArrayBuffer> => {
	const size = rgbaMipChainBytes(width, height, 1, levels);
	if (alpha.length * 4 !== size) throw new PackageFormatError('invalid colour alpha length');
	// getImageData owns its backing buffer. A full-size level can be sent
	// directly to the GPU upload queue after restoring alpha (16 MiB at 2K).
	let out: Uint8Array<ArrayBuffer>;
	if (levels === 1 && rgb.buffer instanceof ArrayBuffer && rgb.length === size && rgb.buffer.byteLength === size) {
		out = new Uint8Array(rgb.buffer);
	} else {
		out = new Uint8Array(size);
		let src = 0, dst = 0;
		for (let i = 0; i < levels; i++) {
			const rowBytes = Math.max(1, width >> i) * 4;
			const rows = Math.max(1, height >> i);
			for (let y = 0; y < rows; y++) {
				out.set(rgb.subarray(src, src + rowBytes), dst);
				src += 4 * width;
				dst += rowBytes;
			}
		}
		if (src !== rgb.length) throw new PackageFormatError('invalid colour atlas length');
	}
	for (let i = 0; i < alpha.length; i++) out[i * 4 + 3] = alpha[i];
	return out;
};

export const isColourLayer = (data: unknown, kind: LayerKind = 'colours'): data is ColourLayer =>
	typeof data === 'object' &&
	data !== null &&
	'name' in data &&
	typeof data.name === 'string' &&
	data.name.startsWith('assets/' + (kind === 'colours' ? 'colour' : kind) + '-') &&
	/^assets\/(?:colour|surfaces|probes)-[a-f0-9]{16}\.czar$/.test(data.name) &&
	'sha256' in data &&
	typeof data.sha256 === 'string' &&
	/^[a-f0-9]{64}$/.test(data.sha256) &&
	'size' in data &&
	Number.isSafeInteger(data.size) &&
	Number(data.size) > 0 &&
	Number(data.size) <= 0xffff_ffff &&
	'dataOffset' in data &&
	Number.isSafeInteger(data.dataOffset) &&
	Number(data.dataOffset) > 0 &&
	'records' in data &&
	Array.isArray(data.records) &&
	data.records.length > 0 &&
	(!('redOnly' in data) || (kind === 'surfaces' && Array.isArray(data.redOnly) &&
		data.redOnly.every((id) => Number.isSafeInteger(id) && id >= 0))) &&
	data.records.every(
		(row) => Array.isArray(row) && row.length > 1 && row.every((n) => Number.isSafeInteger(n) && n >= 0),
	);

/** The last optional surface row describes every unique layer of one
 * terrain normal array. Never mix formats within that array. */
export function terrainNormals(splat: TerrainSplatInfo) {
	return {
		width: splat.textureSize,
		height: splat.textureSize,
		pieces: [...new Set(splat.normal)].map(blob => ({ blob, firstLevel: 0, levelCount: splat.textureLevels })),
	};
}

/** Apply only to fresh boot tables. Duplicate references or unexpected
 * dimensions fail the whole optional transport before any GPU upload. */
export const applyColourLayer = (
	layer: ColourLayer,
	archive: number,
	textures: TextureTable,
	blobs: BlobRecord[],
	kind: LayerKind = 'colours',
	splat?: TerrainSplatInfo | null,
): void => {
	const uses = new Uint32Array(blobs.length);
	for (let id = 0; id < textures.count; id++) {
		for (let i = 0; i < textures.pieceCount(id); i++) uses[textures.pieceBlob(id, i)]++;
	}
	const cube = kind === 'probes';
	const red = new Set(layer.redOnly);
	if (red.size && (kind !== 'surfaces' || red.size !== layer.redOnly?.length)) {
		throw new PackageFormatError('invalid single channel texture set');
	}
	// A single GPU cache serves all BC6H probes. A partial switch would
	// silently discard the remaining probes on upload.
	if (cube) {
		let index = 0;
		for (let id = 0; id < textures.count; id++) {
			const entry = textures.entry(id);
			if (entry?.status === 'ready' && entry.kind === 'cube' && entry.format === 'bc6h-rgb-ufloat' &&
				layer.records[index++]?.[0] !== id) throw new PackageFormatError('incomplete cubemap set');
		}
	}
	const expected = cube ? 'bc6h-rgb-ufloat' : kind === 'surfaces' ? 'bc7-rgba-unorm' : 'bc7-rgba-unorm-srgb';
	let previous = -1;
	let offset = 0;
	let end = 0;
	for (const [id, ...sizes] of layer.records) {
		const terrain = kind === 'surfaces' && id === textures.count;
		const single = !terrain && red.delete(id);
		const entry = textures.entry(id);
		if (id <= previous) throw new PackageFormatError('unordered texture ids');
		previous = id;
		let t;
		if (terrain) {
			if (!splat || splat.textureFormat === 'rgba8' || splat.normal.some(blob => splat.diffuse.includes(blob)))
				throw new PackageFormatError('invalid terrain normal array');
			splat.normalFormat = 'rgba8';
			t = terrainNormals(splat);
		} else {
			if (entry?.status !== 'ready' || entry.kind !== (cube ? 'cube' : '2d') ||
				entry.depthOrArrayLayers !== (cube ? 6 : 1) || entry.format !== expected)
				throw new PackageFormatError('invalid texture layer format');
			entry.format = cube ? 'rgb9e5ufloat' : kind === 'surfaces' ? 'rgba8unorm' : 'rgba8unorm-srgb';
			if (single) {
				entry.format = 'r8unorm';
			}
			entry.authoredMips = true;
			t = entry;
		}
		if (sizes.length !== t.pieces.length) throw new PackageFormatError('incomplete texture layer');
		for (const [i, piece] of t.pieces.entries()) {
			const length = sizes[i];
			const src = blobs[piece.blob];
			end = offset + length;
			if (!length || uses[piece.blob] !== (terrain ? 0 : 1) ||
				src.kind !== (terrain ? BlobKind.TerrainLayer : BlobKind.Texture) || end + layer.dataOffset > layer.size)
				throw new PackageFormatError('invalid texture layer member');
			const rawLength = rgbaMipChainBytes(Math.max(1, t.width >> piece.firstLevel),
				Math.max(1, t.height >> piece.firstLevel), cube ? 6 : 1, piece.levelCount) / (single ? 4 : 1);
			blobs[piece.blob] = { kind: src.kind, codec: BlobCodec.Avif, archive, offset, length, rawLength };
			offset = Math.ceil(end / CONTAINER_ALIGN) * CONTAINER_ALIGN;
		}
	}
	if (red.size) throw new PackageFormatError('unknown single channel texture');
	if (layer.size < layer.dataOffset + end || layer.size > layer.dataOffset + offset)
		throw new PackageFormatError('texture archive length mismatch');
};
