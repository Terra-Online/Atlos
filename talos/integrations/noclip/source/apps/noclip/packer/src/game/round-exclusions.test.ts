import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWallChecker } from "@opendfieldmap/ganglia/solver/host";
import { type Wall } from "@opendfieldmap/ganglia";

import { roundExclusions } from '@opendfieldmap/ganglia-data/extractor/game/round-exclusions';

test('restores round occupancy from retained envelopes without opening their interior', () => {
	const wall: Wall & { id: string } = {
		id: 'capsule-axis-envelope/1/2/3',
		min: [-2, 0, -2],
		max: [2, 4, 2],
		state: 'unknown',
	};
	const coverage = {
		approximations: [
			{
				kind: 'capsule-axis-envelope',
				id: 1,
				component: 2,
				index: 3,
				bounds: { min: [-2, 0, -2], max: [2, 4, 2] },
				outerRadius: 2,
				padding: 0.001,
			},
		],
	};
	const before = structuredClone({ wall, coverage });
	const profile = { radius: 0.35, height: 1.66 };
	const rounded = roundExclusions([wall], coverage);
	const checker = createWallChecker(rounded, profile);
	assert.equal(createWallChecker([wall], profile)([1.9, 0, 1.9], [1.9, 0, 1.9]), true);
	assert.equal(checker([1.9, 0, 1.9], [1.9, 0, 1.9]), false);
	assert.equal(checker([0, 0, 0], [0, 0, 0]), true);
	assert.equal(checker([-3, 0, 0], [3, 0, 0]), true);
	assert.deepEqual({ wall, coverage }, before);
	assert.deepEqual(roundExclusions(rounded, coverage), rounded);
	for (const absent of [undefined, {}, { approximations: [] }]) {
		assert.deepEqual(roundExclusions([wall], absent), [wall]);
	}
	const missingCook = { ...wall, id: 'missing-cook-bounds/1/2/3' };
	assert.deepEqual(roundExclusions([missingCook], coverage), [missingCook]);
	coverage.approximations[0].outerRadius = NaN;
	assert.throws(() => roundExclusions([wall], coverage), /invalid round exclusion metadata/);
});
