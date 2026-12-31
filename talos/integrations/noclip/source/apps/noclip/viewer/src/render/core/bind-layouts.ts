/**
 * bind-group layouts shared by the material families. every family uses group 0 for per-pass frame uniforms
 * and group 1 for its own data, so a pass binds the frame once and families only swap group 1.
 *
 * @module
 */

import { compactLighting, splitInstances } from './limits.ts';

const VERTEX = GPUShaderStage.VERTEX;
const FRAGMENT = GPUShaderStage.FRAGMENT;

const storage = (binding: number, visibility: number): GPUBindGroupLayoutEntry => ({
	binding,
	visibility,
	buffer: { type: 'read-only-storage' },
});

/** the layouts and the pipeline layouts built from them */
export interface BindLayouts {
	/** group 0 of G-buffer, depth, shadow, decal, foam and screen-effect passes: `Frame` uniforms only */
	frameCore: GPUBindGroupLayout;
	/** group 0 of lighting passes: `Frame` uniforms plus shadows, irradiance, local lights and probes */
	frame: GPUBindGroupLayout;
	/** group 1 of the terrain family: height pages, patch list, surface and splat pages, layer textures */
	terrain: GPUBindGroupLayout;
	/** group 1 of the instance families: instance rows, block origins, this frame's visible-instance list */
	instances: GPUBindGroupLayout;
	effectInstances: GPUBindGroupLayout;
	/**
	 * group 2 of the mesh families: per-draw parameters (dequantization, flags, look slot), per-entry draw ids,
	 * the fog's inputs, and the look table (each drawn material's parameters)
	 */
	draw: GPUBindGroupLayout;

	terrainPipeline: GPUPipelineLayout;
	instancesPipeline: GPUPipelineLayout;
}

/**
 * @param device the device
 * @returns the shared layouts
 */
export const createBindLayouts = (device: GPUDevice): BindLayouts => {
	// the volumetric fog's compute pass lights froxels with the same frame
	const lighting = FRAGMENT | GPUShaderStage.COMPUTE;
	// Fog samples the sun, cloud and local shadow maps in compute. Keep
	// fragment-only textures out of that stage's separate binding budget.
	const extra = compactLighting(device.limits) ? GPUShaderStage.COMPUTE : lighting;
	const frameCore = device.createBindGroupLayout({
		label: 'frame core',
		entries: [
			{
				binding: 0,
				visibility: VERTEX | lighting,
				buffer: { type: 'uniform', hasDynamicOffset: true },
			},
		],
	});
	const frame = device.createBindGroupLayout({
		label: 'frame',
		entries: [
			{
				binding: 0,
				visibility: VERTEX | lighting,
				buffer: { type: 'uniform', hasDynamicOffset: true },
			},
			{ binding: 1, visibility: lighting, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
			{ binding: 2, visibility: lighting, sampler: { type: 'comparison' } },
			{ binding: 3, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
			{ binding: 4, visibility: lighting, sampler: { type: 'filtering' } },
			// the irradiance clipmaps, A and B with the levels stacked, and their repeating and clamping samplers
			{ binding: 5, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
			{ binding: 6, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
			{ binding: 7, visibility: lighting, sampler: { type: 'filtering' } },
			{ binding: 8, visibility: lighting, sampler: { type: 'filtering' } },
			// the shadow's penumbra ramp
			{ binding: 9, visibility: extra & FRAGMENT, texture: { sampleType: 'float' } },
			// local lights and their bins
			storage(10, lighting),
			storage(11, lighting),
			// the cloud shadow texture, sampled with the repeating sampler
			{ binding: 12, visibility: extra, texture: { sampleType: 'float' } },
			// the local lights' shadow atlas, compared through the shadow sampler
			{ binding: 13, visibility: extra, texture: { sampleType: 'depth' } },
			// local reflection probes: 32-slot cube-array cache and probe records
			{ binding: 14, visibility: extra & FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube-array' } },
			storage(15, lighting),
		],
	});
	const terrain = device.createBindGroupLayout({
		label: 'terrain',
		entries: [
			storage(0, VERTEX),
			storage(1, VERTEX),
			// surface pages: albedo and normal arrays and their sampler
			{ binding: 2, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
			{ binding: 3, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
			{ binding: 4, visibility: FRAGMENT, sampler: { type: 'filtering' } },
			// splat pages (control, tint), layer textures (diffuse, normal), the splat index and layer
			// parameters, and the layers' repeating sampler
			...[5, 6, 7, 8].map((binding): GPUBindGroupLayoutEntry => ({
				binding,
				visibility: FRAGMENT,
				texture: { sampleType: 'float', viewDimension: '2d-array' },
			})),
			storage(9, FRAGMENT),
			storage(10, FRAGMENT),
			{ binding: 11, visibility: FRAGMENT, sampler: { type: 'filtering' } },
		],
	});
	const separate = splitInstances(device.limits);
	const instances = device.createBindGroupLayout({
		label: 'instances',
		// rows, block table, visible list, decal placements, cloth skeletons, previous-frame cloth skeletons
		entries: [
			storage(0, VERTEX),
			storage(1, VERTEX),
			storage(2, VERTEX),
			...(separate ? [] : [storage(3, VERTEX)]),
			storage(4, VERTEX),
			storage(5, VERTEX),
		],
	});
	// Effects use placements instead of skeletons. Neither vertex shader
	// needs all six buffers at once, even with dynamic cloth motion.
	const effectInstances = separate ? device.createBindGroupLayout({
		label: 'effect instances',
		entries: [0, 1, 2, 3].map(binding => storage(binding, VERTEX)),
	}) : instances;
	const draw = device.createBindGroupLayout({
		label: 'draw',
		entries: [
			storage(0, VERTEX | FRAGMENT),
			storage(1, VERTEX),
			// what transparent draws fog themselves with: the post uniforms, the volumetric fog and its sampler
			{ binding: 2, visibility: FRAGMENT, buffer: { type: 'uniform' } },
			{ binding: 3, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
			{ binding: 4, visibility: FRAGMENT, sampler: { type: 'filtering' } },
			// the look table, by the draw's slot
			storage(5, VERTEX | FRAGMENT),
			{ binding: 6, visibility: FRAGMENT, buffer: { type: 'storage' } },
		],
	});
	return {
		frameCore,
		frame,
		terrain,
		instances,
		effectInstances,
		draw,
		terrainPipeline: device.createPipelineLayout({
			label: 'terrain',
			bindGroupLayouts: [frameCore, terrain],
		}),
		instancesPipeline: device.createPipelineLayout({
			label: 'instances',
			bindGroupLayouts: [frameCore, instances],
		}),
	};
};
