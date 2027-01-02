// A WebGPU adapter can only back one successful requestDevice call. Hand
// the first request to the renderer once and let retries discover a new one.
let pending: Promise<GPUAdapter | null> | undefined;
let bc = false;
let attempt = 0;

/** Some implementations reject unsupported options instead of returning null. */
export async function probeAdapter(options?: GPURequestAdapterOptions): Promise<GPUAdapter | null> {
	try {
		return options ? await navigator.gpu.requestAdapter(options) : await navigator.gpu.requestAdapter();
	} catch (error) {
		if ((options && error instanceof TypeError) || (error instanceof DOMException && error.name === 'NotSupportedError')) return null;
		throw error;
	}
}

const preferred = () => probeAdapter({ powerPreference: 'high-performance' });

/** Start the viewer's preferred adapter discovery alongside package metadata. */
export function prepareAdapter(): void {
	if (pending || typeof navigator.gpu?.requestAdapter !== 'function') return;
	const id = ++attempt;
	bc = false;
	pending = preferred().then((adapter) => {
		if (id === attempt) bc = adapter?.features.has('texture-compression-bc') ?? false;
		return adapter;
	});
	// Observe early rejections without erasing them. The viewer must be able
	// to distinguish a driver reset from an empty adapter search.
	void pending.catch(() => {});
}

/** Never delay geometry hints for a device decision. */
export const canWarmBlocks = (): boolean => bc;

/** Stop carrying WebGPU compression hints into a new graphics attempt. */
export function discardPreparedAdapter(): void {
	pending = undefined;
	attempt++;
	bc = false;
}

export function takeAdapter(defaultAdapter: boolean): Promise<GPUAdapter | null> {
	const first = pending;
	if (!defaultAdapter && first) {
		pending = undefined;
		return first;
	}
	discardPreparedAdapter();
	return defaultAdapter ? Promise.resolve(null) : preferred();
}

/** Try another power preference when opening a replacement WebGPU device. */
export function nextPreference(previous: boolean | GPUPowerPreference): GPUPowerPreference {
	return previous === 'low-power' ? 'high-performance' : 'low-power';
}
