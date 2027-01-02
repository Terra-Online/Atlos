import tgpu, {
	type TgpuBindGroup,
	type TgpuComputePipeline,
	type TgpuRoot,
	type TgpuUniform,
	d,
	std,
} from 'typegpu';

import type { AsyncPipeline, PipelineCache } from '../../gfx/pipeline-cache.ts';

// A terrain fragment uses a nonzero word with the mesh-valid bit clear.
// Aliases on maps above 8192 nodes can only cause conservative extra reads.
const TERRAIN_BITS = 8192;
const TERRAIN_WORDS = TERRAIN_BITS / 32;

/** uniform parameters for {@link csMipFeedbackReduce} */
const MipFeedbackParams = d.struct({
	/** which pixel of each block to read */
	offset: d.vec2u,
	/** look slots `seen` has room for */
	looks: d.u32,
	stride: d.u32,
});

/** bind group layout for {@link csMipFeedbackReduce} */
const mipFeedbackLayout = tgpu.bindGroupLayout({
	feedback: { texture: d.texture2d(d.u32) },
	seen: { storage: d.arrayOf(d.atomic(d.u32)), access: 'mutable' },
	params: { uniform: MipFeedbackParams },
});

/** compute entrypoint reducing per-pixel mip feedback into per-look max quarter-level footprints */
const csMipFeedbackReduce = tgpu.computeFn({
	workgroupSize: [8, 8],
	in: { id: d.builtin.globalInvocationId },
})((input) => {
	'use gpu';
	const params = mipFeedbackLayout.$.params;
	const px = std.add(std.mul(input.id.xy, params.stride), params.offset);
	if (std.any(std.ge(px, std.textureDimensions(mipFeedbackLayout.$.feedback)))) {
		return;
	}
	const packed = std.textureLoad(mipFeedbackLayout.$.feedback, px, 0).x;
	if ((packed & d.u32(0x80000000)) === 0) {
		if (packed !== 0) {
			const node = (packed - d.u32(1)) & d.u32(TERRAIN_BITS - 1);
			const index = params.looks * 2 + (node >>> 5);
			const mask = d.u32(1) << (node & 31);
			if ((std.atomicLoad(mipFeedbackLayout.$.seen[index]) & mask) === 0) {
				std.atomicOr(mipFeedbackLayout.$.seen[index], mask);
			}
		}
		return;
	}
	const look = packed & 0x1ffff;
	if (look >= params.looks) {
		return;
	}
	const u0 = ((packed >>> 17) & 127) + 1;
	const u1 = ((packed >>> 24) & 127) + 1;
	const base = look * 2;
	if (u0 > std.atomicLoad(mipFeedbackLayout.$.seen[base])) {
		std.atomicMax(mipFeedbackLayout.$.seen[base], u0);
	}
	if (u1 > std.atomicLoad(mipFeedbackLayout.$.seen[base + 1])) {
		std.atomicMax(mipFeedbackLayout.$.seen[base + 1], u1);
	}
});

const KEY = 'mip feedback';
/** look slots a report can name (its 17 bits) */
export const MIP_FEEDBACK_LOOKS = 1 << 17;
/** look slots to start with room for */
const INITIAL_LOOKS = 4096;
/** bytes per look slot: a word per UV set */
const LOOK_BYTES = 8;
const feedbackBytes = (looks: number): number => looks * LOOK_BYTES + TERRAIN_WORDS * 4;
/** readbacks under way at most; a frame that finds none free reports nothing */
const READBACKS = 3;
/**
 * how long a window of reports is, ms, and the readbacks it holds at least, enough for every pixel to have
 * been read. a material counts as sampled while this window or the one before reported it, so one that goes
 * out of sight stops asking for its textures within two windows
 */
const WINDOW_MS = 400;
const READBACK_TIMEOUT_MS = 1000;

/** how finely the frames just drawn sampled each material's textures */
export interface MipSteps {
	/** Use projected size for decals on backends without fragment atomics. */
	projectDecals?: boolean;
	/**
	 * @param since time of the last camera or content change, ms
	 * @param now current time, ms
	 * @returns whether fresh feedback covers every pixel offset of the current view
	 */
	coverage(since: number, now: number): 'complete' | 'pending' | 'unavailable';
	/** Recent coverage, or null without feedback. Require two successive hits for expensive first-view materials. */
	terrainVisible(node: number, confirmed?: boolean): boolean | null;
	/**
	 * @param look what the implementation keeps its materials by: {@link MipFeedback} a slot of the look table,
	 *   `MeshRenderer.mips` a material id
	 * @param set UV set 0 or 1
	 * @returns how many quarter mip levels below one UV unit per pixel the finest sample of the set was, over
	 *   the last frames (a texture `t` texels across a UV unit is sampled down to level `log2(t) - steps / 4`),
	 *   or -1 when no pixel of the material was read
	 */
	steps(look: number, set: number): number;
}

/**
 * reads back which mip levels the main pass sampled: the meshes write their material and their UV sets'
 * footprints per pixel, a compute pass keeps the finest per material, and the result comes back a few frames
 * later. textures then stream what's seen, where the on-screen size of an instance's bounds says little about
 * a mesh the camera stands inside or one mostly hidden
 */
export class MipFeedback implements MipSteps {
	#root: TgpuRoot;
	#pipeline: AsyncPipeline<TgpuComputePipeline>;
	/** look slots the buffers have room for */
	#capacity = 0;
	#seen: GPUBuffer | null = null;
	#params: TgpuUniform<typeof MipFeedbackParams>;
	#group: TgpuBindGroup | null = null;
	/** the feedback view {@link #group} reads */
	#source: GPUTextureView | null = null;
	#idle: GPUBuffer[] = [];
	/** this frame's readback, mapped once the frame is submitted */
	#pending: { buffer: GPUBuffer; looks: number; offset: number; time: number } | null = null;
	/** per look slot and set: the largest report of the current window, and of the one before, plus 1 */
	#recent = new Uint8Array(0);
	#older = new Uint8Array(0);
	#terrain = new Uint32Array(TERRAIN_WORDS);
	#previousTerrain = new Uint32Array(TERRAIN_WORDS);
	#lastTerrain = new Uint32Array(TERRAIN_WORDS);
	#confirmedTerrain = new Uint32Array(TERRAIN_WORDS);
	#lastRead = -Infinity;
	#merged = Promise.resolve();
	/** Advances when a new footprint can require a finer texture or terrain page. */
	revision = 0;
	#outstandingSince: number | null = null;
	#lastSweep = -Infinity;
	#sweep = false;
	#cursor = 0;
	// a late callback from an older view must not validate a new one.
	readonly #sampleTimes: Float64Array;
	readonly #stride: number;
	#nextReport = 0;
	#windowStart = 0;
	#windowReadbacks = 0;
	/** bumped by {@link reset}: readbacks begun before it are dropped */
	#generation = 0;
	#destroyed = false;

	/**
	 * @param root the TypeGPU root
	 * @param pipelines compiles the pass
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache, batchReads = false) {
		// A pixel-pack read crosses the browser's GPU process even after
		// its fence signals. Read four times as many samples in each trip
		// and still visit every pixel within the same feedback window.
		this.#stride = batchReads ? 2 : 4;
		this.#sampleTimes = new Float64Array(this.#stride ** 2).fill(-Infinity);
		this.#root = root;
		this.#pipeline = pipelines.prepareTgpuCompute(KEY, () =>
			root.createComputePipeline({ compute: csMipFeedbackReduce }),
		);
		this.#params = root.createUniform(MipFeedbackParams);
	}

	/** @returns bytes of the GPU allocations */
	get bytes(): number {
		return (this.#capacity === 0 ? 0 : feedbackBytes(this.#capacity) * (1 + READBACKS)) + 16;
	}

	/** Decals contribute directly, without overwriting the surface below them. */
	reserve(looks: number): GPUBuffer {
		if (this.#seen === null || looks > this.#capacity) this.#grow(looks);
		if (!this.#seen) throw new Error('Missing mip feedback storage');
		return this.#seen;
	}

	/** Clear before the first fragment contributes. Reduction then merges the opaque pass. */
	begin(encoder: GPUCommandEncoder, looks: number): void {
		if (this.#seen && looks) encoder.clearBuffer(this.#seen, 0, feedbackBytes(looks));
	}

	/** forgets every report, when the look table's slots name other materials */
	reset(): void {
		this.reviewSurfaces(false);
		this.#terrain.fill(0);
		this.#previousTerrain.fill(0);
		this.#lastTerrain.fill(0);
		this.#confirmedTerrain.fill(0);
		this.#lastRead = -Infinity;
	}

	/** Discard UV footprints from behind arriving walls, keeping terrain coverage. */
	reviewSurfaces(sweep = true): void {
		this.#generation++;
		this.#merged = Promise.resolve();
		this.#recent.fill(0);
		this.#older.fill(0);
		this.#outstandingSince = null;
		this.#lastSweep = -Infinity;
		this.#sweep = sweep;
		this.#nextReport = 0;
		this.#cursor = 0;
		this.#sampleTimes.fill(-Infinity);
		this.#windowReadbacks = 0;
	}

	/** frees the buffers; the feedback can't be used after */
	destroy(): void {
		this.#destroyed = true;
		this.#generation++;
		this.#seen?.destroy();
		this.#params.buffer.destroy();
		for (const buffer of this.#idle) {
			buffer.destroy();
		}
		this.#idle = [];
	}

	/** A demand-driven viewer can stop drawing before all offsets have been sampled. */
	get needsFrame(): boolean {
		return this.#sweep;
	}

	/** Switch to geometric demand if the GPU never returns any more feedback. */
	get stalled(): boolean {
		return this.#outstandingSince !== null && performance.now() - this.#outstandingSince > READBACK_TIMEOUT_MS;
	}

	coverage(since: number, now: number): 'complete' | 'pending' | 'unavailable' {
		// No new frames is normal while waiting for network I/O. Only time
		// out an actual stalled readback, never a completed stationary view.
		if (!Number.isFinite(since) || !this.#pipeline.get() ||
			(this.#outstandingSince !== null && now - this.#outstandingSince > READBACK_TIMEOUT_MS)) {
			this.#sweep = false;
			return 'unavailable';
		}
		const done = this.#sampleTimes.every((time) => time >= since);
		this.#sweep = !done && now - since >= 80 && now - this.#lastSweep > 200;
		return done ? 'complete' : 'pending';
	}

	terrainVisible(node: number, confirmed = false): boolean | null {
		if (performance.now() - this.#lastRead > WINDOW_MS) {
			return null;
		}
		const bit = node & (TERRAIN_BITS - 1);
		const index = bit >>> 5;
		const seen = confirmed ? this.#confirmedTerrain[index] : this.#terrain[index] | this.#previousTerrain[index];
		return (seen & (1 << (bit & 31))) !== 0;
	}

	steps(look: number, set: number): number {
		const at = look * 2 + set;
		// past the reports' end both read as undefined
		return Math.max(this.#recent[at] ?? 0, this.#older[at] ?? 0) - 1;
	}

	/**
	 * reduces the frame's feedback target; encode after the main pass, then call {@link afterSubmit} once the
	 * frame is submitted. nothing while the pass compiles or every readback is under way
	 *
	 * @param encoder the frame's encoder
	 * @param feedback the main pass's feedback target and its size
	 * @param looks look slots in use, at most {@link MIP_FEEDBACK_LOOKS}
	 */
	encode(
		encoder: GPUCommandEncoder,
		feedback: { view: GPUTextureView; width: number; height: number },
		looks: number,
	): void {
		const sweep = this.#sweep;
		if (!sweep && this.#nextReport && performance.now() < this.#nextReport) return;
		this.#sweep = false;
		const pipeline = this.#pipeline.get();
		if (pipeline === undefined || looks === 0) {
			return;
		}
		const seen = this.#seen;
		const readback = this.#idle.pop();
		if (seen === null || readback === undefined) {
			return;
		}
		if (this.#group === null || this.#source !== feedback.view) {
			this.#source = feedback.view;
			this.#group = this.#root.createBindGroup(mipFeedbackLayout, {
				feedback: feedback.view,
				seen,
				params: this.#params,
			});
		}
		// Exposure and animated overlays can redraw one traversal many times.
		// Advance only for actual reductions, independently of traversal ids.
		const stride = sweep ? 1 : this.#stride;
		const offset = sweep ? -1 : this.#cursor;
		if (!sweep) {
			this.#cursor = (this.#cursor + 1) % this.#sampleTimes.length;
		}
		this.#params.write({
			offset: sweep ? [0, 0] : [offset % stride, Math.floor(offset / stride)],
			looks, stride,
		});
		const bytes = feedbackBytes(looks);
		const pass = encoder.beginComputePass({ label: KEY });
		pipeline
			.with(this.#group)
			.with(pass)
			.dispatchWorkgroups(
				Math.ceil(feedback.width / (stride * 8)),
				Math.ceil(feedback.height / (stride * 8)),
			);
		pass.end();
		encoder.copyBufferToBuffer(seen, 0, readback, 0, bytes);
		const time = performance.now();
		if (this.#stride === 2) this.#nextReport = time + 50;
		this.#outstandingSince ??= time;
		if (sweep) {
			this.#lastSweep = time;
		}
		this.#pending = { buffer: readback, looks, offset, time };
	}

	/** starts reading back what {@link encode} reduced; call after submitting the frame */
	afterSubmit(): void {
		const pending = this.#pending;
		if (pending === null) {
			return;
		}
		this.#pending = null;
		const { buffer, looks, offset, time } = pending;
		const generation = this.#generation;
		const capacity = this.#capacity;
		// Start all mappings immediately. The worker, a full sweep and the
		// native readback can finish in any order, but terrain confirmation
		// needs consecutive submissions. A failed sample breaks that pair.
		const mapping = buffer.mapAsync(GPUMapMode.READ, 0, feedbackBytes(looks));
		this.#merged = Promise.allSettled([this.#merged, mapping])
			.then(([, result]) => {
				if (result.status === 'rejected') {
					if (generation === this.#generation) {
						this.#lastTerrain.fill(0);
						this.#confirmedTerrain.fill(0);
					}
					return;
				}
				if (generation === this.#generation) {
					this.#merge(new Uint32Array(buffer.getMappedRange(0, feedbackBytes(looks))));
					this.#outstandingSince = null;
					if (offset === -1) {
						for (let i = 0; i < this.#sampleTimes.length; i++) {
							this.#sampleTimes[i] = Math.max(this.#sampleTimes[i], time);
						}
					} else {
						this.#sampleTimes[offset] = Math.max(this.#sampleTimes[offset], time);
					}
					this.#lastRead = Math.max(this.#lastRead, time);
				}
				buffer.unmap();
			})
			.catch(() => {})
			.finally(() => {
				// a buffer from before the last growth is too small
				if (capacity === this.#capacity && !this.#destroyed) {
					this.#idle.push(buffer);
				} else {
					buffer.destroy();
				}
			});
	}

	/** folds a readback into the current window, and starts the next once this one is full */
	#merge(reports: Uint32Array): void {
		const now = performance.now();
		if (this.#windowReadbacks === 0) {
			this.#windowStart = now;
		}
		const recent = this.#recent;
		const end = reports.length - TERRAIN_WORDS;
		let finer = false;
		for (let i = 0; i < end; i++) {
			if (reports[i] > recent[i]) {
				if (reports[i] > this.#older[i]) finer = true;
				recent[i] = reports[i];
			}
		}
		for (let i = 0; i < TERRAIN_WORDS; i++) {
			const visible = reports[end + i];
			if (visible & ~(this.#terrain[i] | this.#previousTerrain[i])) finer = true;
			this.#confirmedTerrain[i] = visible & this.#lastTerrain[i];
			this.#lastTerrain[i] = visible;
			this.#terrain[i] |= visible;
		}
		if (finer) this.revision++;
		this.#windowReadbacks++;
		if (this.#windowReadbacks >= this.#sampleTimes.length && now - this.#windowStart >= WINDOW_MS) {
			this.#recent = this.#older;
			this.#older = recent;
			this.#recent.fill(0);
			const terrain = this.#terrain;
			this.#terrain = this.#previousTerrain;
			this.#previousTerrain = terrain;
			this.#terrain.fill(0);
			this.#windowReadbacks = 0;
		}
	}

	/** makes room for `looks` look slots, keeping the reports so far */
	#grow(looks: number): void {
		let capacity = Math.max(this.#capacity, INITIAL_LOOKS);
		while (capacity < looks) {
			capacity *= 2;
		}
		capacity = Math.min(capacity, MIP_FEEDBACK_LOOKS);
		this.#seen?.destroy();
		for (const buffer of this.#idle) {
			buffer.destroy();
		}
		this.#capacity = capacity;
		this.#seen = this.#root.device.createBuffer({
			label: 'mip feedback',
			size: feedbackBytes(capacity),
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
		});
		this.#idle = Array.from({ length: READBACKS }, () =>
			this.#root.device.createBuffer({
				label: 'mip feedback readback',
				size: feedbackBytes(capacity),
				usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
			}),
		);
		this.#group = null;
		const grown = (reports: Uint8Array): Uint8Array<ArrayBuffer> => {
			const out = new Uint8Array(capacity * 2);
			out.set(reports);
			return out;
		};
		this.#recent = grown(this.#recent);
		this.#older = grown(this.#older);
	}
}
