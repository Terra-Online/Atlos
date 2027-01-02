import assert from 'node:assert/strict';
import { it } from 'node:test';

import { detailBands } from './lod-bands.ts';

const band = (lod: number, lower: number, upper: number) => ({
	lod,
	minSquared: Math.fround(lower ** 2),
	maxSquared: Math.fround(upper ** 2),
	maxRelative: upper,
	gpuCullable: true,
	casterBits: 0,
	hiddenBy: null,
	shadowOnly: false,
});

it('keeps a small prop detailed at 20 m and preserves its last visible distance', () => {
	const original = [band(0, 0.15, Infinity), band(1, 0.08, 0.15), band(2, 0.005, 0.08)];
	const slots = detailBands(original, false);
	const at = (distance: number) => {
		const size = (0.6 / (2 * Math.tan(Math.PI / 6) * distance)) ** 2;
		return slots.filter((s) => size > s.minSquared && size <= s.maxSquared).map((s) => s.lod);
	};
	assert.deepEqual(at(20), [0]);
	assert.deepEqual(at(40), [2]);
	assert.deepEqual(at(110), []);
	assert.equal(original[0].minSquared, Math.fround(0.15 ** 2));
	assert.equal(slots[2].minSquared, original[2].minSquared);
	for (let i = 1; i < slots.length; i++) {
		assert.equal(slots[i].maxSquared, slots[i - 1].minSquared);
		assert.equal(slots[i].maxRelative, Math.sqrt(slots[i].maxSquared));
		assert.ok(slots[i].maxSquared > slots[i].minSquared);
	}
});

it('delays the switch to simpler grass at fourteen metres without extending its cutoff', () => {
	const slots = [band(0, 0.2, Infinity), band(1, 0.03, 0.2), band(2, 0.01, 0.03)];
	const adjusted = detailBands(slots, true);
	assert.ok(adjusted[0].minSquared < (0.95 / (2 * Math.tan(Math.PI / 6) * 14)) ** 2);
	assert.equal(adjusted[2].minSquared, slots[2].minSquared);
	assert.equal(adjusted[0].minSquared, adjusted[1].maxSquared);
	assert.equal(adjusted[1].minSquared, slots[1].minSquared);
	assert.deepEqual(detailBands(slots.slice(0, 1), true), slots.slice(0, 1));
	const gap = [slots[0], slots[2]];
	assert.deepEqual(detailBands(gap, false), gap);
});

it('leaves independently authored shadow proxies and caster masks alone', () => {
	const fine = band(0, 0.16, Infinity), coarse = band(1, 0.02, 0.16);
	for (const changed of [{ ...fine, casterBits: 7 }, { ...fine, shadowOnly: true }]) {
		const pair = [changed, coarse];
		assert.equal(detailBands(pair, true), pair);
	}
});
