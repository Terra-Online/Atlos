import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type TgpuFullscreenPass, encodeTgpuFullscreen } from './tgpu-fullscreen.ts';

test('reuses a fullscreen pass descriptor without keeping an old view or load operation', () => {
	const frames: { descriptor: GPURenderPassDescriptor; view: GPUTextureView; op: GPULoadOp }[] = [];
	let drawn = 0;
	let ended = 0;
	const render = { end() { ended++; } };
	const pipeline = { with: () => ({ draw: (n: number) => { drawn += n; } }) };
	const pass = {
		label: 'tone',
		groups: [],
		pipeline: { get: () => pipeline },
		target: {} as GPUTextureView,
	} as unknown as TgpuFullscreenPass;
	const encoder = {
		beginRenderPass(descriptor: GPURenderPassDescriptor) {
			const [first] = descriptor.colorAttachments;
			frames.push({ descriptor, view: first!.view as GPUTextureView, op: first!.loadOp });
			return render;
		},
	} as unknown as GPUCommandEncoder;
	const a = pass.target;
	assert.equal(encodeTgpuFullscreen(encoder, pass), true);
	const b = {} as GPUTextureView;
	pass.target = b;
	let overlays = 0;
	assert.equal(encodeTgpuFullscreen(encoder, pass, 'load', (active) => {
		assert.equal(active, render);
		assert.equal(drawn, 6);
		assert.equal(ended, 1);
		overlays++;
	}), true);
	assert.equal(ended, 2);
	assert.equal(overlays, 1);
	assert.deepEqual(frames.map(({ view, op }) => [view, op]), [[a, 'clear'], [b, 'load']]);
	assert.equal(frames[0].view, a);
	assert.equal(frames[1].view, b);
	assert.equal(frames[0].descriptor, frames[1].descriptor);
	assert.equal(drawn, 6);
});
