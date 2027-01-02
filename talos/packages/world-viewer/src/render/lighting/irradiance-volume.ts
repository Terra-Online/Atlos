import type { IrradianceRegionInfo, IrradianceTable } from '@atlos/world-format/irradiance';
import type { Vec3 } from '@atlos/world-format/values';

import { type TgpuBindGroup, type TgpuComputePipeline, type TgpuRoot, d } from 'typegpu';

import { createUniformBuffer } from '../../gfx/buffers.ts';
import { GrowableBuffer } from '../../gfx/growable-buffer.ts';
import type { AsyncPipeline, PipelineCache } from '../../gfx/pipeline-cache.ts';
import { LINEAR_CLAMP, LINEAR_REPEAT, sampler } from '../../gfx/samplers.ts';
import { writeBufferStaged } from '../../gfx/staged-write.ts';
import { vec3From } from '../../math/vec3.ts';
import type { DecodedIrradiance } from '../../package/decode-protocol.ts';
import { boxInFrustum, type Plane } from '../../scene/camera.ts';
import type { StreamManager } from '../../streaming/stream-manager.ts';
import type { ResidentIrradiance } from '../core/resident.ts';

import { IRRADIANCE_DEPTH, IRRADIANCE_SLAB as SLAB } from './irradiance-clipmap.ts';
import { irradianceCopies, irradianceSlices, SIZE, type Slice } from './irradiance-slices.ts';
import {
	IrradianceRegionSchema,
	IrradianceUpdateSchema,
	csIrradianceUpdate,
	irradianceUpdateLayout,
} from './irradiance-update-shader.ts';

/** metres between probes, per level */
const SPACING = [0.5, 2, 8] as const;
/** a level re-centres once the camera is this many texels from its centre (well within its fade margin) */
const RECENTRE = 4;
/**
 * cell buffer size to start with and at most (bytes). the windows around the camera hold tens of MB of cells,
 * and the streaming budget bounds what stays resident besides
 */
const CELL_BUFFER_INITIAL = 8 * 1024 ** 2;
const CELL_BUFFER_MAX = 192 * 1024 ** 2;
/** Nearest lighting first, alongside the surfaces that sample it. */
const PRIORITY = [400, 100, 25] as const;

/** probe units (0.5 m) of `world`, with world 0 at this value */
const ORIGIN = 8192;
/** region bakes the finest level applies at once (Dijiang has four rooms) */
const MAX_REGIONS = 8;
/** words per region in the regions buffer: origin xyz, first cell word, size xyz, padding */
const REGION_WORDS = d.sizeOf(IrradianceRegionSchema) / 4;
/** words of {@link IrradianceUpdateSchema} */
const UPDATE_WORDS = d.sizeOf(IrradianceUpdateSchema) / 4;
const PIPELINE_KEY = 'irradiance update';

interface Level {
	/** probe index of the centre, in this level's spacing; `null` before the first update */
	center: [number, number, number] | null;
	/** last encoded centre, independent of how many times prepare has run */
	encoded: Vec3 | null;
	/** cell window: minimum cell index and size, and the slots last written */
	windowMin: [number, number, number];
	windowSize: [number, number, number];
	slots: Uint32Array;
	/** the window's first word in the windows buffer */
	windowBase: number;
	/** window table moved since the last encode, even if no retained cell changed */
	shifted: boolean;
	/** full invalidation on releases, region changes and ambiguous input history */
	dirty: boolean;
	/** changed cells accumulated across prepares until the next encode */
	changed: Vec3[];
	/** each of the three possible slices needs a separate origin until submit */
	uniforms: GPUBuffer[];
	groups: TgpuBindGroup[];
}

/** a clipmap's A (L0 rgb) and B (three slabs along y of L1) */
interface Clipmap {
	a: GPUTexture;
	b: GPUTexture;
}

/** owns the cell buffer, the clipmaps and their update pass; holds one package's volume at a time */
export class IrradianceVolume {
	#root: TgpuRoot;
	#device: GPUDevice;
	#pipeline: AsyncPipeline<TgpuComputePipeline>;
	/** each cell key's bakes in table order: the first whose group shows applies */
	#cells = new Map<number, { blob: number; group: number }[]>();
	/** the resident cells, in words */
	#buffer: GrowableBuffer;
	/** the cell buffer version the level groups bind */
	#bufferVersion = 0;
	#windows: GPUBuffer;
	/** the package's region bakes, and which visibility groups show */
	#regions: readonly IrradianceRegionInfo[] = [];
	#groupsShown: readonly boolean[] = [];
	/** the regions the finest level last applied, as written to {@link #regionBuffer} */
	#applied = new Int32Array(MAX_REGIONS * REGION_WORDS);
	#appliedCount = 0;
	/** the regions being gathered this frame, swapped with {@link #applied} when they differ */
	#gathered = new Int32Array(MAX_REGIONS * REGION_WORDS);
	#regionBuffer: GPUBuffer;
	#update = new Int32Array(UPDATE_WORDS);
	#levels: Level[];
	/** every level, stacked along z; the lighting and the update pass read these */
	#stacked: Clipmap;
	/** one level, which the update pass writes before it's copied into its slab */
	#scratch: Clipmap;
	/** whether {@link #stacked} and {@link #scratch} are the 1 × 1 × 1 stand-ins of a package without a volume */
	#placeholder = true;
	readonly sampler: GPUSampler;
	readonly clampSampler: GPUSampler;

	/**
	 * starts without a volume; see {@link setPackage}.
	 *
	 * @param root the TypeGPU root
	 * @param pipelines the pipeline cache, which compiles the update pass
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache) {
		const device = root.device;
		this.#root = root;
		this.#device = device;
		this.#regionBuffer = device.createBuffer({
			label: 'irradiance regions',
			size: MAX_REGIONS * REGION_WORDS * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		this.#buffer = cellBuffer(device, true);
		this.sampler = sampler(device, LINEAR_REPEAT);
		this.clampSampler = sampler(device, LINEAR_CLAMP);
		this.#pipeline = pipelines.prepareTgpuCompute(PIPELINE_KEY, () =>
			root.createComputePipeline({ compute: csIrradianceUpdate }),
		);

		// each level's window spans the cells its probes fall in: size · spacing / cell size, plus one
		const windowSizes = SPACING.map((spacing, level) =>
			vec3From((axis) => Math.floor((SIZE[axis] * spacing) / (32 << level)) + 1),
		);
		const windowWords = windowSizes.map(([x, y, z]) => x * y * z);
		this.#windows = device.createBuffer({
			label: 'irradiance windows',
			size: windowWords.reduce((sum, n) => sum + n, 0) * 4,
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
		});
		[this.#stacked, this.#scratch] = clipmaps(device, true);
		let windowBase = 0;
		this.#levels = SPACING.map((_, level) => {
			const out: Level = {
				center: null,
				encoded: null,
				windowMin: [0, 0, 0],
				windowSize: windowSizes[level],
				slots: new Uint32Array(windowWords[level]),
				windowBase,
				shifted: false,
				dirty: true,
				changed: [],
				uniforms: SIZE.map((_, axis) =>
					createUniformBuffer(device, `irradiance update ${level}/${axis}`, UPDATE_WORDS * 4),
				),
				groups: [],
			};
			windowBase += windowWords[level];
			return out;
		});
		this.#rebindLevels();
	}

	/**
	 * replaces the volume with a package's, dropping its resident cells: the caller drops the stream holding
	 * them first. rebind {@link views} and the samplers afterwards.
	 *
	 * @param table the package's cells (empty for none), each bake applying while its group shows
	 * @param regions the package's region bakes, which apply while their groups show (see
	 *   {@link setGroupsShown})
	 */
	setPackage(table: IrradianceTable, regions: readonly IrradianceRegionInfo[]): void {
		const device = this.#device;
		this.#regions = regions;
		this.#cells.clear();
		for (let i = 0; i < table.keys.length; i++) {
			this.#cells
				.getOrInsertComputed(table.keys[i], () => [])
				.push({ blob: table.blobs[i], group: table.groups[i] });
		}
		const empty = table.keys.length === 0;
		this.#buffer.destroy();
		this.#buffer = cellBuffer(device, empty);
		if (empty !== this.#placeholder) {
			for (const texture of [this.#stacked.a, this.#stacked.b, this.#scratch.a, this.#scratch.b]) {
				texture.destroy();
			}
			[this.#stacked, this.#scratch] = clipmaps(device, empty);
			this.#placeholder = empty;
		}
		this.#applied.fill(0);
		this.#appliedCount = 0;
		for (const level of this.#levels) {
			level.center = null;
			level.encoded = null;
			level.windowMin = [0, 0, 0];
			level.slots.fill(0);
			level.shifted = false;
			level.dirty = true;
			level.changed.length = 0;
		}
		this.#rebindLevels();
	}

	/** points the levels' update groups at the current cell buffer and clipmaps */
	#rebindLevels(): void {
		this.#bufferVersion = this.#buffer.version;
		const shared = {
			cells: this.#buffer.buffer,
			windows: this.#windows,
			outA: this.#scratch.a.createView(),
			outB: this.#scratch.b.createView(),
			coarseA: this.#stacked.a.createView(),
			coarseB: this.#stacked.b.createView(),
			coarseRepeat: this.sampler,
			coarseClamp: this.clampSampler,
			regions: this.#regionBuffer,
		};
		for (const level of this.#levels) {
			level.groups = level.uniforms.map((update) =>
				this.#root.createBindGroup(irradianceUpdateLayout, { update, ...shared }),
			);
		}
	}

	/**
	 * @param shown per visibility group, whether it shows; a cell's bake or a region bake applies while its
	 *   group does
	 */
	setGroupsShown(shown: readonly boolean[]): void {
		this.#groupsShown = shown;
	}

	/** whether the package has a volume at all */
	get active(): boolean {
		return this.#cells.size > 0;
	}

	/** @returns views of the clipmaps with the levels stacked along z, A (L0) and B (L1 slabs) */
	views(): { a: GPUTextureView; b: GPUTextureView } {
		return { a: this.#stacked.a.createView(), b: this.#stacked.b.createView() };
	}

	/**
	 * @returns the world position (m) of each level's clipmap centre, or `null` for a level not filled yet,
	 *   counting levels {@link encode} fills this frame as filled
	 */
	centers(): (Vec3 | null)[] {
		const compiled = this.#pipeline.get() !== undefined;
		return this.#levels.map((level, i) =>
			level.center === null || !compiled
				? null
				: [level.center[0] * SPACING[i], level.center[1] * SPACING[i], level.center[2] * SPACING[i]],
		);
	}

	/**
	 * copies a streamed cell into the cell buffer, growing it if needed.
	 *
	 * @param decoded the cell
	 * @returns its residency, or `null` if the buffer is full at its largest
	 */
	upload(decoded: DecodedIrradiance): ResidentIrradiance | null {
		const words = decoded.data.byteLength >> 2;
		const alloc = this.#buffer.allocate(words);
		if (alloc === null) {
			return null;
		}
		writeBufferStaged(this.#device, this.#buffer.buffer, alloc.start * 4, decoded.data);
		return { kind: 'irradiance', bytes: decoded.data.byteLength, alloc };
	}

	/** @param resident a cell's residency, freed */
	release(resident: ResidentIrradiance): void {
		// The allocator can reuse the same offset before the next draw. A different
		// bake at an unchanged address must still invalidate the retained probes.
		const start = resident.alloc.start;
		for (const level of this.#levels) {
			if (level.slots.includes(start + 1)) {
				level.dirty = true;
			}
		}
		for (let i = 0; i < this.#appliedCount; i++) {
			if (this.#applied[i * REGION_WORDS + 3] === start) {
				this.#levels[0].dirty = true;
			}
		}
		this.#buffer.free(resident.alloc);
	}

	/**
	 * re-centres the levels on the camera and wants the cells they cover; call before the stream update. levels
	 * whose centre or resident cells changed are refilled by the next {@link encode}.
	 *
	 * @param stream the stream manager holding the cells
	 * @param eye the camera's world position
	 */
	prepare(stream: StreamManager, eye: Vec3, planes: readonly Plane[]): void {
		if (!this.active) {
			return;
		}
		const groupsShown = this.#groupsShown;
		for (const [index, level] of this.#levels.entries()) {
			const spacing = SPACING[index];
			const wanted = vec3From((axis) => Math.round(eye[axis] / spacing));
			if (level.center === null || wanted.some((v, axis) => Math.abs(v - level.center![axis]) > RECENTRE)) {
				level.center = wanted;
			}
			const center = level.center;
			// the cells the level's probes fall in
			const step = 1 << (2 * index);
			const shift = 6 + index;
			const min = vec3From((axis) => ((center[axis] - SIZE[axis] / 2) * step + ORIGIN) >> shift);
			const [sx, sy, sz] = level.windowSize;
			const dx = min[0] - level.windowMin[0];
			const dy = min[1] - level.windowMin[1];
			const dz = min[2] - level.windowMin[2];
			const previous = level.slots;
			if (dx || dy || dz) {
				// A second scroll before encode may reintroduce cells dropped by the first.
				if (level.shifted) {
					level.dirty = true;
				}
				level.shifted = true;
				level.windowMin = min;
				level.slots = new Uint32Array(previous.length);
			}
			for (let z = 0; z < sz; z++) {
				const cz = (min[2] + z) << index;
				for (let y = 0; y < sy; y++) {
					const cy = (min[1] + y) << index;
					for (let x = 0; x < sx; x++) {
						const cx = (min[0] + x) << index;
						let slot = 0;
						if (cx >= 0 && cx < 256 && cy >= 0 && cy < 256 && cz >= 0 && cz < 256) {
							const key = (cx | (cy << 8) | (cz << 16) | (index << 24)) >>> 0;
							const bakes = this.#cells.get(key);
							if (bakes !== undefined) {
								for (const { blob, group } of bakes) {
									if (!(groupsShown[group] ?? false)) {
										continue;
									}
									if (!stream.isReady(blob)) {
										// Cell keys use 32 m lattice coordinates at every level.
										// Pad for trilinear samples and the clipmap's probe offset.
										const edge = 32 << index;
										const pad = spacing * 2;
										const x0 = cx * 32 - ORIGIN / 2;
										const y0 = cy * 32 - ORIGIN / 2;
										const z0 = cz * 32 - ORIGIN / 2;
										const lo: Vec3 = [x0 - pad, y0 - pad, z0 - pad];
										const hi: Vec3 = [x0 + edge + pad, y0 + edge + pad, z0 + edge + pad];
										if (!boxInFrustum(planes, lo, hi, eye) || stream.visibility.boundsHidden(lo, hi)) {
											break;
										}
									}
									const item = stream.want(blob, PRIORITY[index]);
									if (item?.resident?.kind === 'irradiance') {
										slot = item.resident.alloc.start + 1;
									}
									break;
								}
							}
						}
						const at = x + y * sx + z * sx * sy;
						// Compare by world cell. A new cell outside the previous window
						// only contributes probes in the entering bands.
						let before = previous[at];
						if (previous !== level.slots) {
							const px = x + dx;
							const py = y + dy;
							const pz = z + dz;
							before = px >= 0 && px < sx && py >= 0 && py < sy && pz >= 0 && pz < sz
								? previous[px + py * sx + pz * sx * sy] : slot;
						}
						if (previous !== level.slots || before !== slot) level.slots[at] = slot;
						if (before !== slot) {
							if (level.changed.length === level.uniforms.length) {
								level.dirty = true;
							} else if (!level.dirty) {
								const cell = [cx, cy, cz];
								level.changed.push(vec3From((axis) => (cell[axis] * 64 - ORIGIN) / step));
							}
						}
					}
				}
			}
		}
		this.#prepareRegions(stream);
	}

	/** wants the shown region bakes the finest level overlaps, and marks it dirty when the resident set changes */
	#prepareRegions(stream: StreamManager): void {
		const finest = this.#levels[0];
		const center = finest.center;
		if (center === null) {
			return;
		}
		const gathered = this.#gathered;
		gathered.fill(0);
		let count = 0;
		for (const region of this.#regions) {
			if (count === MAX_REGIONS || !(this.#groupsShown[region.group] ?? false)) {
				continue;
			}
			const { origin, size } = region;
			let overlaps = true;
			for (let axis = 0; axis < 3; axis++) {
				const half = SIZE[axis] / 2;
				if (!(origin[axis] < center[axis] + half && origin[axis] + size[axis] > center[axis] - half)) {
					overlaps = false;
					break;
				}
			}
			if (!overlaps) {
				continue;
			}
			const item = stream.want(region.blob, PRIORITY[0]);
			if (item?.resident?.kind !== 'irradiance') {
				continue;
			}
			const at = count * REGION_WORDS;
			gathered[at] = origin[0];
			gathered[at + 1] = origin[1];
			gathered[at + 2] = origin[2];
			gathered[at + 3] = item.resident.alloc.start;
			gathered[at + 4] = size[0];
			gathered[at + 5] = size[1];
			gathered[at + 6] = size[2];
			count++;
		}
		let changed = count !== this.#appliedCount;
		for (let i = 0; !changed && i < gathered.length; i++) {
			changed = gathered[i] !== this.#applied[i];
		}
		if (changed) {
			this.#gathered = this.#applied;
			this.#applied = gathered;
			this.#appliedCount = count;
			finest.dirty = true;
		}
	}

	/**
	 * scrolls levels in place and propagates changes through the coarse sampling footprint.
	 *
	 * @param encoder this frame's encoder, before the main pass
	 */
	encode(encoder: GPUCommandEncoder): void {
		const pipeline = this.#pipeline.get();
		if (pipeline === undefined) {
			return;
		}
		const device = this.#device;
		if (this.#bufferVersion !== this.#buffer.version) {
			this.#rebindLevels();
		}
		// coarse to fine, since finer levels copy coarser ones
		let coarse: readonly Slice[] = [];
		for (let index = this.#levels.length - 1; index >= 0; index--) {
			const level = this.#levels[index];
			const inputsChanged = level.dirty || level.shifted || level.changed.length > 0 || coarse.length > 0;
			if (level.center === null || (!inputsChanged && level.encoded === level.center)) {
				continue;
			}
			// Folded B packs levels along Y without guard rows. Keep full invalidation
			// there, and outside the range where quarter-probe f32 coordinates are exact.
			const rebuild = level.dirty || (inputsChanged && (
				device.limits.maxTextureDimension3D < IRRADIANCE_DEPTH || level.center.some((v) => Math.abs(v) >= 2 ** 22)
			));
			const slices = irradianceSlices(rebuild ? null : level.encoded, level.center, {
				shifted: level.shifted,
				cells: level.changed,
				cellSide: 64 >> index,
				coarse,
			});
			const [sx, sy, sz] = level.windowSize;
			const regions = index === 0 ? this.#appliedCount : 0;
			if (level.dirty || level.shifted || level.changed.length) {
				device.queue.writeBuffer(this.#windows, level.windowBase * 4, level.slots);
				if (regions > 0) {
					device.queue.writeBuffer(this.#regionBuffer, 0, this.#applied);
				}
			}
			coarse = slices;
			level.encoded = level.center;
			level.shifted = false;
			level.dirty = false;
			level.changed.length = 0;
			if (!slices.length) {
				continue;
			}
			const update = this.#update;
			update.set(level.center, 0);
			update[3] = index;
			update.set(level.windowMin, 4);
			update[7] = level.windowBase;
			update[8] = sx;
			update[9] = sy;
			update[10] = sz;
			update[11] = regions;
			const pass = encoder.beginComputePass({ label: `irradiance update ${index}` });
			for (const [i, { origin, size }] of slices.entries()) {
				update.set(origin, 12);
				update[15] = (-size[0] & 3) | ((-size[1] & 3) << 2) | ((-size[2] & 3) << 4);
				device.queue.writeBuffer(level.uniforms[i], 0, update);
				pipeline
					.with(level.groups[i])
					.with(pass)
					.dispatchWorkgroups(Math.ceil(size[0] / 4), Math.ceil(size[1] / 4), Math.ceil(size[2] / 4));
			}
			pass.end();
			for (const slice of slices) {
				for (const { part, source, target, size } of irradianceCopies(index, slice)) {
					encoder.copyTextureToTexture(
						{ texture: this.#scratch[part], origin: source },
						{ texture: this.#stacked[part], origin: target },
						size,
					);
				}
			}
		}
	}

	/** @returns bytes of the cell buffer, windows, regions, and 3D clipmap textures */
	get bytes(): number {
		const clipmapBytes = this.#placeholder
			? 24
			: SIZE[0] * SIZE[1] * (SLAB * SPACING.length + SIZE[2]) * (8 + 12);
		return (
			this.#buffer.bytes +
			this.#windows.size +
			this.#regionBuffer.size +
			clipmapBytes +
			this.#levels.length * SIZE.length * UPDATE_WORDS * 4
		);
	}

	/** frees the GPU resources */
	destroy(): void {
		this.#buffer.destroy();
		this.#windows.destroy();
		this.#regionBuffer.destroy();
		for (const texture of [this.#stacked.a, this.#stacked.b, this.#scratch.a, this.#scratch.b]) {
			texture.destroy();
		}
		for (const level of this.#levels) {
			for (const uniforms of level.uniforms) {
				uniforms.destroy();
			}
		}
	}
}

/** @returns a cell buffer, a minimal one for a package without a volume */
const cellBuffer = (device: GPUDevice, empty: boolean): GrowableBuffer =>
	new GrowableBuffer(device, {
		label: 'irradiance cells',
		unitBytes: 4,
		initialUnits: empty ? 4 : CELL_BUFFER_INITIAL / 4,
		maxUnits: empty ? 4 : CELL_BUFFER_MAX / 4,
		usage: GPUBufferUsage.STORAGE,
	});

/** @returns the stacked and scratch clipmaps, 1 × 1 × 1 stand-ins for a package without a volume */
const clipmaps = (device: GPUDevice, empty: boolean): [stacked: Clipmap, scratch: Clipmap] => {
	const clipmap = (label: string, depth: number, usage: number): Clipmap => {
		const texture = (part: 'a' | 'b'): GPUTexture =>
			device.createTexture({
				label: `irradiance ${label} ${part}`,
				size: empty ? [1, 1, 1] : [SIZE[0], part === 'a' ? SIZE[1] : SIZE[1] * 3, depth],
				dimension: '3d',
				format: part === 'a' ? 'rgba16float' : 'rgba8unorm',
				usage,
			});
		return { a: texture('a'), b: texture('b') };
	};
	return [
		clipmap('stacked', SLAB * SPACING.length, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST),
		clipmap('scratch', SIZE[2], GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC),
	];
};
