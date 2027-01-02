import type { TgpuComputePipeline, TgpuRenderPipeline } from 'typegpu';
import { startupInterrupted } from './device.ts';

/** a handle to an asynchronously compiled TypeGPU pipeline */
export interface AsyncPipeline<P> {
	readonly key: string;
	/** @returns the compiled pipeline, or `undefined` while it compiles */
	get(): P | undefined;
}

/** shader labels and pipeline keys identify immutable descriptors for the lifetime of the cache */
export class PipelineCache {
	#device: GPUDevice;
	#modules = new Map<string, GPUShaderModule>();
	readonly #queue: CompilationQueue;
	readonly #deferred = new Map<string, () => GPURenderPipelineDescriptor>();
	readonly #render: Compiled<GPURenderPipeline>;
	readonly #compute: Compiled<GPUComputePipeline>;
	readonly #tgpuRender: Compiled<TgpuRenderPipeline | null>;
	readonly #tgpuCompute: Compiled<TgpuComputePipeline>;

	constructor(device: GPUDevice, limitCompilation: boolean, onError: (reason: string) => void) {
		this.#device = device;
		// All four kinds can compile together during startup. Give them one
		// shared limit so they cannot each fill the driver's compilation queue.
		this.#queue = new CompilationQueue(limitCompilation ? 3 : 12, onError);
		this.#render = new Compiled(this.#queue, 'render');
		this.#compute = new Compiled(this.#queue, 'compute');
		this.#tgpuRender = new Compiled(this.#queue, 'TypeGPU render');
		this.#tgpuCompute = new Compiled(this.#queue, 'TypeGPU compute');
		void device.lost.then(() => this.destroy());
	}

	destroy(): void {
		this.#queue.stop();
	}

	/**
	 * @param label module label, also the cache key
	 * @param code WGSL source
	 * @returns the compiled module
	 */
	module(label: string, code: string): GPUShaderModule {
		return this.#modules.getOrInsertComputed(label, () => this.#device.createShaderModule({ label, code }));
	}

	/**
	 * concurrent requests for a key share one compilation; a rejected compilation remains cached.
	 *
	 * @param key unique key of the pipeline's state, e.g. `terrain/fill`
	 * @param describe builds the descriptor; only called on a miss
	 * @returns the pipeline
	 */
	prepare(key: string, describe: () => GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
		return this.#render.prepare(key, () =>
			this.#device.createRenderPipelineAsync({ label: key, ...describe() }),
		);
	}

	/**
	 * {@link prepare} for a compute pipeline.
	 *
	 * @param key unique key of the pipeline's state, e.g. `volumetric fog`
	 * @param describe builds the descriptor; only called on a miss
	 * @returns the pipeline
	 */
	prepareCompute(key: string, describe: () => GPUComputePipelineDescriptor): Promise<GPUComputePipeline> {
		return this.#compute.prepare(key, () =>
			this.#device.createComputePipelineAsync({ label: key, ...describe() }),
		);
	}

	/** Keep optional passes out of the startup queue until their first draw. */
	defer(key: string, describe: () => GPURenderPipelineDescriptor): void {
		this.#deferred.set(key, describe);
	}

	/** A first lookup starts deferred work. Completed pipelines invalidate the current frame. */
	get(key: string): GPURenderPipeline | undefined {
		const ready = this.#render.ready.get(key);
		if (ready !== undefined) return ready;
		const describe = this.#deferred.get(key);
		if (describe) {
			this.#deferred.delete(key);
			void this.prepare(key, describe);
		}
		return undefined;
	}

	/**
	 * @param key a key passed to {@link prepareCompute}
	 * @returns the pipeline, or `undefined` while it compiles
	 */
	getCompute(key: string): GPUComputePipeline | undefined {
		return this.#compute.ready.get(key);
	}

	/**
	 * starts async compilation of a TypeGPU render pipeline and tracks it in {@link compiling} / {@link size}.
	 *
	 * @param key unique key of the pipeline's state, e.g. `tonemap`
	 * @param create builds the TypeGPU render pipeline; only called on a miss
	 * @param options optional WebGL2 effects can omit draws if the program fails to link
	 * @returns a handle whose `get()` returns the pipeline once `initAsync()` completes
	 */
	prepareTgpuRender<P extends TgpuRenderPipeline>(
		key: string, create: () => P, options?: { optionalWebGL?: boolean },
	): AsyncPipeline<P> {
		let ready: P | undefined;
		void this.#tgpuRender.prepare(key, async () => {
			const pipeline = create();
			try {
				await pipeline.initAsync();
			} catch (error) {
				if (!options?.optionalWebGL || !(error instanceof Error) ||
					error.name !== 'WebGLProgramLinkError' || startupInterrupted(error)) throw error;
				// Keep the handle unavailable and retire this compilation from the queue.
				console.warn('Skipping optional WebGL2 effect', key, error);
				return null;
			}
			ready = pipeline;
			return pipeline;
		});
		return {
			key,
			get: () => ready,
		};
	}

	/**
	 * {@link prepareTgpuRender} for a TypeGPU compute pipeline.
	 *
	 * @param key unique key of the pipeline's state, e.g. `auto exposure histogram`
	 * @param create builds the TypeGPU compute pipeline; only called on a miss
	 * @returns a handle whose `get()` returns the pipeline once `initAsync()` completes
	 */
	prepareTgpuCompute<P extends TgpuComputePipeline>(key: string, create: () => P): AsyncPipeline<P> {
		let ready: P | undefined;
		void this.#tgpuCompute.prepare(key, async () => {
			const pipeline = create();
			await pipeline.initAsync();
			ready = pipeline;
			return pipeline;
		});
		return {
			key,
			get: () => ready,
		};
	}

	/** @returns how many pipelines are still compiling */
	get compiling(): number {
		return (
			this.#render.pending.size +
			this.#compute.pending.size +
			this.#tgpuRender.pending.size +
			this.#tgpuCompute.pending.size
		);
	}

	/** @returns compiled pipeline count */
	get size(): number {
		return (
			this.#render.ready.size +
			this.#compute.ready.size +
			this.#tgpuRender.ready.size +
			this.#tgpuCompute.ready.size
		);
	}
}

const retryable = (error: unknown): boolean =>
	typeof GPUPipelineError !== 'undefined' && error instanceof GPUPipelineError &&
	error.reason === 'internal' && !startupInterrupted(error);

class CompilationQueue {
	#slots: number;
	#stopped = false;
	#retried = false;
	readonly #waiting: (() => void)[] = [];
	readonly #onError: (reason: string) => void;

	constructor(limit: number, onError: (reason: string) => void) {
		this.#slots = limit;
		this.#onError = onError;
	}

	stop(): void {
		this.#stopped = true;
		for (const wake of this.#waiting.splice(0)) wake();
	}

	async run<P>(label: string, compile: () => Promise<P>): Promise<P> {
		if (!this.#stopped && this.#slots === 0) {
			await new Promise<void>(resolve => this.#waiting.push(resolve));
		} else {
			this.#slots--;
		}
		if (this.#stopped) throw new DOMException('Viewer closed', 'AbortError');
		try {
			for (;;) {
				try {
					return await compile();
				} catch (error) {
					// At most one additional compilation across the device. Yield
					// so device.lost or another failure can cancel it first.
					if (this.#stopped || this.#retried || !retryable(error)) throw error;
					this.#retried = true;
					console.warn('Retrying GPU pipeline', label, error);
					await new Promise<void>(resolve => setTimeout(resolve, 0));
					if (this.#stopped) throw error;
				}
			}
		} catch (error) {
			if (!this.#stopped) {
				this.stop();
				const reason = typeof GPUPipelineError !== 'undefined' && error instanceof GPUPipelineError
					? error.reason : error instanceof Error || error instanceof DOMException ? error.name : 'unknown';
				const detail = error instanceof Error || error instanceof DOMException ? error.message : String(error);
				console.error('GPU pipeline compilation failed', { label, reason, error });
				this.#onError(`GPU pipeline compilation failed (${label}, ${reason}). ${detail}`);
			}
			throw error;
		} finally {
			const wake = this.#waiting.shift();
			if (wake) wake();
			else this.#slots++;
		}
	}
}

/** one kind of pipeline: those compiled, and those compiling */
class Compiled<P> {
	readonly ready = new Map<string, P>();
	readonly pending = new Map<string, Promise<P>>();
	readonly #queue: CompilationQueue;
	readonly #kind: string;

	constructor(queue: CompilationQueue, kind: string) {
		this.#queue = queue;
		this.#kind = kind;
	}

	prepare(key: string, compile: () => Promise<P>): Promise<P> {
		const pipeline = this.ready.get(key);
		if (pipeline !== undefined) {
			return Promise.resolve(pipeline);
		}
		return this.pending.getOrInsertComputed(key, () => {
			const pending = this.#queue.run(`${this.#kind}: ${key}`, compile).then((compiled) => {
				this.ready.set(key, compiled);
				this.pending.delete(key);
				return compiled;
			});
			// Fire-and-forget users poll get(). The queue already reported a failure;
			// return the original rejection to consumers that actually await it.
			void pending.catch(() => {});
			return pending;
		});
	}
}
