import type { Vec3 } from '@endfield/noclip-format/values';

import { sweepPlanes, type Camera, type Plane } from '../../../viewer/src/scene/camera.ts';

// A small set of view rays ranks the optional reads left after the triangle-
// tested focus list. A hollow building can cover a ray with its bounds alone,
// so none of these estimates may be used to reject a live draw.
const WIDTH = 15;
const HEIGHT = 9;
const RAYS = WIDTH * HEIGHT;
export const OPENING_ASPECT = 1.45;
export const OPENING_REACH = 32;

const reciprocal = (n: number): number => n === 0 ? 1e12 : 1 / n;

export class OpeningVisibility {
	readonly #rays = new Float64Array(RAYS * 3);
	readonly #depth = new Float64Array(RAYS).fill(Infinity);
	readonly #owner = new Int32Array(RAYS).fill(-1);
	readonly #sun: number[] | null;
	readonly #target: Vec3;
	readonly #shadow: Plane[];

	constructor(camera: Camera, planes: Plane[], target: Vec3, sun: Vec3 | null) {
		this.#shadow = sun ? sweepPlanes(planes, [-sun[0], -sun[1], -sun[2]], OPENING_REACH) : [];
		this.#sun = sun?.map(reciprocal) ?? null;
		this.#target = [target[0] - camera.position[0], target[1] - camera.position[1], target[2] - camera.position[2]];
		const { forward, up, right } = camera.viewBasis(OPENING_ASPECT);
		for (let i = 0; i < RAYS; i++) {
			const u = (2 * (i % WIDTH) + 1) / WIDTH - 1;
			const v = (2 * Math.floor(i / WIDTH) + 1) / HEIGHT - 1;
			for (let j = 0; j < 3; j++) {
				this.#rays[3 * i + j] = reciprocal(forward[j] + u * right[j] + v * up[j]);
			}
		}
	}

	/** Prefer the first opaque bounds seen along each direction. Ignore hulls containing the eye. */
	cover(id: number, x: number, y: number, z: number, a: number, b: number, c: number): void {
		const rays = this.#rays;
		for (let i = 0; i < RAYS; i++) {
			const u = rays[3 * i];
			const v = rays[3 * i + 1];
			const w = rays[3 * i + 2];
			const dx = a * Math.abs(u);
			const dy = b * Math.abs(v);
			const dz = c * Math.abs(w);
			const entry = Math.max(x * u - dx, y * v - dy, z * w - dz);
			if (entry < 0.01 || entry >= this.#depth[i] || entry > Math.min(x * u + dx, y * v + dy, z * w + dz)) {
				continue;
			}
			this.#depth[i] = entry;
			this.#owner[i] = id;
		}
	}

	promote(scores: Map<number, number>): void {
		// A single vote per geometry, even for a wall spanning most of the screen.
		for (const id of new Set(this.#owner)) {
			const score = scores.get(id);
			if (score !== undefined) {
				scores.set(id, score * 2);
			}
		}
	}

	intersectsShadow(x: number, y: number, z: number, ex: number, ey: number, ez: number): boolean {
		return this.#shadow.every(([a, b, c, d]) =>
			a * x + b * y + c * z + d >= -(Math.abs(a) * ex + Math.abs(b) * ey + Math.abs(c) * ez));
	}

	/** A caster outside the image can still shade the marker. */
	casts(x: number, y: number, z: number, a: number, b: number, c: number): boolean {
		if (!this.#sun) {
			return false;
		}
		const [u, v, w] = this.#sun;
		const tx = (x - this.#target[0]) * u;
		const ty = (y - this.#target[1]) * v;
		const tz = (z - this.#target[2]) * w;
		const dx = (a + 1) * Math.abs(u);
		const dy = (b + 1) * Math.abs(v);
		const dz = (c + 1) * Math.abs(w);
		return Math.max(0, tx - dx, ty - dy, tz - dz) <= Math.min(tx + dx, ty + dy, tz + dz);
	}
}
