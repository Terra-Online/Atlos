import assert from 'node:assert/strict';
import { it } from 'node:test';

import { beginUploadBatch, flushUploadBatch, STAGED_BYTES, writeTexturesStaged } from './staged-write.ts';

it('unmaps before encoding a mixed texture batch and retains each staged offset', () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'GPUBufferUsage');
	const offsets: number[] = [];
	const events: string[] = [];
	const buffer = {
		getMappedRange: () => new ArrayBuffer(STAGED_BYTES * 2),
		unmap: () => events.push('unmap'),
		destroy: () => events.push('destroy'),
	};
	const encoder = {
		copyBufferToTexture({ offset }: GPUTexelCopyBufferInfo) {
			events.push('copy');
			offsets.push(offset ?? 0);
		},
		finish() { return {}; },
	};
	const device = {
		createBuffer: () => buffer,
		createCommandEncoder: () => encoder,
		queue: { writeTexture: () => events.push('direct'), submit: () => events.push('submit') },
	} as unknown as GPUDevice;
	const write = (n: number) => ({
		destination: { texture: {} as GPUTexture },
		size: [64, n / 256] as [number, number],
		bytesPerRow: 256,
		rowsPerImage: n / 256,
		data: new Uint8Array(n),
	});
	if (!previous) Object.defineProperty(globalThis, 'GPUBufferUsage', { configurable: true, value: { COPY_SRC: 4 } });
	try {
		beginUploadBatch(device);
		writeTexturesStaged(device, [write(STAGED_BYTES), write(256), write(STAGED_BYTES)]);
	} finally {
		flushUploadBatch();
		if (!previous) Reflect.deleteProperty(globalThis, 'GPUBufferUsage');
	}
	assert.deepEqual(offsets, [0, STAGED_BYTES]);
	assert.deepEqual(events.filter((e) => e !== 'direct'), ['unmap', 'copy', 'copy', 'submit', 'destroy']);
	assert.equal(events.filter((e) => e === 'direct').length, 1);
});
