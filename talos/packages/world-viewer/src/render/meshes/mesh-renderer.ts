import type { TgpuRoot } from 'typegpu';

import type { PipelineCache } from '../../gfx/pipeline-cache.ts';
import { SwayKind, SwayRow } from '../../looks/lit-look.ts';
import { LookFlags, type LookStencil } from '../../looks/look.ts';
import type { DecodedGeometry } from '../../package/decode-protocol.ts';
import type { Camera } from '../../scene/camera.ts';
import { SHADOW_LAYERS } from '../../scene/shadow-volumes.ts';
import type { BindLayouts } from '../core/bind-layouts.ts';
import { CAMERA_HISTORY_FLOATS, CameraHistory } from '../core/camera-history.ts';
import type { MainPassFormat } from '../core/render-targets.ts';
import type { GeometryIndices, GeometryVertices, ResidentGeometry, ResidentSkin } from '../core/resident.ts';
import { LIST_CAPACITY, type ListedSpan } from '../instances/instance-renderer.ts';
import { MipFeedback, type MipSteps } from '../textures/mip-feedback.ts';
import type { TextureStore } from '../textures/texture-store.ts';

import { DepthPyramid, type DepthSample } from './depth-pyramid.ts';
import {
	COMPARATORS,
	type DrawEntry,
	drawRangeOf,
	pipelineKeyOf,
	pipelineNearestKeyOf,
	sortByKey,
	sortKeyOf,
} from './draw-order.ts';
import {
	DRAW_RANGES,
	type DrawPhase,
	type DrawRange,
	type DrawRangeInfo,
	type EffectPass,
	type MeshPass,
	PASS_PHASES,
	PHASES,
	SORTED_RANGES,
	type SurfacePass,
} from './draw-ranges.ts';
import { GeometryPools } from './geometry-pools.ts';
import { releaseGeometry, uploadGeometry } from './geometry-residency.ts';
import { type GpuCullWork, type GpuRows, INDIRECT_WORDS } from './gpu-cull-work.ts';
import { type CullTargets, InstanceCuller, type Occlusion } from './instance-culler.ts';
import { LookTable } from './look-table.ts';
import {
	type EffectInputs,
	type EffectMaterial,
	MaterialBindings,
	type MaterialState,
} from './material-bindings.ts';
import type { MeshBucket } from './mesh-buckets.ts';
import { type MeshPipelines, prepareMeshPipelines } from './mesh-pipelines.ts';
import { SkinAnimator } from './skin-animation.ts';
import { type SortedSource, mergeFarToNear } from './sorted-runs.ts';
import { VertexBindings } from './vertex-bindings.ts';

/**
 * floats of `Draw` in surfaces/common.ts: the position and UV dequantizations, the flags and the material's
 * slot in the look table
 */
const DRAW_FLOATS = 16;
/** draws per frame at most; buckets past it aren't drawn */
const MAX_DRAWS = 16_384;
/**
 * how far the eye may move between frames for last frame's depth to still stand for what hides rows, m; past
 * it (a jump), every row in view draws
 */
const OCCLUSION_MAX_MOVE = 8;

interface SortedDraw {
	band: number;
	index: number;
	first: number;
	distance: number;
	queue: number;
	phase: DrawPhase;
}

// Test the authored flags. Residency may still turn off a missing base or normal map.
const FOLIAGE = LookFlags.BaseMap | LookFlags.NormalMap | LookFlags.NormalRoughness | LookFlags.Foliage;

type ShadowCasters = 'all' | 'static' | 'animated';

interface PreparedDraw {
	foliage: boolean;
	afterDof: boolean;
	geometry: ResidentGeometry;
	indexCount: number;
	firstIndex: number;
	baseVertex: number;
	first: number;
	count: number;
	/** per shadow layer, how many of the rows from `first` it draws */
	layerCounts: readonly number[];
	/** for a GPU-culled bucket, the byte offset of its indirect arguments; -1 for one of listed rows */
	indirect: number;
	/** for a GPU-culled bucket, per shadow layer, the room it has for casters (owned by the draw) */
	layerRooms: number[];
	casterNear: number;
	/** the material group; `null` for an effect until its pass builds it */
	material: GPUBindGroup | null;
	/** the pipeline variant for its face culling and its geometry's UV format ({@link variantOf}) */
	variant: number;
	/** for scene effects: the material id and slot bindings their group is built from at encode */
	effect: EffectMaterial | null;
	/** the stencil state its pipeline variant uses, or `null` for the phase's own pipeline */
	stencil: LookStencil | null;
	/** for a draw of the transparent pass, its instances' distances, far to near (`MeshBucket.distances`) */
	distances: readonly number[];
	/** for a draw of the transparent pass, its instances' sort bands (`MeshBucket.bands`) */
	bands: readonly number[];
	/** whether any instance in this draw is cross-fading (`MeshBucket.fading`) */
	fading: boolean;
	/** whether the vertex stage samples a material texture (`SwayKind.Mushroom`) in depth/shadow passes */
	vertexTextured: boolean;
}

/** what {@link MeshRenderer} last bound while encoding a pass, so it binds only what changes */
interface EncodeState {
	phase: DrawPhase | null;
	variant: number;
	fading: boolean;
	stencil: LookStencil | null;
	reference: number;
	vertices: GeometryVertices | null;
	indices: GeometryIndices | null;
	material: GPUBindGroup | null;
}

/** a range's queued buckets and where its draws landed this frame */
interface PreparedRange {
	info: DrawRangeInfo;
	/** this frame's buckets in the range, in draw order */
	entries: DrawEntry[];
	/** the range's draws, [start, end) of the prepared draws */
	start: number;
	end: number;
	/** the end of the cast-only draws, sorted first, where the passes over draws in view start */
	castOnlyEnd: number;
	/** the end of the shadow-casting draws, sorted before the rest, where the shadow passes stop */
	castersEnd: number;
}

/**
 * draws the mesh buckets: owns the geometry pools, material bind groups and the mesh pipelines, prepares each
 * frame's draws into the ranges of draw-ranges.ts and encodes the passes over them
 */
export class MeshRenderer {
	#listedInstances = 0;
	#listedTriangles = 0;
	#indirectStats: InstanceCuller | null = null;
	#texturedListed = 0;
	readonly #texturedGpu: GpuRows[] = [];

	/** @returns listed instances plus the latest indirect count, even after traversal stops */
	get instanceCount(): number {
		return this.#listedInstances + (this.#indirectStats?.instances ?? 0);
	}

	/** @returns listed triangles plus the latest indirect count */
	get triangles(): number {
		return this.#listedTriangles + (this.#indirectStats?.triangles ?? 0);
	}

	/**
	 * @returns in-view draws with a base colour texture. Read the latest indirect counts when publishing stats
	 *   so a final GPU readback counts even if traversal has stopped.
	 */
	get texturedDraws(): number {
		let count = this.#texturedListed;
		for (const gpu of this.#texturedGpu) {
			if (gpu.feedback !== null && gpu.feedback.rows > 0) {
				count++;
			}
		}
		return count;
	}

	/** whether any prepared draw in the transparent pass reads `fx_background` (`MaterialLook.readsBackground`) */
	transparentReadsBackground = false;
	/** whether any prepared draw in the transparent pass writes depth (`transparentDepthWrite`) */
	transparentWritesDepth = false;

	#device: GPUDevice;
	#instances: { readonly effectBindGroup: GPUBindGroup; readonly bindGroup: GPUBindGroup };
	#params: GPUBuffer;
	#paramData = new Float32Array(MAX_DRAWS * DRAW_FLOATS);
	#paramWords = new Uint32Array(this.#paramData.buffer);
	#drawIds: GPUBuffer;
	#drawIdData = new Uint32Array(LIST_CAPACITY);
	/** the look table: each drawn material's parameters, uploaded once on first use */
	#looks: LookTable;
	/** which mip levels the main pass sampled of each look slot's textures */
	#mips: MipFeedback;
	#feedbackBuffer: GPUBuffer;
	/**
	 * how finely the frames just drawn sampled a material's textures, by material id; -1 for a material the
	 * main pass drew no pixel of
	 */
	readonly mips: MipSteps = {
		coverage: (since, now) => this.#mips.coverage(since, now),
		terrainVisible: (node, confirmed) => this.#mips.terrainVisible(node, confirmed),
		steps: (material, set) => {
			const slot = this.#looks.slotOf(material);
			return slot < 0 ? -1 : this.#mips.steps(slot, set);
		},
	};
	/** Resample the settled foreground before using it to promote texture detail. */
	reviewSurfaces(): void {
		this.#mips.reviewSurfaces();
	}

	/** Whether the next frame must complete a stationary material visibility review. */
	get needsMipFrame(): boolean {
		return this.#mips.needsFrame;
	}

	get mipRevision(): number {
		return this.#mips.revision;
	}

	/** Whether texture demand needs to fall back to projected screen size. */
	get mipFeedbackStalled(): boolean {
		return this.#mips.stalled;
	}
	/** the {@link LookTable.version} that {@link #drawGroup} binds */
	#looksVersion = -1;
	#layouts: BindLayouts;
	#fog: { uniforms: GPUBuffer; froxels: GPUTextureView; sampler: GPUSampler };
	#drawGroup: GPUBindGroup;
	#vertexBindings: VertexBindings;
	readonly #webgl: boolean;
	/** the still geometries' vertex streams and indices */
	#pools: GeometryPools;
	#materials: MaterialBindings;
	/** every range, in {@link DRAW_RANGES} order */
	#ranges: PreparedRange[] = DRAW_RANGES.map((info) => ({
		info,
		entries: [],
		start: 0,
		end: 0,
		castOnlyEnd: 0,
		castersEnd: 0,
	}));
	#rangeOf: Partial<Record<DrawRange, PreparedRange>> = Object.fromEntries(
		this.#ranges.map((range) => [range.info.range, range]),
	);
	/** the entries queued in the ranges, reused across frames */
	#entries: DrawEntry[] = [];
	readonly #sortScratch: DrawEntry[] = [];
	/** prepared draws in {@link DRAW_RANGES} order; entries past {@link #drawCount} are reused next frame */
	#draws: PreparedDraw[] = [];
	#afterDof: SortedDraw[] = [];
	#drawCount = 0;
	/**
	 * the transparent pass's draw order, as `[draw, first, count, phase]` quads: the draws that write the
	 * stencil whole, so the effects testing it see the whole mask, then every other draw's instances far to
	 * near; `first` counts from the draw's first instance and `phase` indexes the pass's phases
	 */
	#sortedRuns: number[] = [];
	/** {@link mergeFarToNear}'s inputs and output, reused */
	#sortedSources: SortedSource[] = [];
	#sortedDraws: number[] = [];
	#sortedPhases: number[] = [];
	#merged: number[] = [];
	/** whether the depth buffer has a stencil; without one, draws that use it are skipped */
	#stencil: boolean;
	/** lazy pipeline store for all mesh and effect phases */
	#meshPipelines: MeshPipelines;
	#skins: SkinAnimator;
	/** the animations of this frame's draws, which are skinned before they draw */
	#drawnSkins = new Set<ResidentSkin>();
	/** Layers containing skinned casters, including indirect draws before GPU culling. */
	animatedShadowLayers = 0;
	/** culls the GPU-culled buckets' rows; `null` without `indirect-first-instance` */
	#culler: InstanceCuller | null;
	/** last frame's depth, which rows in view are tested against */
	#pyramid: DepthPyramid;
	/** the camera last frame's depth was drawn with */
	#history = new CameraHistory();
	#previous = new Float32Array(CAMERA_HISTORY_FLOATS);
	/** reusable per-pass binding tracker for {@link #encode} */
	#encodeState: EncodeState = {
		phase: null,
		variant: -1,
		fading: false,
		stencil: null,
		reference: -1,
		vertices: null,
		indices: null,
		material: null,
	};

	/**
	 * @param device the device
	 * @param layouts shared layouts
	 * @param pipelines pipeline cache
	 * @param context `instances`, the owner of group 1 (instance rows, block origins and the visible list),
	 *   asked for it on every encode since it changes when the rows grow, and of the buffers GPU culling reads
	 *   and writes; the main pass's targets; what transparent draws fog themselves with; and
	 *   `indirectFirstInstance` when indirect draws may start past the first instance, which GPU culling needs
	 */
	/**
	 * @param root the TypeGPU root
	 * @param layouts shared bind-group layouts
	 * @param pipelines pipeline cache
	 * @param options instances, main pass format, shadow map, fog inputs, and device features
	 */
	constructor(
		root: TgpuRoot,
		layouts: BindLayouts,
		pipelines: PipelineCache,
		{
			instances,
			format,
			shadow,
			fog,
			features,
			webgl,
		}: {
			instances: { readonly effectBindGroup: GPUBindGroup; readonly bindGroup: GPUBindGroup; readonly buffers: Omit<CullTargets, 'drawIds'> };
			format: MainPassFormat;
			shadow: { format: GPUTextureFormat; unclippedDepth: boolean };
			fog: { uniforms: GPUBuffer; froxels: GPUTextureView; sampler: GPUSampler };
			features: { indirectFirstInstance: boolean };
			webgl: boolean;
		},
	) {
		const device = root.device;
		this.#device = device;
		this.#instances = instances;
		this.#stencil = format.stencil;
		this.#skins = new SkinAnimator(root, pipelines);
		this.#vertexBindings = new VertexBindings(device);
		this.#webgl = webgl;
		this.#pools = new GeometryPools(device, { absoluteIndices: webgl });
		this.#params = device.createBuffer({
			label: 'mesh draws',
			size: this.#paramData.byteLength,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		this.#drawIds = device.createBuffer({
			label: 'mesh draw ids',
			size: this.#drawIdData.byteLength,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		this.#layouts = layouts;
		this.#fog = fog;
		this.#looks = new LookTable(device);
		this.#mips = new MipFeedback(root, pipelines, webgl);
		this.mips.projectDecals = webgl;
		this.#feedbackBuffer = this.#mips.reserve(0);
		this.#drawGroup = this.#createDrawGroup();
		this.#culler = features.indirectFirstInstance
			? new InstanceCuller(root, pipelines, () => ({ ...instances.buffers, drawIds: this.#drawIds }))
			: null;
		this.#pyramid = new DepthPyramid(root, pipelines);
		this.#meshPipelines = prepareMeshPipelines(device, layouts, pipelines, format, shadow);
		this.#materials = new MaterialBindings(
			device,
			this.#meshPipelines.materialLayout,
			this.#meshPipelines.effectLayout,
		);
	}

	// #region residency

	/**
	 * uploads a decoded geometry.
	 *
	 * @param blob the geometry's blob, for labels
	 * @param decoded vertex streams and indices
	 * @returns the residency (still geometry is pooled; the memory budget bounds the pools)
	 */
	upload(blob: number, decoded: DecodedGeometry): ResidentGeometry {
		return uploadGeometry(
			this.#device,
			{ pools: this.#pools, skins: this.#skins, bindings: this.#vertexBindings },
			blob,
			decoded,
		);
	}

	/** @param resident a geometry from {@link upload}; its pool ranges are freed and its own buffers destroyed */
	release(resident: ResidentGeometry): void {
		if (resident.skin !== null) {
			this.#drawnSkins.delete(resident.skin);
		}
		releaseGeometry(resident, this.#pools);
	}

	/** forgets material bind groups and the look table (when a package is unloaded) */
	releaseMaterials(): void {
		this.clear();
		this.reset();
		this.#culler?.clearScene();
		// reusable draw records retain material bindings and geometry from the old package
		this.#entries.length = 0;
		this.#sortScratch.length = 0;
		this.#draws.length = 0;
		this.#sortedSources.length = 0;
		this.#materials.release();
		this.#looks.reset();
		this.#mips.reset();
		this.#drawGroup = this.#createDrawGroup();
	}

	/** @returns the draw group (group 2) over the current look table */
	#createDrawGroup(): GPUBindGroup {
		this.#looksVersion = this.#looks.version;
		return this.#device.createBindGroup({
			label: 'mesh draws',
			layout: this.#layouts.draw,
			entries: [
				{ binding: 0, resource: { buffer: this.#params } },
				{ binding: 1, resource: { buffer: this.#drawIds } },
				{ binding: 2, resource: { buffer: this.#fog.uniforms } },
				{ binding: 3, resource: this.#fog.froxels },
				{ binding: 4, resource: this.#fog.sampler },
				{ binding: 5, resource: { buffer: this.#looks.buffer } },
				{ binding: 6, resource: { buffer: this.#feedbackBuffer } },
			],
		});
	}

	/**
	 * @returns bytes of the GPU allocations: the draw parameters, the look table, the draw ids, the zero
	 *   streams, the geometry pools (whose ranges the geometries' residency counts too) and the culling
	 *   buffers
	 */
	get bytes(): number {
		return (
			this.#params.size +
			this.#pools.bytes +
			this.#looks.bytes +
			this.#drawIds.size +
			this.#vertexBindings.bytes +
			(this.#culler?.bytes ?? 0) +
			this.#pyramid.bytes +
			this.#mips.bytes
		);
	}

	/** @returns whether the GPU can cull rows (the mesh selection's `gpuCulling`): its passes compiled */
	get gpuCulling(): boolean {
		return this.#culler?.ready ?? false;
	}

	/** @returns the latest coarse reversed-Z depth for scheduling, or null until a readback is ready */
	get occlusion(): DepthSample | null {
		return this.#pyramid.feedback;
	}

	/**
	 * destroys the renderer's own GPU allocations, the geometry pools included; geometries' own buffers stay
	 * with their residency, released through {@link release}. the renderer can't be used after
	 */
	destroy(): void {
		this.#params.destroy();
		this.#pools.destroy();
		this.#looks.destroy();
		this.#drawIds.destroy();
		this.#vertexBindings.destroy();
		this.#materials.release();
		this.#culler?.destroy();
		this.#pyramid.destroy();
		this.#mips.destroy();
	}

	/** Re-cull the existing item and slot tables against freshly uploaded moving rows. */
	retestRows(): void {
		this.#indirectStats?.retest();
	}

	/** forgets the camera last frame's depth was drawn with, so the next cull tests nothing against it (a cut) */
	reset(): void {
		this.#history.reset();
		this.#pyramid.reset();
	}

	// #endregion

	// #region animation

	/**
	 * skins the animated geometries this frame draws at the time's frame, and moves the looks a looping clip
	 * plays to it; encode before anything draws meshes
	 *
	 * @param encoder the frame's encoder
	 * @param time seconds of the viewer's clock
	 * @returns whether a drawn geometry moved, so the shadows it casts must be drawn again
	 */
	animate(encoder: GPUCommandEncoder, time: number): boolean {
		this.#looks.advance(time);
		return this.#skins.encode(encoder, this.#drawnSkins, time);
	}

	/**
	 * culls the rows of the GPU-culled buckets prepared since the last call, testing rows in view against the
	 * depth the main pass left last frame. call every frame, before anything draws meshes, so it knows which
	 * camera the depth was drawn with
	 *
	 * @param encoder the frame's encoder
	 * @param frame this frame's unjittered camera and the render size's aspect, the depth buffer (still holding
	 *   last frame's depth) and its size, and whether to test rows against it
	 */
	cull(
		encoder: GPUCommandEncoder,
		frame: {
			camera: Camera;
			aspect: number;
			depth: { view: GPUTextureView; width: number; height: number };
			occlusion: boolean;
		},
	): void {
		this.#mips.begin(encoder, this.#looks.count);
		const previous = this.#previous;
		this.#history.write(previous, frame.camera, frame.aspect);
		const culler = this.#culler;
		if (culler !== null) {
			let occlusion: Occlusion | null = null;
			const eyeDelta = [previous[16], previous[17], previous[18]] as const;
			// a 1 in the history's 20th float: no last frame to test against
			if (
				culler.pending &&
				frame.occlusion &&
				previous[19] === 0 &&
				Math.hypot(...eyeDelta) < OCCLUSION_MAX_MOVE &&
				this.#pyramid.encode(encoder, frame.depth)
			) {
				const pyramid = this.#pyramid.extent;
				if (pyramid !== null) {
					occlusion = { pyramid, previous: previous.subarray(0, 16), eyeDelta, near: frame.camera.near };
					this.#pyramid.capture(encoder, frame.depth, previous, frame.camera.position);
				}
			}
			culler.encode(encoder, occlusion);
		}
		this.#history.advance();
	}

	/**
	 * reduces the mip feedback the main pass's meshes wrote, which {@link mips} reports a few frames later;
	 * encode after the main pass, and call {@link afterSubmit} once the frame is submitted
	 *
	 * @param encoder the frame's encoder
	 * @param feedback the main pass's mip feedback target and its size
	 */
	encodeMipFeedback(
		encoder: GPUCommandEncoder,
		feedback: { view: GPUTextureView; width: number; height: number },
	): void {
		this.#mips.encode(encoder, feedback, this.#looks.count);
	}

	/** starts the readbacks of the frame just submitted */
	afterSubmit(): void {
		this.#culler?.afterSubmit();
		this.#pyramid.afterSubmit();
		this.#mips.afterSubmit();
	}

	// #endregion

	// #region prepare

	/** draws nothing this frame */
	clear(): void {
		// has() and effect binding consult these ranges before encoding checks the draw count.
		for (const range of this.#ranges) {
			range.entries.length = 0;
			range.start = range.end = 0;
			range.castOnlyEnd = range.castersEnd = 0;
		}
		this.#afterDof.length = 0;
		this.#drawCount = 0;
		this.#sortedRuns.length = 0;
		this.#listedInstances = 0;
		this.#listedTriangles = 0;
		this.#indirectStats = null;
		this.#texturedListed = 0;
		this.#texturedGpu.length = 0;
		this.transparentReadsBackground = false;
		this.transparentWritesDepth = false;
		this.#drawnSkins.clear();
		this.animatedShadowLayers = 0;
		this.#looks.clearFrame();
	}

	/**
	 * writes this frame's draw parameters.
	 *
	 * @param buckets this frame's mesh buckets
	 * @param spans where `InstanceRenderer.prepareList` placed each bucket's rows in the visible list, by index
	 *   into `buckets`
	 * @param textures the package's textures
	 * @param work the rows left for the GPU to cull, whose buckets are among `buckets`
	 */
	prepare(
		buckets: readonly MeshBucket[],
		spans: readonly ListedSpan[],
		textures: TextureStore,
		work: GpuCullWork,
	): void {
		this.clear();
		const culler = work.buckets.length > 0 ? this.#culler : null;
		culler?.begin(work.buckets.length);
		let entries = 0;
		let rangeContext: { castOnly: boolean; stencil: boolean; state: MaterialState } | null = null;
		for (let b = 0; b < buckets.length; b++) {
			const bucket = buckets[b];
			const span = spans[b];
			if (span.count === 0 || bucket.geometry.resident?.kind !== 'geometry') {
				continue;
			}
			const look = bucket.look;
			const state = this.#materials.state(bucket.material, look, textures);
			if (rangeContext === null) {
				rangeContext = { castOnly: bucket.castOnly, stencil: this.#stencil, state };
			} else {
				rangeContext.castOnly = bucket.castOnly;
				rangeContext.state = state;
			}
			const range = drawRangeOf(look, rangeContext);
			if (range === null) {
				continue;
			}
			const preparedRange = this.#range(range);
			const pipelineKey = pipelineKeyOf(bucket);
			const key =
				preparedRange.info.order === 'pipelineThenNearest'
					? pipelineNearestKeyOf(pipelineKey, bucket.nearest)
					: sortKeyOf(bucket, pipelineKey);
			const entry = this.#entries[entries];
			if (entry === undefined) {
				this.#entries[entries] = { bucket, span, state, key };
			} else {
				entry.bucket = bucket;
				entry.span = span;
				entry.state = state;
				entry.key = key;
			}
			preparedRange.entries.push(this.#entries[entries]);
			entries++;
		}

		let listStart = LIST_CAPACITY;
		let listEnd = 0;
		let d = 0;
		for (let r = 0; r < this.#ranges.length; r++) {
			const range = this.#ranges[r];
			const rangeEntries = range.entries;
			if (rangeEntries.length >= 32 && range.info.order === 'pipelineThenNearest') {
				sortByKey(rangeEntries, this.#sortScratch);
			} else if (rangeEntries.length > 1) {
				rangeEntries.sort(COMPARATORS[range.info.order]);
			}
			range.start = d;
			range.castOnlyEnd = d;
			range.castersEnd = d;
			const info = range.info;
			for (let i = 0; i < rangeEntries.length; i++) {
				const entry = rangeEntries[i];
				const bucket = entry.bucket;
				const span = entry.span;
				if (d >= MAX_DRAWS || !this.#prepareDraw(d, bucket, span, info, entry.state)) {
					continue;
				}
				// the GPU writes its buckets' draw ids
				if (bucket.gpu === null) {
					if (span.first < listStart) {
						listStart = span.first;
					}
					const spanEnd = span.first + span.count;
					if (spanEnd > listEnd) {
						listEnd = spanEnd;
					}
				}
				d++;
				if (bucket.look.castsShadows) {
					range.castersEnd = d;
				}
				if (bucket.castOnly) {
					range.castOnlyEnd = d;
				}
			}
			range.end = d;
		}
		this.#afterDof.sort((a, b) => a.band - b.band || a.queue - b.queue || b.distance - a.distance);
		this.#drawCount = d;
		this.#prepareSorted();
		this.#looks.flush();
		const buffer = this.#mips.reserve(this.#looks.count);
		if (buffer !== this.#feedbackBuffer || this.#looks.version !== this.#looksVersion) {
			this.#feedbackBuffer = buffer;
			this.#drawGroup = this.#createDrawGroup();
		}
		if (d > 0) {
			const queue = this.#device.queue;
			queue.writeBuffer(this.#params, 0, this.#paramData, 0, d * DRAW_FLOATS);
			if (listEnd > listStart) {
				queue.writeBuffer(this.#drawIds, listStart * 4, this.#drawIdData, listStart, listEnd - listStart);
			}
		}
		if (culler !== null) {
			culler.commit(work);
			this.#indirectStats = culler;
		}
	}

	/** orders the transparent pass's draws into {@link #sortedRuns} */
	#prepareSorted(): void {
		const runs = this.#sortedRuns;
		const sources = this.#sortedSources;
		const drawsOf = this.#sortedDraws;
		const phasesOf = this.#sortedPhases;
		runs.length = 0;
		let s = 0;
		for (const [p, phase] of PASS_PHASES.transparent.entries()) {
			const range = this.#range(phase.range);
			for (let i = range.castOnlyEnd; i < range.end; i++) {
				const draw = this.#draws[i];
				if (draw.afterDof) {
					continue;
				}
				if (draw.stencil?.replace === true || draw.distances.length === 0) {
					runs.push(i, 0, draw.count, p);
					continue;
				}
				const source = sources[s];
				const count = Math.min(draw.count, draw.distances.length);
				if (source === undefined) {
					sources.push({ bands: draw.bands, distances: draw.distances, count });
				} else {
					source.bands = draw.bands;
					source.distances = draw.distances;
					source.count = count;
				}
				drawsOf[s] = i;
				phasesOf[s] = p;
				s++;
			}
		}
		sources.length = s;
		const merged = this.#merged;
		mergeFarToNear(sources, merged);
		for (let m = 0; m < merged.length; m += 3) {
			const source = merged[m];
			runs.push(drawsOf[source], merged[m + 1], merged[m + 2], phasesOf[source]);
		}
	}

	/** @returns the prepared range of a draw range */
	#range(range: DrawRange): PreparedRange {
		const prepared = this.#rangeOf[range];
		if (prepared === undefined) {
			throw new Error(`draw range ${range} isn't in DRAW_RANGES`);
		}
		return prepared;
	}

	/**
	 * writes the parameters of a bucket's draw and counts its instances in the stats
	 *
	 * @returns whether it draws (its submesh is resident)
	 */
	#prepareDraw(
		d: number,
		bucket: MeshBucket,
		span: ListedSpan,
		info: DrawRangeInfo,
		state: MaterialState,
	): boolean {
		const resident = bucket.geometry.resident;
		const range = resident?.kind === 'geometry' ? resident.submeshes[bucket.submesh] : undefined;
		if (resident?.kind !== 'geometry' || range === undefined) {
			return false;
		}
		const look = bucket.look;
		const lookSlot = this.#looks.ensure(bucket.material, look);
		if (lookSlot < 0) {
			return false;
		}
		if (look.readsBackground && SORTED_RANGES.has(info.range)) {
			this.transparentReadsBackground = true;
		}
		if (info.range === 'transparentDepthWrite' || info.range === 'transparentDepthOnly') {
			this.transparentWritesDepth = true;
		}
		const params = this.#paramData;
		const words = this.#paramWords;
		const at = d * DRAW_FLOATS;
		// Stationary draw positions keep the template already written there.
		// Streaming can change either material word without replacing the mesh.
		let draw = this.#draws[d];
		if (draw?.geometry !== resident) params.set(resident.drawParams, at);
		words[at + 3] = state.flags | resident.streamFlags;
		words[at + 7] = lookSlot | (state.extraFlags << 16);
		const gpu = bucket.gpu;
		const layerRooms = draw === undefined ? Array.from({ length: SHADOW_LAYERS }, () => 0) : draw.layerRooms;
		let count: number;
		let indirect: number;
		if (gpu === null) {
			this.#drawIdData.fill(d, span.first, span.first + span.count);
			count = span.count;
			indirect = -1;
		} else {
			indirect = gpu.index * INDIRECT_WORDS * 4;
			count =
				this.#culler !== null
					? this.#culler.setBucket(gpu.index, span.first, span.count, gpu, d, range, layerRooms)
					: 0;
		}

		if (resident.skin !== null) {
			this.#drawnSkins.add(resident.skin);
			if (look.castsShadows) {
				const counts = gpu === null ? span.layerCounts : layerRooms;
				for (let i = 0; i < SHADOW_LAYERS; i++) {
					if (counts[i] > 0) this.animatedShadowLayers |= 1 << i;
				}
			}
		}

		// an effect's group also binds the main pass's outputs, so it's built when its pass encodes
		const material = info.effect ? null : state.group;
		const effect = info.effect ? state : null;
		const variant = bucket.cullIndex * 4 + resident.formatVariant;
		const foliage =
			info.range === 'cutout' &&
			look.extraFlags === 0 &&
			(look.flags === FOLIAGE || look.flags === (FOLIAGE | LookFlags.FoliageLeaf));
		const vertexTextured = look.params[SwayRow.kind] === SwayKind.Mushroom;
		if (draw === undefined) {
			draw = {
				foliage,
				afterDof: look.afterDof !== null,
				geometry: resident,
				indexCount: range.indexCount,
				firstIndex: range.firstIndex,
				baseVertex: range.baseVertex,
				first: span.first,
				count,
				layerCounts: span.layerCounts,
				indirect,
				layerRooms,
				casterNear: gpu?.casterNear ?? bucket.casterNear,
				material,
				variant,
				effect,
				stencil: look.stencil,
				distances: bucket.distances,
				bands: bucket.bands,
				fading: bucket.fading,
				vertexTextured,
			};
			this.#draws[d] = draw;
		} else {
			draw.foliage = foliage;
			draw.afterDof = look.afterDof !== null;
			draw.geometry = resident;
			draw.indexCount = range.indexCount;
			draw.firstIndex = range.firstIndex;
			draw.baseVertex = range.baseVertex;
			draw.first = span.first;
			draw.count = count;
			draw.layerCounts = span.layerCounts;
			draw.indirect = indirect;
			draw.casterNear = gpu?.casterNear ?? bucket.casterNear;
			draw.material = material;
			draw.variant = variant;
			draw.effect = effect;
			draw.stencil = look.stencil;
			draw.distances = bucket.distances;
			draw.bands = bucket.bands;
			draw.fading = bucket.fading;
			draw.vertexTextured = vertexTextured;
		}
		if (look.afterDof !== null && !bucket.castOnly) {
			const phase = PASS_PHASES.afterDof.find((candidate) => candidate.range === info.range);
			if (phase !== undefined) {
				for (let i = 0; i < Math.min(count, bucket.distances.length); i++) {
					this.#afterDof.push({
						index: d,
						first: span.first + i,
						distance: bucket.distances[i],
						band: bucket.bands[i],
						queue: look.afterDof,
						phase,
					});
				}
			}
		}
		if (!bucket.castOnly && gpu === null) {
			this.#listedInstances += span.count;
			this.#listedTriangles += (span.count * range.indexCount) / 3;
		}
		if (!bucket.castOnly && count > 0 && state.slots[0] !== null) {
			if (gpu === null) {
				this.#texturedListed++;
			} else {
				this.#texturedGpu.push(gpu);
			}
		}
		return true;
	}

	// #endregion

	// #region encode

	/**
	 * @param which the pass
	 * @returns whether this frame has draws in the pass, so it needs to be run
	 */
	has(which: MeshPass): boolean {
		if (which === 'transparent') return this.#sortedRuns.length > 0;
		if (which === 'afterDof') return this.hasAfterDof;
		const empty = this.#culler?.coverage.empty;
		for (const phase of PASS_PHASES[which]) {
			const range = this.#range(phase.range);
			if (phase.shadow) {
				if (range.castersEnd > range.start) return true;
				continue;
			}
			// Match the main-view exclusions in #encode before allocating a
			// decal or refraction pass and copying its full-size inputs. A
			// pending or superseded visibility readback never excludes a draw.
			for (let i = range.castOnlyEnd; i < range.end; i++) {
				const draw = this.#draws[i];
				if (!draw.count || draw.afterDof) continue;
				if (empty && draw.indirect >= 0 && (empty[draw.indirect / (INDIRECT_WORDS * 4)] & 1)) continue;
				return true;
			}
		}
		return false;
	}

	/**
	 * encodes a pass over the main pass's targets, with group 0 bound: `prepass` lays down the opaque meshes'
	 * depth, so call it before anything else draws into the main pass, then `main`
	 *
	 * @param which the pass
	 * @param pass the main pass
	 * @returns draw calls issued
	 */
	encodePass(which: SurfacePass, pass: GPURenderPassEncoder): number {
		// opaque effect layers draw into the outputs they'd read, which stand-ins take the place of
		this.#bindEffectGroups(which, this.#materials.mainPassStandIns);
		return this.#encode(which, pass, -1);
	}

	/**
	 * encodes a pass of scene effects, with group 0 bound. in frame order:
	 *
	 * - `relight` adds the light that relit decals change to the main pass's radiance and sky reflection, both
	 *   kept (`load`), and writes the surface they leave into the cleared decal surface, the attachments in
	 *   that order (`SceneTextures.decalSurface`)
	 * - `decals` lays lit decals over the composited scene, into a pass as `multiply`'s, before the water draws
	 * - `transparent` into the transparent pass, with the main pass's depth attached read-only
	 * - `waterFoam` draws the WaterDecal boxes into a pass whose only colour attachment is the foam target
	 *   (`WATER_FOAM_FORMAT`), cleared to (0, 0, 0, 1), with the main pass's depth attached read-only; `inputs`
	 *   hold the water surface's depth in place of the scene's
	 * - `multiply` multiplies the composited scene, into a pass whose only colour attachment is the composited
	 *   scene, kept (`load`), with the main pass's depth attached read-only
	 * - `refractOpaque` replaces the composited scene with refracting effects' colour, into a pass as
	 *   `multiply`'s but with the main pass's depth writable; `inputs` must have the composited scene's copy as
	 *   their `background`, and their depth is ignored, since the pass writes it
	 * - `refract` blends refracting effects over the composited scene, into a pass as `multiply`'s; `inputs` must
	 *   have the composited scene's copy as their `background`
	 *
	 * @param which the pass
	 * @param pass the pass
	 * @param inputs the main pass's outputs, which the effects read
	 * @returns draw calls issued
	 */
	encodeEffectPass(which: EffectPass, pass: GPURenderPassEncoder, inputs: EffectInputs): number {
		// a pass can't sample the depth it writes; an opaque refraction's alpha, which is all the depth feeds, is
		// thrown away
		const read =
			which === 'refractOpaque' ? { ...inputs, depth: this.#materials.mainPassStandIns.depth } : inputs;
		this.#bindEffectGroups(which, read);
		return this.#encode(which, pass, -1);
	}

	/** whether authored post-focus layers need their pass this frame */
	get hasAfterDof(): boolean {
		return this.#afterDof.length > 0;
	}

	/** draws authored queues after focus, by sorting layer/order, queue, then back to front */
	encodeAfterDof(pass: GPURenderPassEncoder, inputs: EffectInputs): number {
		this.#bindEffectGroups('afterDof', inputs);
		let draws = 0;
		for (const draw of this.#afterDof) {
			draws += this.#encode('afterDof', pass, -1, draw);
		}
		return draws;
	}

	/** builds the groups of a pass's effect draws, which also bind the main pass's outputs */
	#bindEffectGroups(which: MeshPass, inputs: EffectInputs): void {
		for (const phase of PASS_PHASES[which]) {
			const range = this.#range(phase.range);
			if (!range.info.effect) {
				continue;
			}
			for (let i = range.start; i < range.end; i++) {
				const draw = this.#draws[i];
				if (draw.effect !== null) {
					draw.material = this.#materials.effectGroup(which, draw.effect, inputs,
						this.#meshPipelines.effectLayoutFor(phase));
				}
			}
		}
	}

	/**
	 * draws this frame's meshes into a shadow cascade.
	 *
	 * @param pass a shadow pass, with group 0 bound
	 * @param layer the shadow layer, which draws only the instances that can cast into it
	 * @returns draw calls issued
	 */
	encodeShadow(pass: GPURenderPassEncoder, layer: number, casters: ShadowCasters = 'all'): number {
		return this.#encode('shadow', pass, layer, undefined, casters);
	}

	/**
	 * draws this frame's meshes into a local-light shadow tile.
	 *
	 * @param pass a local-light shadow pass, with group 0 bound
	 * @param layer the shadow layer whose casters are drawn (the far static layer)
	 * @returns draw calls issued
	 */
	encodeLightShadow(pass: GPURenderPassEncoder, layer: number, reach?: number): number {
		return this.#encode('lightShadow', pass, layer, undefined, 'all', reach);
	}

	/**
	 * encodes a pass's phases in order; draws whose pipeline is still compiling are skipped until ready.
	 * `layer` limits each draw to the rows that shadow layer draws, or is -1 for all of them
	 */
	#encode(
		which: MeshPass,
		pass: GPURenderPassEncoder,
		layer: number,
		selected?: SortedDraw,
		casters: ShadowCasters = 'all',
		lightReach = Infinity,
	): number {
		if (this.#drawCount === 0) {
			return 0;
		}
		if (this.#layouts.instances === this.#layouts.effectInstances) pass.setBindGroup(1, this.#instances.bindGroup);
		pass.setBindGroup(2, this.#drawGroup);
		this.#vertexBindings.reset();
		const state = this.#encodeState;
		state.phase = null;
		state.variant = -1;
		state.fading = false;
		state.stencil = null;
		state.reference = -1;
		state.vertices = null;
		state.indices = null;
		state.material = null;
		let draws = 0;
		if (selected !== undefined) {
			const drawn = this.#encodeDraw(pass, state, selected.phase, this.#draws[selected.index], selected.first, 1, layer);
			return drawn ? 1 : 0;
		}
		if (which === 'transparent') {
			const phases = PASS_PHASES.transparent;
			const runs = this.#sortedRuns;
			for (let r = 0; r < runs.length; r += 4) {
				const draw = this.#draws[runs[r]];
				if (
					this.#encodeDraw(
						pass,
						state,
						phases[runs[r + 3]],
						draw,
						draw.first + runs[r + 1],
						runs[r + 2],
						layer,
					)
				) {
					draws++;
				}
			}
			return draws;
		}
		const empty = this.#culler?.coverage.empty;
		const region = 1 << (layer + 1);
		for (const phase of PASS_PHASES[which]) {
			const range = this.#range(phase.range);
			// A second trip through the vertex and table fetches costs more on
			// WebGL than shading these front-to-back draws once. Retain the
			// depth pass for dithering, alpha tests and stencil operations.
			const direct = this.#webgl && which === 'prepass' && phase.streams === 'position';
			// shadow passes draw the casters, cast-only ones first; the rest skip those
			const from = phase.shadow ? range.start : range.castOnlyEnd;
			const to = phase.shadow ? range.castersEnd : range.end;
			for (let i = from; i < to; i++) {
				const draw = this.#draws[i];
				if (casters !== 'all' && (draw.geometry.skin !== null) !== (casters === 'animated')) continue;
				if (direct && !draw.fading && draw.stencil === null) continue;
				if (draw.afterDof && !phase.shadow) {
					continue;
				}
				if (empty && draw.indirect >= 0 && (empty[draw.indirect / (INDIRECT_WORDS * 4)] & region)) {
					continue;
				}
				let count = 0;
				if (draw.indirect < 0) {
					count = layer < 0 ? draw.count : draw.layerCounts[layer];
				} else if (layer < 0) {
					count = draw.count;
				} else {
					count = draw.layerRooms[layer] ?? 0;
				}
				if (!count || (draw.casterNear > lightReach && draw.geometry.skin === null && !draw.vertexTextured)) continue;
				if (this.#encodeDraw(pass, state, phase, draw, draw.first, count, layer)) {
					draws++;
				}
			}
		}
		return draws;
	}

	/**
	 * encodes one draw of a phase, binding what changed since the last
	 *
	 * @param first the first row's list offset
	 * @param count how many rows from it, for listed rows
	 * @param layer the shadow layer, -1 for the rows in view
	 * @returns whether it drew
	 */
	#encodeDraw(
		pass: GPURenderPassEncoder,
		state: EncodeState,
		phase: DrawPhase,
		draw: PreparedDraw,
		first: number,
		count: number,
		layer: number,
	): boolean {
		// only an effect drawn outside its pass would lack its group
		if (draw.material === null || count === 0) {
			return false;
		}
		if (phase === PHASES.cutoutShade && draw.foliage) {
			phase = PHASES.foliageShade;
		}
		// each phase has its own pipelines and reads its own vertex streams
		if (phase !== state.phase) {
			if (this.#layouts.instances !== this.#layouts.effectInstances) {
				pass.setBindGroup(1, draw.effect ? this.#instances.effectBindGroup : this.#instances.bindGroup);
			}
			state.phase = phase;
			state.variant = -1;
			state.fading = false;
			state.stencil = null;
			state.vertices = null;
			state.material = null;
		}
		// The color pipeline also checks readiness of the exact depth variant
		// that wrote this row, including while the transition shader compiles.
		const opaque = !phase.shadow &&
			(phase.range === 'opaqueLit' || phase.range === 'opaquePbr' || phase.range === 'opaque');
		const useFade = draw.fading && opaque;
		if (draw.variant !== state.variant || useFade !== state.fading || draw.stencil !== state.stencil) {
			const pipeline = this.#meshPipelines.get(phase, draw.variant, {
				fade: useFade,
				stencil: draw.stencil,
				direct: this.#webgl && opaque && phase.textured && !useFade && draw.stencil === null,
			});
			if (pipeline === undefined) {
				state.variant = -1;
				return false;
			}
			pass.setPipeline(pipeline);
			if (draw.stencil !== null && draw.stencil.reference !== state.reference) {
				state.reference = draw.stencil.reference;
				pass.setStencilReference(state.reference);
			}
			state.variant = draw.variant;
			state.fading = useFade;
			state.stencil = draw.stencil;
		}
		if (
			(phase.textured || draw.vertexTextured || state.material === null) &&
			draw.material !== state.material
		) {
			state.material = draw.material;
			pass.setBindGroup(3, draw.material);
		}
		// pooled geometries share buffers, so this binds again only past a pool or an animated geometry
		const { vertices, indices } = draw.geometry;
		if (vertices !== state.vertices) {
			state.vertices = vertices;
			this.#vertexBindings.bind(pass, vertices, phase.streams);
		}
		if (indices !== state.indices) {
			state.indices = indices;
			pass.setIndexBuffer(indices.buffer, indices.format);
		}
		if (draw.indirect < 0) {
			pass.drawIndexed(draw.indexCount, count, draw.firstIndex, draw.baseVertex, first);
		} else if (this.#culler !== null) {
			// the draw of the rows in view, then one per shadow layer, 5 words each
			pass.drawIndexedIndirect(this.#culler.indirect, draw.indirect + (layer < 0 ? 0 : (1 + layer) * 20));
		}
		return true;
	}

	// #endregion
}
