import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ShadowLayerCache } from './frame-graph.ts';

test('particle motion and disappearance refresh only the current and previous shadow layers', () => {
	const cache = new ShadowLayerCache();
	const layers = Array.from({ length: 4 }, () => ({
		sphere: [0, 0, 0, 1] as [number, number, number, number],
		render: new Float32Array(16),
		sample: new Float32Array(16),
		fit: new Float64Array([0, 0, 0, 1]),
	}));
	const frame = { shadows: true, skinned: false, animatedLayers: 0, compiling: false, reused: 0, cacheWide: false };
	const step = (mask: number) => {
		cache.markParticles(mask);
		return cache.update(layers, frame);
	};
	assert.deepEqual(step(0), [true, true, true, true]);
	assert.deepEqual(step(0b0010), [false, true, false, false]);
	assert.deepEqual(step(0b0010), [false, true, false, false]);
	assert.deepEqual(step(0b0100), [false, true, true, false]);
	assert.deepEqual(step(0), [false, false, true, false]);
	assert.deepEqual(step(0), [false, false, false, false]);
	// Far-only motion must keep the usual far cadence without dirtying the cascades.
	assert.deepEqual(step(0b1000), [false, false, false, false]);
	assert.deepEqual(step(0b1000), [false, false, false, false]);
	assert.deepEqual(step(0b1000), [false, false, false, true]);
	for (let i = 0; i < 7; i++) assert.deepEqual(step(0), [false, false, false, false]);
	assert.deepEqual(step(0), [false, false, false, true]);
	for (let i = 0; i < 8; i++) assert.deepEqual(step(0), [false, false, false, false]);
});

test('stationary skinned casters refresh their shadows without redrawing the far scenery', () => {
	const cache = new ShadowLayerCache();
	const layers = Array.from({ length: 4 }, () => ({
		sphere: [0, 0, 0, 1] as [number, number, number, number],
		render: new Float32Array(16),
		sample: new Float32Array(16),
		fit: new Float64Array([0, 0, 0, 1]),
	}));
	const frame = { shadows: true, skinned: true, animatedLayers: 0b1100, compiling: false, reused: 0, cacheWide: false };
	const step = () => cache.update(layers, frame);
	assert.deepEqual(step(), [true, true, true, true]);
	assert.equal(cache.drawAnimatedFar, true);
	for (let i = 0; i < 20; i++) {
		assert.deepEqual(step(), [false, false, true, false]);
		assert.equal(cache.drawAnimatedFar, true);
	}
	frame.reused = 0b0100;
	assert.deepEqual(step(), [false, false, false, false]);
	assert.equal(cache.drawAnimatedFar, true);
	frame.reused = 0;
	assert.deepEqual(step(), [true, true, true, false]);
	frame.skinned = false;
	assert.deepEqual(step(), [false, false, false, false]);
	assert.equal(cache.drawAnimatedFar, false);

	// Remove the old pose immediately. Re-entry cannot use a base from a different selection.
	frame.animatedLayers = 0;
	assert.equal(step()[3], true);
	assert.equal(cache.drawAnimatedFar, false);
	frame.animatedLayers = 8;
	assert.equal(step()[3], true);
	assert.equal(cache.drawAnimatedFar, true);
	frame.shadows = false;
	assert.deepEqual(step(), [false, false, false, false]);
	assert.equal(cache.drawAnimatedFar, false);
	frame.shadows = true;
	assert.equal(step()[3], true);
	assert.equal(cache.drawAnimatedFar, true);
	layers[3].fit[0] = 32;
	assert.equal(step()[3], true);
	assert.equal(cache.drawAnimatedFar, true);
});

test('only reuses broad static depth after a stable fit and redraws a CPU caster on entry or exit', () => {
	const cache = new ShadowLayerCache();
	const layers = Array.from({ length: 4 }, () => ({
		sphere: [0, 0, 0, 1] as [number, number, number, number],
		render: new Float32Array(16),
		sample: new Float32Array(16),
		fit: new Float64Array([0, 0, 0, 1]),
	}));
	const frame = { shadows: true, skinned: true, animatedLayers: 0b1100, compiling: false, reused: 0, cacheWide: true };
	const step = () => cache.update(layers, frame);
	const settle = () => {
		for (let i = 0; i < 8; i++) step();
		assert.equal(cache.splitWide, true);
		assert.equal(cache.drawAnimatedFar, true);
		assert.deepEqual(step(), [false, false, false, false]);
	};

	settle();
	cache.markMoving(0b0010);
	assert.deepEqual(step(), [false, true, false, false]);
	assert.equal(cache.splitWide, true);
	cache.markMoving(0b0100);
	assert.deepEqual(step(), [false, false, true, false]);
	assert.equal(cache.splitWide, false);
	settle();
	layers[2].render[12] = 0.5;
	assert.equal(step()[2], true);
	assert.equal(cache.splitWide, false);
	settle();
	frame.reused = 0b0100;
	assert.equal(step()[2], false);
	assert.equal(cache.splitWide, false);
	frame.reused = 0;
	assert.equal(step()[2], true);
	settle();
	// The old image must never survive removal of the last skinned caster.
	frame.animatedLayers = 0;
	assert.deepEqual(step(), [false, false, true, true]);
	assert.equal(cache.splitWide, false);
	assert.equal(cache.drawAnimatedFar, false);
	frame.animatedLayers = 0b1100;
	settle();
	cache.invalidate(true);
	assert.deepEqual(step(), [true, true, true, true]);
	assert.equal(cache.splitWide, false);
});
