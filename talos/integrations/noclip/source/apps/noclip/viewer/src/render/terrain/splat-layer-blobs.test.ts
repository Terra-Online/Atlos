import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { TerrainLayerInfo } from '@endfield/noclip-format/terrain';

import { splatLayerBlobs } from './splat-layer-blobs.ts';

const layer = (texture: number): TerrainLayerInfo => ({
	texture,
	tiling: 1,
	offset: [0, 0],
	meanColor: [0, 0, 0],
	normalScale: 1,
	diffuseScale: [1, 1, 1],
	blendBorder: 0.1,
	height: [1, 0],
	occlusion: [1, 0],
	roughness: [1, 0],
});

it('follows every cell channel through the layer palette without pulling unrelated array slices', () => {
	const palette = {
		layers: [layer(2), layer(0), layer(1), layer(2)],
		textureSize: 512,
		textureLevels: 10,
		diffuse: [10, 11, 12],
		normal: [20, 21, 20],
	};
	assert.deepEqual(
		splatLayerBlobs(palette, Uint8Array.of(0, 3, 0, 3, 3, 3, 0, 1).buffer),
		new Set([12, 20, 10]),
	);
	assert.deepEqual(splatLayerBlobs(palette, Uint8Array.of(2, 2, 2, 2).buffer), new Set([11, 21]));
});
