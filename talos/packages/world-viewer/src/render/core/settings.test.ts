import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MotionLighting } from './settings.ts';

test('lighting ignores a single hitch, preserves fast motion and returns to full rate when still', () => {
	const lighting = new MotionLighting();
	let time = 0;
	for (let i = 0; i < 32; i++) {
		time += i === 5 ? 100 : 16;
		assert.equal(lighting.update(true, time), 0);
	}
	// A sustained overrun first keeps horizontal detail, then reduces it too.
	for (let i = 0; i < 8; i++) lighting.update(true, (time += 26));
	assert.equal(lighting.update(true, (time += 25)), 1);
	for (let i = 0; i < 8; i++) lighting.update(true, (time += 26));
	assert.equal(lighting.update(true, (time += 26)), 2);
	for (let i = 0; i < 60; i++) assert.equal(lighting.update(true, (time += 16)), 2);
	assert.equal(lighting.update(false, (time += 16)), 0);
	// A brief input gap should not restart the quality cycle in the middle of a pan.
	assert.equal(lighting.update(true, (time += 16)), 2);
	assert.equal(lighting.update(true, (time += 500)), 0);
});

test('the movement budget needs sustained pressure and expires even without another input', () => {
	const lighting = new MotionLighting();
	const hub = { id: 'map01_lv001', instances: 240_000 };
	const pass = { id: 'map01_lv002', instances: 36_000 };
	const quarry = { id: 'map01_lv003', instances: 24_000 };
	for (let t = 0; t < 200; t += 25) lighting.update(true, t);
	assert.equal(lighting.motionPixels(175, hub), undefined);
	lighting.update(true, 200);
	const open = lighting.motionPixels(200, quarry);
	const dense = lighting.motionPixels(200, hub);
	assert.ok(open && dense && dense < open);
	assert.equal(lighting.update(false, 240), 0);
	assert.equal(lighting.motionPixels(650, quarry), dense);
	assert.equal(lighting.motionPixels(1000, quarry), undefined);
	for (let t = 1100; t <= 1300; t += 25) lighting.update(true, t);
	assert.equal(lighting.motionPixels(1300, quarry), open);
	assert.equal(lighting.motionPixels(1300, pass), dense);
});

test('a brief pause does not bounce the Hub raster back to a larger size', () => {
	const lighting = new MotionLighting();
	const hub = { id: 'map01_lv001', instances: 240_000 };
	for (let t = 0; t <= 200; t += 25) lighting.update(true, t);
	lighting.motionPixels(200, hub);
	assert.equal(lighting.underPressure, false);
	for (let t = 225; t <= 400; t += 25) lighting.update(true, t);
	lighting.motionPixels(400, hub);
	assert.equal(lighting.underPressure, true);
	lighting.update(true, 750);
	lighting.motionPixels(750, hub);
	assert.equal(lighting.underPressure, true);
	lighting.update(false, 1600);
	assert.equal(lighting.motionPixels(1600, hub), undefined);
	assert.equal(lighting.underPressure, false);
});

test('Wuling keeps its finer first reduction until another slow window and resets at rest', () => {
	const lighting = new MotionLighting();
	const city = { id: 'map02_lv002', instances: 470_368 };
	const grove = { id: 'map02_lv009', instances: 87_512 };
	for (let t = 0; t <= 200; t += 25) lighting.update(true, t);
	const first = lighting.motionPixels(200, city);
	for (let t = 225; t <= 400; t += 25) lighting.update(true, t);
	const reduced = lighting.motionPixels(400, city);
	assert.ok(first && reduced && reduced < first);
	assert.equal(lighting.motionPixels(450, grove), reduced);
	assert.equal(lighting.motionPixels(1200, grove), undefined);
	for (let t = 1300; t <= 1700; t += 25) lighting.update(true, t);
	assert.ok(lighting.motionPixels(1700, grove)! > reduced);
});

test('skip the intermediate Wuling allocation only on a sustained heavy takeoff', () => {
	const city = { id: 'map02_lv002', instances: 144_000 };
	const slow = new MotionLighting();
	for (const t of [0, 43, 78, 122]) assert.equal(slow.update(true, t, true), 0);
	assert.equal(slow.update(true, 160, true), 2);
	assert.equal(slow.motionPixels(160, city), 2_120_000);
	slow.update(false, 1000, true);
	assert.equal(slow.motionPixels(1000, city), undefined);
	const normal = new MotionLighting();
	for (const t of [0, 16, 32, 151, 168]) assert.equal(normal.update(true, t, true), 0);
	const strokes = new MotionLighting();
	for (const t of [0, 110, 220, 330, 440]) {
		assert.equal(strokes.update(true, t, true), 0);
		strokes.update(false, t + 16, true);
	}
	const paired = new MotionLighting();
	for (const t of [0, 11, 97, 106]) assert.equal(paired.update(true, t, true), 0);
	assert.equal(paired.update(true, 185, true), 2);
	const guarded = new MotionLighting();
	for (const t of [0, 43, 78, 122, 160]) assert.equal(guarded.update(true, t, false), 0);
});
test('UHD motion avoids a second resize on sustained misses but ignores one hitch', () => {
	const fast = new MotionLighting();
	for (const t of [0, 17, 33, 143, 160, 177, 194, 210, 227]) assert.equal(fast.update(true, t, true, true), 0);
	const slow = new MotionLighting();
	for (const t of [0, 26, 54, 83]) assert.equal(slow.update(true, t, true, true), 0);
	assert.equal(slow.update(true, 110, true, true), 2);
	assert.equal(slow.motionPixels(110, { id: 'map02_lv011', instances: 140_000 }), 2_120_000);
	slow.update(false, 900, true, true);
	assert.equal(slow.motionPixels(900, null), undefined);
});
test('a recently overloaded native view can enter travel in one step', () => {
	const slow = new MotionLighting();
	for (const t of [0, 50, 100]) slow.observeNative(t, true);
	assert.equal(slow.update(true, 117, true, true), 2);
	const interrupted = new MotionLighting();
	for (const t of [0, 50, 100, 150]) interrupted.observeNative(t, t !== 100);
	assert.equal(interrupted.update(true, 167, true, true), 0);
	const idle = new MotionLighting();
	for (const t of [0, 50, 100]) idle.observeNative(t, true);
	assert.equal(idle.update(true, 500, true, true), 0);
});
