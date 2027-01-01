import tgpu, { d } from 'typegpu';

/** group 2 bind group layout for deferred lighting: G-buffer, depth, AO, SSR, wetness mask, and linear sampler */
export const deferredInputsLayout = tgpu
	.bindGroupLayout({
		gbEmission: { texture: d.texture2d(d.f32) },
		gbA: { texture: d.texture2d(d.f32) },
		gbB: { texture: d.texture2d(d.f32) },
		gbC: { texture: d.texture2d(d.f32) },
		gbDepth: { texture: d.textureDepth2d() },
		aoTexture: { texture: d.texture2d(d.f32) },
		ssrTexture: { texture: d.texture2d(d.f32) },
		wetnessTexture: { texture: d.texture2d(d.f32) },
		linearSampler: { sampler: 'filtering' },
	})
	.$idx(2);

/** GPU schema of the high-quality rain wetness uniform block */
export const RainWetnessSchema = d.struct({
	/** camera-relative (centerX, topRelY, centerZ, 1 / (2 * range)) */
	occOrigin: d.vec4f,
	/** (1 / height, height, texelWorldSize, active) */
	occMetrics: d.vec4f,
	/** (normalBias, depthBias, noiseScale, hasNoise) */
	occBias: d.vec4f,
	/** (horizontalJitterLevel, verticalJitterLevel, 0, 0) */
	occJitter: d.vec4f,
	/** (flowOffset, normalStrength, slopeThreshold, porosity) */
	flowParams: d.vec4f,
	/** (scaleX, scaleY, offsetX, offsetY) */
	flowSt: d.vec4f,
	/** (rippleTimeOffset, rippleNormalStrength, waveTimeOffset, waveNormalStrength) */
	rippleParams: d.vec4f,
	/** (scaleX, scaleY, rowColumnCount, roughnessMaskThreshold) */
	rippleSt: d.vec4f,
});

/** byte size of {@link RainWetnessSchema} */
export const RAIN_WETNESS_BYTES = d.sizeOf(RainWetnessSchema);

/**
 * group 3 bind group layout for deferred lighting: rain wetness uniforms, vertical occlusion, and
 * runoff/ripple maps
 */
export const rainWetnessLayout = tgpu
	.bindGroupLayout({
		rainWet: { uniform: RainWetnessSchema },
		verticalOcclusion: { texture: d.textureDepth2d() },
		verticalOcclusionCompare: { sampler: 'comparison' },
		rainOccNoise: { texture: d.texture3d(d.f32) },
		rippleTexture: { texture: d.texture2d(d.f32) },
		verticalFlowTexture: { texture: d.texture2d(d.f32) },
		repeatSampler: { sampler: 'filtering' },
	})
	.$idx(3);
