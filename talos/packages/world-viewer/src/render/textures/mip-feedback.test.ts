import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { MipFeedback } from './mip-feedback.ts';

it('combines texture demand in submission order while maps complete independently', async (t) => {
	for (const [key, value] of Object.entries({
		GPUBufferUsage: { STORAGE: 128, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1 },
		GPUMapMode: { READ: 1 },
	})) {
		if (!(key in globalThis)) {
			Object.defineProperty(globalThis, key, { configurable: true, value });
			t.after(() => { Reflect.deleteProperty(globalThis, key); });
		}
	}
	// Drive the public readback lifecycle with controlled GPU completions.
	// One look occupies two words, followed by the terrain visibility bits.
	const reports: ((footprint: number, terrain: number) => void)[] = [];
	const device = {
		createBuffer() {
			let words: Uint32Array;
			return {
				mapAsync(_mode: number, _offset: number, bytes: number) {
					words = new Uint32Array(bytes / 4);
					return new Promise<void>((resolve) => reports.push((footprint, terrain) => {
						words.set([footprint, 0, terrain]);
						resolve();
					}));
				},
				getMappedRange: () => words.buffer,
				unmap() {},
				destroy() {},
			};
		},
	};
	type Args = ConstructorParameters<typeof MipFeedback>;
	const root = { device, createUniform: () => ({ write() {} }), createBindGroup: () => ({}) };
	const pipeline = { with() { return this; }, dispatchWorkgroups() {} };
	const cache = { prepareTgpuCompute: () => ({ get: () => pipeline }) };
	const mips = new MipFeedback(root as unknown as Args[0], cache as unknown as Args[1]);
	mips.reserve(1);
	const encoder = { beginComputePass: () => ({ end() {} }), copyBufferToBuffer() {} } as unknown as GPUCommandEncoder;
	const submit = () => {
		mips.encode(encoder, { view: {} as GPUTextureView, width: 8, height: 8 }, 1);
		mips.afterSubmit();
	};
	submit();
	submit();
	submit();
	reports[1](8, 0);
	await setImmediate();
	assert.equal(mips.steps(0, 0), -1);
	reports[0](5, 1);
	reports[2](7, 1);
	await setImmediate();
	assert.equal(mips.steps(0, 0), 7);
	assert.equal(mips.terrainVisible(0, true), false);
	const revision = mips.revision;
	submit();
	reports[3](7, 1);
	await setImmediate();
	assert.equal(mips.terrainVisible(0, true), true);
	assert.equal(mips.revision, revision);
	submit();
	reports[4](9, 1);
	await setImmediate();
	assert.ok(mips.revision > revision);
	submit();
	mips.reset();
	reports[5](12, 1);
	await setImmediate();
	assert.equal(mips.steps(0, 0), -1);
	assert.equal(mips.terrainVisible(0), null);
});
