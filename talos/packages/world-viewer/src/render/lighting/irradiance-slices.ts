import type { Vec3 } from '@atlos/world-format/values';

import { IRRADIANCE_SLAB } from './irradiance-clipmap.ts';

/** physical resolution of each toroidal clipmap */
export const SIZE = [128, 64, 128] as const;

/** physical box within one toroidal level */
export interface Slice {
	origin: Vec3;
	size: Vec3;
}

const FULL: readonly Slice[] = [{ origin: [0, 0, 0], size: [...SIZE] }];

interface Inputs {
	/** the new window table covers both parts of a wrapped entering band */
	shifted?: boolean;
	/** first world probe of each changed cell in the current window */
	cells: readonly Vec3[];
	cellSide: number;
	coarse: readonly Slice[];
}

// The shader wraps (i/4 + 0.5) before B clamps to edge centres. Include
// both neighbours of that nearest texel: even a clamped centre can round
// towards either neighbour after normalising the slab coordinates. A's
// repeated borders are the same texels modulo the coarse side.
const fallback = (center: Vec3, coarse: Slice): Slice | null => {
	const origin: Vec3 = [...SIZE];
	const size: Vec3 = [0, 0, 0];
	for (let axis = 0; axis < 3; axis++) {
		const side = SIZE[axis];
		const low = center[axis] - side / 2;
		let end = 0;
		for (let i = low; i < low + side; i++) {
			const offset = (((i + 2) >> 2) - coarse.origin[axis] + 1) & (side - 1);
			if (offset < coarse.size[axis] + 2) {
				const texel = i & (side - 1);
				origin[axis] = Math.min(origin[axis], texel);
				end = Math.max(end, texel + 1);
			}
		}
		if (end === 0) {
			return null;
		}
		size[axis] = end - origin[axis];
	}
	return { origin, size };
};

/**
 * A retained world probe stays at the same physical texel as the volume scrolls.
 * Dispatch entering bands and changed inputs separately so intersections get the
 * same value twice without concurrent stores in one dispatch.
 *
 * @param previous centre in the last encoded frame, or null for a full rebuild
 * @param center next centre, in integral probe coordinates
 * @param inputs changes to retained cells and physical writes to the next coarser level
 * @returns up to three physical slices, or the whole volume for a rebuild
 */
export const irradianceSlices = (previous: Vec3 | null, center: Vec3, inputs?: Inputs): readonly Slice[] => {
	if (!previous) {
		return FULL;
	}
	const slices: Slice[] = [];
	for (let axis = 0; axis < 3; axis++) {
		const count = Math.abs(center[axis] - previous[axis]);
		if (!count) {
			continue;
		}
		const side = SIZE[axis];
		const low = Math.min(center[axis], previous[axis]) - side / 2;
		const start = low & (side - 1);
		if (count >= side || (start + count > side && !inputs?.shifted)) {
			return FULL;
		}
		const origin: Vec3 = [0, 0, 0];
		const size: Vec3 = [...SIZE];
		origin[axis] = start;
		size[axis] = Math.min(count, side - start);
		slices.push({ origin, size });
		if (start + count > side) {
			const tail: Vec3 = [...SIZE];
			tail[axis] = start + count - side;
			slices.push({ origin: [0, 0, 0], size: tail });
		}
	}
	if (inputs) {
		const { cells, cellSide, coarse } = inputs;
		// Aligned cells divide each physical side. Clip in world space first:
		// opposite boundary cells can share a physical block, or be empty.
		for (const cell of cells) {
			const origin: Vec3 = [0, 0, 0];
			const size: Vec3 = [0, 0, 0];
			for (let axis = 0; axis < 3; axis++) {
				const side = SIZE[axis];
				const low = Math.max(cell[axis], center[axis] - side / 2);
				origin[axis] = low & (side - 1);
				size[axis] = Math.min(cell[axis] + cellSide, center[axis] + side / 2) - low;
			}
			if (size.every((n) => n > 0)) {
				slices.push({ origin, size });
			}
		}
		for (const parent of coarse) {
			const affected = fallback(center, parent);
			if (affected) {
				slices.push(affected);
			}
		}
	}
	// Each dispatch needs its own uniform until submission. Avoid dispatching
	// overlapping boxes when the padded work would exceed a full rebuild.
	let probes = 0;
	for (const { size: [x, y, z] } of slices) {
		probes += Math.ceil(x / 4) * Math.ceil(y / 4) * Math.ceil(z / 4) * 64;
	}
	return slices.length > 3 || probes >= SIZE[0] * SIZE[1] * SIZE[2] ? FULL : slices;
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
