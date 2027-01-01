/**
 * pure math and geometry helpers for the pre-baked 360° + 6-DoF depth-reprojected tour viewer. uses Unity's
 * left-handed world frame (`yaw = 0` faces `+Z`, positive yaw turns towards `+X`, positive pitch looks up)
 * to match {@link Camera}.
 *
 * @module
 */

import type { Vec3 } from '@endfield/noclip-format/values';

/** definition of one face inside a 3×2 cubemap atlas (`+X, -X, +Y` top row; `-Y, +Z, -Z` bottom row) */
export interface TourCubemapFace {
	id: '+X' | '-X' | '+Y' | '-Y' | '+Z' | '-Z';
	/** atlas column in `[0, 2]` */
	col: number;
	/** atlas row in `[0, 1]` (0 is the top row) */
	row: number;
	/** camera yaw used when baking this face, radians */
	yaw: number;
	/** camera pitch used when baking this face, radians */
	pitch: number;
	forward: Vec3;
	right: Vec3;
	up: Vec3;
}

/** the six cubemap faces in 3×2 atlas order, matching Unity's left-handed camera basis */
export const TOUR_CUBEMAP_FACES: readonly TourCubemapFace[] = [
	{
		id: '+X',
		col: 0,
		row: 0,
		yaw: Math.PI / 2,
		pitch: 0,
		forward: [1, 0, 0],
		right: [0, 0, -1],
		up: [0, 1, 0],
	},
	{
		id: '-X',
		col: 1,
		row: 0,
		yaw: -Math.PI / 2,
		pitch: 0,
		forward: [-1, 0, 0],
		right: [0, 0, 1],
		up: [0, 1, 0],
	},
	{
		id: '+Y',
		col: 2,
		row: 0,
		yaw: 0,
		pitch: Math.PI / 2,
		forward: [0, 1, 0],
		right: [1, 0, 0],
		up: [0, 0, -1],
	},
	{
		id: '-Y',
		col: 0,
		row: 1,
		yaw: 0,
		pitch: -Math.PI / 2,
		forward: [0, -1, 0],
		right: [1, 0, 0],
		up: [0, 0, 1],
	},
	{
		id: '+Z',
		col: 1,
		row: 1,
		yaw: 0,
		pitch: 0,
		forward: [0, 0, 1],
		right: [1, 0, 0],
		up: [0, 1, 0],
	},
	{
		id: '-Z',
		col: 2,
		row: 1,
		yaw: Math.PI,
		pitch: 0,
		forward: [0, 0, -1],
		right: [-1, 0, 0],
		up: [0, 1, 0],
	},
];

/** camera pose handed between the lightweight tour and the full 3D viewer */
export interface TourCameraPose {
	position: Vec3;
	yaw: number;
	pitch: number;
}

/**
 * resolves a `?package=` parameter to its trailing-slash package root URL without importing the full 3D
 * package stack.
 *
 * @param param `?package=` query value
 * @returns package root URL ending with `/`
 */
export const tourPackageBase = (param: string): string => {
	const raw = /^(https?:)?\/|^\.\.?\//.test(param) ? param : `/packages/${encodeURIComponent(param)}/`;
	return raw.endsWith('/') ? raw : `${raw}/`;
};

/**
 * clamps a local 6-DoF parallax offset vector to a sphere of `radius` metres around the probe origin.
 *
 * @param offset desired local offset `[dx, dy, dz]`, metres
 * @param radius maximum distance from the probe origin, metres
 * @returns clamped offset vector
 */
export const clampParallaxOffset = (offset: Vec3, radius: number): Vec3 => {
	if (radius <= 0) {
		return [0, 0, 0];
	}
	const length = Math.hypot(offset[0], offset[1], offset[2]);
	if (length <= radius || length === 0) {
		return [offset[0], offset[1], offset[2]];
	}
	const scale = radius / length;
	return [offset[0] * scale, offset[1] * scale, offset[2] * scale];
};

/**
 * computes the camera's orthonormal basis in Unity's left-handed frame.
 *
 * @param yaw radians (`0` faces `+Z`, positive turns towards `+X`)
 * @param pitch radians (positive looks up)
 * @returns unit `forward`, `right`, and `up` vectors
 */
export const cameraBasis = (yaw: number, pitch: number): { forward: Vec3; right: Vec3; up: Vec3 } => {
	const sy = Math.sin(yaw);
	const cy = Math.cos(yaw);
	const sp = Math.sin(pitch);
	const cp = Math.cos(pitch);
	return {
		forward: [sy * cp, sp, cy * cp],
		right: [cy, 0, -sy],
		up: [-sy * sp, cp, -cy * sp],
	};
};

/**
 * writes a column-major WebGL clip-space (`z` in `[-1, 1]`) view-projection matrix relative to the probe
 * origin, given the local 6-DoF camera `offset`.
 *
 * @param params camera orientation, local offset, projection lens, and clip planes
 * @param out 16 floats, column-major; overwritten
 */
export const writeTourViewProjection = (
	params: {
		offset: Vec3;
		yaw: number;
		pitch: number;
		fovY: number;
		aspect: number;
		near: number;
		far: number;
	},
	out: Float32Array,
): void => {
	const { forward: fw, right: r, up: u } = cameraBasis(params.yaw, params.pitch);
	const f = 1 / Math.tan(params.fovY / 2);
	const sx = f / params.aspect;
	const { near, far, offset } = params;
	const a = (far + near) / (far - near);
	const b = (-2 * far * near) / (far - near);
	const rx = r[0] * offset[0] + r[1] * offset[1] + r[2] * offset[2];
	const uy = u[0] * offset[0] + u[1] * offset[1] + u[2] * offset[2];
	const fz = fw[0] * offset[0] + fw[1] * offset[1] + fw[2] * offset[2];

	for (let j = 0; j < 3; j++) {
		out[j * 4] = sx * r[j];
		out[j * 4 + 1] = f * u[j];
		out[j * 4 + 2] = a * fw[j];
		out[j * 4 + 3] = fw[j];
	}
	out[12] = -sx * rx;
	out[13] = -f * uy;
	out[14] = -a * fz + b;
	out[15] = -fz;
};

/**
 * projects a world-space point onto normalized screen coordinates `[0, 1] × [0, 1]` (origin top-left) for
 * drawing 3D waypoint markers.
 *
 * @param target world-space point
 * @param camera current camera pose, lens, and viewport aspect ratio
 * @returns `[u, v, distance]` when in front of the camera, or `null` when behind it
 */
export const projectWorldPoint = (
	target: Vec3,
	camera: { position: Vec3; yaw: number; pitch: number; fovY: number; aspect: number },
): [u: number, v: number, distance: number] | null => {
	const dx = target[0] - camera.position[0];
	const dy = target[1] - camera.position[1];
	const dz = target[2] - camera.position[2];
	const { forward, right, up } = cameraBasis(camera.yaw, camera.pitch);
	const w = dx * forward[0] + dy * forward[1] + dz * forward[2];
	if (w <= 0.1) {
		return null;
	}
	const f = 1 / Math.tan(camera.fovY / 2);
	const x = ((f / camera.aspect) * (dx * right[0] + dy * right[1] + dz * right[2])) / w;
	const y = (f * (dx * up[0] + dy * up[1] + dz * up[2])) / w;
	return [x * 0.5 + 0.5, 0.5 - y * 0.5, Math.hypot(dx, dy, dz)];
};

/** subdivided 6-face cubemap mesh ready for WebGL2 vertex buffer upload */
export interface TourMeshData {
	/** interleaved `[dirX, dirY, dirZ, u, v]` floats per vertex (unit ray direction + atlas UV) */
	vertices: Float32Array;
	/** triangle indices (CCW when viewed from inside the cube) */
	indices: Uint16Array;
}

/**
 * builds a subdivided 6-face cube mesh whose vertices carry unit ray directions from the probe origin and
 * half-texel-inset UVs into a 3×2 cubemap atlas so adjacent atlas faces never bleed across seams.
 *
 * @param grid subdivisions per face edge (e.g. `48` yields 48×48 quads per face)
 * @param faceSize edge length of one face in pixels (used for half-texel inset)
 * @returns interleaved vertex buffer and index buffer
 */
export const buildTourMesh = (grid: number, faceSize: number): TourMeshData => {
	const side = grid + 1;
	const vertsPerFace = side * side;
	const vertices = new Float32Array(6 * vertsPerFace * 5);
	const indices = new Uint16Array(6 * grid * grid * 6);
	const inset = 0.5 / faceSize;

	let vOff = 0;
	let iOff = 0;
	for (const [faceIndex, face] of TOUR_CUBEMAP_FACES.entries()) {
		const baseVertex = faceIndex * vertsPerFace;
		for (let iy = 0; iy < side; iy++) {
			const ty = iy / grid; // 0 = top, 1 = bottom
			const ny = 1 - 2 * ty; // +1 = top, -1 = bottom
			const v = (face.row + inset + ty * (1 - 2 * inset)) / 2;
			for (let ix = 0; ix < side; ix++) {
				const tx = ix / grid; // 0 = left, 1 = right
				const nx = 2 * tx - 1; // -1 = left, +1 = right
				const u = (face.col + inset + tx * (1 - 2 * inset)) / 3;
				const rx = face.forward[0] + nx * face.right[0] + ny * face.up[0];
				const ry = face.forward[1] + nx * face.right[1] + ny * face.up[1];
				const rz = face.forward[2] + nx * face.right[2] + ny * face.up[2];
				const invLen = 1 / Math.hypot(rx, ry, rz);
				vertices[vOff++] = rx * invLen;
				vertices[vOff++] = ry * invLen;
				vertices[vOff++] = rz * invLen;
				vertices[vOff++] = u;
				vertices[vOff++] = v;
			}
		}
		for (let iy = 0; iy < grid; iy++) {
			for (let ix = 0; ix < grid; ix++) {
				const a = baseVertex + iy * side + ix;
				const b = a + 1;
				const c = a + side;
				const d = c + 1;
				indices[iOff++] = a;
				indices[iOff++] = b;
				indices[iOff++] = d;
				indices[iOff++] = a;
				indices[iOff++] = d;
				indices[iOff++] = c;
			}
		}
	}
	return { vertices, indices };
};
