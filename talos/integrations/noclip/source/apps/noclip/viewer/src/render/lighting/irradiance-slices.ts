import type { Vec3 } from '@endfield/noclip-format/values';

import { IRRADIANCE_SLAB } from './irradiance-clipmap.ts';

/** physical resolution of each toroidal clipmap */
export const SIZE = [128, 64, 128] as const;

interface Slice {
	origin: Vec3;
	size: Vec3;
}

const FULL: readonly Slice[] = [{ origin: [0, 0, 0], size: [...SIZE] }];

/**
 * A retained world probe stays at the same physical texel as the volume scrolls. Only the
 * entering bands change. Dispatch each axis separately, so intersections get the same value
 * twice without concurrent stores in one dispatch.
 *
 * @param previous centre in the last encoded frame, or null if any input changed
 * @param center next centre, in integral probe coordinates
 * @returns up to three physical slices, or the whole volume for a rebuild
 */
export const irradianceSlices = (previous: Vec3 | null, center: Vec3): readonly Slice[] => {
	if (!previous) {
		return FULL;
	}
	const slices: Slice[] = [];
	let fraction = 0;
	for (let axis = 0; axis < 3; axis++) {
		const count = Math.abs(center[axis] - previous[axis]);
		if (!count) {
			continue;
		}
		const side = SIZE[axis];
		const low = Math.min(center[axis], previous[axis]) - side / 2;
		const start = low & (side - 1);
		fraction += Math.ceil(count / 4) * 4 / side;
		// A wrap also crosses a cell boundary in the current layout. Never issue an
		// out-of-bounds copy even if this changes, or many moves accumulated between draws.
		if (start + count > side || fraction >= 1) {
			return FULL;
		}
		const origin: Vec3 = [0, 0, 0];
		const size: Vec3 = [...SIZE];
		origin[axis] = start;
		size[axis] = count;
		slices.push({ origin, size });
	}
	return slices;
};

interface Copy {
	part: 'a' | 'b';
	source: Vec3;
	target: Vec3;
	size: Vec3;
}

/**
 * @param index level in the stacked textures
 * @param slice written portion of the scratch level
 * @returns physical copies, including A's wrapped borders and all three B channels
 */
export const irradianceCopies = (index: number, slice: Slice): Copy[] => {
	const base = index * IRRADIANCE_SLAB;
	const [x, y, z] = slice.origin;
	const [width, height, depth] = slice.size;
	const copies: Copy[] = [
		{ part: 'a', source: slice.origin, target: [x, y, base + 1 + z], size: slice.size },
	];
	if (z + depth === SIZE[2]) {
		copies.push({
			part: 'a', source: [x, y, SIZE[2] - 1], target: [x, y, base], size: [width, height, 1],
		});
	}
	if (z === 0) {
		copies.push({
			part: 'a', source: [x, y, 0], target: [x, y, base + IRRADIANCE_SLAB - 1], size: [width, height, 1],
		});
	}
	// B clamps instead of wrapping. A full-height strip covers all three stacked
	// channels in one copy. A shorter strip leaves gaps between channels.
	const rows = height === SIZE[1] ? SIZE[1] * 3 : SIZE[1];
	for (let row = y; row < SIZE[1] * 3; row += rows) {
		copies.push({
			part: 'b',
			source: [x, row, z],
			target: [x, row, base + 1 + z],
			size: [width, height === SIZE[1] ? rows : height, depth],
		});
	}
	return copies;
};
