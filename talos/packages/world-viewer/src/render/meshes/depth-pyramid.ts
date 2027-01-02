import type { TgpuBindGroup, TgpuComputePipeline, TgpuRoot } from 'typegpu';

import type { AsyncPipeline, PipelineCache } from '../../gfx/pipeline-cache.ts';

import {
	csDepthPyramidDown,
	csDepthPyramidFirst,
	depthPyramidDownLayout,
	depthPyramidFirstLayout,
} from './depth-pyramid-shader.ts';

const KEYS = { first: 'depth pyramid/first', down: 'depth pyramid/down' };

// Mip 0 is already half resolution. A 1/8-size snapshot costs about 82 KiB at 1440×920.
const FEEDBACK_MIP = 2;
const FEEDBACK_INTERVAL = 66;

/** Last-frame min depth for stream priority. Placeholders can write depth, so this is only a hint. */
export interface DepthSample {
	matrix: Float32Array;
	eye: readonly number[];
	time: number;
	depth: Float32Array;
	width: number;
	height: number;
	sourceWidth: number;
	sourceHeight: number;
	blockSize: number;
}

/**
 * the farthest depth under each texel of a pyramid built from the main pass's depth, half its size at the
 * first level (reversed-Z: the smallest value). the instance culler tests last frame's view against it
 */
export class DepthPyramid {
	#root: TgpuRoot;
	#first: AsyncPipeline<TgpuComputePipeline>;
	#down: AsyncPipeline<TgpuComputePipeline>;
	#texture: GPUTexture | null = null;
	/** the whole pyramid, sampled */
	#view: GPUTextureView | null = null;
	/** each level's dispatch: its bind group and size */
	#levels: { group: TgpuBindGroup; width: number; height: number }[] = [];
	/** the depth view the groups read */
	#source: GPUTextureView | null = null;
	#readback: GPUBuffer | null = null;
	#pending: DepthSample | null = null;
	#sample: DepthSample | null = null;
	#requested = false;
	#nextRead = 0;

	/**
	 * @param root the TypeGPU root
	 * @param pipelines compiles the passes
	 */
	constructor(root: TgpuRoot, pipelines: PipelineCache) {
		this.#root = root;
		this.#first = pipelines.prepareTgpuCompute(KEYS.first, () =>
			root.createComputePipeline({ compute: csDepthPyramidFirst }),
		);
		this.#down = pipelines.prepareTgpuCompute(KEYS.down, () =>
			root.createComputePipeline({ compute: csDepthPyramidDown }),
		);
	}

	/** @returns whether the passes compiled */
	get ready(): boolean {
		return this.#first.get() !== undefined && this.#down.get() !== undefined;
	}

	/**
	 * @returns the pyramid's view, its size at its first level and its level count, or `null` before the first
	 *   build
	 */
	get extent(): { width: number; height: number; levels: number; view: GPUTextureView } | null {
		const first = this.#levels[0];
		if (this.#view === null || first === undefined) {
			return null;
		}
		return { width: first.width, height: first.height, levels: this.#levels.length, view: this.#view };
	}

	/** @returns bytes of the pyramid */
	get bytes(): number {
		const first = this.#levels[0];
		// the levels past the first add a third
		const pyramid = first === undefined ? 0 : Math.round((first.width * first.height * 4 * 4) / 3);
		return pyramid + (this.#readback?.size ?? 0);
	}

	/** @returns the latest snapshot and requests a refresh on the next eligible frame */
	get feedback(): DepthSample | null {
		this.#requested = true;
		return this.#sample;
	}

	/** Invalidates readbacks on a cut, resize or scene change, including a mapping in flight. */
	reset(): void {
		this.#readback?.destroy();
		this.#readback = null;
		this.#pending = null;
		this.#sample = null;
		this.#nextRead = 0;
	}

	/**
	 * Copies one existing mip without blocking selection or overwriting a pending readback.
	 *
	 * @param encoder encoder that built the pyramid
	 * @param source dimensions before the first downsample
	 * @param previous camera-relative VP, followed by current eye minus previous eye
	 * @param eye current camera position
	 */
	capture(
		encoder: GPUCommandEncoder,
		source: { width: number; height: number },
		previous: Float32Array,
		eye: readonly number[],
	): void {
		const level = this.#levels[FEEDBACK_MIP];
		if (!this.#requested || !this.#texture || !level || this.#pending) {
			return;
		}
		// The GPU can finish mapping before the promise callback copies and unmaps the data.
		if (this.#readback !== null && this.#readback.mapState !== 'unmapped') {
			return;
		}
		const time = performance.now();
		if (time < this.#nextRead) {
			return;
		}
		this.#requested = false;
		this.#nextRead = time + FEEDBACK_INTERVAL;
		const { width, height } = level;
		const bytesPerRow = Math.ceil(width / 64) * 256;
		this.#readback ??= this.#root.device.createBuffer({
			label: 'stream occlusion feedback',
			size: bytesPerRow * height,
			usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
		});
		encoder.copyTextureToBuffer(
			{ texture: this.#texture, mipLevel: FEEDBACK_MIP },
			{ buffer: this.#readback, bytesPerRow },
			[width, height],
		);
		this.#pending = {
			width,
			height,
			time,
			sourceWidth: source.width,
			sourceHeight: source.height,
			blockSize: 2 << FEEDBACK_MIP,
			matrix: previous.slice(0, 16),
			eye: [eye[0] - previous[16], eye[1] - previous[17], eye[2] - previous[18]],
			depth: new Float32Array(width * height),
		};
	}

	/** Starts the readback after the encoder was submitted. */
	afterSubmit(): void {
		const pending = this.#pending;
		const buffer = this.#readback;
		if (pending === null || buffer === null) {
			return;
		}
		this.#pending = null;
		void buffer.mapAsync(GPUMapMode.READ).then(
			() => {
				if (buffer !== this.#readback) {
					return;
				}
				const data = new Float32Array(buffer.getMappedRange());
				const stride = data.length / pending.height;
				for (let y = 0; y < pending.height; y++) {
					pending.depth.set(data.subarray(y * stride, y * stride + pending.width), y * pending.width);
				}
				buffer.unmap();
				this.#sample = pending;
			},
			() => {
				if (buffer === this.#readback) {
					this.reset();
				}
			},
		);
	}

	/** frees the pyramid */
	destroy(): void {
		this.reset();
		this.#texture?.destroy();
		this.#texture = null;
		this.#view = null;
		this.#levels = [];
		this.#source = null;
	}

	/**
	 * builds the pyramid from a depth buffer; nothing while the passes compile
	 *
	 * @param encoder the frame's encoder
	 * @param depth the depth aspect of the depth buffer, and its size
	 * @returns whether it was built
	 */
	encode(
		encoder: GPUCommandEncoder,
		depth: { view: GPUTextureView; width: number; height: number },
	): boolean {
		const first = this.#first.get();
		const down = this.#down.get();
		if (first === undefined || down === undefined) {
			return false;
		}
		if (this.#source !== depth.view) {
			this.#build(depth);
		}
		const pass = encoder.beginComputePass({ label: 'depth pyramid' });
		this.#levels.forEach((level, i) => {
			(i === 0 ? first : down)
				.with(level.group)
				.with(pass)
				.dispatchWorkgroups(Math.ceil(level.width / 8), Math.ceil(level.height / 8));
		});
		pass.end();
		return true;
	}

	/** (re)creates the texture and the levels' groups for a depth buffer */
	#build(depth: { view: GPUTextureView; width: number; height: number }): void {
		this.reset();
		this.#texture?.destroy();
		const width = Math.max(1, Math.ceil(depth.width / 2));
		const height = Math.max(1, Math.ceil(depth.height / 2));
		const levels = Math.floor(Math.log2(Math.max(width, height))) + 1;
		const texture = this.#root.device.createTexture({
			label: 'depth pyramid',
			size: [width, height],
			format: 'r32float',
			mipLevelCount: levels,
			usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
		});
		const level = (mip: number): GPUTextureView =>
			texture.createView({ baseMipLevel: mip, mipLevelCount: 1 });
		this.#levels = Array.from({ length: levels }, (_, mip) => {
			let group: TgpuBindGroup;
			if (mip === 0) {
				group = this.#root.createBindGroup(depthPyramidFirstLayout, {
					sourceDepth: depth.view,
					output: level(0),
				});
			} else {
				group = this.#root.createBindGroup(depthPyramidDownLayout, {
					source: level(mip - 1),
					output: level(mip),
				});
			}
			return {
				group,
				width: Math.max(1, width >> mip),
				height: Math.max(1, height >> mip),
			};
		});
		this.#texture = texture;
		this.#view = texture.createView();
		this.#source = depth.view;
	}
}
