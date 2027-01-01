import assert from 'node:assert/strict';
import { it } from 'node:test';

import { decodeTextureTable, encodeTextureTable } from '@endfield/noclip-format/texture-table';

import { beginUploadBatch, flushUploadBatch } from '../../gfx/staged-write.ts';

import { TextureStore } from './texture-store.ts';

it('keeps the coarse texel when upload and eviction replace the texture in one update', (t) => {
	if (!('GPUTextureUsage' in globalThis)) {
		Object.defineProperty(globalThis, 'GPUTextureUsage', {
			configurable: true, value: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4 },
		});
		t.after(() => { Reflect.deleteProperty(globalThis, 'GPUTextureUsage'); });
	}
	const table = decodeTextureTable(encodeTextureTable([{
		addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
		magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 1, mipBias: 0,
	}], [{
		status: 'ready', kind: '2d', format: 'rgba8unorm', width: 4, height: 4,
		depthOrArrayLayers: 1, mipCount: 3, sampler: 0,
		pieces: [2, 1, 0].map((firstLevel, blob) => ({ blob, firstLevel, levelCount: 1 })),
	}]));
	// Replay copies at submission time. Executing them while recording hides
	// dependencies between the upload encoder and the eviction encoder.
	type Copy = () => void;
	const levels = new Map<GPUTexture, Uint8Array[]>();
	const device = {
		createSampler: () => ({}),
		createTexture() {
			const texture = { createView: () => ({}), destroy() {} } as GPUTexture;
			levels.set(texture, []);
			return texture;
		},
		createCommandEncoder() {
			const copies: Copy[] = [];
			return {
				copyTextureToTexture(src: GPUTexelCopyTextureInfo, dst: GPUTexelCopyTextureInfo) {
					copies.push(() => {
						levels.get(dst.texture)![dst.mipLevel ?? 0] = levels.get(src.texture)![src.mipLevel ?? 0];
					});
				},
				finish: () => copies,
			};
		},
		queue: {
			writeTexture(dst: GPUTexelCopyTextureInfo, data: Uint8Array) {
				levels.get(dst.texture)![dst.mipLevel ?? 0] = data.slice();
			},
			submit(batches: Copy[][]) { for (const batch of batches) for (const copy of batch) copy(); },
		},
	} as unknown as GPUDevice;
	const store = new TextureStore(device, table, { bc: true });
	const put = (id: number) => store.upload(id, {
		id, kind: 'texture', data: new Uint8Array(4 * 4 ** id).fill(40 + id).buffer,
	});
	put(0);
	put(1);
	store.commit();
	beginUploadBatch(device);
	try {
		put(2);
		store.release(1);
		store.commit();
	} finally {
		flushUploadBatch();
	}
	assert.deepEqual(levels.get(store.gpuTexture(0)!)![0], Uint8Array.of(40, 40, 40, 40));
	store.destroy();
});
