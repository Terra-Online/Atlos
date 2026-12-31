import { FOCUS_BYTES, FOCUS_MEMBERS } from '@endfield/noclip-format/oem';

import { Slot } from '../../../viewer/src/looks/look.ts';
import { materialLooks } from '../../../viewer/src/looks/material-looks.ts';
import type { ViewerPackage } from '../../../viewer/src/package/viewer-package.ts';
import { Camera } from '../../../viewer/src/scene/camera.ts';
import type { CameraPose } from '../../../viewer/src/scene/noclip-controls.ts';
import type { PointDraw, Triangle } from '../../../viewer/src/scene/point-view.ts';

const WIDTH = 41;
const HEIGHT = 25;

/**
 * Estimate the first frame from the opaque triangles already examined during framing. This is only a download
 * order hint. Near-plane intersections and cutout holes need not be exact since normal traversal still
 * selects all LODs.
 */
const firstViewDraws = (pose: CameraPose, triangles: readonly Triangle[]): PointDraw[] => {
	const camera = new Camera();
	camera.position = pose.position;
	camera.yaw = pose.yaw;
	camera.pitch = pose.pitch;
	const m = new Float32Array(16);
	camera.writeViewProjection(WIDTH / HEIGHT, m);
	const depths = new Float64Array(WIDTH * HEIGHT);
	const owners: (PointDraw | undefined)[] = Array.from({ length: depths.length });
	const projected = new Float64Array(9);
	for (const triangle of triangles) {
		if (!triangle.source) {
			continue;
		}
		let behind = false;
		for (let i = 0; i < 3; i++) {
			const v = triangle[i];
			const x = v[0] - pose.position[0];
			const y = v[1] - pose.position[1];
			const z = v[2] - pose.position[2];
			const w = x * m[3] + y * m[7] + z * m[11];
			if (w < camera.near) {
				behind = true;
				break;
			}
			projected[i] = (WIDTH * (1 + (x * m[0] + y * m[4] + z * m[8]) / w) - 1) / 2;
			projected[i + 3] = (HEIGHT * (1 + (x * m[1] + y * m[5] + z * m[9]) / w) - 1) / 2;
			projected[i + 6] = 1 / w;
		}
		if (behind) {
			continue;
		}
		const ax = projected[0],
			bx = projected[1],
			cx = projected[2];
		const ay = projected[3],
			by = projected[4],
			cy = projected[5];
		const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx)));
		const right = Math.min(WIDTH - 1, Math.floor(Math.max(ax, bx, cx)));
		if (left > right) {
			continue;
		}
		const bottom = Math.max(0, Math.ceil(Math.min(ay, by, cy)));
		const top = Math.min(HEIGHT - 1, Math.floor(Math.max(ay, by, cy)));
		const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
		if (bottom > top || Math.abs(area) < 1e-10) {
			continue;
		}
		for (let y = bottom; y <= top; y++) {
			for (let x = left; x <= right; x++) {
				const u = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area;
				const v = ((y - ay) * (bx - ax) - (x - ax) * (by - ay)) / area;
				if (u < 0 || v < 0 || u + v > 1) {
					continue;
				}
				const depth = (1 - u - v) * projected[6] + u * projected[7] + v * projected[8];
				const index = y * WIDTH + x;
				if (depth > depths[index]) {
					depths[index] = depth;
					owners[index] = triangle.source;
				}
			}
		}
	}
	const scores = new Map<PointDraw, number>();
	for (let i = 0; i < owners.length; i++) {
		const draw = owners[i];
		if (!draw) {
			continue;
		}
		const dx = (i % WIDTH) - (WIDTH - 1) / 2;
		const dy = Math.floor(i / WIDTH) - (HEIGHT - 1) / 2;
		// Give small props around the marker a chance against large floors.
		scores.set(draw, (scores.get(draw) ?? 0) + 1 + 100 / (1 + dx * dx + dy * dy));
	}
	return [...scores.keys()].toSorted((a, b) => scores.get(b)! - scores.get(a)!);
};

/** Reuse existing members and cache keys. No per-point copies of any assets. */
export const firstViewBlobs = (pkg: ViewerPackage) => {
	const looks = materialLooks(pkg.materials);
	return (pose: CameraPose, triangles: readonly Triangle[], targets: readonly PointDraw[]): number[] => {
		const blobs = new Set<number>();
		let remaining = FOCUS_BYTES;
		let colour = 96 * 1024;
		const include = (id: number) => {
			if (blobs.has(id) || blobs.size >= FOCUS_MEMBERS || pkg.blobs[id].length > remaining) {
				return;
			}
			remaining -= pkg.blobs[id].length;
			blobs.add(id);
		};
		for (const draw of [...targets, ...firstViewDraws(pose, triangles)]) {
			include(draw.instances);
			include(draw.geometry);
			const id = looks[draw.material].textures[Slot.Base];
			const texture = id == null ? null : pkg.textures.entry(id);
			if (texture?.status !== 'ready' || texture.kind !== '2d') {
				continue;
			}
			const tail = texture.pieces[0]?.blob;
			if (tail === undefined || blobs.has(tail) || pkg.blobs[tail].length > colour) {
				continue;
			}
			include(tail);
			colour -= pkg.blobs[tail].length;
		}
		// Keep the highest-ranked target group first, then make each small
		// priority window physically local in the archive. This preserves the
		// baked screen score while giving the range layer a better chance to
		// serve the first frame in one bounded request.
		const ordered = [...blobs];
		for (let i = 0; i < ordered.length; i += 4) {
			const block = ordered.slice(i, i + 4).toSorted(
				(a, b) =>
					pkg.blobs[a].archive - pkg.blobs[b].archive ||
					pkg.blobs[a].offset - pkg.blobs[b].offset ||
					a - b,
			);
			ordered.splice(i, block.length, ...block);
		}
		return ordered;
	};
};
