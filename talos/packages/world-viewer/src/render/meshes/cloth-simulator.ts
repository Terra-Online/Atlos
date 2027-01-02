import {
	CLOTH_META_RECORD_BYTES,
	CLOTH_NODE_RECORD_BYTES,
	CLOTH_PAIR_RECORD_BYTES,
	clothOffsets,
	type ClothDataBlob,
	type ClothPages,
} from '@atlos/world-format/cloth';

import { type TgpuBindGroup, type TgpuComputePipeline, type TgpuRoot, type TgpuUniform, d } from 'typegpu';

import type { Environment } from '../../environment/environment.ts';
import { createBufferWithData } from '../../gfx/buffers.ts';
import type { AsyncPipeline, PipelineCache } from '../../gfx/pipeline-cache.ts';
import { LINEAR_REPEAT, sampler } from '../../gfx/samplers.ts';

import { ClothUniformsSchema, clothSimLayout, csClothSim } from './cloth-sim-shader.ts';

const PIPELINE_KEY = 'cloth-sim';

/** `GpuClothManager.UpdateTimer`: fixed substep duration (seconds; `0x3cbf258c` ≈ 1/42.857 s) */
const CLOTH_DT = 0.023333333;
/** maximum substeps per frame */
const MAX_SUBSTEPS = 2;
/** `GpuClothManager.windSpeed` default (`0x41000000` = 8.0) */
const CLOTH_WIND_SPEED = 8.0;
/** bytes of {@link ClothUniformsSchema} */
const UNIFORM_BYTES = d.sizeOf(ClothUniformsSchema);
/** floats per bone in `skeletons` (3 x vec4f row-major 3x4 matrix) */
const BONE_FLOATS = 12;
const BONE_BYTES = BONE_FLOATS * Float32Array.BYTES_PER_ELEMENT;

/**
 * runs the GPU cloth simulation compute pass (`cloth-sim-shader.ts`) for a scene's simulated cloths and owns
 * the skeleton buffer read by `surfaces/common.ts`
 */
export class ClothSimulator {
	#root: TgpuRoot;
	#pipeline: AsyncPipeline<TgpuComputePipeline>;
	#uniforms: TgpuUniform<typeof ClothUniformsSchema>;
	#sampler: GPUSampler;
	#fallbackNoise: GPUTexture;
	#fallbackNoiseView: GPUTextureView;
	#windNoiseView: GPUTextureView;
	#dummySkeletons: GPUBuffer;

	#clothCount = 0;
	#meta: GPUBuffer | null = null;
	#batches: GPUBuffer | null = null;
	#cache: GPUBuffer | null = null;
	#nodes: GPUBuffer | null = null;
	#skeletons: GPUBuffer | null = null;
	#prevSkeletons: GPUBuffer | null = null;
	/** Byte ranges of resident pages. Unloaded bones stay at identity in both buffers. */
	readonly #ranges: { start: number; end: number }[] = [];
	#prevDirty = false;
	#bindGroup: TgpuBindGroup | null = null;
	#version = 0;

	#accumulator = 0;
	#windTime = 0;
	#windNoiseU = 0;
	#windNoiseV = 0;
	#stepped = false;

	/**
	 * @param root the TypeGPU root
	 * @param pipelines pipeline cache
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache) {
		const device = root.device;
		this.#root = root;
		this.#pipeline = pipelines.prepareTgpuCompute(PIPELINE_KEY, () =>
			root.createComputePipeline({ compute: csClothSim }),
		);
		this.#uniforms = root.createUniform(ClothUniformsSchema);
		this.#sampler = sampler(device, LINEAR_REPEAT);
		this.#fallbackNoise = device.createTexture({
			label: 'cloth fallback wind noise',
			size: [1, 1],
			format: 'rgba8unorm',
			usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
		});
		device.queue.writeTexture(
			{ texture: this.#fallbackNoise },
			new Uint8Array([128, 128, 128, 255]),
			{ bytesPerRow: 4 },
			[1, 1],
		);
		this.#fallbackNoiseView = this.#fallbackNoise.createView();
		this.#windNoiseView = this.#fallbackNoiseView;
		this.#dummySkeletons = createBufferWithData(device, {
			label: 'cloth dummy skeletons',
			usage: GPUBufferUsage.STORAGE,
			data: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]),
		});
	}

	/** the current skeleton buffer bound by `InstanceRenderer` at `@group(1) @binding(4)` */
	get skeletonBuffer(): GPUBuffer {
		return this.#skeletons ?? this.#dummySkeletons;
	}

	/** the previous frame's skeleton buffer bound at `@group(1) @binding(5)`, for dynamic motion vectors */
	get prevSkeletonBuffer(): GPUBuffer {
		return this.#prevSkeletons ?? this.#dummySkeletons;
	}

	/** increments whenever {@link skeletonBuffer} changes */
	get version(): number {
		return this.#version;
	}

	/** whether a scene's cloth simulation data is loaded */
	get active(): boolean {
		return this.#clothCount > 0 && this.#bindGroup !== null;
	}

	/** @returns bytes of the cloth simulation GPU buffers */
	get bytes(): number {
		return (
			UNIFORM_BYTES +
			this.#dummySkeletons.size +
			(this.#meta?.size ?? 0) +
			(this.#batches?.size ?? 0) +
			(this.#cache?.size ?? 0) +
			(this.#nodes?.size ?? 0) +
			(this.#skeletons?.size ?? 0) +
			(this.#prevSkeletons?.size ?? 0)
		);
	}

	/**
	 * uploads a scene's cloth simulation buffers and initializes all bones to identity
	 *
	 * @param data decoded simulation, or null to clear
	 * @param pages when streaming, allocate the original bone layout once and append independent groups
	 */
	load(data: ClothDataBlob | null, pages?: ClothPages): void {
		if (pages && data && this.#clothCount > 0) {
			this.#append(data);
			return;
		}
		this.#releaseScene();
		if (!data?.clothCount || !data.nodeCount) {
			return;
		}
		const device = this.#root.device;
		const layout = pages ?? data;
		const storage = (label: string, bytes: Uint8Array, size: number) =>
			pages
				? device.createBuffer({
						label,
						size: Math.max(size, 16),
						usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
					})
				: createBufferWithData(device, { label, usage: GPUBufferUsage.STORAGE, data: bytes, minSize: 16 });
		this.#meta = storage('cloth meta', data.meta, layout.clothCount * CLOTH_META_RECORD_BYTES);
		this.#batches = storage('cloth batches', data.batches, layout.batchVec4Count * CLOTH_PAIR_RECORD_BYTES);
		this.#cache = storage('cloth cache', data.cache, layout.cacheVec4Count * CLOTH_PAIR_RECORD_BYTES);
		this.#nodes = storage('cloth nodes', data.nodes, layout.nodeCount * CLOTH_NODE_RECORD_BYTES);
		if (pages) {
			this.#append(data);
		} else {
			this.#clothCount = data.clothCount;
			this.#ranges.push({ start: 0, end: data.nodeCount * BONE_BYTES });
		}
		const initSkel = new Float32Array(layout.nodeCount * BONE_FLOATS);
		for (let i = 0; i < layout.nodeCount; i++) {
			const base = i * BONE_FLOATS;
			initSkel[base] = 1;
			initSkel[base + 5] = 1;
			initSkel[base + 10] = 1;
		}
		this.#skeletons = createBufferWithData(device, {
			label: 'cloth skeletons',
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
			data: initSkel,
			minSize: 48,
		});
		this.#prevSkeletons = createBufferWithData(device, {
			label: 'cloth prev skeletons',
			usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
			data: initSkel,
			minSize: 48,
		});
		this.#prevDirty = false;
		this.#accumulator = 0;
		this.#windTime = 0;
		this.#windNoiseU = 0;
		this.#windNoiseV = 0;
		this.#stepped = false;
		this.#version++;
		this.#rebuildBindGroup();
	}

	// Dispatch only the active metadata. Node, cache and skeleton indices
	// remain absolute so another group's arrival never resets live cloth.
	#append(data: ClothDataBlob): void {
		const { node, batch, cache } = clothOffsets(data.meta, 0);
		const queue = this.#root.device.queue;
		queue.writeBuffer(this.#meta!, this.#clothCount * CLOTH_META_RECORD_BYTES, data.meta);
		queue.writeBuffer(this.#nodes!, node * CLOTH_NODE_RECORD_BYTES, data.nodes);
		if (data.batches.length) {
			queue.writeBuffer(this.#batches!, batch * CLOTH_PAIR_RECORD_BYTES, data.batches);
		}
		if (data.cache.length) {
			queue.writeBuffer(this.#cache!, cache * CLOTH_PAIR_RECORD_BYTES, data.cache);
		}
		this.#clothCount += data.clothCount;
		// Pages arrive in visibility order. Merge adjacent groups once on
		// arrival so a fully resident scene still needs just one copy.
		const ranges = this.#ranges;
		const start = node * BONE_BYTES;
		ranges.push({ start, end: start + data.nodeCount * BONE_BYTES });
		ranges.sort((a, b) => a.start - b.start);
		for (let i = ranges.length - 1; i > 0; i--) {
			const previous = ranges[i - 1], current = ranges[i];
			if (previous.end >= current.start) {
				previous.end = Math.max(previous.end, current.end);
				ranges.splice(i, 1);
			}
		}
	}

	/**
	 * updates the wind noise texture (`_WindGlobalNoiseTex`) sampled by the simulation
	 *
	 * @param view texture view, or `null` for the neutral fallback
	 */
	setWindNoise(view: GPUTextureView | null): void {
		const next = view ?? this.#fallbackNoiseView;
		if (next === this.#windNoiseView) {
			return;
		}
		this.#windNoiseView = next;
		if (this.#clothCount > 0) {
			this.#rebuildBindGroup();
		}
	}

	/**
	 * advances the cloth simulation when enough time has elapsed (fixed `CLOTH_DT` substeps, up to 2 per frame)
	 *
	 * @param encoder command encoder
	 * @param dt frame delta in seconds (0 when animation is paused)
	 * @param wind current derived environment wind
	 * @returns whether a simulation step was dispatched
	 */
	step(encoder: GPUCommandEncoder, dt: number, wind: Environment['wind']): boolean {
		if (this.#clothCount === 0 || this.#bindGroup === null) {
			return false;
		}
		const pipeline = this.#pipeline.get();
		if (pipeline === undefined) {
			return false;
		}
		// `GpuClothManager._UpdateWindParams`: step = windSpeed * 0.25 * 0.08 * dt
		if (dt > 0) {
			const windStep = CLOTH_WIND_SPEED * 0.25 * 0.08 * dt;
			this.#windTime += windStep;
			this.#windNoiseU -= wind.direction[0] * windStep;
			this.#windNoiseV -= wind.direction[1] * windStep;
			this.#accumulator += dt;
		}

		let loopNum = 0;
		if (!this.#stepped) {
			loopNum = 1;
			this.#stepped = true;
		} else if (this.#accumulator >= CLOTH_DT) {
			loopNum = Math.min(Math.floor(this.#accumulator / CLOTH_DT), MAX_SUBSTEPS);
			this.#accumulator -= loopNum * CLOTH_DT;
		}
		// A step dirties history for the next rendered frame, including a
		// frame with no substep where the motion vector must return to zero.
		if (this.#prevDirty && this.#skeletons !== null && this.#prevSkeletons !== null) {
			for (const { start, end } of this.#ranges) {
				encoder.copyBufferToBuffer(this.#skeletons, start, this.#prevSkeletons, start, end - start);
			}
		}
		this.#prevDirty = loopNum !== 0;
		if (loopNum === 0) return false;

		this.#uniforms.write({
			dtInfo: [CLOTH_DT, 1 / CLOTH_DT, loopNum, 0],
			windParams: [this.#windTime, this.#windNoiseU, this.#windNoiseV, 0],
			windGlobal: [wind.intensity, 0, wind.direction[0], wind.direction[1]],
		});

		const pass = encoder.beginComputePass({ label: 'cloth sim' });
		pipeline.with(this.#bindGroup).with(pass).dispatchWorkgroups(this.#clothCount, 1, 1);
		pass.end();
		return true;
	}

	/** releases all GPU resources */
	destroy(): void {
		this.#releaseScene();
		this.#uniforms.buffer.destroy();
		this.#fallbackNoise.destroy();
		this.#dummySkeletons.destroy();
	}

	#releaseScene(): void {
		this.#meta?.destroy();
		this.#batches?.destroy();
		this.#cache?.destroy();
		this.#nodes?.destroy();
		this.#skeletons?.destroy();
		this.#prevSkeletons?.destroy();
		this.#meta = null;
		this.#batches = null;
		this.#cache = null;
		this.#nodes = null;
		this.#skeletons = null;
		this.#prevSkeletons = null;
		this.#ranges.length = 0;
		this.#prevDirty = false;
		this.#bindGroup = null;
		if (this.#clothCount > 0) {
			this.#clothCount = 0;
			this.#version++;
		}
	}

	#rebuildBindGroup(): void {
		if (
			this.#meta === null ||
			this.#batches === null ||
			this.#cache === null ||
			this.#nodes === null ||
			this.#skeletons === null
		) {
			this.#bindGroup = null;
			return;
		}
		this.#bindGroup = this.#root.createBindGroup(clothSimLayout, {
			params: this.#uniforms,
			clothMeta: this.#meta,
			batchMeta: this.#batches,
			cacheMap: this.#cache,
			clothNodes: this.#nodes,
			skeletons: this.#skeletons,
			windNoise: this.#windNoiseView,
			windSampler: this.#sampler,
		});
	}
}
