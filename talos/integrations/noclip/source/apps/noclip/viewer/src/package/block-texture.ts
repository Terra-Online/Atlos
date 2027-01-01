import { TEXTURE_FORMATS, textureLevelLayout } from '@endfield/noclip-format/textures';

import type { CompressedFormat } from 'dds-ktx-parser';

/** An independently transferable mip range. BC textures never have shrinking 3D slices. */
export interface BlockImage {
	format: string;
	width: number;
	height: number;
	depthOrArrayLayers: number;
	levels: number;
}

const formats = new Map<string, { codec: CompressedFormat; format: GPUTextureFormat }>([
	['bc1-rgba-unorm', { codec: 'BC1', format: 'rgba8unorm' }],
	['bc1-rgba-unorm-srgb', { codec: 'BC1', format: 'rgba8unorm-srgb' }],
	['bc2-rgba-unorm', { codec: 'BC2', format: 'rgba8unorm' }],
	['bc2-rgba-unorm-srgb', { codec: 'BC2', format: 'rgba8unorm-srgb' }],
	['bc3-rgba-unorm', { codec: 'BC3', format: 'rgba8unorm' }],
	['bc3-rgba-unorm-srgb', { codec: 'BC3', format: 'rgba8unorm-srgb' }],
	['bc4-r-unorm', { codec: 'BC4', format: 'r8unorm' }],
	['bc5-rg-unorm', { codec: 'BC5', format: 'rg8unorm' }],
	['bc7-rgba-unorm', { codec: 'BC7', format: 'rgba8unorm' }],
	['bc7-rgba-unorm-srgb', { codec: 'BC7', format: 'rgba8unorm-srgb' }],
]);

/** Keep HDR and signed formats out of the UNORM decoder. */
export const blockFormat = (format: string) => formats.get(format);

export const expandedBytes = (image: BlockImage): number => {
	const output = formats.get(image.format);
	if (!output) {
		throw new Error('Unsupported compressed texture');
	}
	const channels = TEXTURE_FORMATS[output.format].blockBytes;
	let pixels = 0;
	for (let i = 0; i < image.levels; i++) {
		pixels += Math.max(1, image.width >> i) * Math.max(1, image.height >> i);
	}
	return pixels * image.depthOrArrayLayers * channels;
};

/** Only the worker loads the block codec, and only on a device without native BC support. */
export const expandBlocks = async (raw: Uint8Array, image: BlockImage): Promise<ArrayBuffer> => {
	const output = formats.get(image.format);
	if (!output) {
		throw new Error('Unsupported compressed texture');
	}
	const levels = [];
	let encodedBytes = 0;
	for (let i = 0; i < image.levels; i++) {
		const layout = textureLevelLayout({ ...image, kind: '2d-array' }, i);
		levels.push(layout);
		encodedBytes += layout.byteLength;
	}
	if (raw.byteLength !== encodedBytes) {
		throw new Error('Compressed texture dimensions disagree with the decoded piece');
	}
	const { decodeImage } = await import('dds-ktx-parser');
	const result = new Uint8Array(expandedBytes(image));
	const channels = TEXTURE_FORMATS[output.format].blockBytes;
	let src = 0;
	let dst = 0;
	for (const [level, layout] of levels.entries()) {
		const { width, height, bytesPerRow, byteLength, depthOrArrayLayers } = layout;
		const layer = {
			offset: src, length: byteLength, level, face: 0, arrayIndex: 0, depth: depthOrArrayLayers,
			rowPitch: bytesPerRow, shape: { width, height },
		};
		for (let slice = 0; slice < depthOrArrayLayers; slice++) {
			const rgba = decodeImage(raw, output.codec, layer, slice);
			if (channels === 4) {
				result.set(rgba, dst);
				dst += rgba.length;
			} else {
				// Single and dual channel maps sample with implicit zero blue and unit alpha.
				for (let p = 0; p < rgba.length; p += 4) {
					result[dst++] = rgba[p];
					if (channels === 2) {
						result[dst++] = rgba[p + 1];
					}
				}
			}
		}
		src += byteLength;
	}
	return result.buffer;
};
