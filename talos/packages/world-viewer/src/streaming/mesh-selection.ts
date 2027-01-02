import type { GeometryIndex } from '@atlos/world-format/geometry-table';
import type { Chain } from '@atlos/world-format/instances';
import type { Vec3 } from '@atlos/world-format/values';

import { CULL_FLOATS, ROW_WORDS, RowKind, RowWord } from '../content/instance-rows.ts';
import {
	GROUP_FLOATS,
	GROUP_ROWS,
	GroupFloat,
	SEGMENT_FLOATS,
	SegmentFloat,
	chainReach,
	setGroupReaches,
	sweptCentersOf,
} from '../content/row-groups.ts';
import { DecalLitRow } from '../looks/effects/lit-decal.ts';
import { LayerBlendRow, SwayKind, SwayRow } from '../looks/lit-look.ts';
import {
	alphaTextureOf,
	EFFECT_SLOT_COUNT,
	EXTRA_UV1_SHIFT,
	LookFlags,
	type MaterialLook,
	Slot,
	UV1_SHIFT,
} from '../looks/look.ts';
import type { LazyMaterialLooks } from '../looks/material-looks.ts';
import type { ParticleField } from '../particles/particle-rows.ts';
import type { ParticleView } from '../particles/row-geometry.ts';
import type { ResidentInstances } from '../render/core/resident.ts';
import {
	type GpuCullWork,
	ITEM_FADE_SHIFT,
	ITEM_WORDS,
	ItemFlags,
	MAX_LIGHT_CASTERS,
	NO_BUCKET,
	addItem,
	addItemWithSlots,
	addSlot,
	gpuCullWork,
	writeCullView,
} from '../render/meshes/gpu-cull-work.ts';
import {
	firstRunAt,
	firstShadowLayer,
	sphereInPlanes,
	classifySphere,
	sphereTouchesSpheres,
} from '../render/meshes/instance-culling.ts';
import {
	type ChainSlot,
	type MeshBucket,
	MeshBuckets,
	bucketIndex,
	gpuBucketIndex,
	slotHidden,
	sortFarToNear,
} from '../render/meshes/mesh-buckets.ts';
import type { MipSteps } from '../render/textures/mip-feedback.ts';
import type { TextureStore } from '../render/textures/texture-store.ts';
import type { Plane } from '../scene/camera.ts';
import {
	SHADOW_LAYER_MIN_SQUARED,
	SHADOW_LAYERS,
	type ShadowLayerVolumes,
	type CasterVolume,
} from '../scene/shadow-volumes.ts';

import { motionBands, plantBands, propBands } from './lod-bands.ts';
import { type InstanceRange, rangeFade } from './selection.ts';
import type { StreamManager } from './stream-manager.ts';
import { TextureRequests } from './texture-requests.ts';

/** this frame's mesh selection, reused across frames */
export interface MeshSelection {
	buckets: MeshBucket[];
	/** rows drawn as boxes while their geometry streams */
	boxes: number[];
	/** whether it draws emitters' particles, which move with the clock while the view holds still */
	particles: boolean;
	/** whether any drawn particle system casts shadows */
	shadowParticles: boolean;
	/** Shadow layer mask of live opaque or cutout particles. */
	particleLayers: number;
	/** Animated rows that can enter the view or cast into it, including their full range of motion. */
	moving: boolean;
	movingLayers: number;
	/** All moving rows used swept bounds and their final selection runs on the GPU. */
	reusable: boolean;
	/** the rows left for the GPU to cull, whose buckets are among {@link buckets} too */
	gpu: GpuCullWork;
}

/** camera inputs */
export interface MeshView {
	eye: Vec3;
	planes: readonly Plane[];
	pixelFactor: number;
	viewportHeight: number;
	/** cull instances smaller than this, px */
	minPixels: number;
	/** Prefer a coarser mesh where two authored LODs meet. The last visible band never gets shorter. */
	motionLods?: boolean;
	/** Keep small nearby meshes and grass detailed even during flight. */
	nearDetail: boolean;
	/** progressive grass foliage density multiplier in [0, 1]; defaults to 1 */
	foliageDensity?: number;
	/** mip levels coarser than needed to stream material textures at (0 for full detail; each halves their size) */
	textureBias: number;
	/** select draws of materials in the unsupported look; off skips them as if their chains lacked them */
	unsupportedMaterials: boolean;
	/** select `DrawRole.Unsupported` stand-ins; off skips them likewise */
	missingContent: boolean;
	/** instances outside the view but in this volume are selected as shadow casters; `null` for none */
	casters: CasterVolume | null;
	/** the shadow layers instances are grouped by; `null` without shadows */
	shadowLayers: ShadowLayerVolumes | null;
	/** the clock and camera axes particles are placed by */
	particles: ParticleView;
	/** leave the rows of groups whose LODs are all resident for the GPU to cull ({@link GpuCullWork}) */
	gpuCulling: boolean;
	/**
	 * how finely the last frames sampled each material's textures, by material id, which the textures of
	 * materials drawn in the main pass stream by; `null` streams every texture by its instances' size on
	 * screen
	 */
	mips: MipSteps | null;
}

/** what the selector reads */
export interface MeshSelectorInit {
	/** LOD-chain templates */
	chains: readonly Chain[];
	/** the geometry table */
	geometries: GeometryIndex;
	/** by material id */
	looks: LazyMaterialLooks;
	stream: StreamManager;
	textures: TextureStore;
	/** writes the rows of emitters' particles */
	particles: ParticleField;
}

/** priority multiplier for shadow casters outside the view */
const CASTER_PRIORITY = 0.1;

// Match prepareList's prefix counts, including holes in the authored
// cascade mask. The final row group is never drawn into shadows.
const particleLayers = (bucket: MeshBucket, group: number): number =>
	bucket.look.queue === 'opaque' || bucket.look.queue === 'cutout'
		? bucket.casterLayers & (-1 << group) : 0;

/**
 * how far a group's LOD bands are widened when picking the LODs its rows can reach, as a factor of the
 * squared metric: the GPU measures rows in f32, so a row at a band's edge may land on either side
 */
const BAND_SLACK = 1.02;
/**
 * a segment whose row centres spread wider than this fraction of their distance is measured row by row: its
 * bound puts its largest row at its nearest centre, which near the camera rates rows far beyond their size on
 * screen, and so streams their textures at full detail
 */
const LOOSE_SEGMENT = 0.25;
// Filtering preserves the original draw order. Only descending chains
// can stop once the first unreachable coarse band is encountered.
const ORDERED_GPU_RUN = 2;
/** scratch views for bitcasting foliage cluster sparsity words to float without per-frame allocation */
const SPARSITY_U32 = new Uint32Array(1);
const SPARSITY_F32 = new Float32Array(SPARSITY_U32.buffer);

/**
 * @param slot the slot whose LOD band rows are drawn in
 * @param viewportHeight px
 * @returns the most pixels a row in the slot's band can cover: the band's upper edge
 */
const bandPixels = (slot: ChainSlot, viewportHeight: number): number => slot.maxRelative * viewportHeight;

// match the UV sources in surfaces/surface.ts. the two extra mask slots
// use their own flag word. world-space parallax instead samples a fixed LOD.
const feedbackSet = (look: MaterialLook, slot: number): number => {
	if (look.queue === 'litDecal') {
		if (slot === 0 || (slot === 1 && !look.params[DecalLitRow.water])) return slot;
		return -1;
	}
	if (slot < Slot.Parallax) {
		return (look.flags >> (UV1_SHIFT + slot)) & 1;
	}
	const layered = (look.flags & LookFlags.LayerBlend) !== 0;
	if (slot === Slot.TriMask || (slot === Slot.OverlayMask && layered)) {
		return (look.extraFlags >> (EXTRA_UV1_SHIFT + slot - EFFECT_SLOT_COUNT)) & 1;
	}
	// the layer pair shares one transform, based on UV0 unless it uses world XZ.
	if (layered && look.params[LayerBlendRow.coverage + 3] !== 1) {
		return 0;
	}
	return -1;
};

/**
 * @param look a material's look
 * @returns whether the main pass's mesh shader shades its draws in view, and so reports their mips
 */
const sampledInMainPass = (look: MaterialLook): boolean =>
	(look.queue === 'opaque' || look.queue === 'cutout' || look.queue === 'cutoutOverlay') &&
	(look.flags & LookFlags.Effect) === 0;

// CPU-listed and GPU-culled surfaces both write feedback without their
// shading inputs. Keep texture-dependent silhouettes and draws that wait
// for a binding eager. A cutout always requests its alpha separately.
const canWaitForSample = (bucket: MeshBucket): boolean => {
	const { look } = bucket;
	const resident = bucket.geometry.resident;
	return (
		resident?.kind === 'geometry' &&
		resident.skin === null &&
		(look.queue === 'opaque' || look.queue === 'cutout') &&
		look.motion === null &&
		(look.flags & (LookFlags.Unlit | LookFlags.Erosion | LookFlags.VertexOffset)) === 0 &&
		look.params[SwayRow.kind] !== SwayKind.Mushroom
	);
};

/** @returns a number standing for the view options {@link slotHidden} reads */
const slotFilterKey = (view: MeshView): number =>
	(view.unsupportedMaterials ? 1 : 0) | (view.missingContent ? 2 : 0);

/**
 * a caster reaches every layer from the first its bounds reach on (each takes in the volumes of those
 * before); of those, the sharp cascades take realtime casters and the far layer static ones, as the game's
 * maps do. layers whose screen-size minimum exceeds `maxSquared` are masked out, matching the game's
 * `CSMScreenSizeMin` / `ASMScreenSizeMin` cull
 *
 * @param slot the slot that draws the rows
 * @param first the first shadow layer the rows' bounds reach, {@link SHADOW_LAYERS} for none
 * @param maxSquared upper bound on the rows' camera-view squared relative screen size
 * @returns a bit per shadow layer the slot's rows can cast into
 */
const casterLayerBits = (slot: ChainSlot, first: number, maxSquared: number): number => {
	if (first >= SHADOW_LAYERS) {
		return 0;
	}
	const bits = slot.casterBits & (~0 << first);
	if (bits === 0) {
		return 0;
	}
	// Most segments are large enough for every layer. Check the
	// most restrictive cut first, then form the mask for smaller rows.
	if (maxSquared > SHADOW_LAYER_MIN_SQUARED[2]) return bits;
	return bits & (
		(maxSquared > SHADOW_LAYER_MIN_SQUARED[0] ? 1 : 0) |
		(maxSquared > SHADOW_LAYER_MIN_SQUARED[1] ? 2 : 0) |
		(maxSquared > SHADOW_LAYER_MIN_SQUARED[3] ? 8 : 0)
	);
};

/** what a resident block's selection reuses from frame to frame */
interface SelectedBlock {
	detail: boolean;
	sweeps: ReturnType<typeof sweptCentersOf>;
	/** its row groups' bounds, from `buildRowGroups`, their reaches set */
	groups: Float32Array;
	/** 1 per mirrored row */
	mirrored: Uint8Array;
	/** per chain run: its chain's drawn slots */
	allSlots: ChainSlot[][];
	/** per chain run: the slots the view's options show ({@link slotHidden}), for {@link filter} */
	slots: ChainSlot[][];
	/** the view options {@link slots} were filtered for, from {@link slotFilterKey}; -1 before the first */
	filter: number;
	/** Smallest squared screen size accepted by any shown GPU band. */
	minimum: Float64Array;
	/** per chain run: 1 when its instances draw their box while no LOD is resident */
	boxes: Uint8Array;
	/** per chain run: its chain's distance origin, for `CameraDistance` chains */
	origins: (Vec3 | null)[];
	/** per run: zero for listed rows, one for GPU culling, or {@link ORDERED_GPU_RUN} */
	gpuRuns: Uint8Array;
	/** Packed centres/sizes for long grass runs. Built only when their LOD span needs an exact scan. */
	metrics: Float32Array | null;
	/** per chain run: 1 when at least one shown slot casts shadows */
	runCasts: Uint8Array;
	/** whether any shown run in the block casts shadows */
	anyRunCasts: boolean;
	/** per chain run: OR of segment handedness bits (1 = unmirrored, 2 = mirrored) */
	runHandedness: Uint8Array;
	/** per chain run: max and min row size across segments */
	runMaxSize: Float32Array;
	runMinSize: Float32Array;
	/** Single-segment foliage runs can use their own sphere, without scanning the grass rows. */
	foliageSegments: Int32Array | null;
	/** whole-block bounding sphere `[cx, cy, cz, radius, maxRowRadius]` relative to block origin */
	blockSphere: [number, number, number, number, number];
	/** each group's rows split by chain run, from `groupSegmentsOf` */
	segments: Float32Array;
	/** per group, where its segments start; one more entry ends the last */
	groupSegments: Uint32Array;
}

/** a stand-in LOD's slots for one chain, wanted LOD and filter, as found in `frame` */
interface StandIn {
	frame: number;
	slots: ChainSlot[];
}

// classifySphere can reject a group before writing its crossing mask.
// Its rows can still shadow the view, but none need another camera test.
const OUTSIDE = -1;

/** the group {@link MeshSelector.run} hands to the GPU path, as it tested it */
interface CulledGroup {
	/** Camera planes crossing this group, zero when fully inside or OUTSIDE when rejected. */
	crossing: number;
	/** the rows of the selected range in it */
	first: number;
	end: number;
	/** the first shadow layer its bounds reach */
	layer: number;
}

// The other planes contain the group's entire swept sphere. Usually only
// one or two cut through it, for both GPU segments and CPU-listed rows.
const inCrossingPlanes = (
	planes: Float64Array,
	mask: number,
	x: number,
	y: number,
	z: number,
	radius: number,
): boolean => {
	for (; mask; mask &= mask - 1) {
		const p = (31 - Math.clz32(mask & -mask)) * 4;
		if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < -radius) {
			return false;
		}
	}
	return true;
};

/** minimum squared relative screen size a shadow-only caster must exceed for `layer` */
const minShadowLayerSquared = (layer: number): number =>
	layer === 0 ? SHADOW_LAYER_MIN_SQUARED[0] : SHADOW_LAYER_MIN_SQUARED[3];

/** whether a camera-relative sphere overlaps the sun-caster frustum or any local-light caster sphere */
const inCasterVolume = (
	casterPlanes: Float64Array,
	casterFloats: number,
	lightCasters: Float64Array,
	x: number,
	y: number,
	z: number,
	radius: number,
): boolean =>
	(casterFloats > 0 && sphereInPlanes(casterPlanes, casterFloats, x, y, z, radius)) ||
	sphereTouchesSpheres(lightCasters, x, y, z, radius);

// A long foliage run may be measured every frame. Cache only immutable
// centres and LOD sizes, so scans read 16 contiguous bytes per plant.
const foliageMetrics = ({ rowsF32, cull }: ResidentInstances): Float32Array => {
	const count = cull.length / CULL_FLOATS;
	const metrics = new Float32Array(count * 4);
	for (let i = 0; i < count; i++) {
		const at = i * ROW_WORDS;
		metrics[i * 4] = rowsF32[at + 12];
		metrics[i * 4 + 1] = rowsF32[at + 13];
		metrics[i * 4 + 2] = rowsF32[at + 14];
		metrics[i * 4 + 3] = cull[i * CULL_FLOATS + 1];
	}
	return metrics;
};

/** selects LODs and buckets instances */
export class MeshSelector {
	readonly selection: MeshSelection = {
		buckets: [],
		boxes: [],
		particles: false,
		shadowParticles: false,
		particleLayers: 0,
		moving: false,
		movingLayers: 0,
		reusable: false,
		gpu: gpuCullWork(),
	};
	#chains: readonly Chain[];
	#geometries: GeometryIndex;
	#stream: StreamManager;
	#textures: TextureRequests;
	/** Give the GPU culler one report before prefetching textures from a new candidate list. */
	#firstDraw = new WeakMap<MeshBucket, number>();
	#particles: ParticleField;
	#buckets: MeshBuckets;
	readonly #filteredSlots = Array.from({ length: 4 }, () =>
		new WeakMap<ChainSlot[], { slots: ChainSlot[]; gpu: number; casts: boolean; minimum: number }>(),
	);
	readonly #plantSlots = new WeakMap<ChainSlot[], ChainSlot[]>();
	readonly #propSlots = new WeakMap<ChainSlot[], ChainSlot[]>();
	readonly #motionSlots = new WeakMap<ChainSlot[], ChainSlot[]>();
	#frame = 0;
	/** per geometry: the frame {@link #geometryReady} last looked it up */
	#checkedFrame: Int32Array;
	/** per geometry: whether it was resident that frame */
	#ready: Uint8Array;
	/** per geometry: the highest priority it was wanted with that frame */
	#wanted: Float64Array;
	/** this frame's camera inputs, for {@link #selectRows} */
	#view: MeshView | null = null;
	#planes = new Float64Array(4 * 5);
	/** floats of {@link #planes} in use this frame */
	#planeFloats = 0;
	#allPlanes = 0;
	// Five frustum planes plus at most 2 × 3 opposing slope pairs.
	#casterPlanes = new Float64Array(4 * 11);
	/** floats of {@link #casterPlanes} in use this frame, 0 without casters */
	#casterFloats = 0;
	/** this frame's light caster spheres (`CasterVolume.lights`), camera-relative */
	#lightCasters = new Float64Array(0);
	#pending: ChainSlot[] = [];
	/**
	 * per chain, by `wanted LOD * 2 + castOnly`: the stand-in {@link #residentLod} found, and the frame it was
	 * found in. residency and the shown slots hold for the frame, and a chain that's still streaming is asked
	 * once per row or segment
	 */
	readonly #standIns: (StandIn[] | undefined)[];
	/** the block being selected's origin relative to the eye, for {@link #selectRows} */
	#ox = 0;
	#oy = 0;
	#oz = 0;
	/** the current range's 8-bit transition fade code (0 = opaque) */
	#fade = 0;
	/** Only incoming rows can hold the outgoing cover. */
	#handoff: InstanceRange['handoff'];
	/** what each resident block's selection reuses, built on its first selection */
	readonly #blocks = new WeakMap<ResidentInstances, SelectedBlock>();
	/** per chain, its reach per metre of size ({@link chainReach}), `NaN` until first asked */
	readonly #reaches: Float64Array;
	/** the group being handed to {@link #cullGroup} */
	readonly #group: CulledGroup = {
		crossing: 0,
		first: 0,
		end: 0,
		layer: 0,
	};
	/** what {@link #gpuBucket} adds, reused */
	readonly #room = { inView: 0, layers: 0, rows: 0, priority: 0 };
	/** the slots a segment's rows can reach, from {@link #cullGroup} */
	readonly #candidates: ChainSlot[] = [];
	/**
	 * the segment {@link #addSlot} adds to: its rows, handedness bits, priority, nearest row centre, whether the
	 * segment touches the view frustum, and the first shadow layer its bounds reach
	 */
	readonly #segment = { casterNear: 0, rows: 0, handedness: 0, priority: 0, nearest: 0, layer: 0, high: 0, inView: true };
	/** Scratch pairs of [first, end) rows awaiting one foliage slot slice. */
	readonly #foliageSpans: number[] = [];
	/** Material IDs are dense and immutable for this scene. The last ID is the stand-in. */
	readonly #textureSlots: ({
		indices: Uint8Array;
		feedback: Int8Array;
		frame: number;
		pixels: number;
	} | undefined)[];
	/** a slot entry's buckets, reused */
	readonly #pair: [unmirrored: number, mirrored: number] = [0, 0];
	/** the geometries asked about this frame, wanted at their highest priority once the selection is done */
	readonly #asked: number[] = [];
	/** Listed emitters keep their sorted order and shadow membership across still frames. */
	readonly #emitters: {
		block: ResidentInstances; row: number; system: number; bucket: MeshBucket;
		group: number; fade: number; distance: number; band: number | null;
	}[] = [];
	readonly #emitted = new Map<MeshBucket, { count: number; first: number }>();

	/** @param init tables and residency */
	constructor(init: MeshSelectorInit) {
		this.#chains = init.chains;
		this.#geometries = init.geometries;
		this.#stream = init.stream;
		this.#textures = new TextureRequests(init.stream, init.textures);
		this.#particles = init.particles;
		this.#buckets = new MeshBuckets(init);
		this.#textureSlots = Array.from({ length: init.looks.count + 1 });
		const count = init.geometries.count;
		this.#checkedFrame = new Int32Array(count).fill(-1);
		this.#ready = new Uint8Array(count);
		this.#wanted = new Float64Array(count);
		this.#reaches = new Float64Array(init.chains.length).fill(Number.NaN);
		this.#standIns = Array.from({ length: init.chains.length });
	}

	/**
	 * refreshes active particle emitters in place for a still view (settle/adapt frames) without re-running
	 * mesh selection. returns `false` if any emitter grew past its listed row span or casts shadows
	 *
	 * @param view the clock and camera axes
	 * @returns whether the existing selection and visible list remain valid
	 */
	refreshParticles(view: ParticleView): boolean {
		if (!this.selection.particles || this.selection.shadowParticles) {
			return false;
		}
		return this.#particles.refreshActive(++this.#frame, view);
	}

	/** Rebuild only particle lists while a stationary, fully resident scene keeps all other draws. */
	relistParticles(view: ParticleView): boolean {
		if (!this.#emitters.length || this.selection.gpu.itemCount || this.selection.moving || this.selection.boxes.length) return false;
		// A mesh and an emitter can use the same material and submesh. Only
		// replace buckets whose entire previous list was emitted here.
		for (const [bucket, { count }] of this.#emitted) {
			let total = 0;
			for (const rows of bucket.rows) total += rows.length;
			if (total !== count) return false;
		}
		const frame = ++this.#frame;
		this.#particles.beginFrame();
		this.selection.particleLayers = 0;
		for (const bucket of this.#emitted.keys()) {
			for (const rows of bucket.rows) rows.length = 0;
			bucket.distances.length = 0;
			bucket.bands.length = 0;
		}
		for (const { block, row, system, bucket, group, fade, distance, band } of this.#emitters) {
			const live = this.#particles.rows(block, row, system, frame, view);
			if (live.length) this.selection.particleLayers |= particleLayers(bucket, group);
			const rows = bucket.rows[group];
			for (const particle of live) {
				rows.push((particle | fade) >>> 0);
				if (band !== null) {
					bucket.distances.push(distance);
					bucket.bands.push(band);
				}
			}
		}
		for (const [bucket, previous] of this.#emitted) {
			let total = 0;
			for (const rows of bucket.rows) total += rows.length;
			// A newly visible material needs its normal texture requests.
			if (total && !previous.count) return false;
			previous.count = total;
			if (bucket.distances.length) sortFarToNear(bucket);
		}
		this.#particles.endFrame(view);
		return true;
	}

	/**
	 * @param ranges the instance ranges the tree traversal selected
	 * @param view camera inputs
	 * @returns buckets and box fallbacks (the same object every frame)
	 */
	run(ranges: readonly InstanceRange[], view: MeshView): MeshSelection {
		const frame = ++this.#frame;
		this.#emitters.length = 0;
		this.#emitted.clear();
		this.#particles.beginFrame();
		this.#textures.beginFrame(frame);
		const selection = this.selection;
		selection.buckets.length = 0;
		selection.boxes.length = 0;
		selection.particles = false;
		selection.shadowParticles = false;
		selection.particleLayers = 0;
		selection.moving = false;
		selection.movingLayers = 0;
		selection.reusable = view.gpuCulling && !view.motionLods;
		const work = selection.gpu;
		work.itemCount = 0;
		work.slotCount = 0;
		work.buckets.length = 0;
		this.#view = view;
		const { eye, pixelFactor, viewportHeight, minPixels, casters } = view;
		const planes = this.#planes;
		const planeFloats = Math.min(view.planes.length * 4, planes.length);
		for (let p = 0; p < planeFloats; p++) {
			planes[p] = view.planes[p >> 2][p & 3];
		}
		this.#planeFloats = planeFloats;
		this.#allPlanes = (1 << (planeFloats >> 2)) - 1;
		const casterPlanes = this.#casterPlanes;
		let casterFloats = 0;
		if (casters !== null) {
			const meshPlanes = casters.meshPlanes ?? casters.planes;
			casterFloats = Math.min(meshPlanes.length * 4, casterPlanes.length);
			for (let p = 0; p < casterFloats; p++) {
				casterPlanes[p] = meshPlanes[p >> 2][p & 3];
			}
		}
		this.#casterFloats = casterFloats;
		// the lights' caster spheres, relative to the eye like the rows
		const lightCount = Math.min((casters?.lights.length ?? 0) / 4, MAX_LIGHT_CASTERS);
		if (this.#lightCasters.length !== lightCount * 4) {
			this.#lightCasters = new Float64Array(lightCount * 4);
		}
		const lightCasters = this.#lightCasters;
		for (let s = 0; s < lightCount * 4; s += 4) {
			lightCasters[s] = (casters?.lights[s] ?? 0) - eye[0];
			lightCasters[s + 1] = (casters?.lights[s + 1] ?? 0) - eye[1];
			lightCasters[s + 2] = (casters?.lights[s + 2] ?? 0) - eye[2];
			lightCasters[s + 3] = casters?.lights[s + 3] ?? 0;
		}
		writeCullView(work, {
			planes,
			planeFloats,
			casterPlanes,
			// The GPU retains its original five-plane layout. CPU block,
			// group and segment tests also use the tighter silhouette.
			casterFloats: Math.min(casterFloats, 4 * 5),
			lightCasters,
			pixelFactor,
			viewportHeight,
			minPixels,
			shadowLayers: view.shadowLayers,
		});
		const reachScale = pixelFactor / viewportHeight;
		const detailed = view.nearDetail;
		const filter = slotFilterKey(view) | (view.motionLods ? 4 : 0) | (detailed ? 8 : 0);
		const foliageDensity = view.foliageDensity ?? 1;

		const selectSpan = (
			instances: ResidentInstances,
			block: SelectedBlock,
			ox: number,
			oy: number,
			oz: number,
			spanFirst: number,
			spanEnd: number,
		): void => {
			const groups = block.groups;
			const anyCasts = block.anyRunCasts;
			const pixelOverMin = pixelFactor / minPixels;
			for (let g = Math.floor(spanFirst / GROUP_ROWS); g * GROUP_ROWS < spanEnd; g++) {
				// each of #selectRows' rejections, tested on the group's bounds: a group that fails one holds no row
				// that passes it
				const at = g * GROUP_FLOATS;
				const gx = ox + groups[at + GroupFloat.center];
				const gy = oy + groups[at + GroupFloat.center + 1];
				const gz = oz + groups[at + GroupFloat.center + 2];
				const centersRadius = groups[at + GroupFloat.centersRadius];
				const rowRadius = groups[at + GroupFloat.rowRadius];
				const maxNearest = Math.min(rowRadius * pixelOverMin, groups[at + GroupFloat.reach] * reachScale);
				const maxCentre = maxNearest + centersRadius;
				const centre2 = gx * gx + gy * gy + gz * gz;
				if (maxNearest < 0.1 || centre2 > maxCentre * maxCentre) {
					continue;
				}
				const radius = groups[at + GroupFloat.radius];
				const coverage = classifySphere(planes, planeFloats, gx, gy, gz, radius, this.#group);
				const inView = coverage >= 0;
				if (
					!inView &&
					(!anyCasts || !inCasterVolume(casterPlanes, casterFloats, lightCasters, gx, gy, gz, radius))
				) {
					continue;
				}
				const layer =
					!anyCasts || view.shadowLayers === null
						? SHADOW_LAYERS
						: firstShadowLayer(view.shadowLayers, gx, gy, gz, radius);
				if (!inView) {
					if (layer === SHADOW_LAYERS) {
						continue;
					}
					const nearest = Math.max(Math.sqrt(centre2) - centersRadius, 0.1);
					// upper bound on any row's squared relative size: 2 · rowRadius · pixelFactor / (nearest · height)
					const maxRelative = (2 * rowRadius * pixelFactor) / (nearest * viewportHeight);
					if (radius !== Infinity && maxRelative * maxRelative <= minShadowLayerSquared(layer)) {
						continue;
					}
					this.#group.crossing = OUTSIDE;
				}
				const rowFirst = Math.max(spanFirst, g * GROUP_ROWS);
				const rowEnd = Math.min(spanEnd, (g + 1) * GROUP_ROWS);
				// a group holding moving rows has no bounds to pick its LODs by
				if (view.gpuCulling && radius !== Infinity) {
					const group = this.#group;
					group.first = rowFirst;
					group.end = rowEnd;
					group.layer = layer;
					this.#cullGroup(instances, block, g);
				} else {
					const mask = radius === Infinity ? this.#allPlanes : this.#group.crossing;
					this.#selectRows(instances, rowFirst, rowEnd, mask, block);
				}
			}
		};

		for (const range of ranges) {
			const { item, first, count, fade, handoff } = range;
			const instances = item.resident;
			if (instances?.kind !== 'instances') {
				continue;
			}
			const foliageClusters = instances.foliageClusters ?? null;
			if (foliageClusters !== null && foliageDensity <= 0) {
				continue;
			}
			this.#fade = rangeFade(range);
			this.#handoff = fade > 0 && fade < 128 ? handoff : undefined;
			const ox = (this.#ox = instances.origin[0] - eye[0]);
			const oy = (this.#oy = instances.origin[1] - eye[1]);
			const oz = (this.#oz = instances.origin[2] - eye[2]);
			const block = this.#blockOf(instances);
			if (block.filter !== filter) {
				// Several blocks can refer to the same chain. Filter its immutable
				// slots once, including when a flight switches to its motion bands.
				const visible = this.#filteredSlots[slotFilterKey(view)];
				let anyRunCasts = false;
				// Detail blocks are homogeneous. Global rows, HLOD tiers and
				// effects measured by distance retain the original selection policy.
				const nearby = detailed && block.detail;
				for (let r = 0; r < block.allSlots.length; r++) {
					const ordinary = block.origins[r] === null;
					let slots = block.allSlots[r];
					if (ordinary && slots.length > 1) {
						if (nearby && foliageClusters !== null) {
							slots = this.#plantSlots.getOrInsertComputed(slots, plantBands);
						} else if (nearby && block.runMaxSize[r] <= 0.9) {
							// Only runs of objects up to 1.8 m across get the stronger curve.
							slots = this.#propSlots.getOrInsertComputed(slots, propBands);
						}
						if (view.motionLods && foliageClusters === null && slots === block.allSlots[r]) {
							slots = this.#motionSlots.getOrInsertComputed(slots, motionBands);
						}
					}
					let shown = visible.get(slots);
					if (!shown) {
						const selected = slots.some((slot) => slotHidden(slot, view))
							? slots.filter((slot) => !slotHidden(slot, view))
							: slots;
						let gpu = 0;
						if (selected.length > 0 && selected.every((slot) => slot.gpuCullable)) {
							const ordered = selected.every((slot, i) => i === 0 || selected[i - 1].maxSquared >= slot.maxSquared);
							gpu = ordered ? ORDERED_GPU_RUN : 1;
						}
						shown = {
							slots: selected,
							minimum: selected.reduce((n, slot) => Math.min(n, slot.minSquared), Infinity),
							gpu,
							casts: selected.some((slot) => slot.castsShadows),
						};
						visible.set(slots, shown);
					}
					block.slots[r] = shown.slots;
					block.minimum[r] = shown.minimum;
					block.gpuRuns[r] = ordinary ? shown.gpu : 0;
					block.runCasts[r] = shown.casts ? 1 : 0;
					anyRunCasts ||= shown.casts;
				}
				block.anyRunCasts = anyRunCasts;
				block.filter = filter;
			}
			const end = first + count;
			if (block.sweeps || instances.motions) this.#trackMotion(instances, block, first, end, view);
			if (foliageClusters !== null && view.gpuCulling) {
				if (this.#cullFoliageBlock(instances, block, first, end, foliageClusters, foliageDensity)) {
					continue;
				}
			}
			if (foliageClusters !== null && foliageDensity < 1) {
				for (let c = 0; c < foliageClusters.length; c += 3) {
					const cFirst = foliageClusters[c];
					const cCount = foliageClusters[c + 1];
					if (cFirst >= end || cFirst + cCount <= first) {
						continue;
					}
					SPARSITY_U32[0] = foliageClusters[c + 2];
					const keepRatio = Math.min(1, Math.max(0.01, SPARSITY_F32[0] * foliageDensity));
					const keep = Math.min(cCount, Math.ceil(cCount * keepRatio));
					const spanFirst = Math.max(first, cFirst);
					const spanEnd = Math.min(end, cFirst + keep);
					if (spanFirst < spanEnd) {
						selectSpan(instances, block, ox, oy, oz, spanFirst, spanEnd);
					}
				}
			} else {
				selectSpan(instances, block, ox, oy, oz, first, end);
			}
		}

		this.#particles.endFrame(view.particles);
		// More than one chain can contribute to the same bucket. Its final
		// mask is only known once every slot has been listed.
		for (const [bucket, { first }] of this.#emitted) {
			selection.particleLayers |= particleLayers(bucket, first);
		}
		this.#wantAsked();
		const texturePixels = 2 ** -view.textureBias;
		const now = performance.now();
		let reviewing: boolean | undefined;
		for (const bucket of selection.buckets) {
			const look = bucket.look;
			if (bucket.distances.length > 0) {
				sortFarToNear(bucket);
			}
			const gpu = bucket.gpu;
			// A particle emitter can have a bucket but no live rows on this frame.
			if (gpu === null && bucket.rows.every((rows) => rows.length === 0)) {
				continue;
			}
			const decal = look.queue === 'litDecal';
			const reports = decal ? !view.mips?.projectDecals : sampledInMainPass(look);
			const mips = reports ? view.mips : null;
			const feedback = gpu?.feedback;
			const recent = view.mips !== null && feedback != null && now - feedback.time < 250;
			const sampled = mips !== null && mips.steps(bucket.material, 0) >= 0;
			const candidate = mips !== null && !sampled && canWaitForSample(bucket);
			// a draw waiting for its own texture also has zero indirect rows.
			// only count that as evidence when the draw could already run.
			const canDraw = look.queue === 'cutout'
				? !(look.flags & (LookFlags.Erosion | LookFlags.Unlit)) && !this.#textures.waitingForMask(alphaTextureOf(look))
				: candidate;
			const offscreen =
				gpu !== null && (gpu.rows === 0 || (recent && feedback.rows === 0 && canDraw && !sampled));
			if (offscreen && recent && feedback.casters === 0) {
				continue;
			}
			if (bucket.castOnly || offscreen) {
				// a shadow needs only the texture holding the alpha it's cut out by
				const alpha = look.queue === 'cutout' ? alphaTextureOf(look) : null;
				if (alpha !== null) {
					const slot = (look.flags & LookFlags.AlphaNormal) !== 0 ? 1 : 0;
					const pixels = bucket.pixels * (bucket.castOnly || gpu?.rows === 0 ? 1 : CASTER_PRIORITY);
					this.#textures.forPixels(alpha, pixels * texturePixels, look.uvScales[slot], pixels);
				}
				continue;
			}
			if (look.queue === 'cutout' && this.#stream.visibility.pending) {
				this.#stream.foregroundCutout(bucket.geometry.blob, alphaTextureOf(look), bucket.pixels);
			}
			if (candidate) {
				reviewing ??= this.#stream.visibility.reviewMips(mips, now);
				if (reviewing && look.queue === 'opaque') {
					continue;
				}
			}
			if (candidate && look.queue === 'opaque' && this.#stream.visibility.awaitingFeedback) {
				const first = this.#firstDraw.get(bucket);
				if (first === undefined) {
					this.#firstDraw.set(bucket, now);
					continue;
				}
				if (now - first < 140) {
					continue;
				}
			}
			const alphaOnly = candidate && reviewing && look.queue === 'cutout';
			const alpha = look.queue === 'cutout' ? alphaTextureOf(look) : null;
			let activeSlots = this.#textureSlots[bucket.material];
			if (activeSlots === undefined) {
				const indices: number[] = [];
				for (let i = 0; i < look.textures.length; i++) {
					if (look.textures[i] !== null) {
						indices.push(i);
					}
				}
				// UV feedback mapping depends on the material, never on the camera.
				const feedback = Int8Array.from(indices, (i) => feedbackSet(look, i));
				activeSlots = { indices: Uint8Array.from(indices), feedback, frame: -1, pixels: 0 };
				this.#textureSlots[bucket.material] = activeSlots;
			}
			// Without mip feedback the largest footprint wins for all buckets of
			// a material. With feedback keep separate alpha-only requests.
			if (mips === null || sampled || look.queue === 'opaque') {
				if (activeSlots.frame === frame && bucket.pixels <= activeSlots.pixels) {
					continue;
				}
				activeSlots.frame = frame;
				activeSlots.pixels = bucket.pixels;
			}
			const indices = activeSlots.indices;
			for (let k = 0; k < indices.length; k++) {
				const i = indices[k];
				const texture = look.textures[i];
				if (texture === null || (alphaOnly && texture !== alpha)) {
					continue;
				}
				const set = activeSlots.feedback[k];
				if (mips === null || set < 0) {
					this.#textures.forPixels(texture, bucket.pixels * texturePixels, look.uvScales[i], bucket.pixels);
					continue;
				}
				const steps = mips.steps(bucket.material, set);
				const scale = decal ? 1 : look.uvScales[i === Slot.ParallaxNoise ? Slot.Parallax : i];
				if (steps < 0) {
					// a visible, sampled material always outranks speculative tails.
					this.#textures.forUnseen(
						texture,
						bucket.pixels * texturePixels,
						scale,
						bucket.pixels * CASTER_PRIORITY,
						(look.queue === 'opaque' && this.#stream.visibility.outdoor) ||
							(this.#stream.visibility.wuling && candidate && look.queue === 'cutout' && texture !== alpha),
					);
				} else {
					this.#textures.forFootprint(texture, steps, scale, view.textureBias, bucket.pixels * 2);
				}
			}
			if (look.volumeTexture !== null) {
				this.#textures.whole(look.volumeTexture, '3d', bucket.pixels);
			}
		}
		const visibility = this.#stream.visibility;
		this.#textures.flush({
			cruiseTime: visibility.cruising ? now : undefined,
			flyby: visibility.flyby,
			lastPan: visibility.lastPan,
			foregroundPending: visibility.pending,
		});
		this.#buckets.prune(frame);
		return selection;
	}

	// A tree reference can include a whole city's spinning props. Test the
	// swept sphere (not this pose) so an offscreen rotor can still cast or
	// come into view without the camera waking the selector again.
	#trackMotion(instances: ResidentInstances, block: SelectedBlock, first: number, end: number, view: MeshView): void {
		const selection = this.selection;
		if (instances.motions != null) {
			// Keyframed clips have no swept bounds.
			selection.reusable = false;
			selection.moving = true;
			selection.movingLayers = (1 << SHADOW_LAYERS) - 1;
			return;
		}
		if (!block.sweeps) return;
		const { pixelFactor, viewportHeight, minPixels, shadowLayers } = view;
		for (const [row, center] of block.sweeps) {
			if (row < first || row >= end) continue;
			const x = this.#ox + center[0];
			const y = this.#oy + center[1];
			const z = this.#oz + center[2];
			const radius = instances.cull[row * CULL_FLOATS];
			const reach = radius + center[3];
			const visible = sphereInPlanes(this.#planes, this.#planeFloats, x, y, z, reach);
			if (!visible && !inCasterVolume(this.#casterPlanes, this.#casterFloats, this.#lightCasters, x, y, z, reach)) continue;
			const nearest = Math.max(0.1, Math.sqrt(x * x + y * y + z * z) - center[3]);
			if (radius * pixelFactor < nearest * minPixels) continue;
			const run = firstRunAt(instances.runs, row) / 3;
			const slots = block.slots[run];
			if (!slots.length) continue;
			const size = instances.cull[row * CULL_FLOATS + 1];
			const upper = (2 * size * pixelFactor / (nearest * viewportHeight)) ** 2;
			if (block.origins[run] === null && !slots.some((s) => s.minSquared < upper)) continue;
			const layer = shadowLayers && block.runCasts[run]
				? firstShadowLayer(shadowLayers, x, y, z, reach) : SHADOW_LAYERS;
			let bits = 0;
			for (const slot of slots) bits |= casterLayerBits(slot, layer, upper);
			selection.movingLayers |= bits;
			selection.moving ||= visible || bits !== 0 || sphereTouchesSpheres(this.#lightCasters, x, y, z, reach);
		}
	}

	/** @returns what the block's selection reuses, built on first use */
	#blockOf(instances: ResidentInstances): SelectedBlock {
		let block = this.#blocks.get(instances);
		if (block !== undefined) {
			return block;
		}
		const runs = instances.runs;
		const runCount = runs.length / 3;
		const allSlots: ChainSlot[][] = [];
		const boxes = new Uint8Array(runCount);
		const origins: (Vec3 | null)[] = [];
		for (let r = 0; r < runCount; r++) {
			const chain = runs[r * 3];
			allSlots.push(this.#buckets.slots(chain));
			boxes[r] = this.#buckets.drawsBox(chain) ? 1 : 0;
			origins.push(this.#chains[chain].distanceOrigin);
		}
		// the worker bounded the rows; how far each group draws takes the chains' slots, which only this has
		const { groups, mirrored, segments, groupSegments } = instances.bounds;
		setGroupReaches(instances.bounds, runs, (chain) => this.#reach(chain));
		const foliageSegments = instances.foliageClusters && runCount > 1 ? new Int32Array(runCount).fill(-1) : null;
		const runHandedness = new Uint8Array(runCount);
		const runMaxSize = new Float32Array(runCount);
		const runMinSize = new Float32Array(runCount).fill(Infinity);
		for (let at = 0; at < segments.length; at += SEGMENT_FLOATS) {
			const r = segments[at + SegmentFloat.run];
			if (foliageSegments && runs[r * 3 + 2] === segments[at + SegmentFloat.end] - segments[at + SegmentFloat.first]) {
				foliageSegments[r] = at;
			}
			runHandedness[r] |= segments[at + SegmentFloat.handedness];
			const hi = segments[at + SegmentFloat.maxSize];
			const lo = segments[at + SegmentFloat.minSize];
			if (hi > runMaxSize[r]) {
				runMaxSize[r] = hi;
			}
			if (lo < runMinSize[r]) {
				runMinSize[r] = lo;
			}
		}
		// whole-block bounding sphere enclosing every group sphere (used by the GPU foliage fast path)
		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		let maxRowRadius = 0;
		for (let at = 0; at < groups.length; at += GROUP_FLOATS) {
			const r = groups[at + GroupFloat.radius];
			if (!Number.isFinite(r)) {
				maxRowRadius = Infinity;
				break;
			}
			const cx = groups[at + GroupFloat.center];
			const cy = groups[at + GroupFloat.center + 1];
			const cz = groups[at + GroupFloat.center + 2];
			if (cx - r < minX) {
				minX = cx - r;
			}
			if (cy - r < minY) {
				minY = cy - r;
			}
			if (cz - r < minZ) {
				minZ = cz - r;
			}
			if (cx + r > maxX) {
				maxX = cx + r;
			}
			if (cy + r > maxY) {
				maxY = cy + r;
			}
			if (cz + r > maxZ) {
				maxZ = cz + r;
			}
			const rr = groups[at + GroupFloat.rowRadius];
			if (rr > maxRowRadius) {
				maxRowRadius = rr;
			}
		}
		const blockSphere: [number, number, number, number, number] =
			Number.isFinite(maxRowRadius) && minX <= maxX
				? [
						(minX + maxX) * 0.5,
						(minY + maxY) * 0.5,
						(minZ + maxZ) * 0.5,
						Math.hypot((maxX - minX) * 0.5, (maxY - minY) * 0.5, (maxZ - minZ) * 0.5),
						maxRowRadius,
					]
				: [0, 0, 0, Infinity, Infinity];
		// Detail blocks are homogeneous. Only HLOD blocks can mix row kinds.
		const { rowsF32 } = instances;
		const words = new Uint32Array(rowsF32.buffer, rowsF32.byteOffset, rowsF32.length);
		block = {
			detail: (words[RowWord.info] & 7) === RowKind.Detail,
			sweeps: sweptCentersOf(instances.spins, instances.rides),
			groups,
			mirrored,
			allSlots,
			slots: allSlots.slice(),
			minimum: new Float64Array(runCount),
			filter: -1,
			boxes,
			origins,
			gpuRuns: new Uint8Array(runCount),
			metrics: null,
			runCasts: new Uint8Array(runCount),
			anyRunCasts: false,
			foliageSegments,
			runHandedness,
			runMaxSize,
			runMinSize,
			blockSphere,
			segments,
			groupSegments,
		};
		this.#blocks.set(instances, block);
		return block;
	}

	/** @returns the chain's reach per metre of size, over every slot it may draw */
	#reach(chain: number): number {
		let reach = this.#reaches[chain];
		if (Number.isNaN(reach)) {
			let minSquared: number | null = null;
			for (const slot of this.#buckets.slots(chain)) {
				minSquared = minSquared === null ? slot.minSquared : Math.min(minSquared, slot.minSquared);
			}
			reach = chainReach(minSquared, this.#chains[chain].distanceOrigin !== null);
			this.#reaches[chain] = reach;
		}
		return reach;
	}

	/**
	 * whole-block GPU fast path for `.fol` grass blocks: tests the tile sphere once, checks each chain run's
	 * geometry readiness and reserves its bucket once, then emits 64-row GPU cull items sharing one slot slice.
	 * returns `false` if any run cannot use the GPU path (e.g. still streaming geometry with boxes enabled).
	 */
	#cullFoliageBlock(
		instances: ResidentInstances,
		block: SelectedBlock,
		first: number,
		end: number,
		foliageClusters: Uint32Array,
		foliageDensity: number,
	): boolean {
		const view = this.#view;
		if (view === null) {
			return false;
		}
		const [bcx, bcy, bcz, bRadius, maxRowRadius] = block.blockSphere;
		if (!Number.isFinite(bRadius)) {
			return false;
		}
		const bx = this.#ox + bcx;
		const by = this.#oy + bcy;
		const bz = this.#oz + bcz;
		const centre = Math.hypot(bx, by, bz);
		const nearest = Math.max(centre - bRadius, 0.1);
		const { pixelFactor, viewportHeight, minPixels } = view;
		if ((maxRowRadius * pixelFactor) / nearest < minPixels) {
			return true;
		}
		const coverage = classifySphere(this.#planes, this.#planeFloats, bx, by, bz, bRadius);
		const inView = coverage >= 0;
		if (
			!inView &&
			!inCasterVolume(this.#casterPlanes, this.#casterFloats, this.#lightCasters, bx, by, bz, bRadius)
		) {
			return true;
		}
		const blockLayer =
			view.shadowLayers === null ? SHADOW_LAYERS : firstShadowLayer(view.shadowLayers, bx, by, bz, bRadius);
		if (!inView && blockLayer === SHADOW_LAYERS) {
			return true;
		}
		const runs = instances.runs;
		const runCount = runs.length / 3;
		for (let r = 0; r < runCount; r++) {
			if (block.gpuRuns[r] === 0) {
				return false;
			}
		}

		const inside = coverage > 0;
		const castOnly = !inView;
		const far = Math.max(centre + bRadius, 0.1);
		const work = this.selection.gpu;
		const frame = this.#frame;
		const checkedFrame = this.#checkedFrame;
		const readyArr = this.#ready;
		const wantedArr = this.#wanted;
		const candidates = this.#candidates;
		const itemFlags = (inside ? ItemFlags.Inside : 0) | (this.#fade << ITEM_FADE_SHIFT);
		let cluster = 0;

		for (let r = 0; r < runCount; r++) {
			const runFirst = Math.max(first, runs[r * 3 + 1]);
			const runEnd = Math.min(end, runs[r * 3 + 1] + runs[r * 3 + 2]);
			if (runFirst >= runEnd) {
				continue;
			}
			if (castOnly && block.runCasts[r] === 0) {
				continue;
			}
			const at = block.foliageSegments?.[r] ?? -1;
			let x = bx;
			let y = by;
			let z = bz;
			let radius = bRadius;
			let runLayer = blockLayer;
			let runVisible = inView;
			let nearRun = nearest;
			let farRun = far;
			if (at >= 0) {
				const segments = block.segments;
				x = this.#ox + segments[at + SegmentFloat.center];
				y = this.#oy + segments[at + SegmentFloat.center + 1];
				z = this.#oz + segments[at + SegmentFloat.center + 2];
				radius = segments[at + SegmentFloat.radius];
				if (inView && !inside) {
					runVisible = sphereInPlanes(this.#planes, this.#planeFloats, x, y, z, radius);
				}
				// Only reject an entire species when none of its plants can reach
				// the five GPU caster planes or any local shadow sphere.
				if (!runVisible && (!block.runCasts[r] ||
					!inCasterVolume(this.#casterPlanes, Math.min(this.#casterFloats, 4 * 5), this.#lightCasters, x, y, z, radius))) {
					continue;
				}
				if (view.shadowLayers && blockLayer < SHADOW_LAYERS) {
					runLayer = firstShadowLayer(view.shadowLayers, x, y, z, radius, blockLayer);
				}
				if (!runVisible && runLayer === SHADOW_LAYERS) {
					continue;
				}
				const distance = Math.sqrt(x * x + y * y + z * z);
				const spread = segments[at + SegmentFloat.centersRadius];
				nearRun = Math.max(0.1, distance - spread);
				farRun = Math.max(0.1, distance + spread);
			}
			// Inside a foliage block the nearest point on its sphere can be at
			// the eye even when every tree is distant. Measure these runs,
			// plus short runs sharing a tile with plants of unrelated sizes.
			const metricScale = (2 * pixelFactor) / viewportHeight;
			let largest: number;
			let low: number;
			if (nearRun <= block.runMaxSize[r] || (runCount > 1 && runEnd - runFirst <= GROUP_ROWS)) {
				if (!block.metrics && runEnd - runFirst > GROUP_ROWS) {
					block.metrics = foliageMetrics(instances);
				}
				this.#relativeBounds(instances, runFirst, runEnd, block.metrics);
				largest = Math.sqrt(this.#relative.max) * metricScale;
				low = (this.#relative.min * metricScale * metricScale) / BAND_SLACK;
			} else {
				largest = (block.runMaxSize[r] * metricScale) / nearRun;
				const smallest = (block.runMinSize[r] * metricScale) / farRun;
				low = (smallest * smallest) / BAND_SLACK;
			}
			const high = largest * largest * BAND_SLACK;
			if (!runVisible && high <= minShadowLayerSquared(runLayer)) {
				continue;
			}
			const scale = runVisible ? 1 : CASTER_PRIORITY;
			const priority = largest * viewportHeight * scale;
			const slots = block.slots[r];
			let count = 0;
			let ready = true;
			for (let i = 0; i < slots.length; i++) {
				const slot = slots[i];
				if (slot.maxSquared < low || slot.minSquared >= high || (!runVisible && !slot.castsShadows)) {
					continue;
				}
				candidates[count++] = slot;
				if (runVisible && (slots.length > 1 || this.#handoff) && this.#maskPending(slot)) ready = false;
				const slotPriority = Math.min(priority, bandPixels(slot, viewportHeight) * scale);
				const geom = slot.geometry;
				if (checkedFrame[geom] === frame) {
					if (slotPriority > wantedArr[geom]) {
						wantedArr[geom] = slotPriority;
					}
					if (readyArr[geom] === 0) {
						ready = false;
					}
				} else if (
					!this.#geometryReady(
						geom,
						slotPriority,
						frame,
						x,
						y,
						z,
						radius,
						slot.castsShadows ? runLayer : SHADOW_LAYERS,
						runVisible,
					)
				) {
					ready = false;
				}
			}
			if (count === 0) {
				continue;
			}
			if (!ready && (!runVisible || (!block.boxes[r] && slots.length === 1))) continue;

			// gather row spans for this run (single span at full density, thinned cluster spans when < 1)
			const spans = this.#foliageSpans;
			let spanCount = 0;
			let totalRows = 0;
			if (foliageDensity < 1) {
				// Runs and foliage clusters are both in row order. A cluster can
				// straddle a range boundary, so advance only past complete ones.
				while (cluster < foliageClusters.length && foliageClusters[cluster] + foliageClusters[cluster + 1] <= runFirst) {
					cluster += 3;
				}
				for (let c = cluster; c < foliageClusters.length && foliageClusters[c] < runEnd; c += 3) {
					const cFirst = foliageClusters[c];
					const cCount = foliageClusters[c + 1];
					SPARSITY_U32[0] = foliageClusters[c + 2];
					const keepRatio = Math.min(1, Math.max(0.01, SPARSITY_F32[0] * foliageDensity));
					const keep = Math.min(cCount, Math.ceil(cCount * keepRatio));
					const sFirst = Math.max(runFirst, cFirst);
					const sEnd = Math.min(runEnd, cFirst + keep);
					if (sFirst < sEnd) {
						spans[spanCount++] = sFirst;
						spans[spanCount++] = sEnd;
						totalRows += sEnd - sFirst;
					}
				}
			} else {
				spans[spanCount++] = runFirst;
				spans[spanCount++] = runEnd;
				totalRows = runEnd - runFirst;
			}
			if (totalRows === 0) {
				continue;
			}
			if (!ready) {
				// Preserve the chosen foliage density when switching to resident LODs.
				for (let i = 0; i < spanCount; i += 2) {
					this.#selectRows(instances, spans[i], spans[i + 1], inside ? 0 : this.#allPlanes, block, r * 3);
				}
				continue;
			}

			const segment = this.#segment;
			segment.casterNear = centre - bRadius;
			segment.rows = totalRows;
			segment.handedness = block.runHandedness[r];
			segment.priority = priority;
			segment.nearest = nearRun;
			segment.layer = runLayer;
			segment.high = high;
			segment.inView = runVisible;

			// emit the first chunk via addItem + #addSlot (reserving bucket room for all `totalRows`), then
			// share its slot slice across all remaining 64-row chunks
			const firstSpanStart = spans[0];
			const firstSpanEnd = spans[1];
			const firstChunk = Math.min(GROUP_ROWS, firstSpanEnd - firstSpanStart);
			const itemIndex = work.itemCount;
			addItem(work, instances.alloc.start + firstSpanStart, firstChunk, itemFlags);
			for (let i = 0; i < count; i++) {
				this.#addSlot(candidates[i], candidates[i]);
			}
			const slotFirst = work.items[itemIndex * ITEM_WORDS + 2];
			const slotCount = work.items[itemIndex * ITEM_WORDS + 3];
			if (slotCount === 0) {
				work.itemCount--;
				continue;
			}
			for (let pos = firstSpanStart + firstChunk; pos < firstSpanEnd; pos += GROUP_ROWS) {
				addItemWithSlots(
					work,
					instances.alloc.start + pos,
					Math.min(GROUP_ROWS, firstSpanEnd - pos),
					itemFlags,
					slotFirst,
					slotCount,
				);
			}
			for (let sp = 2; sp < spanCount; sp += 2) {
				const sFirst = spans[sp];
				const sEnd = spans[sp + 1];
				for (let pos = sFirst; pos < sEnd; pos += GROUP_ROWS) {
					addItemWithSlots(
						work,
						instances.alloc.start + pos,
						Math.min(GROUP_ROWS, sEnd - pos),
						itemFlags,
						slotFirst,
						slotCount,
					);
				}
			}
		}
		return true;
	}

	/**
	 * hands the rows of {@link #group} (group `g` of the block) to the GPU, a segment at a time: it picks the
	 * slots whose LOD bands the segment's rows can reach from the group's distances and the rows' sizes, and
	 * requests their geometry. a LOD with a slot not resident is drawn by the nearest resident LOD's slots in
	 * its band, as {@link #selectRows} picks stand-ins. a segment of a run the GPU can't cull, or of rows that
	 * would draw their box, goes through {@link #selectRows}
	 */
	#cullGroup(instances: ResidentInstances, block: SelectedBlock, g: number): void {
		const view = this.#view;
		if (view === null) {
			return;
		}
		const group = this.#group;
		const groupFirst = group.first;
		const groupEnd = group.end;
		const crossing = group.crossing;
		const groupInside = crossing === 0;
		const groupInView = crossing !== OUTSIDE;
		const groupLayer = group.layer;
		const groupCastOnly = !groupInView;
		const { pixelFactor, viewportHeight, shadowLayers } = view;
		const metricScale = (2 * pixelFactor) / viewportHeight;
		const ox = this.#ox;
		const oy = this.#oy;
		const oz = this.#oz;
		const planes = this.#planes;
		const casterPlanes = this.#casterPlanes;
		const casterFloats = this.#casterFloats;
		const lightCasters = this.#lightCasters;
		const checkedFrame = this.#checkedFrame;
		const readyArr = this.#ready;
		const wantedArr = this.#wanted;
		const work = this.selection.gpu;
		const frame = this.#frame;
		const segments = block.segments;
		const runCasts = block.runCasts;
		const gpuRuns = block.gpuRuns;
		const blockSlots = block.slots;
		const blockBoxes = block.boxes;
		const candidates = this.#candidates;
		const segment = this.#segment;
		const allocStart = instances.alloc.start;
		const itemFlags = (groupInside ? ItemFlags.Inside : 0) | (this.#fade << ITEM_FADE_SHIFT);
		const segFirstIndex = block.groupSegments[g];
		const segEnd = block.groupSegments[g + 1];
		// Both row-group and segment bounds enclose the same swept centres
		// with the same padding when the group contains just one run.
		const whole = segFirstIndex + 1 === segEnd;
		// A shared HLOD block can contribute many tiny ranges within one
		// group. Its segments are ordered, exhaustive, and never overlap.
		let start = segFirstIndex;
		if (!whole && groupFirst > g * GROUP_ROWS) {
			let hi = segEnd;
			while (start < hi) {
				const mid = (start + hi) >>> 1;
				if (segments[mid * SEGMENT_FLOATS + SegmentFloat.end] <= groupFirst) {
					start = mid + 1;
				} else {
					hi = mid;
				}
			}
		}
		for (let s = start; s < segEnd; s++) {
			const at = s * SEGMENT_FLOATS;
			const segFirst = segments[at + SegmentFloat.first];
			if (segFirst >= groupEnd) {
				break;
			}
			const first = groupFirst > segFirst ? groupFirst : segFirst;
			const segLast = segments[at + SegmentFloat.end];
			const end = groupEnd < segLast ? groupEnd : segLast;
			const run = segments[at + SegmentFloat.run];
			const slots = blockSlots[run];
			if (slots.length === 0 || (groupCastOnly && runCasts[run] === 0)) {
				continue;
			}
			if (gpuRuns[run] === 0) {
				this.#selectRows(instances, first, end, crossing, block, run * 3);
				continue;
			}
			// the metric's widest range over the segment's rows: the largest nearest, the smallest farthest
			const sx = ox + segments[at + SegmentFloat.center];
			const sy = oy + segments[at + SegmentFloat.center + 1];
			const sz = oz + segments[at + SegmentFloat.center + 2];
			// Use an upper bound for the whole segment before testing each
			// caster volume. The exact per-row LOD tests still run on the GPU.
			const centre = Math.sqrt(sx * sx + sy * sy + sz * sz);
			const centersRadius = segments[at + SegmentFloat.centersRadius];
			const nearest = centre - centersRadius > 0.1 ? centre - centersRadius : 0.1;
			const upper = (segments[at + SegmentFloat.maxSize] * metricScale) / nearest;
			if (upper * upper * BAND_SLACK <= block.minimum[run]) continue;
			const segRadius = segments[at + SegmentFloat.radius];
			// A group entirely off screen can touch a light with just one
			// segment. Match the GPU caster test before fetching its siblings.
			const segInView = groupInView && (whole || groupInside || inCrossingPlanes(planes, crossing, sx, sy, sz, segRadius));
			if (
				!segInView &&
				(runCasts[run] === 0 ||
					(!whole && !inCasterVolume(casterPlanes, casterFloats, lightCasters, sx, sy, sz, segRadius)))
			) {
				continue;
			}
			const castOnly = !segInView;
			// the segment's own sphere reaches fewer layers than its group's (skip for non-casting runs)
			const segmentLayer =
				runCasts[run] === 0 || groupLayer === SHADOW_LAYERS || shadowLayers === null
					? SHADOW_LAYERS
					: whole ? groupLayer : firstShadowLayer(shadowLayers, sx, sy, sz, segRadius, groupLayer);
			if (castOnly && (segmentLayer === SHADOW_LAYERS ||
				(!this.#stream.visibility.castsIntoView(sx, sy, sz, segRadius) &&
					!sphereTouchesSpheres(lightCasters, sx, sy, sz, segRadius)))) {
				continue;
			}
			const far = centre + centersRadius > 0.1 ? centre + centersRadius : 0.1;
			let largest = upper;
			let low: number;
			// Pair sizes with their own distances when multiple bands could
			// overlap. A large distant row and small near row can fool both bounds.
			if (centersRadius > centre * LOOSE_SEGMENT ||
				(end > first + 1 && slots.length > 1 && !block.sweeps)) {
				this.#checkPose(block, first, end);
				this.#relativeBounds(instances, first, end);
				largest = Math.sqrt(this.#relative.max) * metricScale;
				low = (this.#relative.min * metricScale * metricScale) / BAND_SLACK;
			} else {
				const smallest = (segments[at + SegmentFloat.minSize] * metricScale) / far;
				low = (smallest * smallest) / BAND_SLACK;
			}
			const high = largest * largest * BAND_SLACK;
			if (castOnly && high <= minShadowLayerSquared(segmentLayer)) {
				continue;
			}
			const scale = castOnly ? CASTER_PRIORITY : 1;
			const priority = largest * viewportHeight * scale;
			segment.casterNear = centre - segRadius;
			// fast path for single-slot chains (~60% of chains): avoids candidate/LOD loops and #needsBox
			if (slots.length === 1) {
				const slot = slots[0];
				if (slot.maxSquared < low || slot.minSquared >= high) {
					continue;
				}
				const cap = slot.maxRelative * viewportHeight * scale;
				const slotPriority = priority < cap ? priority : cap;
				const geom = slot.geometry;
				let isReady = true;
				if (checkedFrame[geom] === frame) {
					if (slotPriority > wantedArr[geom]) {
						wantedArr[geom] = slotPriority;
					}
					if (readyArr[geom] === 0) {
						isReady = false;
					}
				} else if (
					!this.#geometryReady(
						geom,
						slotPriority,
						frame,
						sx,
						sy,
						sz,
						segRadius,
						slot.castsShadows ? segmentLayer : SHADOW_LAYERS,
						segInView,
					)
				) {
					isReady = false;
				}
				if (!isReady || (!castOnly && this.#handoff && this.#maskPending(slot))) {
					if (blockBoxes[run] === 1 && !castOnly) {
						this.#selectRows(instances, first, end, crossing, block, run * 3);
					}
					continue;
				}
				const rows = end - first;
				const inViewRows = segInView && !slot.shadowOnly ? rows : 0;
				const layers = casterLayerBits(slot, segmentLayer, high < slot.maxSquared ? high : slot.maxSquared);
				if (inViewRows === 0 && layers === 0) {
					continue;
				}
				const room = this.#room;
				room.inView = inViewRows;
				room.layers = layers;
				room.rows = rows;
				room.priority = slotPriority;
				segment.nearest = nearest;
				const handedness = segments[at + SegmentFloat.handedness];
				const buckets = this.#pair;
				buckets[0] = (handedness & 1) === 0 ? NO_BUCKET : this.#gpuBucket(slot, 0, room);
				buckets[1] = (handedness & 2) === 0 ? NO_BUCKET : this.#gpuBucket(slot, 1, room);
				addItem(work, allocStart + first, rows, itemFlags);
				addSlot(work, slot, slot.gpuFlags, buckets);
				continue;
			}
			let count = 0;
			let ready = true;
			let masked = false;
			for (let i = 0; i < slots.length; i++) {
				const slot = slots[i];
				if (slot.maxSquared < low) {
					if (gpuRuns[run] === ORDERED_GPU_RUN) {
						break;
					}
					continue;
				}
				if (slot.minSquared >= high || (castOnly && !slot.castsShadows)) {
					continue;
				}
				candidates[count++] = slot;
				if (!masked && !castOnly && this.#maskPending(slot)) masked = true;
				const cap = slot.maxRelative * viewportHeight * scale;
				const slotPriority = priority < cap ? priority : cap;
				const geom = slot.geometry;
				if (checkedFrame[geom] === frame) {
					if (slotPriority > wantedArr[geom]) {
						wantedArr[geom] = slotPriority;
					}
					if (readyArr[geom] === 0) {
						ready = false;
					}
				} else if (
					!this.#geometryReady(
						geom,
						slotPriority,
						frame,
						sx,
						sy,
						sz,
						segRadius,
						slot.castsShadows ? segmentLayer : SHADOW_LAYERS,
						segInView,
					)
				) {
					ready = false;
				}
			}
			if (count === 0) {
				continue;
			}
			// rows with no LOD resident draw their box, which only listed rows can
			const chain = instances.runs[run * 3];
			if (masked || (!ready && blockBoxes[run] === 1 && !castOnly && this.#needsBox(chain, slots, count))) {
				this.#selectRows(instances, first, end, crossing, block, run * 3);
				continue;
			}
			const rows = end - first;
			addItem(work, allocStart + first, rows, itemFlags);
			segment.rows = rows;
			segment.handedness = segments[at + SegmentFloat.handedness];
			segment.priority = priority;
			segment.nearest = nearest;
			segment.layer = segmentLayer;
			segment.high = high;
			segment.inView = segInView;
			if (ready) {
				for (let c = 0; c < count; c++) {
					this.#addSlot(candidates[c], candidates[c]);
				}
			} else {
				for (let c = 0; c < count; c++) {
					const lod = candidates[c].lod;
					if (this.#seenLod(count, c)) {
						continue;
					}
					let lodReady = true;
					for (let d = c; d < count; d++) {
						if (candidates[d].lod === lod && readyArr[candidates[d].geometry] === 0) {
							lodReady = false;
						}
					}
					if (lodReady) {
						for (let d = c; d < count; d++) {
							if (candidates[d].lod === lod) {
								this.#addSlot(candidates[d], candidates[d]);
							}
						}
						continue;
					}
					// the stand-in's slots draw in the band of the LOD they stand in for
					const standIns = this.#residentLod(chain, slots, lod, { castOnly });
					const band = candidates[c];
					for (let p = 0; p < standIns; p++) {
						this.#addSlot(band, this.#pending[p]);
					}
				}
			}
			// drop the item if every slot was culled (e.g. out-of-view segment below shadow size thresholds)
			if (work.items[(work.itemCount - 1) * ITEM_WORDS + 3] === 0) {
				work.itemCount--;
			}
		}
	}

	// Per-row LOD refinements and CPU-listed draws use this pose, unlike
	// GPU groups selected from the full orbit or path. Never replay them
	// if even one of the measured rows can move.
	#checkPose(block: SelectedBlock, first: number, end: number): void {
		if (block.sweeps && this.selection.reusable) {
			for (const row of block.sweeps.keys()) {
				if (row >= first && row < end) {
					this.selection.reusable = false;
					break;
				}
			}
		}
	}

	readonly #relative = { min: 0, max: 0 };

	// Wide segments already have to scan their rows for the highest LOD.
	// Bound the other end in the same pass. Mixing the smallest instance
	// with a different row's farthest point can fetch unused lower models.
	#relativeBounds(instances: ResidentInstances, first: number, end: number, packed?: Float32Array | null): void {
		const f32 = packed ?? instances.rowsF32;
		const cull = packed ?? instances.cull;
		const stride = packed ? 4 : ROW_WORDS;
		const step = packed ? 4 : CULL_FLOATS;
		const base = packed ? 0 : 12;
		const sizeOffset = packed ? 3 : 1;
		const ox = this.#ox;
		const oy = this.#oy;
		const oz = this.#oz;
		let smallest = Infinity;
		let largest = 0;
		for (let i = first; i < end; i++) {
			const at = i * stride + base;
			const x = ox + f32[at];
			const y = oy + f32[at + 1];
			const z = oz + f32[at + 2];
			const size = cull[i * step + sizeOffset];
			const distanceSquared = Math.max(x * x + y * y + z * z, 0.01);
			const squared = (size * size) / distanceSquared;
			smallest = Math.min(smallest, squared);
			largest = Math.max(largest, squared);
		}
		this.#relative.max = largest;
		this.#relative.min = smallest;
	}

	/** @returns whether candidate `c` shares its LOD with an earlier one of the first `count` candidates */
	#seenLod(count: number, c: number): boolean {
		const lod = this.#candidates[c].lod;
		for (let d = 0; d < c && d < count; d++) {
			if (this.#candidates[d].lod === lod) {
				return true;
			}
		}
		return false;
	}

	/**
	 * @param chain the run's chain
	 * @param slots the run's shown slots
	 * @param count candidates in {@link #candidates}
	 * @returns whether a candidate LOD has a slot not resident and no resident LOD to stand in for it
	 */
	#needsBox(chain: number, slots: readonly ChainSlot[], count: number): boolean {
		for (let c = 0; c < count; c++) {
			if (
				this.#ready[this.#candidates[c].geometry] === 0 &&
				this.#residentLod(chain, slots, this.#candidates[c].lod, { castOnly: false }) === 0
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * adds a slot entry for {@link #segment}'s item: `target`'s buckets, drawn by the rows in `band`'s LOD band
	 *
	 * @param band the slot whose band the rows are tested against
	 * @param target the slot that draws them: `band` itself, or its stand-in
	 */
	#addSlot(band: ChainSlot, target: ChainSlot): void {
		const { rows, handedness, priority, inView } = this.#segment;
		const room = this.#room;
		room.inView = inView && !target.shadowOnly ? rows : 0;
		room.layers = casterLayerBits(target, this.#segment.layer, Math.min(this.#segment.high, band.maxSquared));
		room.rows = rows;
		// rows drawn in a coarse LOD's band are small on screen, whatever the segment's largest row is
		const view = this.#view;
		const cap =
			view === null ? Infinity : bandPixels(band, view.viewportHeight) * (inView ? 1 : CASTER_PRIORITY);
		room.priority = Math.min(priority, cap);
		if (room.inView === 0 && room.layers === 0) {
			return;
		}
		const buckets = this.#pair;
		buckets[0] = (handedness & 1) === 0 ? NO_BUCKET : this.#gpuBucket(target, 0, room);
		buckets[1] = (handedness & 2) === 0 ? NO_BUCKET : this.#gpuBucket(target, 1, room);
		addSlot(this.selection.gpu, band, target.gpuFlags, buckets);
	}

	/**
	 * makes room in a slot's GPU-culled bucket for a segment of {@link #group}
	 *
	 * @param room rows the segment may add in view, the layers it may cast into (bits) and its rows, and its
	 *   priority
	 * @returns the bucket's GPU index
	 */
	#gpuBucket(
		slot: ChainSlot,
		mirrored: 0 | 1,
		room: { inView: number; layers: number; rows: number; priority: number },
	): number {
		const index = gpuBucketIndex(mirrored, slot.shadowOnly);
		const bucket = slot.buckets[index] ?? this.#buckets.bucketOf(slot, index);
		const gpu = bucket.gpu;
		if (gpu === null) {
			throw new Error('a GPU bucket index named a bucket of listed rows');
		}
		const segment = this.#segment;
		const layers = room.layers;
		const rows = room.rows;
		const layerRows = gpu.layerRows;
		if (bucket.frame !== this.#frame) {
			// Initialize the row counts directly from the first segment. Only
			// subsequent segments sharing a draw need to accumulate.
			bucket.frame = this.#frame;
			bucket.pixels = room.priority;
			bucket.nearest = segment.nearest;
			bucket.fading = this.#fade !== 0;
			gpu.index = this.selection.gpu.buckets.length;
			gpu.rows = room.inView;
			gpu.casterNear = (layers & 8) ? segment.casterNear : Infinity;
			layerRows[0] = (layers & 1) ? rows : 0;
			layerRows[1] = (layers & 2) ? rows : 0;
			layerRows[2] = (layers & 4) ? rows : 0;
			layerRows[3] = (layers & 8) ? rows : 0;
			this.selection.gpu.buckets.push(bucket);
			this.selection.buckets.push(bucket);
			return gpu.index;
		}
		if (this.#fade !== 0) bucket.fading = true;
		gpu.rows += room.inView;
		if (layers & 1) layerRows[0] += rows;
		if (layers & 2) layerRows[1] += rows;
		if (layers & 4) layerRows[2] += rows;
		if (layers & 8) {
			gpu.casterNear = Math.min(gpu.casterNear, segment.casterNear);
			layerRows[3] += rows;
		}
		bucket.pixels = Math.max(bucket.pixels, room.priority);
		bucket.nearest = Math.min(bucket.nearest, segment.nearest);
		return gpu.index;
	}

	/**
	 * culls, LOD-selects and buckets a block's rows `[first, end)` for this frame's view, the block's origin
	 * relative to the eye being {@link #ox}, {@link #oy}, {@link #oz}
	 */
	#selectRows(
		instances: ResidentInstances,
		first: number,
		end: number,
		crossing: number,
		block: SelectedBlock,
		// Segment fallbacks already have the chain run. Only whole
		// groups without GPU culling need a binary search.
		runOffset = firstRunAt(instances.runs, first),
	): void {
		this.#checkPose(block, first, end);
		const view = this.#view;
		if (view === null) {
			return;
		}
		const ox = this.#ox;
		const oy = this.#oy;
		const oz = this.#oz;
		const frame = this.#frame;
		const { buckets, boxes } = this.selection;
		const { pixelFactor, viewportHeight, minPixels, shadowLayers } = view;
		const planes = this.#planes;
		const planeFloats = this.#planeFloats;
		// Keyframed props and water floaters can change their centres after
		// the worker builds bounds. Keep their original per-row camera tests.
		const mask = crossing !== 0 && (instances.motions || instances.floaters) ? this.#allPlanes : crossing;
		const outside = mask === OUTSIDE;
		const all = mask === this.#allPlanes;
		const casterPlanes = this.#casterPlanes;
		const casterFloats = this.#casterFloats;
		const lightCasters = this.#lightCasters;
		const pending = this.#pending;
		const f32 = instances.rowsF32;
		const cull = instances.cull;
		const runs = instances.runs;
		const mirroredRow = block.mirrored;
		for (let r = runOffset; r < runs.length; r += 3) {
			const runFirst = runs[r + 1];
			const runEnd = runFirst + runs[r + 2];
			if (runFirst >= end) {
				break;
			}
			if (runEnd <= first) {
				continue;
			}
			const slots = block.slots[r / 3];
			if (slots.length === 0) continue;
			const casts = block.runCasts[r / 3] !== 0;
			if (outside && !casts) continue;
			const box = block.boxes[r / 3] === 1;
			// effect distance bands measure from the effect's origin, in the instance's frame
			const origin = block.origins[r / 3];
			// Every screen-size band has an open lower bound. Distance bands
			// measure a transformed origin instead, so they cannot use this cut.
			const minimum = origin === null ? block.minimum[r / 3] : -Infinity;
			const last = Math.min(end, runEnd);
			for (let i = Math.max(first, runFirst); i < last; i++) {
				const at = i * ROW_WORDS;
				const x = ox + f32[at + 12];
				const y = oy + f32[at + 13];
				const z = oz + f32[at + 14];
				const radius = cull[i * CULL_FLOATS];
				const distance = Math.max(Math.sqrt(x * x + y * y + z * z), 0.1);
				if ((radius * pixelFactor) / distance < minPixels) {
					continue;
				}
				// Unity's LODGroup metric: the object's size relative to the screen height
				const relative = (2 * cull[i * CULL_FLOATS + 1] * pixelFactor) / (distance * viewportHeight);
				const relativeSquared = relative * relative;
				if (relativeSquared <= minimum) continue;
				const castOnly = outside || (mask !== 0 && !(all
					? sphereInPlanes(planes, planeFloats, x, y, z, radius)
					: inCrossingPlanes(planes, mask, x, y, z, radius)));
				if (castOnly && (!casts || !inCasterVolume(casterPlanes, casterFloats, lightCasters, x, y, z, radius))) {
					continue;
				}
				const group = !casts || shadowLayers === null ? SHADOW_LAYERS : firstShadowLayer(shadowLayers, x, y, z, radius);
				if (castOnly && group === SHADOW_LAYERS) {
					continue;
				}
				if (castOnly && relativeSquared <= minShadowLayerSquared(group)) {
					continue;
				}
				let squared = relativeSquared;
				if (origin !== null) {
					// rows hold the transform's top three rows, row-major, translation relative to the block
					const [px, py, pz] = origin;
					const dx = ox + f32[at] * px + f32[at + 1] * py + f32[at + 2] * pz + f32[at + 3];
					const dy = oy + f32[at + 4] * px + f32[at + 5] * py + f32[at + 6] * pz + f32[at + 7];
					const dz = oz + f32[at + 8] * px + f32[at + 9] * py + f32[at + 10] * pz + f32[at + 11];
					squared = dx * dx + dy * dy + dz * dz;
				}
				const priority = relative * viewportHeight * (castOnly ? CASTER_PRIORITY : 1);

				let pendingCount = 0;
				let ready = true;
				let masked = false;
				let requested = false;
				let lod = -1;
				for (let s = 0; s < slots.length; s++) {
					const slot = slots[s];
					if (!(squared > slot.minSquared && squared <= slot.maxSquared)) {
						continue;
					}
					lod = slot.lod;
					if (castOnly && !slot.castsShadows) {
						continue;
					}
					const layer = slot.castsShadows ? group : SHADOW_LAYERS;
					if (this.#geometryReady(slot.geometry, priority, frame, x, y, z, radius, layer, !castOnly)) {
						pending[pendingCount++] = slot;
						if (!castOnly && slot.mask !== null && this.#maskPending(slot)) {
							// Drawing a stand-in bypasses the normal material request. Warm the
							// incoming mask's tail explicitly so it can take over next frame.
							this.#textures.forUnseen(slot.mask, priority, 1, priority, true);
							const blob = this.#geometries.blob(slot.geometry);
							if (blob !== null) this.#stream.foregroundCutout(blob, slot.mask, priority);
							masked = true;
						}
					} else {
						if (this.#handoff && !slot.shadowOnly && this.#checkedFrame[slot.geometry] === frame) {
							const blob = this.#geometries.blob(slot.geometry);
							if (blob !== null && this.#stream.get(blob)?.state !== 'failed') requested = true;
						}
						// A single missing slot holds the whole LOD at its placeholder.
						if (!castOnly && distance - radius < 24) {
							const blob = this.#geometries.blob(slot.geometry);
							if (blob !== null) {
								this.#stream.completeForeground(blob, priority);
							}
						}
						ready = false;
					}
				}
				if (lod < 0) {
					continue;
				}
				const row = instances.alloc.start + i;
				if (!ready || masked) {
					const alternate = this.#residentLod(runs[r], slots, lod, { castOnly });
					if (alternate === 0 && this.#handoff && box && !castOnly && !this.#stream.saturated &&
						(requested || (masked && !this.#stream.stats.failed))) {
						this.#handoff.waiting = true;
					}
					// Without a replacement, let draw-order suppress just the masked surfaces.
					if (!ready || alternate > 0) pendingCount = alternate;
					if (pendingCount === 0) {
						if (box && !castOnly) {
							boxes.push(row);
						}
						continue;
					}
				}
				const fade = this.#fade;
				const fadeBits = fade << 24;
				const mirrored = mirroredRow[i] === 1 ? 1 : 0;
				for (let p = 0; p < pendingCount; p++) {
					const slot = pending[p];
					const cast = castOnly || slot.shadowOnly;
					// Apply the same size and authored cascade/static flags as
					// indirect draws. Keep particle bounds conservative.
					const layers = slot.sorted ? 0 : casterLayerBits(slot, group, slot.particles !== null ? Infinity : relativeSquared);
					if (cast && !layers) continue;
					const index = bucketIndex(mirrored, cast);
					const bucket = slot.buckets[index] ?? this.#buckets.bucketOf(slot, index);
					if (bucket.frame !== frame) {
						bucket.frame = frame;
						for (const rows of bucket.rows) {
							if (rows.length) rows.length = 0;
						}
						if (bucket.distances.length) {
							bucket.distances.length = 0;
							bucket.bands.length = 0;
						}
						bucket.pixels = 0;
						bucket.nearest = Infinity;
						bucket.casterLayers = 0;
						bucket.casterNear = Infinity;
						bucket.fading = false;
						buckets.push(bucket);
					}
					if (fade !== 0) {
						bucket.fading = true;
					}
					// Each layer draws a prefix. Exclude whole empty layers without
					// duplicating the list for objects that cast into several of them.
					const slotGroup = layers ? 31 - Math.clz32(layers & -layers) : SHADOW_LAYERS;
					bucket.casterLayers |= layers;
					if (layers & (1 << (SHADOW_LAYERS - 1))) {
						const moving = slot.particles !== null || instances.motions || instances.floaters;
						bucket.casterNear = moving ? 0 : Math.min(bucket.casterNear, distance - radius);
					}
					const groupRows = bucket.rows[slotGroup];
					const listed = groupRows.length;
					if (slot.particles === null) {
						groupRows.push((row | fadeBits) >>> 0);
					} else {
						const particles = this.#particles.rows(instances, i, slot.particles, frame, view.particles);
						if (!view.gpuCulling) {
							this.#emitters.push({ block: instances, row: i, system: slot.particles, bucket,
								group: slotGroup, fade: fadeBits, distance, band: slot.sorted ? slot.band : null });
						}
						if (!view.gpuCulling || (particles.length && slotGroup < SHADOW_LAYERS)) {
							let emitted = this.#emitted.get(bucket);
							if (!emitted) {
								emitted = { count: 0, first: SHADOW_LAYERS };
								this.#emitted.set(bucket, emitted);
							}
							emitted.count += particles.length;
							if (particles.length && slotGroup < emitted.first) emitted.first = slotGroup;
						}
						this.selection.particles = true;
						if (slot.castsShadows) {
							this.selection.shadowParticles = true;
						}
						for (const particle of particles) {
							groupRows.push((particle | fadeBits) >>> 0);
						}
					}
					if (slot.sorted) {
						// the game sorts by renderer: a system's particles all take its distance
						for (let k = listed; k < groupRows.length; k++) {
							bucket.distances.push(distance);
							bucket.bands.push(slot.band);
						}
					}
					if (priority > bucket.pixels) {
						bucket.pixels = priority;
					}
					if (distance - radius < bucket.nearest) {
						bucket.nearest = distance - radius;
					}
				}
			}
		}
	}

	/**
	 * wants a geometry at `priority` and reports whether it's resident. residency can't change before the
	 * stream update, so each geometry is looked up once per frame, and wanted once at its highest priority by
	 * {@link #wantAsked}
	 */
	#geometryReady(
		geometry: number,
		priority: number,
		frame: number,
		x: number,
		y: number,
		z: number,
		radius: number,
		layer: number,
		inView: boolean,
	): boolean {
		if (this.#checkedFrame[geometry] !== frame) {
			const blob = this.#geometries.blob(geometry);
			const ready = blob !== null && this.#stream.isReady(blob);
			// Don't memoize a deferral: a later instance of this exact mesh may
			// be visible. Already resident geometry always follows render culling.
			if (!ready && (this.#occluded(x, y, z, radius, layer, inView) ||
				(inView && priority < 512 && blob !== null &&
					this.#stream.visibility.departing(geometry, x, y, z, radius) && (this.#stream.get(blob)?.state ?? 'idle') === 'idle'))) {
				this.#ready[geometry] = 0;
				return false;
			}
			this.#checkedFrame[geometry] = frame;
			this.#wanted[geometry] = priority;
			this.#ready[geometry] = ready ? 1 : 0;
			if (blob !== null) {
				this.#asked.push(geometry);
			}
		} else if (priority > this.#wanted[geometry]) {
			this.#wanted[geometry] = priority;
		}
		return this.#ready[geometry] === 1;
	}

	#occluded(x: number, y: number, z: number, radius: number, layer: number, inView: boolean): boolean {
		const view = this.#view;
		if (view === null) {
			return false;
		}
		const visibility = this.#stream.visibility;
		const distanceSquared = x * x + y * y + z * z;
		if (distanceSquared <= (radius + visibility.nearPrefetch) ** 2) {
			return false;
		}
		if (visibility.pending && distanceSquared > (radius + 160) ** 2) {
			return true;
		}
		const horizon = visibility.horizon;
		if (layer < SHADOW_LAYERS && view.shadowLayers !== null) {
			// An off-screen object can shadow a visible receiver. Retain
			// every caster whose projected disk reaches the visible volume.
			if (
				visibility.castsIntoView(x, y, z, radius) ||
				sphereTouchesSpheres(this.#lightCasters, x, y, z, radius)
			) {
				return false;
			}
		}
		const eye = view.eye;
		return (
			!inView ||
			distanceSquared > (horizon + radius) ** 2 ||
			visibility.hidden(eye[0] + x, eye[1] + y, eye[2] + z, radius)
		);
	}

	/** wants every geometry asked about this frame at the highest priority it was asked with */
	#wantAsked(): void {
		for (const geometry of this.#asked) {
			const blob = this.#geometries.blob(geometry);
			if (blob !== null) {
				this.#stream.want(blob, this.#wanted[geometry]);
			}
		}
		this.#asked.length = 0;
	}

	/**
	 * finds a stand-in for an instance whose wanted LOD is still streaming: the nearest LOD whose geometry is
	 * all resident, coarser first on ties because far LODs are smaller and more often loaded. usually that's
	 * the LOD drawn before the switch, so the instance keeps its shape instead of dropping to its box.
	 * stand-ins are kept in use but not requested, so they don't add to the streaming queue. found once per
	 * frame for each chain, LOD and filter.
	 *
	 * @param chain the slots' chain
	 * @param slots the slots the view's options show
	 * @param filter `castOnly` when only the shadow-casting slots are wanted
	 * @returns how many of the stand-in's slots were written to `#pending` (0 when no LOD is resident)
	 */
	#residentLod(
		chain: number,
		slots: readonly ChainSlot[],
		wanted: number,
		{ castOnly }: { castOnly: boolean },
	): number {
		const byKey = (this.#standIns[chain] ??= []);
		const key = wanted * 2 + (castOnly ? 1 : 0);
		const standIn = (byKey[key] ??= { frame: -1, slots: [] });
		if (standIn.frame !== this.#frame) {
			standIn.frame = this.#frame;
			// A failed lookup must leave the wanted LOD's drawable slots intact.
			standIn.slots.length = this.#findResidentLod(slots, wanted, castOnly, standIn.slots);
			for (const slot of standIn.slots) this.#keepGeometry(slot.geometry);
		}
		const pending = this.#pending;
		for (let p = 0; p < standIn.slots.length; p++) {
			pending[p] = standIn.slots[p];
		}
		return standIn.slots.length;
	}

	/** {@link #residentLod}'s search, uncached and without marking the stand-in's geometry used */
	#findResidentLod(slots: readonly ChainSlot[], wanted: number, castOnly: boolean, pending: ChainSlot[]): number {
		let maxLod = 0;
		for (const slot of slots) {
			maxLod = Math.max(maxLod, slot.lod);
		}
		for (let step = 1; step <= Math.max(wanted, maxLod - wanted); step++) {
			for (let side = 0; side < 2; side++) {
				const lod = side === 0 ? wanted + step : wanted - step;
				if (lod < 0 || lod > maxLod) {
					continue;
				}
				let count = 0;
				let resident = true;
				for (const slot of slots) {
					if (slot.lod !== lod || (castOnly && !slot.castsShadows)) {
						continue;
					}
					if (!this.#geometryResident(slot.geometry) || (!castOnly && this.#maskPending(slot))) {
						resident = false;
						break;
					}
					pending[count++] = slot;
				}
				if (resident && count > 0) {
					return count;
				}
			}
		}
		return 0;
	}

	#maskPending(slot: ChainSlot): boolean {
		return slot.mask !== null && this.#textures.waitingForMask(slot.mask);
	}

	/** whether a geometry is resident, without requesting it or marking it used */
	#geometryResident(geometry: number): boolean {
		const blob = this.#geometries.blob(geometry);
		return blob !== null && this.#stream.isReady(blob);
	}

	/** marks a resident geometry used this frame, so it isn't evicted */
	#keepGeometry(geometry: number): void {
		const blob = this.#geometries.blob(geometry);
		if (blob !== null) {
			this.#stream.markUsed(blob);
		}
	}
}
