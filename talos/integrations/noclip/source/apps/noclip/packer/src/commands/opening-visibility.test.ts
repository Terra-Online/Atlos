import assert from 'node:assert/strict';
import { it } from 'node:test';

import { Camera } from '../../../viewer/src/scene/camera.ts';

import { OPENING_ASPECT, OpeningVisibility } from './opening-visibility.ts';

const camera = new Camera();
const planes = camera.frustumPlanes(OPENING_ASPECT, []);

it('ranks the front surface once without deleting hidden or untested reads', () => {
	const view = new OpeningVisibility(camera, planes, [0, 0, 3], null);
	view.cover(1, 0, 0, 12, 1, 1, 1);
	view.cover(2, 0, 0, 4, 3, 3, 1);
	view.cover(3, 0, 0, 0, 10, 10, 10);
	const scores = new Map([[1, 3], [2, 2], [3, 1], [4, 0.5]]);
	view.promote(scores);
	assert.deepEqual([...scores], [[1, 3], [2, 4], [3, 1], [4, 0.5]]);
	assert.equal(view.casts(4, 0, 3, 1, 1, 1), false);
});

it('recognises casters between the target and sun across the edge of the image', () => {
	const view = new OpeningVisibility(camera, planes, [0, 0, 3], [1, 0, 0]);
	assert.equal(view.casts(10, 0, 3, 1, 1, 1), true);
	assert.equal(view.intersectsShadow(10, 0, 3, 1, 1, 1), true);
	assert.equal(view.casts(-10, 0, 3, 1, 1, 1), false);
	assert.equal(view.casts(10, 5, 3, 1, 1, 1), false);
	assert.equal(view.intersectsShadow(-10, 0, 3, 1, 1, 1), false);
});
