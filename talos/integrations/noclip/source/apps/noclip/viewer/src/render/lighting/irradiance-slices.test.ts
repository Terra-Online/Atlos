import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { Vec3 } from '@endfield/noclip-format/values';

import { IRRADIANCE_SLAB } from './irradiance-clipmap.ts';
import { irradianceCopies, irradianceSlices, SIZE } from './irradiance-slices.ts';

// Reference the shader's signed world-coordinate mapping, independent of the strip planner.
const world = (texel: number, side: number, center: number) => {
	const low = center - side / 2;
	return low + ((((texel - low) % side) + side) % side);
};

it('updates every changed physical texel in both directions, including negative centres and wraps', () => {
	for (const [axis, side] of SIZE.entries()) {
		for (let start = -side; start <= side; start++) {
			for (const delta of [-7, -1, 0, 1, 5, side]) {
				const previous: Vec3 = [0, 0, 0];
				const next: Vec3 = [0, 0, 0];
				previous[axis] = start;
				next[axis] = start + delta;
				const [slice] = irradianceSlices(previous, next);
				if (!delta) {
					assert.equal(slice, undefined);
					continue;
				}
				const low = slice.origin[axis];
				const high = low + slice.size[axis];
				assert.ok(low >= 0 && high <= side);
				for (let i = 0; i < side; i++) {
					if (world(i, side, start) !== world(i, side, start + delta)) {
						assert.ok(i >= low && i < high);
					}
				}
			}
		}
	}
});

it('copies the changed probes to all three B bands and both wrapped A borders only where needed', () => {
	const [width, height, depth] = SIZE;
	const check = (level: number, previous: Vec3 | null, next: Vec3) => {
		const written = new Uint8Array(width * height * depth);
		let bytes = 0;
		for (const slice of irradianceSlices(previous, next)) {
			for (const { part, source, target, size } of irradianceCopies(level, slice)) {
				const [x, y, z] = source;
				const [w, h, d] = size;
				assert.equal(x, target[0]);
				assert.equal(y, target[1]);
				assert.ok(x + w <= width && y + h <= (part === 'a' ? height : height * 3) && z + d <= depth);
				bytes += w * h * d * (part === 'a' ? 8 : 4);
				for (let k = 0; k < d; k++) {
					const local = target[2] - level * IRRADIANCE_SLAB + k - 1;
					const edge = local === -1 || local === depth;
					assert.ok(!edge || part === 'a');
					assert.equal(local === -1 ? depth - 1 : local === depth ? 0 : local, z + k);
					for (let j = y; j < y + h; j++) {
						const bit = part === 'a' ? (edge ? 16 : 8) : 1 << Math.floor(j / height);
						const row = ((z + k) * height + (j % height)) * width;
						for (let i = x; i < x + w; i++) {
							written[row + i] |= bit;
						}
					}
				}
			}
		}
		const changed = SIZE.map((side, axis) =>
			Array.from({ length: side }, (_, i) =>
				!previous || world(i, side, previous[axis]) !== world(i, side, next[axis]),
			),
		);
		let at = 0;
		for (let z = 0; z < depth; z++) {
			const mask = z === 0 || z === depth - 1 ? 31 : 15;
			for (let y = 0; y < height; y++) {
				for (let x = 0; x < width; x++) {
					const expected = changed[0][x] || changed[1][y] || changed[2][z] ? mask : 0;
					if (written[at++] !== expected) {
						assert.fail(`wrong copied channels at ${x},${y},${z}`);
					}
				}
			}
		}
		return bytes;
	};
	const full = check(2, null, [1, 2, 3]);
	assert.equal(check(0, [0, 0, 0], [5, 0, 0]), (full * 5) / width);
	check(1, [4, 5, -64], [-1, 3, -58]);
	check(2, [-93, -37, 64], [-91, -42, 59]);
});
