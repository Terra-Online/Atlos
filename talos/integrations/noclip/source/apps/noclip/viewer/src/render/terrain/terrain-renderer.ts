import {
	TERRAIN_PAGE_SAMPLES,
	TERRAIN_SPLAT_CELLS,
	TERRAIN_SURFACE_BORDER,
	TERRAIN_SURFACE_TEXELS,
	type TerrainSplatInfo,
} from '@endfield/noclip-format/terrain';
import type { Vec3 } from '@endfield/noclip-format/values';

import { programs } from '../shader-programs.ts';

import { createBufferWithData } from '../../gfx/buffers.ts';
import { GrowableBuffer } from '../../gfx/growable-buffer.ts';
import type { PipelineCache } from '../../gfx/pipeline-cache.ts';
import { freeSlots } from '../../gfx/range-allocator.ts';
import { LINEAR_CLAMP, LINEAR_REPEAT_MIPMAPPED, sampler } from '../../gfx/samplers.ts';
import { type TexelWrite, writeTexturesStaged } from '../../gfx/staged-write.ts';
import type {
	DecodedSplat,
	DecodedHeights,
	DecodedLayer,
	DecodedSurface,
} from '../../package/decode-protocol.ts';
import { SHADOW_LAYERS, type ShadowLayerVolumes } from '../../scene/shadow-volumes.ts';
import type { TerrainPatch } from '../../streaming/selection.ts';
import type { BindLayouts } from '../core/bind-layouts.ts';
import { describeFill, describeWire } from '../core/fill-and-wire.ts';
import type { MainPassFormat } from '../core/render-targets.ts';
import type { ResidentSplat, ResidentHeights, ResidentLayer, ResidentSurface } from '../core/resident.ts';
import { SHADOW_DEPTH_STATE, shadowDepthState } from '../lighting/shadow-map.ts';
import { firstShadowLayer } from '../meshes/instance-culling.ts';

import { splatLayerBlobs } from './splat-layer-blobs.ts';

const PAGE_SIDE = TERRAIN_PAGE_SAMPLES;
const QUADS = PAGE_SIDE - 1;
const GRID = QUADS / 2 + 1;
/** u32 words per page slot (two samples per word) */
const PAGE_WORDS = Math.ceil((PAGE_SIDE * PAGE_SIDE) / 2);
const PAGE_BYTES = PAGE_WORDS * 4;
/** height page slots the pool starts with (0.5 MiB); grows automatically as terrain streams in */
const INITIAL_HEIGHT_SLOTS = 64;
const PATCH_FLOATS = 20;
const FILL_KEY = 'terrain/fill';
const WIRE_KEY = 'terrain/wire';
const SHADOW_KEY = 'terrain/shadow';
const LIGHT_SHADOW_KEY = 'terrain/light-shadow';

/** splat page slots; leaves within `DETAIL_DISTANCE` need a few dozen */
const DETAIL_SLOTS = 256;
const DETAIL_CELLS = TERRAIN_SPLAT_CELLS;
/** f32 words per layer in the layer storage buffer (5 vec4) */
const LAYER_FLOATS = 20;
/** bytes of one BC7 layer level, levels under 4² padded to a block */
const bc7LevelBytes = (size: number): number => Math.ceil(size / 4) ** 2 * 16;

const SURFACE_SIDE = TERRAIN_SURFACE_TEXELS;
const SURFACE_BORDER = TERRAIN_SURFACE_BORDER;
/** surface page slots at most; about 34 KiB each */
const SURFACE_SLOTS = 1024;

const vertexAt = (x: number, z: number): number => z * GRID + x;

const array = (texture: GPUTexture): GPUTextureView => texture.createView({ dimension: '2d-array' });

const gridIndices = (): { fill: Uint16Array; wire: Uint16Array } => {
	const fill: number[] = [];
	const wire: number[] = [];
	for (let z = 0; z < GRID - 1; z++) {
		for (let x = 0; x < GRID - 1; x++) {
			const a = vertexAt(x, z);
			const b = vertexAt(x + 1, z);
			const c = vertexAt(x, z + 1);
			const d = vertexAt(x + 1, z + 1);
			// the game's patch cuts its quads along alternating diagonals, which decides the triangles a hole
			// vertex takes with it. a quadrant starts on an even sample, so its parity is the page's.
			// clockwise seen from above in Unity's frame, i.e. front-facing like Unity geometry
			if (((x + z) & 1) === 0) {
				fill.push(a, c, d, d, b, a);
				wire.push(a, b, a, c, a, d);
			} else {
				fill.push(b, a, c, c, d, b);
				wire.push(a, b, a, c, b, c);
			}
		}
	}
	for (let i = 0; i < GRID - 1; i++) {
		wire.push(
			vertexAt(GRID - 1, i),
			vertexAt(GRID - 1, i + 1),
			vertexAt(i, GRID - 1),
			vertexAt(i + 1, GRID - 1),
		);
	}
	return { fill: new Uint16Array(fill), wire: new Uint16Array(wire) };
};

/** owns the height and surface pools, patch buffer and terrain pipelines */
export class TerrainRenderer {
	readonly #bc: boolean;
	readonly #pageLayout: { bytesPerRow: number; rowsPerImage: number };
	readonly #imageBytes: number;

	get surfaces(): boolean {
		return this.#surfaceCapacity > 0;
	}
	/** patches drawn last frame */
	patchCount = 0;
	/** triangles per patch */
	readonly patchTriangles = (GRID - 1) * (GRID - 1) * 2;

	#device: GPUDevice;
	#layout: GPUBindGroupLayout;
	/** height pages, one unit each */
	#heights: GrowableBuffer;
	/** the heights buffer version {@link #bindGroup} binds */
	#heightsVersion = -1;
	#albedo: GPUTexture;
	#normal: GPUTexture;
	#surfaceAllocated = false;
	#surfaceCapacity: number;
	#freeSurfaceSlots: number[];
	#surfaceBytes = 0;
	#surfaceSampler: GPUSampler;
	#detailControl: GPUTexture;
	#detailTint: GPUTexture;
	#detailIndex: GPUBuffer;
	#detailAllocated = false;
	#detailCapacity: number;
	#freeDetailSlots: number[];
	#detailBytes = 0;
	/** the package's layer textures, params and how many of the textures have arrived */
	#layers: {
		info: TerrainSplatInfo;
		diffuse: GPUTexture;
		normal: GPUTexture;
		params: GPUBuffer;
		/** layer blob → which arrays and layers it fills (identical textures share a blob) */
		targets: Map<number, { texture: GPUTexture; layer: number }[]>;
		uploaded: Set<number>;
	} | null = null;
	/** 1-layer stand-ins for the layers, created while a package has none */
	#placeholders: { diffuse: GPUTexture; normal: GPUTexture; params: GPUBuffer } | null = null;
	#layerSampler: GPUSampler;
	#patches: GPUBuffer;
	#patchCapacity: number;
	#patchData: Float32Array;
	#patchWords: Uint32Array;
	/** by selected patch: the first shadow layer it reaches, reused */
	#firstLayers = new Uint8Array(0);
	/** per first shadow layer, then one past the last: where its patches start, reused */
	#layerStarts = new Int32Array(SHADOW_LAYERS + 2);
	/** per shadow layer: how many patches from the start it draws */
	#layerEnds = new Int32Array(SHADOW_LAYERS);
	#fillIndices: GPUBuffer;
	#wireIndices: GPUBuffer;
	#fillCount: number;
	#wireCount: number;
	#bindGroup: GPUBindGroup;
	#pipelines: PipelineCache;

	/**
	 * @param device the device
	 * @param layouts shared layouts
	 * @param pipelines pipeline cache
	 * @param format the main pass's targets
	 * @param options `capacity`: height page slots the pool can grow to; `bc`: whether the device has BC
	 *   textures, without which surface pages aren't drawn
	 */
	constructor(
		device: GPUDevice,
		layouts: BindLayouts,
		pipelines: PipelineCache,
		format: MainPassFormat,
		options: { capacity: number; bc: boolean; shadow: { format: GPUTextureFormat; unclippedDepth: boolean } },
	) {
		this.#device = device;
		this.#pipelines = pipelines;
		this.#bc = options.bc;
		// Both formats have the same row pitch. In BC3 one row spans four texel rows.
		this.#pageLayout = { bytesPerRow: SURFACE_SIDE * 4, rowsPerImage: options.bc ? SURFACE_SIDE / 4 : SURFACE_SIDE };
		this.#imageBytes = this.#pageLayout.bytesPerRow * this.#pageLayout.rowsPerImage;
		this.#heights = new GrowableBuffer(device, {
			label: 'terrain heights',
			unitBytes: PAGE_BYTES,
			initialUnits: INITIAL_HEIGHT_SLOTS,
			maxUnits: options.capacity,
			usage: GPUBufferUsage.STORAGE,
		});
		// surface and splat arrays stay 1-layer placeholders until the first page uploads, avoiding ~79 MiB on
		// non-terrain scenes (interiors, dungeons)
		// Keep the surface pool within its native byte budget on devices that expand to RGBA.
		this.#surfaceCapacity = Math.min(options.bc ? SURFACE_SLOTS : SURFACE_SLOTS / 4, device.limits.maxTextureArrayLayers);
		this.#freeSurfaceSlots = freeSlots(this.#surfaceCapacity);
		this.#albedo = this.#placeholderTexture('terrain albedo placeholder');
		this.#normal = this.#placeholderTexture('terrain normal placeholder');
		this.#surfaceSampler = sampler(device, LINEAR_CLAMP);
		this.#layerSampler = sampler(device, { ...LINEAR_REPEAT_MIPMAPPED, maxAnisotropy: 8 });

		this.#detailCapacity = Math.min(DETAIL_SLOTS, device.limits.maxTextureArrayLayers);
		this.#freeDetailSlots = freeSlots(this.#detailCapacity);
		this.#detailControl = this.#placeholderTexture('terrain splat control placeholder');
		this.#detailTint = this.#placeholderTexture('terrain splat tint placeholder');
		this.#detailIndex = this.#placeholderDetailIndex();
		this.#patchCapacity = 8192;
		this.#patchData = new Float32Array(this.#patchCapacity * PATCH_FLOATS);
		this.#patchWords = new Uint32Array(this.#patchData.buffer);
		this.#patches = device.createBuffer({
			label: 'terrain patches',
			size: this.#patchData.byteLength,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		const { fill, wire } = gridIndices();
		this.#fillCount = fill.length;
		this.#wireCount = wire.length;
		const usage = GPUBufferUsage.INDEX;
		this.#fillIndices = createBufferWithData(device, { label: 'terrain fill indices', usage, data: fill });
		this.#wireIndices = createBufferWithData(device, { label: 'terrain wire indices', usage, data: wire });
		this.#layout = layouts.terrain;
		this.#bindGroup = this.#createBindGroup();

		const module = pipelines.module(
			'terrain',
			format.packed ? programs.packedTerrain() : programs.terrain(),
		);
		const layout = layouts.terrainPipeline;
		const vertex = { module, entryPoint: 'vsTerrain' };
		const targets = format.targets;
		void pipelines.prepare(FILL_KEY, () =>
			describeFill(
				format,
				{ layout, vertex, fragment: { module, entryPoint: 'fsTerrainMain', targets } },
				{ frontFace: 'cw', cullMode: 'back' },
			),
		);
		pipelines.defer(WIRE_KEY, () =>
			describeWire(format, { layout, vertex, fragment: { module, entryPoint: 'fsTerrainWire', targets } }),
		);
		void pipelines.prepare(SHADOW_KEY, () => ({
			layout,
			vertex,
			fragment: { module, entryPoint: 'fsTerrainShadow', targets: [] },
			primitive: { topology: 'triangle-list', unclippedDepth: options.shadow.unclippedDepth },
			depthStencil: shadowDepthState(options.shadow.format),
		}));
		void pipelines.prepare(LIGHT_SHADOW_KEY, () => ({
			layout,
			vertex,
			fragment: { module, entryPoint: 'fsTerrainShadow', targets: [] },
			primitive: { topology: 'triangle-list' },
			depthStencil: SHADOW_DEPTH_STATE,
		}));
	}

	#createBindGroup(): GPUBindGroup {
		const device = this.#device;
		const layers = this.#layers ?? this.#placeholderLayers();
		this.#heightsVersion = this.#heights.version;
		return device.createBindGroup({
			label: 'terrain',
			layout: this.#layout,
			entries: [
				{ binding: 0, resource: { buffer: this.#heights.buffer } },
				{ binding: 1, resource: { buffer: this.#patches } },
				{ binding: 2, resource: array(this.#albedo) },
				{ binding: 3, resource: array(this.#normal) },
				{ binding: 4, resource: this.#surfaceSampler },
				{ binding: 5, resource: array(this.#detailControl) },
				{ binding: 6, resource: array(this.#detailTint) },
				{ binding: 7, resource: array(layers.diffuse) },
				{ binding: 8, resource: array(layers.normal) },
				{ binding: 9, resource: { buffer: this.#detailIndex } },
				{ binding: 10, resource: { buffer: layers.params } },
				{ binding: 11, resource: this.#layerSampler },
			],
		});
	}

	/** 1-layer stand-ins that keep the bind group valid while a package has no layers */
	#placeholderLayers(): { diffuse: GPUTexture; normal: GPUTexture; params: GPUBuffer } {
		if (this.#placeholders === null) {
			const texture = (label: string): GPUTexture =>
				this.#device.createTexture({
					label,
					size: [4, 4, 1],
					format: 'rgba8unorm',
					usage: GPUTextureUsage.TEXTURE_BINDING,
				});
			this.#placeholders = {
				diffuse: texture('no terrain layer diffuse'),
				normal: texture('no terrain layer normal'),
				params: this.#device.createBuffer({
					label: 'no terrain layers',
					size: LAYER_FLOATS * 4,
					usage: GPUBufferUsage.STORAGE,
				}),
			};
		}
		return this.#placeholders;
	}

	#placeholderTexture(label: string): GPUTexture {
		return this.#device.createTexture({
			label,
			size: [4, 4, 1],
			format: 'rgba8unorm',
			dimension: '2d',
			usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
		});
	}

	#placeholderDetailIndex(): GPUBuffer {
		return this.#device.createBuffer({
			label: 'terrain splat index placeholder',
			size: DETAIL_CELLS * DETAIL_CELLS * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
	}

	#ensureSurfacePools(): void {
		if (this.#surfaceAllocated || !this.surfaces) {
			return;
		}
		this.#albedo.destroy();
		this.#normal.destroy();
		const slots = this.#surfaceCapacity;
		const make = (label: string): GPUTexture =>
			this.#device.createTexture({
				label,
				size: [SURFACE_SIDE, SURFACE_SIDE, slots],
				format: this.#bc ? 'bc3-rgba-unorm' : 'rgba8unorm',
				dimension: '2d',
				usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
			});
		this.#albedo = make('terrain albedo pages');
		this.#normal = make('terrain normal pages');
		this.#surfaceBytes = slots * this.#imageBytes * 2;
		this.#surfaceAllocated = true;
		this.#bindGroup = this.#createBindGroup();
	}

	#ensureDetailPools(): void {
		if (this.#detailAllocated || !this.surfaces || this.#detailCapacity === 0) {
			return;
		}
		this.#detailControl.destroy();
		this.#detailTint.destroy();
		this.#detailIndex.destroy();
		const slots = this.#detailCapacity;
		this.#detailControl = this.#device.createTexture({
			label: 'terrain splat control',
			size: [SURFACE_SIDE, SURFACE_SIDE, slots],
			format: 'rgba8unorm',
			usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
		});
		this.#detailTint = this.#device.createTexture({
			label: 'terrain splat tint',
			size: [SURFACE_SIDE, SURFACE_SIDE, slots],
			format: this.#bc ? 'bc3-rgba-unorm-srgb' : 'rgba8unorm-srgb',
			usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
		});
		this.#detailIndex = this.#device.createBuffer({
			label: 'terrain splat index',
			size: slots * DETAIL_CELLS * DETAIL_CELLS * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		this.#detailBytes = slots * (SURFACE_SIDE * SURFACE_SIDE * 4 + this.#imageBytes);
		this.#detailAllocated = true;
		this.#bindGroup = this.#createBindGroup();
	}

	#releaseUnusedPools(): void {
		if (this.#surfaceAllocated && this.#freeSurfaceSlots.length === this.#surfaceCapacity) {
			this.#albedo.destroy();
			this.#normal.destroy();
			this.#albedo = this.#placeholderTexture('terrain albedo placeholder');
			this.#normal = this.#placeholderTexture('terrain normal placeholder');
			this.#surfaceBytes = 0;
			this.#surfaceAllocated = false;
		}
		if (this.#detailAllocated && this.#freeDetailSlots.length === this.#detailCapacity) {
			this.#detailControl.destroy();
			this.#detailTint.destroy();
			this.#detailIndex.destroy();
			this.#detailControl = this.#placeholderTexture('terrain splat control placeholder');
			this.#detailTint = this.#placeholderTexture('terrain splat tint placeholder');
			this.#detailIndex = this.#placeholderDetailIndex();
			this.#detailBytes = 0;
			this.#detailAllocated = false;
		}
	}

	/**
	 * sets the package's terrain layers: allocates their texture arrays and uploads their parameters. the
	 * textures arrive through {@link uploadLayer}; each page draws detail once its own layers have arrived.
	 *
	 * @param info the manifest's detail section, or `null` to drop the current package's layers
	 */
	setSplat(info: TerrainSplatInfo | null): void {
		if (this.#layers !== null) {
			this.#layers.diffuse.destroy();
			this.#layers.normal.destroy();
			this.#layers.params.destroy();
			this.#layers = null;
		}
		if (info === null) {
			this.#releaseUnusedPools();
		}
		if (info !== null && this.surfaces && info.diffuse.length > 0) {
			const count = info.diffuse.length;
			const texture = (label: string, format: GPUTextureFormat): GPUTexture =>
				this.#device.createTexture({
					label,
					size: [info.textureSize, info.textureSize, count],
					mipLevelCount: info.textureLevels,
					format,
					usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
				});
			const isRgba = !this.#bc || info.textureFormat === 'rgba8';
			const diffuse = texture('terrain layer diffuse', isRgba ? 'rgba8unorm-srgb' : 'bc7-rgba-unorm-srgb');
			const normal = texture('terrain layer normal', isRgba || info.normalFormat === 'rgba8' ? 'rgba8unorm' : 'bc7-rgba-unorm');
			const data = new Float32Array(Math.max(1, info.layers.length) * LAYER_FLOATS);
			for (const [i, layer] of info.layers.entries()) {
				data.set(
					[
						layer.tiling,
						layer.offset[0],
						layer.offset[1],
						layer.normalScale,
						...layer.diffuseScale,
						layer.blendBorder,
						...layer.meanColor,
						layer.texture,
						layer.height[0],
						layer.height[1],
						layer.occlusion[0],
						layer.occlusion[1],
						layer.roughness[0],
						layer.roughness[1],
						0,
						0,
					],
					i * LAYER_FLOATS,
				);
			}
			const params = createBufferWithData(this.#device, {
				label: 'terrain layers',
				usage: GPUBufferUsage.STORAGE,
				data,
			});
			const targets = new Map<number, { texture: GPUTexture; layer: number }[]>();
			const target = (blob: number, into: GPUTexture, layer: number): void => {
				targets.getOrInsertComputed(blob, () => []).push({ texture: into, layer });
			};
			for (let i = 0; i < count; i++) {
				target(info.diffuse[i], diffuse, i);
				target(info.normal[i], normal, i);
			}
			this.#layers = { info, diffuse, normal, params, targets, uploaded: new Set() };
		}
		this.#bindGroup = this.#createBindGroup();
	}

	/**
	 * uploads one layer texture into its array layer
	 *
	 * @param blob the layer blob, one of those {@link setSplat} named
	 * @param decoded its levels
	 * @returns the residency
	 * @throws {Error} if the blob isn't one of the package's layer textures or has the wrong size
	 */
	uploadLayer(blob: number, decoded: DecodedLayer): ResidentLayer {
		const layers = this.#layers;
		const targets = layers?.targets.get(blob);
		if (layers === null || targets === undefined) {
			throw new Error(`blob ${blob} isn't a terrain layer texture of this package`);
		}
		const { textureSize, textureLevels } = layers.info;
		let bytes = 0;
		const writes: TexelWrite[] = [];
		const data = new Uint8Array(decoded.data);
		for (const target of targets) {
			const isRgba = target.texture.format === 'rgba8unorm' || target.texture.format === 'rgba8unorm-srgb';
			let offset = 0;
			for (let level = 0; level < textureLevels; level++) {
				const size = Math.max(1, textureSize >> level);
				const blocks = Math.ceil(size / 4);
				const levelBytes = isRgba ? size * size * 4 : bc7LevelBytes(size);
				if (offset + levelBytes > data.byteLength) {
					throw new Error(`terrain layer blob ${blob} is shorter than its ${textureLevels} levels`);
				}
				writes.push({
					destination: { texture: target.texture, mipLevel: level, origin: [0, 0, target.layer] },
					data: data.subarray(offset, offset + levelBytes),
					bytesPerRow: isRgba ? size * 4 : blocks * 16,
					rowsPerImage: isRgba ? size : blocks,
					size: isRgba ? [size, size, 1] : [blocks * 4, blocks * 4, 1],
				});
				offset += levelBytes;
			}
			bytes += offset;
		}
		writeTexturesStaged(this.#device, writes);
		layers.uploaded.add(blob);
		return { kind: 'layer', bytes };
	}

	/**
	 * uploads a splat page into a free slot
	 *
	 * @param decoded the page
	 * @returns the residency, or `null` if no slot was free
	 * @throws {Error} if the page doesn't have the sizes the shader is written for
	 */
	uploadSplat(decoded: DecodedSplat): ResidentSplat | null {
		if (decoded.side !== SURFACE_SIDE || decoded.cells !== DETAIL_CELLS) {
			throw new Error(`splat page of ${decoded.side}² with ${decoded.cells}² cells isn't supported`);
		}
		if (this.#layers === null) {
			return null;
		}
		const slot = this.#freeDetailSlots.pop();
		if (slot === undefined) {
			return null;
		}
		this.#ensureDetailPools();
		const queue = this.#device.queue;
		const size = [SURFACE_SIDE, SURFACE_SIDE, 1];
		queue.writeTexture(
			{ texture: this.#detailControl, origin: [0, 0, slot] },
			decoded.control,
			{ bytesPerRow: SURFACE_SIDE * 4, rowsPerImage: SURFACE_SIDE },
			size,
		);
		queue.writeTexture(
			{ texture: this.#detailTint, origin: [0, 0, slot] },
			decoded.tint,
			this.#pageLayout,
			size,
		);
		queue.writeBuffer(this.#detailIndex, slot * DETAIL_CELLS * DETAIL_CELLS * 4, decoded.index);
		return {
			kind: 'splat',
			bytes: SURFACE_SIDE * SURFACE_SIDE * 4 + this.#imageBytes + decoded.index.byteLength,
			slot,
			layerBlobs: splatLayerBlobs(this.#layers.info, decoded.index),
		};
	}

	/** @param resident a page from {@link uploadSplat}; its slot returns to the pool */
	releaseSplat(resident: ResidentSplat): void {
		this.#freeDetailSlots.push(resident.slot);
	}

	/** @returns bytes of the fixed GPU allocations */
	get bytes(): number {
		return this.#heights.bytes + this.#patchData.byteLength + this.#surfaceBytes + this.#detailBytes;
	}

	/** destroys the GPU allocations, the package's layers included; the renderer can't be used after */
	destroy(): void {
		for (const owned of [this.#layers, this.#placeholders]) {
			owned?.diffuse.destroy();
			owned?.normal.destroy();
			owned?.params.destroy();
		}
		this.#heights.destroy();
		this.#albedo.destroy();
		this.#normal.destroy();
		this.#detailControl.destroy();
		this.#detailTint.destroy();
		this.#detailIndex.destroy();
		this.#patches.destroy();
		this.#fillIndices.destroy();
		this.#wireIndices.destroy();
	}

	/**
	 * uploads a height page into a free slot, growing the pool if needed.
	 *
	 * @param decoded the page
	 * @param options `keepSamples` keeps the samples on the CPU, for ground-height queries
	 * @returns the residency, or `null` if the pool is full at its largest
	 * @throws {Error} if the page isn't {@link PAGE_SIDE} samples across
	 */
	upload(decoded: DecodedHeights, options: { keepSamples: boolean }): ResidentHeights | null {
		if (decoded.side !== PAGE_SIDE) {
			throw new Error(`height page side ${decoded.side} isn't ${PAGE_SIDE}`);
		}
		const slot = this.#heights.allocate(1)?.start;
		if (slot === undefined) {
			return null;
		}
		this.#device.queue.writeBuffer(this.#heights.buffer, slot * PAGE_BYTES, decoded.samples);
		return {
			kind: 'heights',
			bytes: PAGE_BYTES,
			slot,
			samples: options.keepSamples ? decoded.samples : null,
		};
	}

	/** @param resident a page from {@link upload}; its slot returns to the pool */
	release(resident: ResidentHeights): void {
		this.#heights.free({ start: resident.slot, count: 1 });
	}

	/**
	 * uploads a surface page into a free layer.
	 *
	 * @param decoded the page
	 * @returns the residency, or `null` if no layer was free (always, without BC textures)
	 * @throws {Error} if the page isn't {@link SURFACE_SIDE} texels across
	 */
	uploadSurface(decoded: DecodedSurface): ResidentSurface | null {
		if (decoded.side !== SURFACE_SIDE) {
			throw new Error(`surface page side ${decoded.side} isn't ${SURFACE_SIDE}`);
		}
		const slot = this.#freeSurfaceSlots.pop();
		if (slot === undefined) {
			return null;
		}
		this.#ensureSurfacePools();
		const layout = this.#pageLayout;
		const size = [SURFACE_SIDE, SURFACE_SIDE, 1];
		this.#device.queue.writeTexture(
			{ texture: this.#albedo, origin: [0, 0, slot] },
			decoded.albedo,
			layout,
			size,
		);
		this.#device.queue.writeTexture(
			{ texture: this.#normal, origin: [0, 0, slot] },
			decoded.normal,
			layout,
			size,
		);
		return { kind: 'surface', bytes: this.#imageBytes * 2, slot };
	}

	/** @param resident a page from {@link uploadSurface}; its layer returns to the pool */
	releaseSurface(resident: ResidentSurface): void {
		this.#freeSurfaceSlots.push(resident.slot);
	}

	/**
	 * writes this frame's patches, relative to the eye.
	 *
	 * @param patches selected patches
	 * @param eye camera position, f64
	 * @param shadowLayers the shadow layers as fitted this frame, which the patches are grouped by, or `null`
	 *   without shadows
	 */
	prepare(patches: readonly TerrainPatch[], eye: Vec3, shadowLayers: ShadowLayerVolumes | null): void {
		// the patches whose quadrants fit, in selection order
		let count = 0;
		let total = 0;
		for (; count < patches.length; count++) {
			const quadrants = patches[count].quadrant < 0 ? 4 : 1;
			if (total + quadrants > this.#patchCapacity) {
				break;
			}
			total += quadrants;
		}
		const data = this.#patchData;
		const words = this.#patchWords;
		// patches go in order of the first shadow layer their bounds reach, so each layer draws a prefix
		if (this.#firstLayers.length < count) {
			this.#firstLayers = new Uint8Array(this.#patchCapacity);
		}
		const firsts = this.#firstLayers;
		const starts = this.#layerStarts;
		starts.fill(0);
		for (let i = 0; i < count; i++) {
			const { min, max } = patches[i].bounds;
			const hx = (max[0] - min[0]) / 2;
			const hy = (max[1] - min[1]) / 2;
			const hz = (max[2] - min[2]) / 2;
			const first =
				shadowLayers === null
					? 0
					: firstShadowLayer(
							shadowLayers,
							min[0] + hx - eye[0],
							min[1] + hy - eye[1],
							min[2] + hz - eye[2],
							Math.sqrt(hx * hx + hy * hy + hz * hz),
						);
			firsts[i] = first;
			// a whole page draws as its four quadrants
			starts[first + 1] += patches[i].quadrant < 0 ? 4 : 1;
		}
		for (let layer = 1; layer <= SHADOW_LAYERS + 1; layer++) {
			starts[layer] += starts[layer - 1];
		}
		// a layer draws the patches that reach it first or an earlier layer: those before the next group
		const ends = this.#layerEnds;
		for (let layer = 0; layer < SHADOW_LAYERS; layer++) {
			ends[layer] = starts[layer + 1];
		}
		for (let i = 0; i < count; i++) {
			const { item, node, quadrant, morphStart, morphEnd, surface, detail } = patches[i];
			const quadrants = quadrant < 0 ? 4 : 1;
			const at = starts[firsts[i]] * PATCH_FLOATS;
			starts[firsts[i]] += quadrants;
			data[at] = node.minX - eye[0];
			data[at + 1] = node.minZ - eye[2];
			data[at + 2] = node.size / QUADS;
			data[at + 3] = node.level;
			words[at + 4] = item.resident?.kind === 'heights' ? item.resident.slot : 0;
			words[at + 5] = quadrant < 0 ? 0 : (quadrant & 1) * (GRID - 1);
			words[at + 6] = quadrant < 0 ? 0 : (quadrant >> 1) * (GRID - 1);
			const page = surface?.item.resident;
			words[at + 7] = page?.kind === 'surface' ? page.slot + 1 : 0;
			data[at + 8] = Number.isFinite(morphStart) ? morphStart : 0;
			data[at + 9] = Number.isFinite(morphEnd) ? morphEnd : 0;
			// A terrain fragment reports its node in the same target as mesh mip feedback.
			data[at + 10] = node.index + 1;
			data[at + 11] = 0;
			// the page's uv is affine in world x, z: `(rel.xz − corner) · scale + border`
			const covered = surface?.node ?? node;
			data[at + 12] = covered.minX - eye[0];
			data[at + 13] = covered.minZ - eye[2];
			data[at + 14] = (SURFACE_SIDE - 2 * SURFACE_BORDER) / SURFACE_SIDE / covered.size;
			data[at + 15] = SURFACE_BORDER / SURFACE_SIDE;
			// layer uvs need world position: the node's corner (whole metres, exact in f32) and the eye's height
			const splatPage = detail?.resident;
			data[at + 16] = node.minX;
			data[at + 17] = node.minZ;
			data[at + 18] = eye[1];
			words[at + 19] =
				splatPage?.kind === 'splat' && this.#layers?.uploaded.isSupersetOf(splatPage.layerBlobs)
					? splatPage.slot + 1
					: 0;
			for (let q = 1; q < quadrants; q++) {
				const to = at + q * PATCH_FLOATS;
				data.copyWithin(to, at, at + PATCH_FLOATS);
				words[to + 5] = (q & 1) * (GRID - 1);
				words[to + 6] = (q >> 1) * (GRID - 1);
			}
		}
		this.patchCount = total;
		if (total > 0) {
			this.#device.queue.writeBuffer(this.#patches, 0, data, 0, total * PATCH_FLOATS);
		}
	}

	/**
	 * draws the shaded terrain.
	 *
	 * @param pass the main pass, with group 0 bound
	 * @returns draw calls issued
	 */
	encode(pass: GPURenderPassEncoder): number {
		return this.#encode(pass, FILL_KEY, this.#fillIndices, this.#fillCount);
	}

	/**
	 * draws the terrain into a shadow cascade: the patches that reach it, as {@link prepare} grouped them.
	 *
	 * @param pass a shadow pass, with group 0 bound
	 * @param layer the shadow layer
	 * @returns draw calls issued
	 */
	encodeShadow(pass: GPURenderPassEncoder, layer: number): number {
		return this.#encode(pass, SHADOW_KEY, this.#fillIndices, this.#fillCount, this.#layerEnds[layer]);
	}

	/**
	 * draws the terrain into a local-light shadow tile.
	 *
	 * @param pass a local-light shadow pass, with group 0 bound
	 * @param layer the shadow layer whose patches are drawn
	 * @returns draw calls issued
	 */
	encodeLightShadow(pass: GPURenderPassEncoder, layer: number): number {
		return this.#encode(pass, LIGHT_SHADOW_KEY, this.#fillIndices, this.#fillCount, this.#layerEnds[layer]);
	}

	/**
	 * draws the terrain's grid lines.
	 *
	 * @param pass the main pass, with group 0 bound
	 * @returns draw calls issued
	 */
	encodeWireframe(pass: GPURenderPassEncoder): number {
		return this.#encode(pass, WIRE_KEY, this.#wireIndices, this.#wireCount);
	}

	#encode(
		pass: GPURenderPassEncoder,
		key: string,
		indices: GPUBuffer,
		indexCount: number,
		patches = this.patchCount,
	): number {
		const pipeline = this.#pipelines.get(key);
		if (pipeline === undefined || patches === 0) {
			return 0;
		}
		if (this.#heightsVersion !== this.#heights.version) {
			this.#bindGroup = this.#createBindGroup();
		}
		pass.setPipeline(pipeline);
		pass.setBindGroup(1, this.#bindGroup);
		pass.setIndexBuffer(indices, 'uint16');
		pass.drawIndexed(indexCount, patches);
		return 1;
	}
}
