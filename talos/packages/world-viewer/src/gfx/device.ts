import { guardedAdapter } from './workload.ts';
import { probeAdapter, takeAdapter } from './preferred-adapter.ts';
import { definite } from '@mary-ext/array-fns';
import tgpu, { type TgpuRoot } from 'typegpu';

/** optional features, detected on the adapter and requested when present */
export interface GfxFeatures {
	/** BC1–BC7 texture formats, which the package's textures are stored in */
	textureCompressionBc: boolean;
	/** linear filtering of r32float/rg32float/rgba32float textures */
	float32Filterable: boolean;
	/** `firstInstance` ≠ 0 in indirect draw arguments */
	indirectFirstInstance: boolean;
	/** GPU timestamps on passes */
	timestampQuery: boolean;
	/** the `depth32float-stencil8` format, which gives the main pass a stencil buffer */
	depth32floatStencil8: boolean;
	/** clamping depth past the near plane instead of clipping, which lets sun shadows use 16-bit depth */
	depthClipControl: boolean;
	/** `rg11b10ufloat` render targets, halving HDR post-chain VRAM and bandwidth */
	rg11b10ufloatRenderable: boolean;
}

/** Public graphics information from this attempt, never a second adapter probe. */
export interface GraphicsInfo {
	backend?: 'webgl2';
	/** Failure that selected WebGL2. */
	fallbackFrom?: 'no-api' | 'no-adapter' | 'adapter' | 'compatibility-only' | 'device'
		| 'device-removed' | 'device-lost' | 'pipeline-layout' | 'pipeline-error' | 'out-of-memory' | 'no-context';
	stage: 'adapter' | 'device' | 'renderer' | 'decoder';
	preference: GPUPowerPreference | 'default';
	adapter?: GPUAdapterInfo;
	limits?: GPUSupportedLimits;
	features?: string[];
	/** Scene frames submitted when the renderer stopped. Submission does not imply completion. */
	progress?: 'setup' | 'no-scene' | number;
	/** WebGL2 work still pending on the final non-blocking check. */
	fenceWaitMs?: number;
	reduced?: boolean;
	/** Only a reduced feature level was available. */
	compatibilityOnly?: boolean;
	failure?: 'no-api' | 'no-adapter' | 'device-removed' | 'unsupported'
		| 'device-lost' | 'out-of-memory' | 'pipeline-layout' | 'pipeline-error' | 'context-lost' | 'no-context';
	layoutValidation?: string;
	workload?: {
		scene?: string;
		level?: string;
		output: [number, number];
		residentBytes: number;
		textureBytes: number;
		poolBytes: number;
		budgetMiB: number;
	};
}

export interface GraphicsAttempt {
	reason: string;
	graphics?: GraphicsInfo;
}

export type ReportGraphics = (status: GraphicsInfo, recovered?: GraphicsAttempt) => void;
export type StopGraphics = (reason: string, failure?: GraphicsInfo['failure']) => void;

/** a ready device plus what it supports */
export interface GfxDevice {
	surface?: Pick<GPUCanvasContext, 'getCurrentTexture' | 'unconfigure'>;
	guarded: boolean;
	recovery: boolean;
	device: GPUDevice;
	/** TypeGPU root wrapping {@link device} for typed schemas, bind groups and pipelines */
	root: TgpuRoot;
	features: GfxFeatures;
	/** human-readable adapter description */
	adapterName: string;
	/** swapchain format the platform prefers */
	presentationFormat: GPUTextureFormat;
	/** The first layout validation emitted by this device, when the browser exposes it. */
	readonly layoutValidation?: string;
}

/** A host can supply another implementation of the viewer's rendering commands. */
export type OpenFallback = (
	canvas: HTMLCanvasElement,
	signal: AbortSignal,
	stopped: (reason: string) => void,
) => Promise<Required<Pick<GfxDevice, 'device' | 'surface' | 'features' | 'adapterName'>>>;

/** Recovery on a new canvas after the previous attempt has stopped. */
export interface WebGLRetry {
	reason: string;
	from: GraphicsInfo['fallbackFrom'];
	reduced: boolean;
}

export interface GraphicsRecovery {
	webgl?: WebGLRetry;
	reduced?: boolean;
}

/** The browser could not create or configure a canvas for this backend. */
export class GraphicsContextUnavailable extends Error {
	override name = 'GraphicsContextUnavailable';
}

/** thrown when WebGPU is unavailable or the adapter lacks something the viewer needs */
export class GfxUnsupportedError extends Error {
	override name = 'GfxUnsupportedError';
}

/** No adapter is a discovery failure, not a broken shader or a failed allocation. */
export class NoAdapterError extends GfxUnsupportedError {
	override name = 'NoAdapterError';
}

/** Dawn can surface a removed D3D device through a validation error first. */
export const isDeviceRemoval = (message: string): boolean =>
	/\b(?:0x887a000[567]|DXGI_ERROR_DEVICE_(?:HUNG|REMOVED|RESET))\b/i.test(message);

export const isOutOfMemory = (message: string): boolean =>
	/\b(?:GPUOutOfMemoryError|out[ _-]*of[ _-]*memory)\b/i.test(message);

/** A pipeline can report the exception name inside a longer diagnostic. */
export const recoveryBlocked = (error: unknown): boolean =>
	((error instanceof Error || error instanceof DOMException) && (error.name === 'AbortError' || error.name === 'TimeoutError')) ||
	/\b(?:AbortError|TimeoutError|0x887a000[67]|DXGI_ERROR_DEVICE_(?:HUNG|RESET)|timed? ?out|(?:device|gpu(?: process)?|driver) (?:was |has been )?(?:hung|reset|crashed))\b/i.test(String(error));

export function graphicsFailure(reason: string): GraphicsInfo['failure'] {
	if (/^WebGL2 context lost\b/i.test(reason)) return 'context-lost';
	if (isOutOfMemory(reason)) return 'out-of-memory';
	if (/\b(?:DXGI_ERROR_DEVICE_REMOVED|0x887a0005)\b/i.test(reason)) return 'device-removed';
	if (/\bdevice (?:was |has been )?lost\b/i.test(reason)) return 'device-lost';
	if (/^GPU pipeline compilation failed \(.+, validation\)\.\s+Pipeline layout is not valid or created from different device\b/i.test(reason)) {
		return 'pipeline-layout';
	}
	if (reason.startsWith('GPU pipeline compilation failed (')) return 'pipeline-error';
}

/** An interrupted driver or an abandoned request must not start another graphics context. */
export const startupInterrupted = (error: unknown): boolean =>
	recoveryBlocked(error) ||
	isDeviceRemoval(String(error)) ||
	isOutOfMemory(String(error)) ||
	/\b(?:device|gpu(?: process)?|driver) (?:was |has been )?(?:lost|removed)\b/i.test(String(error));

const message = (error: unknown) =>
	error instanceof Error || error instanceof DOMException ? error.message : String(error);

/** Try the host backend once, before any renderer owns the canvas. */
export const openFallbackDevice = async (
	cause: unknown,
	status: GraphicsInfo | undefined,
	signal: AbortSignal,
	graphics: ReportGraphics,
	open: () => ReturnType<OpenFallback>,
	reduced?: boolean,
): Promise<GfxDevice> => {
	signal.throwIfAborted();
	if (!status || (status.stage !== 'adapter' && status.stage !== 'device') || startupInterrupted(cause)) {
		throw cause;
	}
	const fallbackFrom = status.compatibilityOnly ? 'compatibility-only' :
		status.failure === 'no-api' || status.failure === 'no-adapter' ? status.failure : status.stage;
	return openWebGLDevice(cause, {
		backend: 'webgl2', fallbackFrom, preference: status.preference, stage: 'adapter',
		adapter: status.adapter, limits: status.limits, features: status.features, reduced,
	}, signal, graphics, open, status);
};

export const openWebGLDevice = async (
	cause: unknown,
	opening: GraphicsInfo,
	signal: AbortSignal,
	graphics: ReportGraphics,
	open: () => ReturnType<OpenFallback>,
	previous?: GraphicsInfo,
): Promise<GfxDevice> => {
	signal.throwIfAborted();
	graphics(opening);
	signal.throwIfAborted();
	let opened: Awaited<ReturnType<OpenFallback>>;
	try {
		opened = await open();
	} catch (error) {
		signal.throwIfAborted();
		const first = message(cause);
		const next = '\nWebGL2: ' + message(error);
		const detail = first.endsWith(next) ? first : first + next;
		if (error instanceof DOMException && error.name === 'NotSupportedError') {
			graphics({ ...opening, failure: 'unsupported' });
			throw new GfxUnsupportedError(detail);
		}
		if (recoveryBlocked(error)) throw new Error(detail, { cause: error });
		const failure = error instanceof GraphicsContextUnavailable ? 'no-context' : graphicsFailure(message(error));
		if (failure) graphics({ ...opening, failure });
		throw new Error(detail);
	}
	const { device } = opened;
	try {
		signal.throwIfAborted();
		// Missing WebGPU support is an ordinary WebGL2 launch. Keep actual
		// request failures available for an optional report after recovery.
		const recovered = previous && !(cause instanceof GfxUnsupportedError)
			? { reason: message(cause), graphics: previous } : undefined;
		graphics({
			backend: 'webgl2', fallbackFrom: opening.fallbackFrom, preference: 'default', stage: 'renderer',
			reduced: opening.reduced,
			features: [...device.features], limits: device.limits,
		}, recovered);
		return {
			...opened, root: tgpu.initFromDevice({ device }), presentationFormat: 'rgba8unorm',
			guarded: opening.reduced === true, recovery: false,
		};
	} catch (error) {
		device.destroy();
		throw error;
	}
};

/**
 * @param onLost called once if the device is lost (not after `device.destroy()`)
 * @param profileGpu enable pass timestamps for the diagnostics panel
 * @param defaultAdapter use the default adapter or a user-requested power preference
 * @param signal abandon a slow adapter before requesting another device
 * @returns the device and its capabilities
 * @throws {GfxUnsupportedError} without WebGPU or a usable adapter
 */
export const createGfxDevice = async (
	onLost: StopGraphics,
	profileGpu = true,
	defaultAdapter: boolean | GPUPowerPreference = false,
	signal?: AbortSignal,
	beforeDevice?: (guarded: boolean) => boolean | void,
	graphics?: ReportGraphics,
): Promise<GfxDevice> => {
	let preference: GPUPowerPreference | 'default' = defaultAdapter === true ? 'default' : defaultAdapter || 'high-performance';
	graphics?.({ stage: 'adapter', preference });
	if (typeof navigator.gpu?.requestAdapter !== 'function') {
		graphics?.({ stage: 'adapter', preference, failure: 'no-api' });
		throw new GfxUnsupportedError(`this browser doesn't support WebGPU`);
	}
	// A performance preference can fail even when the browser's default adapter is usable.
	let adapter = await takeAdapter(!!defaultAdapter).catch((error: unknown) => {
		if (startupInterrupted(error)) throw error;
		return null;
	});
	signal?.throwIfAborted();
	const manual = typeof defaultAdapter === 'string';
	if (manual) {
		adapter = await probeAdapter({ powerPreference: defaultAdapter });
		signal?.throwIfAborted();
	}
	if (!adapter) {
		preference = 'default';
		graphics?.({ stage: 'adapter', preference });
		adapter = await probeAdapter();
		signal?.throwIfAborted();
	}
	// Finish discovery before declaring the environment unsupported. None of
	// these lookups allocates a device or retries a failed device request.
	const fallback = !adapter;
	if (!adapter && !manual) {
		preference = 'low-power';
		graphics?.({ stage: 'adapter', preference });
		adapter = await probeAdapter({ powerPreference: preference });
		signal?.throwIfAborted();
	}
	let requestCore = false;
	if (!adapter) {
		// Older APIs may expose only compatibility mode. The renderer needs
		// core view and storage semantics, even when all optional features are off.
		preference = 'default';
		graphics?.({ stage: 'adapter', preference });
		adapter = await probeAdapter({ featureLevel: 'compatibility' });
		signal?.throwIfAborted();
		if (!adapter) {
			graphics?.({ stage: 'adapter', preference, failure: 'no-adapter' });
			throw new NoAdapterError('No usable WebGPU adapter is available.');
		}
		if (!adapter.features.has('core-features-and-limits')) {
			graphics?.({ stage: 'adapter', preference, adapter: adapter.info, limits: adapter.limits, compatibilityOnly: true });
			throw new GfxUnsupportedError('Only a WebGPU compatibility adapter was found. This backend requires core WebGPU.');
		}
		requestCore = true;
	}

	const info = adapter.info;
	// Some browsers deliberately omit adapter identity. Only a host opting
	// into a reduced workload should change device budgets or frame pacing.
	const guarded = beforeDevice?.(guardedAdapter(info)) === true;
	signal?.throwIfAborted();
	const has = (feature: GPUFeatureName): boolean => adapter.features.has(feature);
	const features: GfxFeatures = {
		textureCompressionBc: has('texture-compression-bc'),
		float32Filterable: has('float32-filterable'),
		indirectFirstInstance: has('indirect-first-instance'),
		timestampQuery: profileGpu && has('timestamp-query'),
		depth32floatStencil8: has('depth32float-stencil8'),
		depthClipControl: has('depth-clip-control'),
		rg11b10ufloatRenderable: has('rg11b10ufloat-renderable'),
	};
	const requiredFeatures: GPUFeatureName[] = requestCore ? ['core-features-and-limits'] : [];
	if (features.textureCompressionBc) {
		requiredFeatures.push('texture-compression-bc');
	}
	if (features.float32Filterable) {
		requiredFeatures.push('float32-filterable');
	}
	if (features.indirectFirstInstance) {
		requiredFeatures.push('indirect-first-instance');
	}
	if (features.timestampQuery) {
		requiredFeatures.push('timestamp-query');
	}
	if (features.depth32floatStencil8) {
		requiredFeatures.push('depth32float-stencil8');
	}
	if (features.depthClipControl) {
		requiredFeatures.push('depth-clip-control');
	}
	if (features.rg11b10ufloatRenderable) {
		requiredFeatures.push('rg11b10ufloat-renderable');
	}

	const limits = adapter.limits;
	const opening: GraphicsInfo = { stage: 'device', preference, adapter: info, limits, reduced: guarded, features: requiredFeatures };
	graphics?.(opening);
	const device = await adapter.requestDevice({
		requiredFeatures,
		// Use the core budgets for fallback adapters and manual recovery.
		requiredLimits: manual || fallback ? {} : {
			maxBufferSize: limits.maxBufferSize,
			maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
			maxTextureArrayLayers: limits.maxTextureArrayLayers,
			maxStorageBuffersPerShaderStage: limits.maxStorageBuffersPerShaderStage,
			// The renderer chooses its layout against the limits actually
			// granted by the device, which can differ from the adapter's.
			maxSampledTexturesPerShaderStage: limits.maxSampledTexturesPerShaderStage,
			maxColorAttachmentBytesPerSample: limits.maxColorAttachmentBytesPerSample,
		},
	}).catch((error: unknown) => {
		if (!signal?.aborted && isDeviceRemoval(String(error))) {
			graphics?.({ ...opening, failure: 'device-removed' });
		}
		throw error;
	});
	if (signal?.aborted) {
		device.destroy();
		throw signal.reason;
	}
	graphics?.({ stage: 'renderer', preference, adapter: info, limits: device.limits, reduced: guarded, features: requiredFeatures });
	let reported = false;
	let layoutValidation: string | undefined;
	const report: StopGraphics = (reason, failure) => {
		if (reported || signal?.aborted) return;
		reported = true;
		console.error('WebGPU stopped', {
			adapter: info?.description || info?.vendor || 'unreported',
			preference,
			reason,
		});
		if (failure) onLost(reason, failure);
		else onLost(reason);
	};
	device.lost
		.then((info) => {
			if (info.reason !== 'destroyed') {
				report(info.message || info.reason, 'device-lost');
			}
		})
		.catch(() => {});
	device.addEventListener('uncapturederror', (event) => {
		console.error('webgpu:', event.error.message);
		if (!layoutValidation && /(?:bind.?group layout|pipeline layout|create(?:BindGroup|Pipeline)Layout|resource usage limits exceeded|storageBufferCount)/i.test(event.error.message)) {
			layoutValidation = event.error.message.slice(0, 600);
		}
		if (typeof GPUOutOfMemoryError !== 'undefined' && event.error instanceof GPUOutOfMemoryError) {
			const detail = event.error.message;
			report(isOutOfMemory(detail) ? detail : detail ? 'Out of Memory: ' + detail : 'Out of Memory', 'out-of-memory');
			return;
		}
		if (isDeviceRemoval(event.error.message) ||
			(typeof GPUInternalError !== 'undefined' && event.error instanceof GPUInternalError)) {
			// An uncaptured removal can arrive before device.lost. The first
			// notification owns shutdown and must carry the recovery reason.
			const reason = event.error.message || 'GPU allocation or internal error';
			report(reason, graphicsFailure(reason));
		}
	});

	return {
		guarded,
		recovery: !!defaultAdapter || fallback,
		get layoutValidation() { return layoutValidation; },
		device,
		root: tgpu.initFromDevice({ device }),
		features,
		adapterName: definite([info?.vendor, info?.architecture, info?.description]).join(' '),
		presentationFormat: navigator.gpu.getPreferredCanvasFormat(),
	};
};
