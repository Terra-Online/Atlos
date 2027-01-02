import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { Vec3 } from '@atlos/world-format/values';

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

it('splits entering bands at physical seams only within the three available dispatches', () => {
	const inputs = { shifted: true, cells: [], cellSide: 64, coarse: [] };
	for (const [axis, side] of SIZE.entries()) {
		const previous: Vec3 = [0, 0, 0];
		const next: Vec3 = [0, 0, 0];
		previous[axis] = -side / 2 - 3;
		next[axis] = -side / 2 + 2;
		for (const slices of [irradianceSlices(previous, next, inputs), irradianceSlices(next, previous, inputs)]) {
			assert.equal(slices.length, 2);
			for (let i = 0; i < side; i++) {
				const changed = world(i, side, previous[axis]) !== world(i, side, next[axis]);
				assert.equal(slices.some(({ origin, size }) => i >= origin[axis] && i < origin[axis] + size[axis]), changed);
			}
		}
	}
	const full = [{ origin: [0, 0, 0], size: [...SIZE] }];
	assert.equal(irradianceSlices([-67, 0, 0], [-62, 1, 0], inputs).length, 3);
	assert.deepEqual(irradianceSlices([-67, -35, 0], [-62, -30, 0], inputs), full);
	assert.deepEqual(irradianceSlices([-67, 0, 0], [61, 0, 0], inputs), full);
});

it('propagates coarse writes across the clamped B seam and skips unreachable rows', () => {
	const center: Vec3 = [0, -33, 0];
	const rows = (y: number) => irradianceSlices(center, center, {
		cells: [],
		cellSide: 32,
		coarse: [{ origin: [0, y, 0], size: [128, 1, 128] }],
	});
	// At i = -2, fract((i/4 + 0.5)/64) = 0. B clamps to the first centre,
	// whose normalised coordinate can round just inside its second row.
	assert.ok(rows(1).some(({ origin, size }) => origin[1] <= 62 && origin[1] + size[1] > 62));
	assert.deepEqual(rows(20), []);
});

it('clips opposite cells sharing one physical block, including an unused window edge', () => {
	const center: Vec3 = [-1, 0, 0];
	const cells: Vec3[] = [[-80, 0, 0], [48, 0, 0], [0, 32, 0]];
	const slices = irradianceSlices(center, center, { cells, cellSide: 16, coarse: [] });
	assert.deepEqual(slices, [
		{ origin: [63, 0, 0], size: [1, 16, 16] },
		{ origin: [48, 0, 0], size: [15, 16, 16] },
	]);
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
