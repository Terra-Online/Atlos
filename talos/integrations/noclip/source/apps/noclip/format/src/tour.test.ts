import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PackageFormatError } from './errors.ts';
import { TOUR_VERSION, parseTourManifest } from './tour.ts';

const sample = () => ({
	version: TOUR_VERSION,
	start: 'plaza',
	level: 'map02_lv005',
	probes: [
		{
			id: 'plaza',
			name: 'plaza',
			position: [-555.91, 253, -301.54],
			yaw: 0,
			pitch: 0.2,
			parallaxRadius: 4,
			faceSize: 1024,
			color: 'tour/probes/plaza.avif',
			depth: 'tour/probes/plaza.depth.avif' as string | null,
			depthNear: 1,
			depthFar: 2000,
		},
	],
});

describe('parseTourManifest', () => {
	it('accepts a valid manifest with depth and null depth probes', () => {
		const input = sample();
		input.probes.push({
			...input.probes[0],
			id: 'sky',
			name: 'sky',
			depth: null,
		});
		const parsed = parseTourManifest(input);
		assert.equal(parsed.version, 1);
		assert.equal(parsed.start, 'plaza');
		assert.equal(parsed.probes.length, 2);
		assert.equal(parsed.probes[1].depth, null);
	});

	it('rejects unknown versions, missing start probes, duplicate ids, and traversal paths', () => {
		assert.throws(() => parseTourManifest({ ...sample(), version: 2 }), PackageFormatError);
		assert.throws(() => parseTourManifest({ ...sample(), start: 'missing' }), PackageFormatError);
		const dup = sample();
		dup.probes.push({ ...dup.probes[0] });
		assert.throws(() => parseTourManifest(dup), PackageFormatError);
		const badPath = sample();
		badPath.probes[0].color = '../secret.avif';
		assert.throws(() => parseTourManifest(badPath), PackageFormatError);
	});
});
