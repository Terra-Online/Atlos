import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { deriveTourProbes } from './bake-tour.ts';

describe('deriveTourProbes', () => {
	it('derives spawn, overview, and landmark probes from outdoor level metadata', () => {
		const res = deriveTourProbes({
			scene: { id: 'map01', name: 'Valley IV' },
			tree: {
				origin: [-2048, -2048],
				rootSize: 4096,
				leafLevel: 6,
				cellLevel: 5,
				shardLevel: 3,
				hlodLevels: [6, 5, 4],
			},
			levels: [
				{
					id: 'map01_lv001',
					name: 'Hub Base',
					rect: { minX: -512, minZ: -512, maxX: 512, maxZ: 512 },
					playerInitPos: [10, 20, 30],
					cells: [],
					instances: 1200,
					contentBounds: { min: [-400, 0, -400], max: [400, 120, 400] },
					environment: null,
				},
			],
			places: [
				{ level: 'map01_lv001', name: 'North Gate', position: [200, 25, 250], radius: 40 },
				{ level: 'map01_lv001', name: 'South Dock', position: [-250, 15, -200], radius: 50 },
			],
		});
		assert.equal(res.level, 'map01_lv001');
		assert.equal(res.probes.length, 4);
		assert.equal(res.probes[0].id, 'spawn');
		assert.deepEqual(res.probes[0].position, [10, 22.2, 30]);
		assert.equal(res.probes[1].id, 'overview');
		assert.equal(res.probes[2].id, 'north-gate');
		assert.equal(res.probes[3].id, 'south-dock');
	});

	it('falls back cleanly on small indoor or levelless scenes', () => {
		const res = deriveTourProbes({
			scene: { id: 'ship_cabin', name: 'Dijiang Cabin' },
			tree: {
				origin: [-32, -32],
				rootSize: 64,
				leafLevel: 0,
				cellLevel: 0,
				shardLevel: 0,
				hlodLevels: [0, 0, 0],
			},
			levels: [],
			places: [],
		});
		assert.equal(res.level, null);
		assert.equal(res.probes.length, 1);
		assert.equal(res.probes[0].id, 'overview');
	});
});
