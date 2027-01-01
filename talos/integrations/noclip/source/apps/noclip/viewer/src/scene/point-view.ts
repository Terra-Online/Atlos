/* oxlint-disable no-await-in-loop -- avoid a burst of requests while examining local instances */
import { DrawRole } from '@endfield/noclip-format/instances';
import { CORE_ARCHIVE_INDEX } from '@endfield/noclip-format/manifest';
import { ContentKind, type ContentRef } from '@endfield/noclip-format/tree';
import type { Vec3 } from '@endfield/noclip-format/values';

import { rideRows, RowKind, ROW_WORDS } from '../content/instance-rows.ts';
import { LookFlags } from '../looks/look.ts';
import { materialLooks } from '../looks/material-looks.ts';
import { SharedBytes, type DecodePool, instanceJob } from '../package/decode-pool.ts';
import type { DecodedGeometry, DecodedInstances } from '../package/decode-protocol.ts';
import { readCachedRange } from '../package/package-source.ts';
import type { ViewerPackage } from '../package/viewer-package.ts';

import type { CameraPose } from './noclip-controls.ts';

// only resolved decodes are shared: cancelling one target must not poison later reads.
type Decoded = DecodedInstances | DecodedGeometry;
const decodedCache = new WeakMap<ViewerPackage, { entries: Map<number, Decoded>; bytes: number }>();
// The first-view priority list depends on package order, including duplicate
// references to one blob. Share that order across targets.
const sceneCache = new WeakMap<ViewerPackage, { opaque: boolean[]; refs: ContentRef[] }>();
const size = (v: DecodedInstances | DecodedGeometry): number =>
	v.kind === 'instances'
		? v.rows.byteLength + v.cull.byteLength + v.runs.byteLength
		: v.positions.byteLength +
			v.indices.byteLength +
			(v.normals?.byteLength ?? 0) +
			(v.tangents?.byteLength ?? 0) +
			(v.colors?.byteLength ?? 0) +
			v.uvs.reduce((n, b) => n + (b?.byteLength ?? 0), 0);
const remember = (pkg: ViewerPackage, blob: number, value: Decoded): void => {
	let cache = decodedCache.get(pkg);
	if (!cache) {
		cache = { entries: new Map(), bytes: 0 };
		decodedCache.set(pkg, cache);
	}
	const { entries } = cache;
	const previous = entries.get(blob);
	entries.delete(blob);
	entries.set(blob, value);
	if (previous === value) {
		return;
	}
	cache.bytes += size(value) - (previous ? size(previous) : 0);
	for (const [id, v] of entries) {
		if (cache.bytes <= 64 * 1024 * 1024) {
			break;
		}
		entries.delete(id);
		cache.bytes -= size(v);
	}
};

type Part = { positions: Float64Array; indices: Uint32Array };
type Parts = WeakMap<DecodedGeometry, Part[]>;
const offlineParts: Parts = new WeakMap();

// A draw often uses only one submesh. Compact just its referenced vertices
// in first-use order. Keep the dequantized coordinates in double precision
// until each instance applies its own transform.
const readPart = (parts: Parts, geometry: DecodedGeometry, id: number): Part | undefined => {
	const submesh = geometry.submeshes[id];
	if (!submesh) return;
	let list = parts.get(geometry);
	if (!list) {
		list = [];
		parts.set(geometry, list);
	}
	const cached = list[id];
	if (cached) return cached;

	const float = geometry.positionFormat === 'float32x4';
	const vertices = float ? new Float32Array(geometry.positions) : new Uint16Array(geometry.positions);
	const divisor = float ? 1 : 65535;
	const source = geometry.indexSize === 2 ? new Uint16Array(geometry.indices) : new Uint32Array(geometry.indices);
	const { positionOffset: offset, positionScale: scale } = geometry;
	const indices = new Uint32Array(submesh.indexCount);
	const positions: number[] = [];
	const remap = new Uint32Array(vertices.length / 4);
	for (let i = 0; i < indices.length; i++) {
		const original = source[submesh.firstIndex + i] + submesh.baseVertex;
		if (!remap[original]) {
			for (let axis = 0; axis < 3; axis++) {
				positions.push(offset[axis] + (vertices[original * 4 + axis] / divisor) * scale[axis]);
			}
			// Reserve zero for unseen indices.
			remap[original] = positions.length / 3;
		}
		indices[i] = remap[original] - 1;
	}
	const part = { positions: Float64Array.from(positions), indices };
	list[id] = part;
	return part;
};

/** origin of a visible face or a small object at the point, used only for first-view scheduling */
export interface PointDraw {
	/** blob containing the instance rows */
	instances: number;
	/** mesh blob */
	geometry: number;
	/** index in the material table */
	material: number;
}

export type Triangle = [Vec3, Vec3, Vec3] & {
	group?: number;
	/** Only retained when the offline bake ranks first-view downloads. */
	source?: PointDraw;
};
/** Borrowed triangle storage for sequential, offline visibility queries. */
export interface PointScratch {
	vertices: Vec3[];
	triangles: Triangle[];
}

const cross = (a: Vec3, b: Vec3): Vec3 => [
	a[1] * b[2] - a[2] * b[1],
	a[2] * b[0] - a[0] * b[2],
	a[0] * b[1] - a[1] * b[0],
];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// two-sided segment tests also catch walls whose back face the renderer culls.
const blocked = (
	start: Vec3,
	end: Vec3,
	triangles: readonly Triangle[],
	first = 0,
	limit = triangles.length,
): boolean => {
	const direction = sub(end, start);
	const length = Math.hypot(...direction);
	for (let i = first; i < limit; i++) {
		const [a, b, c] = triangles[i];
		const e1 = sub(b, a),
			e2 = sub(c, a),
			h = cross(direction, e2),
			det = dot(e1, h);
		if (Math.abs(det) < 1e-9) {
			continue;
		}
		const s = sub(start, a),
			u = dot(s, h) / det;
		if (u < 0 || u > 1) {
			continue;
		}
		const q = cross(s, e1),
			v = dot(direction, q) / det,
			t = dot(e2, q) / det;
		if (v >= 0 && u + v <= 1 && t > 0.25 / length && t < 1) {
			return true;
		}
	}
	return false;
};

// The extra context rays share one spatial index per point; they must not each
// scan all nearby detail triangles during a whole-map bake.
type Occluders = { min: Vec3; max: Vec3 } & (
	| { triangles: readonly Triangle[]; first: number; end: number }
	| { children: readonly Occluders[] }
);
const indexTriangles = (triangles: readonly Triangle[]): Occluders => {
	// The mesh order already groups adjacent faces. Use a short contiguous
	// run as each leaf so a dense point does not allocate a box per triangle.
	const leaves: Occluders[] = [];
	for (let first = 0; first < triangles.length; first += 32) {
		const end = Math.min(first + 32, triangles.length);
		const min: Vec3 = [Infinity, Infinity, Infinity];
		const max: Vec3 = [-Infinity, -Infinity, -Infinity];
		for (let i = first; i < end; i++) {
			const [a, b, c] = triangles[i];
			for (let axis = 0; axis < 3; axis++) {
				min[axis] = Math.min(min[axis], a[axis], b[axis], c[axis]);
				max[axis] = Math.max(max[axis], a[axis], b[axis], c[axis]);
			}
		}
		leaves.push({ min, max, triangles, first, end });
	}
	const build = (first: number, end: number): Occluders => {
		const min: Vec3 = [Infinity, Infinity, Infinity];
		const max: Vec3 = [-Infinity, -Infinity, -Infinity];
		for (let i = first; i < end; i++) {
			const leaf = leaves[i];
			for (let axis = 0; axis < 3; axis++) {
				min[axis] = Math.min(min[axis], leaf.min[axis]);
				max[axis] = Math.max(max[axis], leaf.max[axis]);
			}
		}
		if (end - first <= 8) {
			return { min, max, children: leaves.slice(first, end) };
		}
		let axis = 0;
		for (let i = 1; i < 3; i++) {
			if (max[i] - min[i] > max[axis] - min[axis]) {
				axis = i;
			}
		}
		const middle = min[axis] + max[axis];
		let split = first;
		for (let i = first; i < end; i++) {
			if (leaves[i].min[axis] + leaves[i].max[axis] < middle) {
				[leaves[split], leaves[i]] = [leaves[i], leaves[split]];
				split++;
			}
		}
		if (split - first < (end - first) / 16 || end - split < (end - first) / 16) {
			split = Math.floor((first + end) / 2);
		}
		return { min, max, children: [build(first, split), build(split, end)] };
	};
	return build(0, leaves.length);
};
const intersects = (start: Vec3, end: Vec3, node: Occluders): boolean => {
	let near = 0,
		far = 1;
	for (let axis = 0; axis < 3; axis++) {
		const direction = end[axis] - start[axis];
		if (Math.abs(direction) < 1e-10) {
			if (start[axis] < node.min[axis] || start[axis] > node.max[axis]) {
				return false;
			}
		} else {
			const a = (node.min[axis] - start[axis]) / direction;
			const b = (node.max[axis] - start[axis]) / direction;
			near = Math.max(near, Math.min(a, b));
			far = Math.min(far, Math.max(a, b));
			if (near > far) {
				return false;
			}
		}
	}
	if ('triangles' in node) {
		return blocked(start, end, node.triangles, node.first, node.end);
	}
	for (const child of node.children) {
		if (intersects(start, end, child)) {
			return true;
		}
	}
	return false;
};

/**
 * @param target authored point, in Unity coordinates
 * @param triangles nearby visible opaque scenery
 * @param ground terrain height, null where unknown or absent
 * @returns a clear view with nearby context, or the distance-preserving fallback
 */
export const pointPose = (
	target: Vec3,
	triangles: readonly Triangle[],
	ground: (x: number, z: number) => number | null,
	options?: {
		context: boolean;
		headings?: readonly number[];
		score?: (pose: CameraPose) => number;
		distances?: readonly number[];
		accept?: (pose: CameraPose) => boolean;
	},
): CameraPose & { clear: boolean } => {
	const occluders = indexTriangles(triangles);
	const sampled = ground(target[0], target[2]);
	// Underground points are framed within their cave, not lifted onto the terrain above it.
	const underground = sampled !== null && sampled > target[1] + 3;
	const surface = underground ? null : sampled;
	const focus: Vec3 = [target[0], Math.max(target[1], surface ?? target[1]) + 0.6, target[2]];
	for (const back of options?.distances ?? [10]) {
		for (const slope of [0.35, 0.15, 0.6, 1, 0.05, 0]) {
			let best: (CameraPose & { clear: boolean }) | null = null;
			let bestScore = Infinity;
			for (const yaw of options?.headings ??
				Array.from({ length: 16 }, (_, heading) => (heading * Math.PI) / 8)) {
				const position: Vec3 = [
					target[0] - Math.sin(yaw) * back,
					focus[1] + back * slope,
					target[2] - Math.cos(yaw) * back,
				];
				// a small bundle tests the lens clearance as well as the central sight line.
				const eyes: Vec3[] = [
					position,
					[position[0] + 0.35, position[1], position[2]],
					[position[0] - 0.35, position[1], position[2]],
					[position[0], position[1] + 0.35, position[2]],
					[position[0], position[1] - 0.35, position[2]],
				];
				if (
					options?.accept &&
					!options.accept({
						position,
						yaw,
						pitch: -Math.atan2(position[1] - target[1], back),
					})
				) {
					continue;
				}
				if (eyes.some((eye) => intersects(focus, eye, occluders))) {
					continue;
				}
				let below = false;
				const steps = Math.ceil(Math.hypot(back, back * slope) / 0.15);
				for (let step = 1; step <= steps; step++) {
					const t = step / steps,
						x = target[0] + (position[0] - target[0]) * t,
						z = target[2] + (position[2] - target[2]) * t;
					const y = underground ? null : ground(x, z);
					// points may sit directly on the ground; grow the clearance away from the target.
					if (y !== null && focus[1] + (position[1] - focus[1]) * t < y + 0.1 * Math.min(1, back * t)) {
						below = true;
						break;
					}
				}
				if (!below) {
					// A clear centre ray alone can leave half the image filled by a nearby wall.
					// Sample a fixed inspection frustum, independent of the user's saved lens.
					const pitch = -Math.atan2(position[1] - target[1], back);
					const forward: Vec3 = [
						Math.sin(yaw) * Math.cos(pitch),
						Math.sin(pitch),
						Math.cos(yaw) * Math.cos(pitch),
					];
					const right: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
					const up = cross(forward, right);
					let score = 0;
					for (const x of [-0.8, -0.4, 0, 0.4, 0.8]) {
						for (const y of [-0.4, 0, 0.4]) {
							const component = (axis: number) =>
								position[axis] + 5 * (forward[axis] + right[axis] * x + up[axis] * y);
							const end: Vec3 = [component(0), component(1), component(2)];
							if (intersects(position, end, occluders)) {
								score++;
							}
						}
					}
					// Prefer oblique views only as a tie-breaker; visibility always wins.
					score += options?.score
						? 0.1 * Math.max(0, Math.min(1, options.score({ position, yaw, pitch })))
						: 0.01 * Math.abs(Math.cos(2 * yaw));
					if (score < bestScore - 1e-8) {
						bestScore = score;
						best = { position, yaw, pitch, clear: true };
					}
				}
			}
			if (best) {
				return best;
			}
		}
	}
	if (options?.context === false) {
		return {
			position: [target[0], target[1] + 6, target[2] - 10],
			yaw: 0,
			pitch: -Math.atan2(6, 10),
			clear: false,
		};
	}
	// Enclosed collectibles may never have a clear centre ray. Show the opening
	// and surrounding contents instead of returning an arbitrary compass bearing.
	let context: (CameraPose & { clear: boolean }) | null = null;
	let contextScore = Infinity;
	for (const back of [16, 22, 10]) {
		for (const slope of [0.15, 0.05, 0.35]) {
			for (let heading = 0; heading < 32; heading++) {
				const yaw = (heading * Math.PI) / 16;
				const position: Vec3 = [
					target[0] - Math.sin(yaw) * back,
					focus[1] + slope * back,
					target[2] - Math.cos(yaw) * back,
				];
				const floor = underground ? null : ground(position[0], position[2]);
				if (floor !== null && position[1] < floor + 0.5) {
					continue;
				}
				const right: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
				let score = 0;
				for (const x of [-2, -1, 0, 1, 2]) {
					for (const y of [0.2, 1.2, 2.2]) {
						const end: Vec3 = [target[0] + x * right[0], target[1] + y, target[2] + x * right[2]];
						if (intersects(position, end, occluders)) {
							score++;
						}
						const near: Vec3 = [
							position[0] + (end[0] - position[0]) * 0.3,
							position[1] + (end[1] - position[1]) * 0.3,
							position[2] + (end[2] - position[2]) * 0.3,
						];
						if (intersects(position, near, occluders)) {
							score += 2;
						}
					}
				}
				score += 0.02 * Math.abs(slope - 0.15) + 0.001 * Math.abs(back - 16);
				if (score < contextScore - 1e-8) {
					contextScore = score;
					context = {
						position,
						yaw,
						pitch: -Math.atan2(position[1] - target[1], back),
						clear: false,
					};
				}
			}
		}
	}
	return (
		context ?? {
			position: [target[0], target[1] + 6, target[2] - 10],
			yaw: 0,
			pitch: -Math.atan2(6, 10),
			clear: false,
		}
	);
};

/**
 * @param pkg opened scene package
 * @param pool existing decode workers
 * @param target authored point
 * @param shown visibility groups under the selected progression
 * @param signal cancels stale point requests
 * @param options search radius and optional offline draw collection. Reusing scratch invalidates
 *   the returned mesh on the next query.
 * @returns opaque detail triangles near the point, independent of what happens to be on screen
 */
export const pointTriangles = async (
	pkg: ViewerPackage,
	pool: Pick<DecodePool, 'run'>,
	target: Vec3,
	shown: readonly boolean[],
	signal: AbortSignal,
	options?: {
		radius: number;
		sources?: boolean;
		onTarget?: (draw: PointDraw) => void;
		scratch?: PointScratch;
	},
): Promise<Triangle[]> => {
	const radius = options?.radius ?? 16;
	let scene = sceneCache.get(pkg);
	if (!scene) {
		const opaque = materialLooks(pkg.materials).map(
			(look) =>
				look.drawn &&
				!look.unsupported &&
				(look.queue === 'opaque' || look.queue === 'cutout') &&
				(look.flags & LookFlags.Effect) === 0,
		);
		const refs = [...pkg.tree.global, ...pkg.tree.refs].filter(
			(ref) => ref.kind === ContentKind.Detail || ref.kind === ContentKind.Conditional,
		);
		scene = { opaque, refs };
		sceneCache.set(pkg, scene);
	}
	const { opaque, refs } = scene;
	const read = async (blob: number): Promise<ArrayBuffer> => {
		signal.throwIfAborted();
		if (pkg.blobs[blob].archive === CORE_ARCHIVE_INDEX) {
			return pkg.readCoreBlob(blob);
		}
		const r = pkg.blobRange(blob);
		const bytes = await readCachedRange(
			pkg.source,
			r.path,
			{ offset: r.start, length: r.length, fileSize: r.archiveSize },
			signal,
		);
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
	};
	// the core holds node bounds, so unrelated tiles need no instance reads.
	const nearby = new Set<number>();
	for (const node of pkg.tree.nodes) {
		const b = node.bounds;
		if (
			b.min[0] <= target[0] + radius &&
			b.max[0] >= target[0] - radius &&
			b.min[1] <= target[1] + radius &&
			b.max[1] >= target[1] - radius &&
			b.min[2] <= target[2] + radius &&
			b.max[2] >= target[2] - radius
		) {
			for (let i = node.refFirst; i < node.refFirst + node.refCount; i++) {
				nearby.add(pkg.tree.refs[i].blob);
			}
		}
	}
	for (const ref of pkg.tree.global) {
		nearby.add(ref.blob);
	}
	const blocks = new Map<number, Promise<DecodedInstances>>(),
		meshes = new Map<number, Promise<DecodedGeometry>>();
	const scratch = options?.scratch;
	// Browser queries release their local coordinates with the request.
	// Offline workers reuse parts only while the decoded geometry is live.
	const parts: Parts = scratch ? offlineParts : new WeakMap();
	let sides = new Uint8Array(0);
	const minX = target[0] - radius, maxX = target[0] + radius;
	const minY = target[1] - radius, maxY = target[1] + radius;
	const minZ = target[2] - radius, maxZ = target[2] + radius;
	let vertexCount = 0, count = 0;
	const triangles: Triangle[] = scratch?.triangles ?? [];
	for (const ref of refs) {
		if (!shown[ref.group] || !nearby.has(ref.blob)) {
			continue;
		}
		let pending = blocks.get(ref.blob);
		if (!pending) {
			const cached = decodedCache.get(pkg)?.entries.get(ref.blob);
			pending =
				cached?.kind === 'instances'
					? Promise.resolve(cached)
					: read(ref.blob).then((data) =>
							pool.run(
								instanceJob(
									pkg.blobs[ref.blob].kind,
									{
										bytes: new SharedBytes(data, 1),
										offset: 0,
										length: data.byteLength,
										codec: pkg.blobs[ref.blob].codec,
										rawLength: pkg.blobs[ref.blob].rawLength,
									},
									RowKind.Detail,
								),
								signal,
							),
						);
			blocks.set(ref.blob, pending);
		}
		const block = await pending;
		remember(pkg, ref.blob, block);
		// Offline poses use the animation's initial frame, preserving cached decoded rows.
		const rows = new Float32Array(block.rides === null ? block.rows.buffer : block.rows.buffer.slice(0));
		if (block.rides !== null) {
			rideRows(rows, block.rides, 0);
		}
		for (let run = 0; run < block.runs.length; run += 3) {
			const chain = pkg.chains[block.runs[run]],
				first = Math.max(ref.first, block.runs[run + 1]),
				end = Math.min(ref.first + ref.count, block.runs[run + 1] + block.runs[run + 2]);
			for (let row = first; row < end; row++) {
				signal.throwIfAborted();
				const at = row * ROW_WORDS;
				const dx = Math.abs(block.origin[0] + rows[at + 12] - target[0]);
				const dy = Math.abs(block.origin[1] + rows[at + 13] - target[1]);
				const dz = Math.abs(block.origin[2] + rows[at + 14] - target[2]);
				const ex = rows[at + 16], ey = rows[at + 17], ez = rows[at + 18];
				if (!(dx <= radius + ex && dy <= radius + ey && dz <= radius + ez)) {
					continue;
				}
				// The collectible itself should arrive early without blocking its own camera ray.
				const atTarget =
					ex <= 1.5 && ey <= 1.5 && ez <= 1.5 &&
					dx <= ex + 0.05 && dy <= ey + 0.05 && dz <= ez + 0.05 &&
					!pkg.manifest.states.conditionalSets[
						pkg.manifest.states.groups[ref.group].condition ?? -1
					]?.alternatives.some((requirements) =>
						requirements.some(
							(r) => pkg.manifest.states.controls[r.control]?.kind === 'destruction' && (r.mask & 1) !== 0,
						),
					);
				if (atTarget && !options?.onTarget) {
					continue;
				}
				for (const draw of chain.draws) {
					if (
						draw.role !== DrawRole.Lit ||
						draw.lod !== 0 ||
						draw.particles !== null ||
						draw.material === null
					) {
						continue;
					}
					const blob = draw.geometry === null ? null : pkg.geometries.blob(draw.geometry);
					if (blob === null) {
						continue;
					}
					if (atTarget) {
						options?.onTarget?.({ instances: ref.blob, geometry: blob, material: draw.material });
						continue;
					}
					if (!opaque[draw.material]) {
						continue;
					}
					let mesh = meshes.get(blob);
					if (!mesh) {
						const cached = decodedCache.get(pkg)?.entries.get(blob);
						mesh =
							cached?.kind === 'geometry'
								? Promise.resolve(cached)
								: read(blob).then((data) =>
										pool.run(
											{
												kind: 'geometry',
												bytes: new SharedBytes(data, 1),
												offset: 0,
												length: data.byteLength,
												codec: pkg.blobs[blob].codec,
												rawLength: pkg.blobs[blob].rawLength,
											},
											signal,
										),
									);
						meshes.set(blob, mesh);
					}
					const geometry = await mesh;
					remember(pkg, blob, geometry);
					const part = readPart(parts, geometry, draw.submesh);
					if (!part) continue;
					const { positions, indices } = part;
					const transformed = scratch?.vertices ?? [];
					const base = scratch ? vertexCount : 0;
					const length = positions.length / 3;
					if (sides.length < length) sides = new Uint8Array(length);
					for (let i = 0; i < length; i++) {
						const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
						const position: Vec3 = (transformed[base + i] ??= [0, 0, 0]);
						position[0] = block.origin[0] + (rows[at] * x + rows[at + 1] * y + rows[at + 2] * z) + rows[at + 3];
						position[1] = block.origin[1] + (rows[at + 4] * x + rows[at + 5] * y + rows[at + 6] * z) + rows[at + 7];
						position[2] = block.origin[2] + (rows[at + 8] * x + rows[at + 9] * y + rows[at + 10] * z) + rows[at + 11];
						sides[i] =
							(position[0] > maxX ? 1 : 0) | (position[0] < minX ? 2 : 0) |
							(position[1] > maxY ? 4 : 0) | (position[1] < minY ? 8 : 0) |
							(position[2] > maxZ ? 16 : 0) | (position[2] < minZ ? 32 : 0);
					}
					if (scratch) vertexCount += length;
					const source = options?.sources
						? { instances: ref.blob, geometry: blob, material: draw.material }
						: undefined;
					for (let i = 0; i < indices.length; i += 3) {
						const ia = indices[i], ib = indices[i + 1], ic = indices[i + 2];
						// A common bit puts all three vertices outside the same plane.
						if ((sides[ia] & sides[ib] & sides[ic]) !== 0) continue;
						const a = transformed[base + ia];
						const b = transformed[base + ib];
						const c = transformed[base + ic];
						let tri = triangles[count];
						if (tri) {
							tri[0] = a;
							tri[1] = b;
							tri[2] = c;
						} else {
							tri = [a, b, c];
							triangles[count] = tri;
						}
						count++;
						tri.group = ref.group;
						if (source) {
							tri.source = source;
						} else if (tri.source) {
							delete tri.source;
						}
					}
				}
			}
		}
	}
	signal.throwIfAborted();
	triangles.length = count;
	return triangles;
};

/** @returns whether opaque geometry blocks the point's inspection sight line */
export const pointBlocked = (eye: Vec3, target: Vec3, triangles: readonly Triangle[]): boolean =>
	blocked(eye, [target[0], target[1] + 0.6, target[2]], triangles);

/**
 * checks that the complete original obstruction fits a conservative inspection frustum.
 *
 * @param pose candidate camera in Unity coordinates
 * @param min minimum world-space corner of the obstruction
 * @param max maximum world-space corner of the obstruction
 * @returns whether all corners fit with at least three metres of lens clearance
 */
export const pointFrameFits = ({ position, yaw, pitch }: CameraPose, min: Vec3, max: Vec3): boolean => {
	for (const x of [min[0], max[0]]) {
		for (const y of [min[1], max[1]]) {
			for (const z of [min[2], max[2]]) {
				const dx = x - position[0],
					dy = y - position[1],
					dz = z - position[2];
				const horizontal = dx * Math.sin(yaw) + dz * Math.cos(yaw);
				const depth = horizontal * Math.cos(pitch) + dy * Math.sin(pitch);
				const across = dx * Math.cos(yaw) - dz * Math.sin(yaw);
				const up = dy * Math.cos(pitch) - horizontal * Math.sin(pitch);
				if (depth < 3 || Math.abs(across) > depth * 0.65 || Math.abs(up) > depth * 0.4) {
					return false;
				}
			}
		}
	}
	return true;
};

/**
 * measures nearby walls and ceilings independently of camera heading; floor is deliberately excluded.
 *
 * @param position camera position
 * @param triangles visible opaque geometry around the target
 * @returns blocked samples, with lower values preferring an open approach over a room interior
 */
export const pointEnclosure = (position: Vec3, triangles: readonly Triangle[]): number => {
	const index = indexTriangles(triangles);
	let score = Number(intersects(position, [position[0], position[1] + 6, position[2]], index));
	for (const rise of [0, Math.SQRT1_2]) {
		for (let heading = 0; heading < 8; heading++) {
			const yaw = (heading * Math.PI) / 4;
			const horizontal = Math.sqrt(1 - rise * rise);
			const end: Vec3 = [
				position[0] + 6 * horizontal * Math.sin(yaw),
				position[1] + 6 * rise,
				position[2] + 6 * horizontal * Math.cos(yaw),
			];
			score += Number(intersects(position, end, index));
		}
	}
	return score;
};
