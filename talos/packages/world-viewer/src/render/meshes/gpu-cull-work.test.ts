import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
	COUNTER_WORDS,
	DrawCoverage,
	ITEM_WORDS,
	NO_BUCKET,
	SHORT_ITEMS,
	SHORT_ROWS,
	SLOT_WORDS,
	STATS_WORDS,
	addItem,
	addItemWithSlots,
	addSlot,
	compactItems,
	gpuCullWork,
} from './gpu-cull-work.ts';

it('packs items and their slots, growing past the initial room', () => {
	const work = gpuCullWork();
	const items = work.items.length / ITEM_WORDS + 1;
	for (let i = 0; i < items; i++) {
		addItem(work, i * 32, 32, 1 << 8);
		addSlot(work, { minSquared: 0.25, maxSquared: Infinity }, 1, [i, NO_BUCKET]);
		addSlot(work, { minSquared: 0, maxSquared: 0.25 }, 3, [NO_BUCKET, i]);
	}
	assert.equal(work.itemCount, items);
	assert.equal(work.slotCount, items * 2);
	const last = (items - 1) * ITEM_WORDS;
	assert.deepEqual(
		[...work.items.subarray(last, last + ITEM_WORDS)],
		[(items - 1) * 32, 32 | (1 << 8), (items - 1) * 2, 2],
	);
	const slot = (items - 1) * 2 * SLOT_WORDS;
	assert.deepEqual([...work.slotFloats.subarray(slot, slot + 2)], [0.25, Infinity]);
	assert.deepEqual([...work.slots.subarray(slot + 2, slot + SLOT_WORDS)], [1, items - 1, NO_BUCKET]);
});

it('dispatches short and long items exactly once without changing their fade or shared slot spans', () => {
	for (const count of [0, 1, 7, 8, 9, 16, 37, 301]) {
		const work = gpuCullWork();
		const expected: string[] = [];
		const actual: string[] = [];
		for (let i = 0; i < count; i++) {
			const size = [64, 2, 1, 8, 9, 20, 1][i % 7];
			const flags = ((i % 255) << 16) | ((i & 1) << 8);
			addItemWithSlots(work, i * 64, size, flags, i >> 1, i % 3 + 1);
			for (let j = 0; j < size; j++) {
				expected.push([i * 64 + j, flags, i >> 1, i % 3 + 1].join('/'));
			}
		}
		const n = compactItems(work);
		const groups = Math.ceil(n / SHORT_ITEMS);
		for (let group = 0; group < groups + count - n; group++) {
			for (let lane = 0; lane < 64; lane++) {
				const short = group < groups;
				const i = short ? group * SHORT_ITEMS + Math.floor(lane / SHORT_ROWS) : group - groups + n;
				if (short && i >= n) {
					continue;
				}
				const at = i * ITEM_WORDS;
				const packed = work.items[at + 1];
				assert.equal((packed & 255) <= SHORT_ROWS, short);
				const j = short ? lane % SHORT_ROWS : lane;
				if (j < (packed & 255)) {
					actual.push([work.items[at] + j, packed & ~255, work.items[at + 2], work.items[at + 3]].join('/'));
				}
			}
		}
		assert.deepEqual(actual.sort(), expected.sort());
	}
});

it('never uses delayed or partial counts to suppress new indirect draws', () => {
	const coverage = new DrawCoverage();
	const version = coverage.version;
	const counters = new Uint32Array(STATS_WORDS + COUNTER_WORDS * 2);
	counters[STATS_WORDS + 2] = 9;
	counters[STATS_WORDS + COUNTER_WORDS] = 11;
	coverage.record(version, counters, 2);
	assert.deepEqual(coverage.empty, Uint8Array.of(0b11011, 0b11110));
	coverage.invalidate();
	coverage.record(version, counters, 2);
	assert.equal(coverage.empty, null);
	coverage.record(coverage.version, counters.subarray(0, STATS_WORDS), 2);
	assert.equal(coverage.empty, null);
	coverage.record(coverage.version, counters.fill(1), 2);
	assert.deepEqual(coverage.empty, Uint8Array.of(0, 0));
});
