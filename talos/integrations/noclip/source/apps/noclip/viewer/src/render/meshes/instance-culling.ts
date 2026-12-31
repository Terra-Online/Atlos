import type { Vec3 } from '@endfield/noclip-format/values';

import { SHADOW_LAYERS, type ShadowLayerVolumes } from '../../scene/shadow-volumes.ts';

/**
 * @param runs (chain, first, count) triples in row order
 * @param row a row
 * @returns the word offset of the run containing `row`, or of the first run after it
 */
export const firstRunAt = (runs: Uint32Array, row: number): number => {
	let lo = 0;
	let hi = runs.length / 3;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (runs[mid * 3 + 1] + runs[mid * 3 + 2] <= row) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo * 3;
};

/**
 * @param planes camera-relative planes, (normal, distance) each
 * @param floats how many of `planes`' floats to test, 4 per plane
 * @param x the sphere's camera-relative centre
 * @param y
 * @param z
 * @param radius the sphere's radius
 * @returns whether the sphere is at least partly inside the planes
 */
export const sphereInPlanes = (
	planes: Float64Array,
	floats: number,
	x: number,
	y: number,
	z: number,
	radius: number,
): boolean => {
	for (let p = 0; p < floats; p += 4) {
		if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < -radius) {
			return false;
		}
	}
	return true;
};

/**
 * @param planes camera-relative planes, (normal, distance) each
 * @param floats how many of `planes`' floats to test, 4 per plane
 * @param x the sphere's camera-relative centre
 * @param y
 * @param z
 * @param radius the sphere's radius
 * @param group if given, record the planes intersecting the group for testing its children
 * @returns -1 outside, 0 crossing the boundary, 1 wholly inside
 */
export const classifySphere = (
	planes: Float64Array,
	floats: number,
	x: number,
	y: number,
	z: number,
	radius: number,
	group?: { crossing: number },
): -1 | 0 | 1 => {
	let crossing = 0;
	for (let p = 0; p < floats; p += 4) {
		const distance = planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3];
		if (distance < -radius) return -1;
		if (distance < radius) crossing |= 1 << (p >> 2);
	}
	if (group) group.crossing = crossing;
	return crossing ? 0 : 1;
};

/**
 * @param spheres (x, y, z, radius) each
 * @param x the sphere's centre, in the spheres' space
 * @param y
 * @param z
 * @param radius the sphere's radius
 * @returns whether the sphere touches any of `spheres`
 */
export const sphereTouchesSpheres = (
	spheres: Float64Array,
	x: number,
	y: number,
	z: number,
	radius: number,
): boolean => {
	for (let s = 0; s < spheres.length; s += 4) {
		const dx = x - spheres[s];
		const dy = y - spheres[s + 1];
		const dz = z - spheres[s + 2];
		const reach = radius + spheres[s + 3];
		if (dx * dx + dy * dy + dz * dz <= reach * reach) {
			return true;
		}
	}
	return false;
};

/**
 * @param spheres (x, y, z, radius) each
 * @param min the box's corners, in the spheres' space
 * @param max
 * @returns whether the box touches any of `spheres`
 */
export const boxTouchesSpheres = (
	spheres: Float64Array,
	min: readonly number[],
	max: readonly number[],
): boolean => {
	for (let s = 0; s < spheres.length; s += 4) {
		let squared = 0;
		for (let axis = 0; axis < 3; axis++) {
			const c = spheres[s + axis];
			const d = Math.max(min[axis] - c, 0, c - max[axis]);
			squared += d * d;
		}
		if (squared <= spheres[s + 3] ** 2) {
			return true;
		}
	}
	return false;
};

/**
 * each layer draws the instances whose first layer is it or an earlier one: that holds every caster it needs,
 * plus a few near the camera that only the nearer layers need.
 *
 * @param volumes the shadow layers' volumes
 * @param x the sphere's camera-relative centre
 * @param y
 * @param z
 * @param radius the sphere's radius
 * @param first first layer reached by the enclosing row group
 * @returns the first shadow layer the sphere can cast into, or {@link SHADOW_LAYERS} for none
 */
export const firstShadowLayer = (
	volumes: ShadowLayerVolumes,
	x: number,
	y: number,
	z: number,
	radius: number,
	first = 0,
): number => {
	const axes = volumes.axes;
	const layers = volumes.layers;
	const u = x * axes[0] + y * axes[1] + z * axes[2];
	const v = x * axes[3] + y * axes[4] + z * axes[5];
	const w = x * axes[6] + y * axes[7] + z * axes[8];
	for (let layer = first; layer < SHADOW_LAYERS; layer++) {
		const at = layer * 4;
		const reach = layers[at + 3] + radius;
		const dw = w - layers[at + 2];
		if (
			Math.abs(u - layers[at]) <= reach &&
			Math.abs(v - layers[at + 1]) <= reach &&
			dw <= reach &&
			dw >= -reach - volumes.reach
		) {
			return layer;
		}
	}
	return SHADOW_LAYERS;
};

/**
 * @param volumes the shadow layers' volumes
 * @param min box minimum, world
 * @param max box maximum, world
 * @param eye camera position, world
 * @returns whether the box intersects any shadow layer's caster volume
 */
export const boxTouchesShadowLayers = (
	volumes: ShadowLayerVolumes,
	min: readonly number[],
	max: readonly number[],
	eye: Vec3,
): boolean => {
	const cx = (min[0] + max[0]) * 0.5 - eye[0];
	const cy = (min[1] + max[1]) * 0.5 - eye[1];
	const cz = (min[2] + max[2]) * 0.5 - eye[2];
	const hx = (max[0] - min[0]) * 0.5;
	const hy = (max[1] - min[1]) * 0.5;
	const hz = (max[2] - min[2]) * 0.5;
	const axes = volumes.axes;
	const u = cx * axes[0] + cy * axes[1] + cz * axes[2];
	const v = cx * axes[3] + cy * axes[4] + cz * axes[5];
	const w = cx * axes[6] + cy * axes[7] + cz * axes[8];
	const eu = hx * Math.abs(axes[0]) + hy * Math.abs(axes[1]) + hz * Math.abs(axes[2]);
	const ev = hx * Math.abs(axes[3]) + hy * Math.abs(axes[4]) + hz * Math.abs(axes[5]);
	const ew = hx * Math.abs(axes[6]) + hy * Math.abs(axes[7]) + hz * Math.abs(axes[8]);
	const layers = volumes.layers;
	// test coarsest first: the far layer encloses the sharp cascades, so most hits return on the first check
	for (let layer = SHADOW_LAYERS - 1; layer >= 0; layer--) {
		const at = layer * 4;
		const radius = layers[at + 3];
		const dw = w - layers[at + 2];
		if (
			Math.abs(u - layers[at]) <= radius + eu &&
			Math.abs(v - layers[at + 1]) <= radius + ev &&
			dw <= radius + ew &&
			dw >= -radius - ew - volumes.reach
		) {
			return true;
		}
	}
	return false;
};
