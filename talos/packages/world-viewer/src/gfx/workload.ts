import type { ViewerOptions } from '../viewer/options.ts';

// WebGPU limit values describe what an adapter accepts, not the memory currently
// available to a tab. Bound the output too: temporal history follows the canvas.
export function guardedAdapter(info: Partial<GPUAdapterInfo> | undefined): boolean {
	const name = [info?.vendor, info?.description, info?.architecture].join(' ');
	return !info?.vendor?.trim() || !!info.isFallbackAdapter ||
		/\b(?:amd|ati|radeon|advanced micro devices|(?:0x)?1002|swiftshader|llvmpipe)\b/i.test(name);
}

export function outputSize(w: number, h: number, limit: number, guarded: boolean): [number, number] {
	const side = guarded ? Math.min(limit, 1600) : limit;
	const scale = Math.min(1, side / Math.max(w, h), guarded ? Math.sqrt((1280 * 720) / (w * h)) : 1);
	return [Math.max(1, Math.floor(w * scale)), Math.max(1, Math.floor(h * scale))];
}

// Apply after restoring preferences and after every preset change.
export function limitOptions(options: ViewerOptions, guarded: boolean): void {
	if (!guarded) return;
	options.budgetMiB = Math.min(options.budgetMiB, 384);
	options.maxTexels = Math.min(options.maxTexels || 1024, 1024);
	options.detailDistance = Math.min(options.detailDistance, 80);
	options.shadows = options.localShadows = options.cloudShadows = false;
	options.reflections = options.ao = options.depthOfField = false;
	options.bloom = options.continuous = false;
	options.fastAntialiasing = true;
}
