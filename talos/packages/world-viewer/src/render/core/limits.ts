// Resource counts are taken from the frame, draw and material bind layouts.
// Use the granted limits, including when a browser masks the physical adapter.
const frameTextures = 8;
const deferredInputs = 8;
const wetnessInputs = 4;
const drawTextures = 1;
const effectTextures = 7 + 6;
const instanceBuffers = 6;
const drawVertexBuffers = 3;

export const compactLighting = (limits: GPUSupportedLimits) =>
	frameTextures + deferredInputs + wetnessInputs > limits.maxSampledTexturesPerShaderStage;

export const splitEffects = (limits: GPUSupportedLimits) =>
	frameTextures + drawTextures + effectTextures > limits.maxSampledTexturesPerShaderStage;

export const splitInstances = (
	limits: Pick<GPUSupportedLimits, 'maxStorageBuffersPerShaderStage'> & { maxStorageBuffersInVertexStage?: number },
) => instanceBuffers + drawVertexBuffers > Math.min(
	limits.maxStorageBuffersPerShaderStage,
	limits.maxStorageBuffersInVertexStage ?? Infinity,
);
