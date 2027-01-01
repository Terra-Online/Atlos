import { type LightEntry, LightKind } from '@endfield/noclip-format/lights';
import type { Vec3 } from '@endfield/noclip-format/values';

import type { TgpuRoot } from 'typegpu';

import type { PipelineCache } from '../../gfx/pipeline-cache.ts';
import { dot } from '../../math/vec3.ts';
import type { Camera, Plane } from '../../scene/camera.ts';

import { LightShadows } from './light-shadows.ts';
import { MAX_SHADOW_RECORDS, SHADOW_RECORD_VEC4S, type ShadowFrame } from './shadow-tiles.ts';

/** lights the shading takes per frame, as the game's light list does */
const MAX_LOCAL_LIGHTS = 256;
/** u32 words per bin mask */
export const LIGHT_MASK_WORDS = MAX_LOCAL_LIGHTS / 32;
/** screen tile edge, render px */
export const LIGHT_TILE_SIZE = 32;
/** view-depth slices, 1 m each */
export const LIGHT_SLICES = 2048;
/** vec4s per light in the light buffer */
export const LIGHT_VEC4S = 9;
/** where the shadow records start in the light buffer, vec4s */
export const LIGHT_SHADOW_RECORDS = MAX_LOCAL_LIGHTS * LIGHT_VEC4S;
/** vec4s per local-light shadow record */
export const LIGHT_SHADOW_VEC4S = SHADOW_RECORD_VEC4S;
/** tiles the bin buffer holds at most (a 8192 × 4096 render) */
const MAX_TILES = 256 * 128;

/** what the frame uniforms need from this frame's lights */
export interface LocalLightFrame {
	count: number;
	tilesX: number;
	tilesY: number;
}

/** a shown light within its culling distance and in the view, reused across frames */
interface Candidate {
	entry: LightEntry;
	/** the light's camera-relative position */
	rel: Vec3;
	distance2: number;
	fade: number;
	/** a camera-relative sphere holding everything the light reaches */
	center: Vec3;
	radius: number;
}

/** owns the light and bin buffers and fills them per frame */
export class LocalLights {
	readonly lightBuffer: GPUBuffer;
	readonly binBuffer: GPUBuffer;
	/** the lights' shadow maps, whose records follow the lights in {@link lightBuffer} */
	readonly shadows: LightShadows;
	readonly #device: GPUDevice;
	readonly #lightData = new Float32Array(
		(LIGHT_SHADOW_RECORDS + MAX_SHADOW_RECORDS * SHADOW_RECORD_VEC4S) * 4,
	);
	/** whether the last prepared frame could draw shadow tiles */
	#shadowsEnabled = false;
	/** the streamed content's version at the last prepared frame */
	#contentVersion = -1;
	#bins = new Uint32Array(0);
	#entries: readonly LightEntry[] = [];
	#groupsShown: readonly boolean[] = [];
	/** the entries whose visibility group shows; rebuilt when the groups change */
	#shown: LightEntry[] | null = null;
	/** this frame's candidates, nearest first; their objects come from {@link #pool} */
	readonly #candidates: Candidate[] = [];
	readonly #pool: Candidate[] = [];
	readonly #planes: Plane[] = [];
	readonly #frame: LocalLightFrame = { count: 0, tilesX: 1, tilesY: 1 };
	/**
	 * what the uploaded lights and bins were computed for: eye, yaw, pitch, fovY, near, width and height. `NaN`
	 * until the first upload and after the lights or groups change, so it never matches then
	 */
	readonly #view = new Float64Array(9).fill(Number.NaN);

	/**
	 * @param root the TypeGPU root
	 * @param pipelines the pipeline cache
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache, disableShadows = false) {
		const device = root.device;
		this.#device = device;
		this.shadows = new LightShadows(root, pipelines, disableShadows);
		this.lightBuffer = device.createBuffer({
			label: 'local lights',
			size: this.#lightData.byteLength,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		this.binBuffer = device.createBuffer({
			label: 'local light bins',
			size: (MAX_TILES + LIGHT_SLICES) * LIGHT_MASK_WORDS * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
	}

	/** @returns bytes of the light and bin buffers (excluding {@link shadows}) */
	get bytes(): number {
		return this.lightBuffer.size + this.binBuffer.size;
	}

	/** @param lights the package's lights, or none */
	setLights(lights: readonly LightEntry[]): void {
		this.#entries = lights;
		this.#shown = null;
		this.#view.fill(Number.NaN);
		this.shadows.reset();
	}

	/** @param shown per visibility group of the package, whether its content shows */
	setGroupsShown(shown: readonly boolean[]): void {
		this.#groupsShown = shown;
		this.#shown = null;
		this.#view.fill(Number.NaN);
		// what shows changed, and with it what casts
		this.shadows.reset();
	}

	/**
	 * selects, packs and bins this frame's lights and uploads them, unless they were last prepared for the same
	 * view, lights and groups and no shadow tile waits to be drawn. picks the shadow tile the frame draws
	 * ({@link LightShadows.request}). call before writing the frame uniforms.
	 *
	 * @param camera the camera (its jitter is ignored: bins are a pixel larger than they need to be)
	 * @param width render width, px
	 * @param height render height, px
	 * @param shadowFrame what the shadow tiles are scheduled by
	 * @returns the counts the frame uniforms carry; the object is reused by the next call
	 */
	prepare(
		camera: Camera,
		width: number,
		height: number,
		shadowFrame: ShadowFrame,
	): Readonly<LocalLightFrame> {
		const frameInfo = this.#frame;
		const shadows = this.shadows;
		const moved = this.#viewChanged(camera, width, height);
		if (
			!moved &&
			!shadows.pending &&
			shadows.request === null &&
			shadowFrame.enabled === this.#shadowsEnabled &&
			shadowFrame.contentVersion === this.#contentVersion
		) {
			return frameInfo;
		}
		this.#shadowsEnabled = shadowFrame.enabled;
		this.#contentVersion = shadowFrame.contentVersion;
		const tilesX = Math.min(Math.ceil(width / LIGHT_TILE_SIZE), 256);
		const tilesY = Math.min(Math.ceil(height / LIGHT_TILE_SIZE), 128);
		frameInfo.count = 0;
		frameInfo.tilesX = tilesX;
		frameInfo.tilesY = tilesY;
		const selected = this.#select(camera, width / height);
		shadows.update(selected, shadowFrame);
		if (selected.length === 0) {
			return frameInfo;
		}

		const words = (tilesX * tilesY + LIGHT_SLICES) * LIGHT_MASK_WORDS;
		if (this.#bins.length !== words) {
			this.#bins = new Uint32Array(words);
		} else {
			this.#bins.fill(0);
		}
		const bins = this.#bins;
		const zBase = tilesX * tilesY * LIGHT_MASK_WORDS;
		const right = camera.right();
		const up = camera.up();
		const forward = camera.forward();
		const scale = height / (2 * Math.tan(camera.fovY / 2));
		const near = camera.near;

		let records = 0;
		for (const [i, candidate] of selected.entries()) {
			packLight(this.#lightData, i, candidate);
			// its shadow records, once a tile of its is drawn
			const shadowAt = (i * LIGHT_VEC4S + 8) * 4;
			const written =
				candidate.entry.shadow === null
					? 0
					: shadows.writeRecords(
							this.#lightData,
							(LIGHT_SHADOW_RECORDS + records * SHADOW_RECORD_VEC4S) * 4,
							candidate,
						);
			this.#lightData[shadowAt] = written === 0 ? -1 : records;
			this.#lightData[shadowAt + 1] =
				written === 0 ? 0 : shadows.strength(candidate.entry, candidate.distance2);
			records += written;
			const word = i >>> 5;
			const bit = 1 << (i & 31);
			const { center, radius } = candidate;
			const x = dot(center, right);
			const y = dot(center, up);
			const z = dot(center, forward);

			// depth slices
			const first = Math.max(0, Math.floor(z - radius - near));
			const last = Math.min(LIGHT_SLICES - 1, Math.floor(z + radius - near));
			for (let s = first; s <= last; s++) {
				bins[zBase + s * LIGHT_MASK_WORDS + word] |= bit;
			}

			// Project the actual bounding sphere, including near-plane intersections.
			// Pad by one raster pixel for temporal jitter at the edge of a tile.
			const pxMin = width * 0.5 - scale * maxSlope(-x, z, radius, near) - 1;
			const pxMax = width * 0.5 + scale * maxSlope(x, z, radius, near) + 1;
			const pyMin = height * 0.5 - scale * maxSlope(y, z, radius, near) - 1;
			const pyMax = height * 0.5 + scale * maxSlope(-y, z, radius, near) + 1;
			const tx0 = Math.max(0, Math.floor(pxMin / LIGHT_TILE_SIZE));
			const tx1 = Math.min(tilesX - 1, Math.floor(pxMax / LIGHT_TILE_SIZE));
			const ty0 = Math.max(0, Math.floor(pyMin / LIGHT_TILE_SIZE));
			const ty1 = Math.min(tilesY - 1, Math.floor(pyMax / LIGHT_TILE_SIZE));
			for (let ty = ty0; ty <= ty1; ty++) {
				for (let tx = tx0; tx <= tx1; tx++) {
					bins[(ty * tilesX + tx) * LIGHT_MASK_WORDS + word] |= bit;
				}
			}
		}
		const queue = this.#device.queue;
		queue.writeBuffer(this.lightBuffer, 0, this.#lightData, 0, selected.length * LIGHT_VEC4S * 4);
		if (records > 0) {
			const at = LIGHT_SHADOW_RECORDS * 4;
			queue.writeBuffer(this.lightBuffer, at * 4, this.#lightData, at, records * SHADOW_RECORD_VEC4S * 4);
		}
		queue.writeBuffer(this.binBuffer, 0, bins);
		frameInfo.count = selected.length;
		return frameInfo;
	}

	/** frees the buffers */
	destroy(): void {
		this.shadows.destroy();
		this.lightBuffer.destroy();
		this.binBuffer.destroy();
	}

	/** @returns whether the view differs from the one last prepared, recording it if so */
	#viewChanged(camera: Camera, width: number, height: number): boolean {
		const view = this.#view;
		const eye = camera.position;
		if (
			view[0] === eye[0] &&
			view[1] === eye[1] &&
			view[2] === eye[2] &&
			view[3] === camera.yaw &&
			view[4] === camera.pitch &&
			view[5] === camera.fovY &&
			view[6] === camera.near &&
			view[7] === width &&
			view[8] === height
		) {
			return false;
		}
		view[0] = eye[0];
		view[1] = eye[1];
		view[2] = eye[2];
		view[3] = camera.yaw;
		view[4] = camera.pitch;
		view[5] = camera.fovY;
		view[6] = camera.near;
		view[7] = width;
		view[8] = height;
		return true;
	}

	/** @returns this frame's lights, nearest first, at most {@link MAX_LOCAL_LIGHTS} */
	#select(camera: Camera, aspect: number): Candidate[] {
		this.#shown ??= this.#entries.filter((entry) => this.#groupsShown[entry.group] ?? false);
		const candidates = this.#candidates;
		const pool = this.#pool;
		candidates.length = 0;
		const eye = camera.position;
		const planes = camera.frustumPlanes(aspect, this.#planes);
		for (const entry of this.#shown) {
			const rx = entry.position[0] - eye[0];
			const ry = entry.position[1] - eye[1];
			const rz = entry.position[2] - eye[2];
			const distance2 = rx * rx + ry * ry + rz * rz;
			// the game fades a light out with camera distance, linearly in squared distance
			let fade = 1;
			const distanceFade = entry.distanceFade;
			if (distanceFade !== null) {
				const culling2 = distanceFade.culling ** 2;
				const falloff2 = distanceFade.falloff ** 2;
				if (distance2 >= culling2) {
					continue;
				}
				if (distance2 > falloff2 && culling2 > falloff2) {
					fade = (culling2 - distance2) / (culling2 - falloff2);
				}
			}
			// fill the next pooled candidate; it's only kept when the light is in view
			const candidate = (pool[candidates.length] ??= {
				entry,
				rel: [0, 0, 0],
				distance2: 0,
				fade: 0,
				center: [0, 0, 0],
				radius: 0,
			});
			candidate.entry = entry;
			candidate.rel[0] = rx;
			candidate.rel[1] = ry;
			candidate.rel[2] = rz;
			candidate.distance2 = distance2;
			candidate.fade = fade;
			boundingSphere(candidate);
			if (sphereInPlanes(planes, candidate.center, candidate.radius)) {
				candidates.push(candidate);
			}
		}
		candidates.sort((a, b) => a.distance2 - b.distance2 || a.entry.priority - b.entry.priority);
		if (candidates.length > MAX_LOCAL_LIGHTS) {
			candidates.length = MAX_LOCAL_LIGHTS;
		}
		return candidates;
	}
}

// Upper slope from the eye to a sphere clipped by the near plane.
// The extremum is the tangent point unless it falls behind the clip,
// in which case it is the outer end of the near-plane chord.
const maxSlope = (x: number, z: number, r: number, near: number): number => {
	const norm2 = x * x + z * z;
	const tangent2 = norm2 - r * r;
	if (tangent2 > 0) {
		const tangent = Math.sqrt(tangent2);
		const depth = z * tangent - x * r;
		if (depth * tangent >= near * norm2) return (x * tangent + z * r) / depth;
	}
	const offset = near - z;
	return (x + Math.sqrt(Math.max(0, r * r - offset * offset))) / near;
};

/** @returns whether a sphere is at least partly inside every plane */
const sphereInPlanes = (planes: readonly Plane[], center: Vec3, radius: number): boolean => {
	for (const [nx, ny, nz, d] of planes) {
		if (nx * center[0] + ny * center[1] + nz * center[2] + d < -radius) {
			return false;
		}
	}
	return true;
};

/** sets a candidate's sphere from its light and camera-relative position */
const boundingSphere = (candidate: Candidate): void => {
	const { entry, rel, center } = candidate;
	const range = entry.range;
	center[0] = rel[0];
	center[1] = rel[1];
	center[2] = rel[2];
	if (entry.kind === LightKind.Spot) {
		const cos = Math.cos((entry.spotAngle * Math.PI) / 360);
		candidate.radius = range;
		// narrow cones fit a sphere around the middle of their axis: its farthest points are the rim of the cap
		if (cos > 0.5) {
			const d = entry.direction;
			const half = range / 2;
			center[0] = rel[0] + d[0] * half;
			center[1] = rel[1] + d[1] * half;
			center[2] = rel[2] + d[2] * half;
			candidate.radius = range * Math.sqrt(1.25 - cos);
		}
		return;
	}
	candidate.radius = range + entry.tubeLength / 2;
};

/**
 * one light's 8 vec4s, the layout `local_light_at` in frame-core.ts reads:
 *
 * - 0: camera-relative position, 1 / range
 * - 1: colour (faded), kind (0 spot, 1 point)
 * - 2: direction, cos(outer / 2)
 * - 3: 1 / (cos(inner / 2) − cos(outer / 2)), tube length, falloff exponent, soft source radius
 * - 4: specular intensity, volumetric intensity, box falloff threshold, 1 with a culling box
 * - 5–7: the box's rows3x4
 * - 8: its first shadow record (-1 for none) and its shadow's strength, written by {@link LocalLights.prepare}
 */
const packLight = (out: Float32Array, index: number, { entry, rel, fade }: Candidate): void => {
	const at = index * LIGHT_VEC4S * 4;
	const spot = entry.kind === LightKind.Spot;
	const cosOuter = spot ? Math.cos((entry.spotAngle * Math.PI) / 360) : 0;
	const cosInner = spot ? Math.cos((Math.min(entry.innerSpotAngle, entry.spotAngle) * Math.PI) / 360) : 1;
	out[at] = rel[0];
	out[at + 1] = rel[1];
	out[at + 2] = rel[2];
	out[at + 3] = 1 / entry.range;
	out[at + 4] = entry.color[0] * fade;
	out[at + 5] = entry.color[1] * fade;
	out[at + 6] = entry.color[2] * fade;
	out[at + 7] = spot ? 0 : 1;
	out[at + 8] = entry.direction[0];
	out[at + 9] = entry.direction[1];
	out[at + 10] = entry.direction[2];
	out[at + 11] = cosOuter;
	out[at + 12] = 1 / Math.max(cosInner - cosOuter, 1e-4);
	out[at + 13] = entry.tubeLength;
	out[at + 14] = entry.falloffExponent;
	out[at + 15] = entry.softSourceRadius;
	out[at + 16] = entry.specularIntensity;
	out[at + 17] = entry.volumetricScatteringIntensity;
	const box = entry.cullingBox;
	out[at + 18] = box?.falloffThreshold ?? 0;
	out[at + 19] = box === null ? 0 : 1;
	if (box !== null) {
		out.set(box.matrix, at + 20);
	}
};
