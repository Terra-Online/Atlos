import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Camera } from '../../scene/camera.ts';

import { CAMERA_HISTORY_FLOATS, CameraHistory } from './camera-history.ts';

describe('CameraHistory', () => {
	it('requires valid history and unchanged pose, lens and aspect for same-pixel reads', () => {
		const history = new CameraHistory();
		const camera = new Camera();
		const out = new Float32Array(CAMERA_HISTORY_FLOATS);
		const check = (same: boolean, aspect = 16 / 9) => {
			history.write(out, camera, aspect);
			assert.equal(history.stationary, same);
			history.advance();
		};
		check(false);
		check(true);
		camera.position[0] += 0.0001;
		check(false);
		camera.yaw += 0.01;
		check(false);
		camera.fovY *= 0.8;
		check(false);
		check(false, 1);
		check(true, 1);
		history.reset();
		check(false, 1);
	});

	it('reports invalid before the first advance and exposes the previous camera without mutating state', () => {
		const history = new CameraHistory();
		const out = new Float32Array(CAMERA_HISTORY_FLOATS);
		assert.equal(history.valid, false);
		history.readPrevious(out, [1, 2, 3]);
		assert.equal(out[19], 1);

		const camera = new Camera();
		camera.position = [10, 20, 30];
		history.write(out, camera, 16 / 9);
		assert.equal(out[19], 1);
		history.advance();
		assert.equal(history.valid, true);
		assert.equal(history.index, 1);

		const read = new Float32Array(CAMERA_HISTORY_FLOATS);
		history.readPrevious(read, [12, 25, 29]);
		assert.deepEqual([...read.subarray(16, 20)], [2, 5, -1, 0]);
		// reading does not advance or swap the history index
		assert.equal(history.index, 1);
		assert.equal(history.valid, true);
	});
});
