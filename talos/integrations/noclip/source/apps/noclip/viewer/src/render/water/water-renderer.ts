import { compactLighting } from '../core/limits.ts';
import type { GeometryIndex } from '@endfield/noclip-format/geometry-table';
import type { Vec3 } from '@endfield/noclip-format/values';
import type { WaterConfig, WaterTable } from '@endfield/noclip-format/water';

import type { TgpuRoot } from 'typegpu';
import { programs } from '../shader-programs.ts';

import { isMirrored } from '../../content/row-groups.ts';
import { BindGroupCache } from '../../gfx/bind-group-cache.ts';
import { createBufferWithData, createUniformBuffer } from '../../gfx/buffers.ts';
import type { PipelineCache } from '../../gfx/pipeline-cache.ts';
import { placeholder } from '../../gfx/placeholders.ts';
import { LINEAR_CLAMP, LINEAR_REPEAT_MIPMAPPED, sampler } from '../../gfx/samplers.ts';
import { TextureSet } from '../../gfx/texture-set.ts';
import { GeometryFlags } from '../../looks/look.ts';
import { type Plane, boxInFrustum } from '../../scene/camera.ts';
import type { StreamManager } from '../../streaming/stream-manager.ts';
import { streamWholeTexture } from '../../streaming/texture-requests.ts';
import {
	DEPTH_CLEAR,
	DEPTH_COMPARE,
	HDR_FORMAT,
	type SceneTextures,
	WATER_DEPTH_FORMAT,
	WATER_FOAM_FORMAT,
} from '../core/render-targets.ts';
import type { ResidentGeometry } from '../core/resident.ts';
import { FRONT_FACE, POSITION_FORMATS, type PositionFormat } from '../meshes/pipeline-variants.ts';
import { NORMAL_STREAM, positionStream } from '../meshes/vertex-bindings.ts';
import type { TextureBinding, TextureStore } from '../textures/texture-store.ts';

import { WATER_CONFIG_FLOATS, WATER_SURFACE_FLOATS, waterLayout } from './water-bindings.ts';

/**
 * floats of the `water` uniform in water-bindings.ts (3 base vec4s + 5 reprojection vec4s + 1 sector window
 * vec4)
 */
const PARAM_FLOATS = 36;
/** edge of the camera-centred sector flow atlas, in sector tiles */
const SECTOR_GRID = 3;
const MAX_SURFACES = 4096;
/** priority of the surfaces' geometry at 1 m, and of their textures */
const PRIORITY = 1e5;
/** the pipeline that shades the surfaces */
const SHADE_KEY = 'water';
/** the pipeline that lays down the nearest surface's depth (`SceneTextures.waterDepth`) */
const DEPTH_KEY = 'water/depth';
const variant = (format: PositionFormat, mirrored: boolean) => format + (mirrored ? '/front' : '/back');

/** the layouts of the groups the water pass shares with other passes */
interface WaterLayouts {
	/** the main pass's frame group (group 0) */
	frame: GPUBindGroupLayout;
	/** the post uniforms (group 3) */
	uniforms: GPUBindGroupLayout;
	/** the sky's reads (group 1) */
	sky: GPUBindGroupLayout;
}

/** what the water pass reads from the main pass and the post chain */
export interface WaterContext {
	scene: SceneTextures;
	/** a copy of the composited scene, which the pass refracts (and reflects when no previous frame exists) */
	background: GPUTextureView;
	/**
	 * last frame's resolved HDR scene (including transparents and particles), which water SSR reflects, or
	 * `null`
	 */
	reflectionScene: GPUTextureView | null;
	/** last frame's camera reprojection (16 floats view-proj + 3 eye delta + 1 invalid flag) */
	reprojection: Float32Array;
	/** the main pass's frame group and its uniforms' dynamic offset */
	frame: { group: GPUBindGroup; offset: number };
	/** groups of {@link WaterLayouts.uniforms} and {@link WaterLayouts.sky} */
	postUniforms: GPUBindGroup;
	sky: GPUBindGroup;
	/** bumped whenever the scene textures change */
	version: number;
	/** the main pass's size, px */
	width: number;
	height: number;
	/** whether {@link WaterRenderer.foamTarget} holds this frame's WaterDecal boxes */
	foam: boolean;
}

/** the foam the boxes leave on the water surface */
interface FoamTargets {
	/** the scene textures' version they were made at */
	version: number;
	foamView: GPUTextureView;
}

interface Draw {
	geometry: ResidentGeometry;
	slot: number;
	variant: string;
}

/** one boolean for all water passing the opaque-depth and front-face tests */
interface WaterQuery {
	set: GPUQuerySet;
	result: GPUBuffer;
	read: GPUBuffer;
	state: 'ready' | 'encoded' | 'mapping' | 'visible';
}

/** a 3×3 GPU atlas of the camera's nearest high-res sector flow tiles */
interface SectorAtlas {
	texture: GPUTexture;
	view: GPUTextureView;
	tileWidth: number;
	tileHeight: number;
	format: GPUTextureFormat;
}

interface SectorCopy {
	src: GPUTexture;
	cellX: number;
	cellZ: number;
}

/** packs one config the way `Config` in water-shader.ts reads it */
const packConfig = (c: WaterConfig, out: Float32Array, at: number): void => {
	const rows = [
		c.waterRayleighScatteringMeter,
		c.waterRayleighAbsorptionMeter,
		c.waterRayleighAbsorptionMeter2,
		[c.safeFullAbsorpDistance, c.envLightIntensity, c.distanceEdgeBlendFactor, c.rayleighMieLerpFactor],
		[c.roughness, c.specular, c.waterIOR, c.envLightSpecularIntensity],
		[c.flowSpeed, c.normalTilling, c.normalScale, c.flowFullCycle],
		[c.largeWaveSignedSpeed, c.largeWaveNormalTilling, c.largeWaveNormalScale, c.flowFullCycleLarge],
		[...c.flowDirectionVector2, c.useFlowMap ? 1 : 0, c.flowMapCoverage ? 1 : 0],
		[c.smallWaveNormalType, c.largeWaveNormalType, c.dirSpecNormalScaler, c.sceneColorEnvInfluence],
		[c.distanceFade, c.distanceNormalMinStrength, c.normalMipBias, c.foamRoughness],
		// colours go in as authored, as the game copies them
		[c.foamColorG[0], c.foamColorG[1], c.foamColorG[2], c.foamOpacity],
		[c.foamShapeOffset, c.foamFadeRate, c.waterBaseColorSubsurfaceScaler, c.emissiveStrength],
		[c.causticTilling, c.causticOpacity, c.causticDistort, c.causticSpeed],
		[c.causticStartDepth, c.causticEndDepth, 0, 0],
	];
	rows.forEach((row, i) => out.set(row, at + i * 4));
};

/** owns the water pipeline, its buffers and the per-frame surface list */
export class WaterRenderer {
	#root: TgpuRoot;
	#device: GPUDevice;
	/** compiles {@link SHADE_KEY} and {@link DEPTH_KEY} */
	#pipelines: PipelineCache;
	/** the foam the boxes leave on the surface, at the main pass's size */
	#foamTargets: FoamTargets | null = null;
	/** the texture behind {@link #foamTargets} */
	#foam: TextureSet;
	/** bound in place of the foam while there are no foam targets */
	#noFoam: GPUTextureView;
	#surfaces: GPUBuffer;
	#surfaceData = new Float32Array(MAX_SURFACES * WATER_SURFACE_FLOATS);
	#surfaceWords = new Uint32Array(this.#surfaceData.buffer);
	#configs: GPUBuffer | null = null;
	#params: GPUBuffer;
	#paramData = new Float32Array(PARAM_FLOATS);
	#paramWords = new Uint32Array(this.#paramData.buffer);
	#repeat: GPUSampler;
	#clamp: GPUSampler;
	#noNormals: GPUTextureView;
	#noFlow: GPUTextureView;
	#table: WaterTable | null = null;
	#draws: Draw[] = [];
	readonly #readyVariants = new Set<string>();
	#query: WaterQuery | null = null;
	#visibilityChanged = false;
	#normals: TextureBinding | null = null;
	#flow: TextureBinding | null = null;
	#caustics: TextureBinding | null = null;
	/** by `"x,z"`, the texture id of each packed sector flow tile */
	#sectorIds = new Map<string, number>();
	/** 3×3 sector flow atlas around the camera, created on first resident sector tile */
	#sectorAtlas: SectorAtlas | null = null;
	/** origin of the current 3×3 sector window, in sector grid coords (`NaN` until placed) */
	#sectorWinX = Number.NaN;
	#sectorWinZ = Number.NaN;
	/** per 3×3 cell (`z * 3 + x`): texture id and binding version already copied into {@link #sectorAtlas} */
	#sectorSlots = Array.from({ length: SECTOR_GRID * SECTOR_GRID }, () => ({ id: -1, version: -1 }));
	/** copies to issue into {@link #sectorAtlas} before the water shading pass */
	#pendingSectorCopies: SectorCopy[] = [];
	// TAA alternates its history views. Keep the foam and depth bindings
	// for each live history without retaining old render targets after resize.
	#groups = new WeakMap<GPUTextureView, BindGroupCache<boolean>>();

	/**
	 * @param root the TypeGPU root
	 * @param pipelines the pipeline cache, which compiles the water's pipelines
	 * @param layouts the shared groups' layouts
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache, layouts: WaterLayouts) {
		const device = root.device;
		this.#root = root;
		this.#device = device;
		this.#pipelines = pipelines;
		this.#foam = new TextureSet(device);
		const module = pipelines.module('water', compactLighting(device.limits) ? programs.compactWater() : programs.water());
		const layout = device.createPipelineLayout({
			label: 'water',
			bindGroupLayouts: [layouts.frame, layouts.sky, root.unwrap(waterLayout), layouts.uniforms],
		});
		for (const positionFormat of POSITION_FORMATS) {
			const vertex: GPUVertexState = {
				module,
				entryPoint: 'vsWater',
				// meshes without normals bind their positions as them, which the shader ignores
				buffers: [positionStream(positionFormat), NORMAL_STREAM],
			};
			// Each draw has one transform. Use the same winding and vertex shader in
			// both passes so the equal test can reject hidden fragments before shading.
			for (const mirrored of [false, true]) {
				const key = variant(positionFormat, mirrored);
				const primitive: GPUPrimitiveState = {
					topology: 'triangle-list',
					frontFace: FRONT_FACE,
					cullMode: mirrored ? 'front' : 'back',
				};
				pipelines.defer(`${SHADE_KEY}/${key}`, () => ({
					layout,
					vertex,
					fragment: { module, entryPoint: 'fsWater', targets: [{ format: HDR_FORMAT }] },
					primitive,
					depthStencil: { format: WATER_DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'equal' },
				}));
				pipelines.defer(`${DEPTH_KEY}/${key}`, () => ({
					layout,
					vertex,
					fragment: { module, entryPoint: 'fsWaterDepth', targets: [] },
					primitive,
					depthStencil: { format: WATER_DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: DEPTH_COMPARE },
				}));
			}
		}
		this.#surfaces = device.createBuffer({
			label: 'water surfaces',
			size: this.#surfaceData.byteLength,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		this.#params = createUniformBuffer(device, 'water params', this.#paramData.byteLength);
		this.#repeat = sampler(device, { ...LINEAR_REPEAT_MIPMAPPED, maxAnisotropy: 4 });
		this.#clamp = sampler(device, LINEAR_CLAMP);
		this.#noFlow = placeholder(device, 'black', '2d');
		this.#noNormals = placeholder(device, 'black', '2d-array');
		this.#noFoam = placeholder(device, 'black', '2d');
	}

	/** @param table the package's water, or `null` */
	setTable(table: WaterTable | null): void {
		this.#table = table;
		this.#configs?.destroy();
		this.#configs = null;
		this.#sectorIds.clear();
		this.#sectorAtlas?.texture.destroy();
		this.#sectorAtlas = null;
		this.#sectorWinX = Number.NaN;
		this.#sectorWinZ = Number.NaN;
		for (const slot of this.#sectorSlots) {
			slot.id = -1;
			slot.version = -1;
		}
		this.#pendingSectorCopies.length = 0;
		this.#groups = new WeakMap();
		this.clear();
		if (table === null || table.configs.length === 0) {
			return;
		}
		for (const sector of table.global?.sectors ?? []) {
			if (sector.texture !== null) {
				this.#sectorIds.set(`${sector.x},${sector.z}`, sector.texture);
			}
		}
		const data = new Float32Array(table.configs.length * WATER_CONFIG_FLOATS);
		table.configs.forEach((config, i) => packConfig(config.values, data, i * WATER_CONFIG_FLOATS));
		this.#configs = createBufferWithData(this.#device, {
			label: 'water configs',
			usage: GPUBufferUsage.STORAGE,
			data,
		});
	}

	#groupsShown: readonly boolean[] = [];

	/** @param shown per visibility group of the package, whether its content shows; others aren't drawn */
	setGroupsShown(shown: readonly boolean[]): void {
		this.#groupsShown = shown;
	}

	/** draws nothing until the next {@link prepare} */
	clear(): void {
		this.#draws.length = 0;
		this.#visibilityChanged = false;
		this.#query?.set.destroy();
		this.#query?.result.destroy();
		this.#query?.read.destroy();
		this.#query = null;
	}

	/** @returns whether a still camera needs to check or stream newly visible water */
	get visibilityChanged(): boolean {
		return this.#visibilityChanged;
	}

	/**
	 * a single river mesh can extend under most of a city. its bounds can intersect even a completely indoor
	 * view. keep its small tail available, then request the original mip chain as soon as any water survives
	 * the depth pass. distance alone cannot predict the two flowing UV gradients or the authored bias (down to
	 * -5).
	 */
	#waveNormals(stream: StreamManager, textures: TextureStore, id: number | null): TextureBinding | null {
		if (id === null) {
			return null;
		}
		const entry = textures.streamable(id, '2d-array');
		if (entry === null) {
			return null;
		}
		let level = 0;
		if (
			entry.pieces.length > 1 &&
			textures.integrated(id) < entry.pieces.length &&
			typeof this.#device.createQuerySet === 'function'
		) {
			// wait for the initial foreground before testing gaps between temporary boxes
			if (!stream.visibility.pending && this.#query === null) {
				this.#query = {
					set: this.#device.createQuerySet({ label: 'visible water', type: 'occlusion', count: 1 }),
					result: this.#device.createBuffer({
						label: 'visible water result',
						size: 8,
						usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
					}),
					read: this.#device.createBuffer({
						label: 'visible water readback',
						size: 8,
						usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
					}),
					state: 'ready',
				};
				// selection can run without encoding a frame when the foreground settles
				this.#visibilityChanged = true;
			}
			if (this.#query?.state !== 'visible') {
				level = entry.mipCount - 1;
			}
		}
		const normals = streamWholeTexture({ stream, textures, id, kind: '2d-array', priority: PRIORITY, level });
		return normals?.binding ?? null;
	}

	/**
	 * picks this frame's surfaces and streams what they need.
	 *
	 * @param input the camera, the stream and tables
	 */
	prepare(input: {
		eye: Vec3;
		planes: readonly Plane[];
		stream: StreamManager;
		geometries: GeometryIndex;
		textures: TextureStore;
		/** the sun as the water column takes it: `Environment.sunRaw` */
		sun: Vec3;
		/** per water volume, metres its surface sits above where it was packed */
		volumeOffsets: Float32Array;
	}): void {
		const { eye, planes, stream, geometries, textures, sun, volumeOffsets } = input;
		const table = this.#table;
		this.#draws.length = 0;
		this.#visibilityChanged = false;
		if (table === null) {
			return;
		}
		const data = this.#surfaceData;
		const words = this.#surfaceWords;
		let slot = 0;
		for (const surface of table.surfaces) {
			if (!(this.#groupsShown[surface.group] ?? false)) {
				continue;
			}
			const blob = geometries.blob(surface.geometry);
			if (blob === null) {
				continue;
			}
			// a water volume's surface rises and falls with its fill
			const lift = surface.kind === 'volume' ? (volumeOffsets[surface.volume] ?? 0) : 0;
			const { min: packedMin, max: packedMax } = surface.bounds;
			const min: Vec3 = [packedMin[0], packedMin[1] + lift, packedMin[2]];
			const max: Vec3 = [packedMax[0], packedMax[1] + lift, packedMax[2]];
			if (slot >= MAX_SURFACES || !boxInFrustum(planes, min, max, eye)) {
				continue;
			}
			const dx = Math.max(min[0] - eye[0], 0, eye[0] - max[0]);
			const dz = Math.max(min[2] - eye[2], 0, eye[2] - max[2]);
			if (!stream.isReady(blob) && stream.visibility.deferBox(min, max, eye)) {
				continue;
			}
			const item = stream.want(blob, PRIORITY / (1 + Math.hypot(dx, dz)));
			const resident = item?.resident;
			if (resident?.kind !== 'geometry') {
				continue;
			}
			const t = surface.transform;
			const at = slot * WATER_SURFACE_FLOATS;
			for (let r = 0; r < 3; r++) {
				data[at + r * 4] = t[r * 4];
				data[at + r * 4 + 1] = t[r * 4 + 1];
				data[at + r * 4 + 2] = t[r * 4 + 2];
				data[at + r * 4 + 3] = t[r * 4 + 3] + (r === 1 ? lift : 0) - eye[r];
			}
			data.set(resident.positionOffset, at + 12);
			words[at + 15] = surface.config;
			data.set(resident.positionScale, at + 16);
			// volumes are flat polygons facing up
			data[at + 19] =
				surface.kind === 'placed' && (resident.streamFlags & GeometryFlags.HasNormals) !== 0 ? 1 : 0;
			const key = variant(resident.positionFormat, isMirrored(data, at));
			if (!this.#readyVariants.has(key)) {
				// Start both together. A newly visible winding must not hide
				// surfaces whose depth and equal-test passes already match.
				const shade = this.#pipelines.get(`${SHADE_KEY}/${key}`);
				const depth = this.#pipelines.get(`${DEPTH_KEY}/${key}`);
				if (!shade || !depth) continue;
				this.#readyVariants.add(key);
			}
			this.#draws.push({ geometry: resident, slot, variant: key });
			slot++;
		}
		if (slot === 0) {
			this.clear();
			return;
		}
		this.#device.queue.writeBuffer(this.#surfaces, 0, data, 0, slot * WATER_SURFACE_FLOATS);

		const global = table.global;
		const streamBinding = (id: number | null): TextureBinding | null =>
			streamWholeTexture({ stream, textures, id, kind: '2d', priority: PRIORITY })?.binding ?? null;
		this.#normals = this.#waveNormals(stream, textures, global?.normalMaps ?? null);
		this.#flow = streamBinding(global?.flowMap ?? null);
		this.#caustics = streamBinding(global?.causticMap ?? null);
		const sectorMask = this.#prepareSectors(eye, global, stream, textures);
		const params = this.#paramData;
		params[0] = this.#normals === null ? 0 : 1;
		params[1] = this.#flow === null ? 0 : 1;
		params[2] = global?.mapSize ?? 1;
		params[3] = this.#caustics === null ? 0 : 1;
		params[4] = global?.center[0] ?? 0;
		params[5] = global?.center[1] ?? 0;
		params[7] = this.#sectorAtlas?.tileWidth ?? 256;
		params.set(sun, 8);
		const sectorSize = global?.sectorSize ?? 128;
		params[32] = Number.isFinite(this.#sectorWinX) ? this.#sectorWinX * sectorSize : 0;
		params[33] = Number.isFinite(this.#sectorWinZ) ? this.#sectorWinZ * sectorSize : 0;
		params[34] = sectorSize;
		this.#paramWords[35] = sectorMask;
		this.#device.queue.writeBuffer(this.#params, 0, params);
	}

	/**
	 * streams the 3×3 high-res sector flow tiles around the camera and queues GPU copies into
	 * {@link #sectorAtlas} whenever the window shifts or a tile finishes loading
	 *
	 * @returns a 9-bit mask (`cellZ * 3 + cellX`) of cells ready in {@link #sectorAtlas}
	 */
	#prepareSectors(
		eye: Vec3,
		global: WaterTable['global'],
		stream: StreamManager,
		textures: TextureStore,
	): number {
		this.#pendingSectorCopies.length = 0;
		if (global === null || this.#sectorIds.size === 0 || global.sectorSize <= 0) {
			return 0;
		}
		const sx = Math.floor((eye[0] - global.center[0]) / global.sectorSize);
		const sz = Math.floor((eye[2] - global.center[1]) / global.sectorSize);
		const winX = sx - 1;
		const winZ = sz - 1;
		if (winX !== this.#sectorWinX || winZ !== this.#sectorWinZ) {
			this.#sectorWinX = winX;
			this.#sectorWinZ = winZ;
			for (const slot of this.#sectorSlots) {
				slot.id = -1;
				slot.version = -1;
			}
		}
		let mask = 0;
		for (let j = 0; j < SECTOR_GRID; j++) {
			for (let i = 0; i < SECTOR_GRID; i++) {
				const id = this.#sectorIds.get(`${winX + i},${winZ + j}`);
				if (id === undefined) {
					continue;
				}
				const streamed = streamWholeTexture({ stream, textures, id, kind: '2d', priority: PRIORITY });
				const binding = streamed?.binding ?? null;
				const gpu = binding === null ? null : textures.gpuTexture(id);
				if (binding === null || gpu === null) {
					continue;
				}
				if (this.#sectorAtlas === null) {
					const texture = this.#device.createTexture({
						label: 'water sector flow 3x3',
						size: [gpu.width * SECTOR_GRID, gpu.height * SECTOR_GRID],
						format: gpu.format,
						usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
					});
					this.#sectorAtlas = {
						texture,
						view: texture.createView(),
						tileWidth: gpu.width,
						tileHeight: gpu.height,
						format: gpu.format,
					};
				}
				const atlas = this.#sectorAtlas;
				if (gpu.width !== atlas.tileWidth || gpu.height !== atlas.tileHeight || gpu.format !== atlas.format) {
					continue;
				}
				const cell = j * SECTOR_GRID + i;
				const slot = this.#sectorSlots[cell];
				if (slot.id !== id || slot.version !== binding.version) {
					this.#pendingSectorCopies.push({ src: gpu, cellX: i, cellZ: j });
					slot.id = id;
					slot.version = binding.version;
				}
				mask |= 1 << cell;
			}
		}
		return mask;
	}

	#bindGroup(context: WaterContext): GPUBindGroup | null {
		const configs = this.#configs;
		if (configs === null) {
			return null;
		}
		// Depth runs before the foam pass. On resize the latter destroys the
		// previous target, invalidating any earlier binding in this same submit.
		const foam = context.foam ? this.#ensureFoamTargets(context).foamView : this.#noFoam;
		const sectorFlow = this.#sectorAtlas?.view ?? this.#noFlow;
		const reflectionScene = context.reflectionScene ?? context.background;
		const parts = [
			context.version,
			context.background,
			context.scene.depth,
			this.#normals,
			this.#flow,
			this.#caustics,
			foam,
			sectorFlow,
		];
		let groups = this.#groups.get(reflectionScene);
		if (!groups) {
			groups = new BindGroupCache<boolean>();
			this.#groups.set(reflectionScene, groups);
		}
		return groups.get(context.foam, parts, () =>
			this.#createGroup(context, configs, foam, sectorFlow, reflectionScene),
		);
	}

	/** @returns group 2 over the current textures */
	#createGroup(
		context: WaterContext,
		configs: GPUBuffer,
		foam: GPUTextureView,
		sectorFlow: GPUTextureView,
		reflectionScene: GPUTextureView,
	): GPUBindGroup {
		return this.#root.unwrap(
			this.#root.createBindGroup(waterLayout, {
				surfaces: this.#surfaces,
				configs,
				background: context.background,
				depthTexture: context.scene.depth,
				waveNormals: this.#normals?.view ?? this.#noNormals,
				flowMap: this.#flow?.view ?? this.#noFlow,
				repeatSampler: this.#repeat,
				water: this.#params,
				causticMap: this.#caustics?.view ?? this.#noFlow,
				foamTexture: foam,
				reflectionScene,
				clampSampler: this.#clamp,
				sectorFlow,
			}),
		);
	}

	/** @returns whether there's anything to draw this frame, with all pipelines compiled */
	get active(): boolean {
		return this.#draws.length > 0 && this.#configs !== null;
	}

	/**
	 * clears the nearest water surface's depth (`SceneTextures.waterDepth`) and, when there's water to draw,
	 * draws it. call before the composite, which reads it, whenever {@link encode} follows; otherwise
	 * {@link clearDepth}. both draw only while {@link active}.
	 *
	 * @param encoder this frame's encoder
	 * @param context what the pass reads
	 */
	encodeDepth(encoder: GPUCommandEncoder, context: WaterContext): number {
		const query = this.#query?.state === 'ready' ? this.#query : null;
		const pass = WaterRenderer.#beginDepthPass(encoder, context.scene.waterDepth, query?.set);
		const group = this.active ? this.#bindGroup(context) : null;
		if (query) {
			pass.beginOcclusionQuery(0);
		}
		const draws = group !== null ? this.#drawSurfaces(pass, DEPTH_KEY, group, context) : 0;
		if (query) {
			pass.endOcclusionQuery();
		}
		pass.end();
		if (query) {
			encoder.resolveQuerySet(query.set, 0, 1, query.result, 0);
			encoder.copyBufferToBuffer(query.result, 0, query.read, 0, 8);
			query.state = 'encoded';
		}
		return draws;
	}

	/** starts the non-blocking visibility read after the water depth pass was submitted */
	afterSubmit(): void {
		const query = this.#query;
		if (query?.state !== 'encoded') {
			return;
		}
		query.state = 'mapping';
		void query.read.mapAsync(GPUMapMode.READ).then(
			() => {
				if (this.#query !== query) {
					return;
				}
				const visible = new BigUint64Array(query.read.getMappedRange())[0] !== 0n;
				query.read.unmap();
				query.state = visible ? 'visible' : 'ready';
				this.#visibilityChanged = visible;
			},
			() => {
				// cancelling a stale scene is normal. a failed live read must preserve full detail
				if (this.#query === query) {
					query.state = 'visible';
					this.#visibilityChanged = true;
				}
			},
		);
	}

	/**
	 * clears the nearest water surface's depth to none, for frames that draw no water.
	 *
	 * @param encoder this frame's encoder
	 * @param scene the scene textures
	 */
	clearDepth(encoder: GPUCommandEncoder, scene: SceneTextures): void {
		WaterRenderer.#beginDepthPass(encoder, scene.waterDepth).end();
	}

	static #beginDepthPass(
		encoder: GPUCommandEncoder,
		view: GPUTextureView,
		occlusionQuerySet?: GPUQuerySet,
	): GPURenderPassEncoder {
		return encoder.beginRenderPass({
			label: 'water depth',
			occlusionQuerySet,
			colorAttachments: [],
			depthStencilAttachment: {
				view,
				depthClearValue: DEPTH_CLEAR,
				depthLoadOp: 'clear',
				depthStoreOp: 'store',
			},
		});
	}

	/**
	 * the target the WaterDecal boxes draw into, projected onto the water surface's depth
	 * (`SceneTextures.waterDepth`); whoever draws them clears it to (0, 0, 0, 1) first and sets
	 * {@link WaterContext.foam} for {@link encode}
	 *
	 * @param context what the pass reads
	 * @returns the foam target, at the main pass's size
	 */
	foamTarget(context: WaterContext): GPUTextureView {
		return this.#ensureFoamTargets(context).foamView;
	}

	/**
	 * draws this frame's surfaces into the scene, after {@link encodeDepth} and any foam, and before the
	 * transparent pass, as the game lights its water before drawing transparent things.
	 *
	 * @param encoder this frame's encoder
	 * @param target the composited HDR scene, drawn over
	 * @param context what the pass reads
	 */
	encode(encoder: GPUCommandEncoder, target: GPUTextureView, context: WaterContext): number {
		if (!this.active) {
			return 0;
		}
		if (this.#sectorAtlas !== null && this.#pendingSectorCopies.length > 0) {
			const { texture, tileWidth, tileHeight } = this.#sectorAtlas;
			for (const copy of this.#pendingSectorCopies) {
				encoder.copyTextureToTexture(
					{ texture: copy.src },
					{ texture, origin: [copy.cellX * tileWidth, copy.cellZ * tileHeight, 0] },
					[tileWidth, tileHeight, 1],
				);
			}
			this.#pendingSectorCopies.length = 0;
		}
		this.#paramData[6] = context.foam ? 1 : 0;
		this.#paramData.set(context.reprojection, 12);
		this.#device.queue.writeBuffer(this.#params, 0, this.#paramData);
		const group = this.#bindGroup(context);
		if (group === null) {
			return 0;
		}
		const pass = encoder.beginRenderPass({
			label: 'water',
			colorAttachments: [{ view: target, loadOp: 'load', storeOp: 'store' }],
			depthStencilAttachment: { view: context.scene.waterDepth, depthReadOnly: true },
		});
		const draws = this.#drawSurfaces(pass, SHADE_KEY, group, context);
		pass.end();
		return draws;
	}

	/** the foam targets at the main pass's size, made again when the scene textures change */
	#ensureFoamTargets(context: WaterContext): FoamTargets {
		const current = this.#foamTargets;
		if (current !== null && current.version === context.version) {
			return current;
		}
		this.#foam.destroy();
		const foam = this.#foam.create({
			label: 'water foam',
			size: [context.width, context.height],
			format: WATER_FOAM_FORMAT,
		});
		this.#foamTargets = { version: context.version, foamView: foam.createView() };
		return this.#foamTargets;
	}

	#drawSurfaces(
		pass: GPURenderPassEncoder,
		pipelinePrefix: string,
		group: GPUBindGroup,
		context: WaterContext,
	): number {
		pass.setBindGroup(0, context.frame.group, [context.frame.offset]);
		pass.setBindGroup(1, context.sky);
		pass.setBindGroup(2, group);
		pass.setBindGroup(3, context.postUniforms);
		let bound: string | null = null;
		let draws = 0;
		for (const { geometry, slot, variant: key } of this.#draws) {
			if (key !== bound) {
				const pipeline = this.#pipelines.get(`${pipelinePrefix}/${key}`);
				if (pipeline === undefined) {
					continue;
				}
				pass.setPipeline(pipeline);
				bound = key;
			}
			// positions and normals, as the meshes bind them; without normals in the mesh the shader ignores slot 1
			const [position, normal] = geometry.vertices.streams;
			pass.setVertexBuffer(0, position.buffer, position.offset, position.size);
			pass.setVertexBuffer(1, normal.buffer ?? position.buffer, normal.offset, normal.size);
			pass.setIndexBuffer(geometry.indices.buffer, geometry.indices.format);
			for (const submesh of geometry.submeshes) {
				pass.drawIndexed(submesh.indexCount, 1, submesh.firstIndex, submesh.baseVertex, slot);
				draws++;
			}
		}
		return draws;
	}

	/** @returns bytes of the water buffers and foam/sector targets */
	get bytes(): number {
		let atlasBytes = 0;
		if (this.#sectorAtlas !== null) {
			const tex = this.#sectorAtlas.texture;
			atlasBytes = tex.width * tex.height * (tex.format === 'rgba8unorm' ? 4 : 1);
		}
		const queryBytes = this.#query === null ? 0 : this.#query.read.size + this.#query.result.size;
		return (
			this.#foam.bytes +
			this.#surfaces.size +
			(this.#configs?.size ?? 0) +
			this.#params.size +
			atlasBytes +
			queryBytes
		);
	}

	/** frees the buffers */
	destroy(): void {
		this.clear();
		this.#surfaces.destroy();
		this.#configs?.destroy();
		this.#params.destroy();
		this.#foam.destroy();
		this.#sectorAtlas?.texture.destroy();
	}
}
