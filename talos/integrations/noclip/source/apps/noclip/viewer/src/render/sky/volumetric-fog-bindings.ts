import tgpu, { d } from 'typegpu';

/** GPU schema of the volumetric fog uniform block */
export const VolumetricFogSchema = d.struct({
	forward: d.vec4f,
	right: d.vec4f,
	up: d.vec4f,
	eye: d.vec4f,
	slices: d.vec4f,
	range: d.vec4f,
	albedo: d.vec4f,
	emissive: d.vec4f,
	sunDirection: d.vec4f,
	sun: d.vec4f,
	layer0: d.vec4f,
	layer1: d.vec4f,
	jitter: d.vec4f,
	previousForward: d.vec4f,
	previousRight: d.vec4f,
	previousUp: d.vec4f,
	eyeOffset: d.vec4f,
});

/** byte size of {@link VolumetricFogSchema} */
export const VOLUMETRIC_FOG_BYTES = d.sizeOf(VolumetricFogSchema);

/** group 1 bind group layout for the 3D froxel lighting/injection compute pass */
export const volumetricFogInjectLayout = tgpu
	.bindGroupLayout({
		fog: { uniform: VolumetricFogSchema },
		historyOut: { storageTexture: d.textureStorage3d('rgba16float', 'write-only') },
		historyIn: { texture: d.texture3d(d.f32) },
		historySampler: { sampler: 'filtering' },
	})
	.$idx(1);

/** group 0 bind group layout for the 2D froxel front-to-back integration compute pass */
export const volumetricFogIntegrateLayout = tgpu
	.bindGroupLayout({
		fog: { uniform: VolumetricFogSchema },
		medium: { texture: d.texture3d(d.f32) },
		froxels: { storageTexture: d.textureStorage3d('rgba16float', 'write-only') },
	})
	.$idx(0);
