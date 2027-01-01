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

/** Public WebGPU information from this attempt, never a second adapter probe. */
export interface GraphicsInfo {
	stage: 'adapter' | 'device' | 'renderer' | 'decoder';
	preference: GPUPowerPreference | 'default';
	adapter?: GPUAdapterInfo;
	limits?: GPUSupportedLimits;
	features?: string[];
	/** Scene frames submitted when the renderer stopped. Submission does not imply completion. */
	progress?: 'setup' | 'no-scene' | number;
	reduced?: boolean;
	/** Only a reduced feature level was available. */
	compatibilityOnly?: boolean;
	/** Distinguish exhausted discovery and allocation loss from a stopped renderer. */
	failure?: 'no-adapter' | 'device-removed';
}

export type ReportGraphics = (status: GraphicsInfo) => void;

/** a ready device plus what it supports */
export interface GfxDevice {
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

/**
 * @param onLost called once if the device is lost (not after `device.destroy()`)
 * @param profileGpu enable pass timestamps for the diagnostics panel
 * @param defaultAdapter use the default adapter or a user-requested power preference
 * @param signal abandon a slow adapter before requesting another device
 * @returns the device and its capabilities
 * @throws {GfxUnsupportedError} without WebGPU or a usable adapter
 */
export const createGfxDevice = async (
	onLost: (reason: string) => void,
	profileGpu = true,
	defaultAdapter: boolean | GPUPowerPreference = false,
	signal?: AbortSignal,
	beforeDevice?: (guarded: boolean) => boolean | void,
	graphics?: ReportGraphics,
): Promise<GfxDevice> => {
	let preference: GPUPowerPreference | 'default' = defaultAdapter === true ? 'default' : defaultAdapter || 'high-performance';
	graphics?.({ stage: 'adapter', preference });
	if (!navigator.gpu) {
		throw new GfxUnsupportedError(`this browser doesn't support WebGPU`);
	}
	// A performance preference can fail even when the browser's default adapter is usable.
	let adapter = await takeAdapter(!!defaultAdapter);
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
			throw new GfxUnsupportedError('Only a WebGPU compatibility adapter was found. World requires core WebGPU.');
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
	const report = (reason: string): void => {
		if (reported || signal?.aborted) return;
		reported = true;
		console.error('WebGPU stopped', {
			adapter: info?.description || info?.vendor || 'unreported',
			preference,
			reason,
		});
		onLost(reason);
	};
	device.lost
		.then((info) => {
			if (info.reason !== 'destroyed') {
				report(info.message || info.reason);
			}
		})
		.catch(() => {});
	device.addEventListener('uncapturederror', (event) => {
		console.error('webgpu:', event.error.message);
		if (isDeviceRemoval(event.error.message) ||
			(typeof GPUOutOfMemoryError !== 'undefined' && event.error instanceof GPUOutOfMemoryError) ||
			(typeof GPUInternalError !== 'undefined' && event.error instanceof GPUInternalError)) {
			report(event.error.message || 'GPU allocation or internal error');
		}
	});

	return {
		guarded,
		recovery: !!defaultAdapter || fallback,
		device,
		root: tgpu.initFromDevice({ device }),
		features,
		adapterName: definite([info?.vendor, info?.architecture, info?.description]).join(' '),
		presentationFormat: navigator.gpu.getPreferredCanvasFormat(),
	};
};
