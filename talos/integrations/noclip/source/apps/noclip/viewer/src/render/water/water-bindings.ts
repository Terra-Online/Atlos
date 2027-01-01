import tgpu, { d } from 'typegpu';

/** GPU schema of one water surface instance */
export const WaterSurfaceSchema = d.struct({
	t0: d.vec4f,
	t1: d.vec4f,
	t2: d.vec4f,
	offset: d.vec4f,
	scale: d.vec4f,
});

/** float count per {@link WaterSurfaceSchema} */
export const WATER_SURFACE_FLOATS = d.sizeOf(WaterSurfaceSchema) / 4;

/** GPU schema of one water look configuration */
export const WaterConfigSchema = d.struct({
	scattering: d.vec4f,
	absorptionDeep: d.vec4f,
	absorptionShallow: d.vec4f,
	optics: d.vec4f,
	surface: d.vec4f,
	small: d.vec4f,
	large: d.vec4f,
	flow: d.vec4f,
	layers: d.vec4f,
	fade: d.vec4f,
	foam: d.vec4f,
	foamShape: d.vec4f,
	caustics: d.vec4f,
	causticDepths: d.vec4f,
});

/** float count per {@link WaterConfigSchema} */
export const WATER_CONFIG_FLOATS = d.sizeOf(WaterConfigSchema) / 4;

/** group 2 bind group layout for the water depth and shading passes */
export const waterLayout = tgpu
	.bindGroupLayout({
		surfaces: { storage: d.arrayOf(WaterSurfaceSchema), access: 'readonly' },
		configs: { storage: d.arrayOf(WaterConfigSchema), access: 'readonly' },
		background: { texture: d.texture2d(d.f32) },
		depthTexture: { texture: d.textureDepth2d() },
		waveNormals: { texture: d.texture2dArray(d.f32) },
		flowMap: { texture: d.texture2d(d.f32) },
		repeatSampler: { sampler: 'filtering' },
		water: { uniform: d.arrayOf(d.vec4f, 9) },
		causticMap: { texture: d.texture2d(d.f32) },
		foamTexture: { texture: d.texture2d(d.f32) },
		reflectionScene: { texture: d.texture2d(d.f32) },
		clampSampler: { sampler: 'filtering' },
		sectorFlow: { texture: d.texture2d(d.f32) },
	})
	.$idx(2);
