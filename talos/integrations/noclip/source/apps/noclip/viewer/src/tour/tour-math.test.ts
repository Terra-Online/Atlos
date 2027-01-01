import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	TOUR_CUBEMAP_FACES,
	buildTourMesh,
	cameraBasis,
	clampParallaxOffset,
	projectWorldPoint,
	tourPackageBase,
	writeTourViewProjection,
} from './tour-math.ts';

describe('tour-math', () => {
	it('matches Unity camera basis across all six cubemap faces', () => {
		for (const face of TOUR_CUBEMAP_FACES) {
			const basis = cameraBasis(face.yaw, face.pitch);
			for (let i = 0; i < 3; i++) {
				assert.ok(Math.abs(basis.forward[i] - face.forward[i]) < 1e-6, `${face.id} forward[${i}]`);
				assert.ok(Math.abs(basis.right[i] - face.right[i]) < 1e-6, `${face.id} right[${i}]`);
				assert.ok(Math.abs(basis.up[i] - face.up[i]) < 1e-6, `${face.id} up[${i}]`);
			}
		}
	});

	it('clamps 6-DoF parallax offsets to the probe radius', () => {
		assert.deepEqual(clampParallaxOffset([3, 4, 0], 10), [3, 4, 0]);
		const clamped = clampParallaxOffset([30, 40, 0], 5);
		assert.ok(Math.abs(clamped[0] - 3) < 1e-6);
		assert.ok(Math.abs(clamped[1] - 4) < 1e-6);
		assert.deepEqual(clampParallaxOffset([1, 2, 3], 0), [0, 0, 0]);
	});

	it('builds unit ray directions and in-bounds atlas UVs for the 6-face mesh', () => {
		const mesh = buildTourMesh(8, 1024);
		assert.equal(mesh.vertices.length, 6 * 9 * 9 * 5);
		assert.equal(mesh.indices.length, 6 * 8 * 8 * 6);
		for (let i = 0; i < mesh.vertices.length; i += 5) {
			const len = Math.hypot(mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]);
			assert.ok(Math.abs(len - 1) < 1e-5);
			assert.ok(mesh.vertices[i + 3] > 0 && mesh.vertices[i + 3] < 1);
			assert.ok(mesh.vertices[i + 4] > 0 && mesh.vertices[i + 4] < 1);
		}
	});

	it('projects forward points into NDC and rejects points behind the camera', () => {
		const proj = projectWorldPoint([0, 0, 10], {
			position: [0, 0, 0],
			yaw: 0,
			pitch: 0,
			fovY: Math.PI / 2,
			aspect: 1,
		});
		assert.ok(proj !== null);
		assert.ok(Math.abs(proj[0] - 0.5) < 1e-6);
		assert.ok(Math.abs(proj[1] - 0.5) < 1e-6);
		assert.equal(
			projectWorldPoint([0, 0, -10], {
				position: [0, 0, 0],
				yaw: 0,
				pitch: 0,
				fovY: Math.PI / 2,
				aspect: 1,
			}),
			null,
		);
		const mat = new Float32Array(16);
		writeTourViewProjection(
			{ offset: [0, 0, 0], yaw: 0, pitch: 0, fovY: Math.PI / 2, aspect: 1, near: 0.1, far: 1000 },
			mat,
		);
		assert.ok(Math.abs(mat[0] - 1) < 1e-6);
		assert.ok(Math.abs(mat[5] - 1) < 1e-6);
	});

	it('resolves dev package names and explicit URLs to trailing-slash base paths', () => {
		assert.equal(tourPackageBase('map02-map02_lv005'), '/packages/map02-map02_lv005/');
		assert.equal(tourPackageBase('https://cdn.example/map02'), 'https://cdn.example/map02/');
		assert.equal(tourPackageBase('/custom/pkg/'), '/custom/pkg/');
	});
});
