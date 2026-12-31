import type { RainConfig, RainPresetting } from '@endfield/noclip-format/environment';

import type { TgpuRoot } from 'typegpu';

import type { CelestialLook, CelestialTextureSlot } from '../../environment/celestial-look.ts';
import type { Environment } from '../../environment/environment.ts';
import { createUniformBuffer } from '../../gfx/buffers.ts';
import type { PipelineCache } from '../../gfx/pipeline-cache.ts';
import { LINEAR_CLAMP, sampler as sharedSampler } from '../../gfx/samplers.ts';
import { TextureSet } from '../../gfx/texture-set.ts';
import type { Camera } from '../../scene/camera.ts';
import { POST_BYTES, PostSlot, postUniformLayout } from '../core/post-schema.ts';
import { writeEnvironmentUniforms, writeFrameUniforms } from '../core/post-uniforms.ts';
import { HDR_FORMAT, type SceneTextures } from '../core/render-targets.ts';
import { type PostSettings, effectiveSettings } from '../core/settings.ts';
import { DeferredLighting } from '../lighting/deferred-lighting.ts';
import { AmbientOcclusion } from '../post/ambient-occlusion.ts';
import { ScreenSpaceReflections } from '../post/screen-space-reflections.ts';
import { AtmosphereLuts } from '../sky/atmosphere-luts.ts';
import { skyReadLayout } from '../sky/atmosphere-shader.ts';
import { CelestialLayer } from '../sky/celestial.ts';
import { Composite } from '../sky/composite.ts';
import type { VolumetricFog } from '../sky/volumetric-fog.ts';
import type { TextureBinding } from '../textures/texture-store.ts';
import type { VerticalOcclusionMap } from '../weather/vertical-occlusion.ts';

// Small canvases are already cheap to light at full rate.
const LIGHT_GRID_MIN_PIXELS = 2_000_000;

/** float offset and length of the atmosphere medium uniforms read by transmittance and multi-scattering LUTs */
const ATMO_START = PostSlot.planet * 4;
const ATMO_END = (PostSlot.groundAlbedo + 1) * 4;

/** the composited HDR target sized with the scene textures */
export interface CompositedTarget {
	/** the scene textures' version this target was made for */
	version: number;
	texture: GPUTexture;
	view: GPUTextureView;
}

/**
 * owns the shared `Post` uniform buffer, sky/fog layouts, atmosphere LUTs, celestial layers, ambient
 * occlusion, screen-space reflections, deferred lighting, and scene-fog compositing
 */
export class SceneComposer {
	/** the shared `Post` uniform buffer, read by sky, fog, deferred lighting, water, weather, and post passes */
	readonly uniforms: GPUBuffer;
	/** the bilinear clamping sampler shared with post and fog passes */
	readonly sampler: GPUSampler;
	/**
	 * explicit layouts of the post uniforms and of the sky's reads (the sky-view LUT, its sampler and the
	 * volumetric fog, at their atmosphere-shader.ts bindings), for passes that also bind the main pass's frame
	 * group and so can't use `auto` layouts
	 */
	readonly skyLayouts: { uniforms: GPUBindGroupLayout; sky: GPUBindGroupLayout };
	/** bind groups for {@link skyLayouts}, bound by the water pass */
	readonly skyLayoutGroups: { uniforms: GPUBindGroup; sky: GPUBindGroup };
	/**
	 * what transparent draws fog themselves with (fog-shader.ts): the post uniforms, written once a frame by
	 * {@link encodePreDeferred}, the volumetric fog and the bilinear clamping sampler
	 */
	readonly fogInputs: { uniforms: GPUBuffer; froxels: GPUTextureView; sampler: GPUSampler };
	#device: GPUDevice;
	#data = new Float32Array(POST_BYTES / 4);
	readonly #skySun = this.#data.subarray(PostSlot.skySun * 4, (PostSlot.skySun + 1) * 4);
	#prevAtmo = new Float32Array(ATMO_END - ATMO_START);
	#luts: AtmosphereLuts;
	#ao: AmbientOcclusion;
	#reflections: ScreenSpaceReflections;
	#celestial: CelestialLayer;
	#deferred: DeferredLighting;
	#composite: Composite;
	#targets: TextureSet;
	#lightStep = 0;
	#lightWidth = 0;
	#lightHeight = 0;
	#irradiance!: GPUTextureView;
	#specular!: GPUTextureView;
	#sized: CompositedTarget | null = null;
	#environment: Environment;
	#fog: VolumetricFog;

	/**
	 * @param root the TypeGPU root
	 * @param pipelines the pipeline cache
	 * @param environment the environment to start with
	 * @param fog the volumetric fog
	 * @param frameLayout group 0 (`frame`) bind group layout
	 * @param verticalOcclusion the top-down vertical occlusion depth map for rain wetness
	 */
	constructor(
		root: TgpuRoot,
		pipelines: PipelineCache,
		environment: Environment,
		fog: VolumetricFog,
		frameLayout: GPUBindGroupLayout,
		verticalOcclusion: VerticalOcclusionMap,
	) {
		const device = root.device;
		this.#device = device;
		this.#fog = fog;
		this.#targets = new TextureSet(device);
		this.uniforms = createUniformBuffer(device, 'post uniforms', POST_BYTES);
		this.sampler = sharedSampler(device, LINEAR_CLAMP);
		const postUniforms = this.uniforms;
		const sampler = this.sampler;
		this.fogInputs = { uniforms: postUniforms, froxels: fog.view, sampler };
		this.#luts = new AtmosphereLuts(root, pipelines, postUniforms, sampler);
		this.#ao = new AmbientOcclusion(root, pipelines, postUniforms);
		this.#reflections = new ScreenSpaceReflections(root, pipelines, postUniforms);
		this.#celestial = new CelestialLayer(root, pipelines, { postUniforms, sampler });
		this.#composite = new Composite(root, pipelines, {
			postUniforms,
			sampler,
			skyView: this.#luts.skyView,
			froxels: fog.view,
		});
		this.#environment = environment;
		writeEnvironmentUniforms(this.#data, environment);

		this.skyLayouts = {
			uniforms: root.unwrap(postUniformLayout),
			sky: root.unwrap(skyReadLayout),
		};
		this.skyLayoutGroups = {
			uniforms: root.unwrap(root.createBindGroup(postUniformLayout, { post: postUniforms })),
			sky: root.unwrap(
				root.createBindGroup(skyReadLayout, {
					skyView: this.#luts.skyView,
					lutSampler: sampler,
					froxels: fog.view,
				}),
			),
		};
		this.#deferred = new DeferredLighting(root, pipelines, frameLayout, postUniforms, verticalOcclusion);
	}

	/** @returns bytes of the composited target, LUTs, AO, and reflection targets */
	get bytes(): number {
		return this.#targets.bytes + this.#luts.bytes + this.#ao.bytes + this.#reflections.bytes;
	}

	/**
	 * binds the sky's streamed textures; what isn't resident yet doesn't draw
	 *
	 * @param textures cloud panorama, height-fog flow noise, and celestial slot lookup
	 */
	setSkyTextures(textures: {
		cloud: TextureBinding | null;
		flowNoise: TextureBinding | null;
		celestial: (slot: CelestialTextureSlot) => TextureBinding | null;
	}): void {
		this.#celestial.setCloud(textures.cloud);
		this.#composite.setFlowNoise(textures.flowNoise);
		this.#celestial.setTextures(textures.celestial);
	}

	/**
	 * binds the rain wetness textures (3D jitter noise, ripple flipbook, wall vertical flow) as they stream in
	 *
	 * @param textures the wetness textures, `null` when not resident
	 */
	setWetnessTextures(textures: {
		noise: TextureBinding | null;
		ripple: TextureBinding | null;
		flow: TextureBinding | null;
	}): void {
		this.#deferred.setWetnessTextures(textures);
	}

	/**
	 * uploads this frame's high-quality rain wetness uniforms
	 *
	 * @param rain the blended rain config, or `null` when dry
	 * @param presetting the package's rain presetting asset, or `null` when absent
	 * @param occlusion the vertical occlusion map as fitted for this frame
	 * @param time the viewer's animation clock, s
	 */
	updateWetness(
		rain: RainConfig | null,
		presetting: RainPresetting | null,
		occlusion: VerticalOcclusionMap,
		time: number,
	): void {
		this.#deferred.updateWetness(rain, presetting, occlusion, time);
	}

	/** unbinds the sky and wetness textures before the store that holds them is destroyed */
	clearTextures(): void {
		this.setSkyTextures({ cloud: null, flowNoise: null, celestial: () => null });
		this.setWetnessTextures({ noise: null, ripple: null, flow: null });
	}

	/**
	 * sets the environment; the atmosphere LUTs rebuild on the next frame if atmosphere parameters changed
	 *
	 * @param environment the shown level's environment
	 * @param celestial what the environment draws beyond the atmosphere
	 */
	setEnvironment(environment: Environment, celestial: CelestialLook): void {
		this.#environment = environment;
		const data = this.#data;
		const prev = this.#prevAtmo;
		for (let i = 0; i < prev.length; i++) {
			prev[i] = data[ATMO_START + i];
		}
		writeEnvironmentUniforms(data, environment);
		for (let i = 0; i < prev.length; i++) {
			if (data[ATMO_START + i] !== prev[i]) {
				this.#luts.invalidate();
				break;
			}
		}
		this.#celestial.setLook(celestial);
	}

	/** drops reflection history after a camera cut */
	reset(): void {
		this.#reflections.reset();
	}

	/**
	 * creates or returns the composited HDR target for `scene` and resizes AO, SSR, celestial, deferred
	 * lighting, and composite once `historyViews` are ready
	 *
	 * @param scene the main pass's textures
	 * @param width render width, px
	 * @param height render height, px
	 * @returns the composited HDR target
	 */
	ensureTarget(scene: SceneTextures, width: number, height: number): CompositedTarget {
		const current = this.#sized;
		if (current !== null && current.version === scene.version) {
			return current;
		}
		this.#targets.destroy();
		const texture = this.#targets.create({
			label: 'hdr scene',
			size: [width, height],
			format: HDR_FORMAT,
			usage:
				GPUTextureUsage.RENDER_ATTACHMENT |
				GPUTextureUsage.TEXTURE_BINDING |
				GPUTextureUsage.COPY_SRC |
				GPUTextureUsage.COPY_DST,
		});
		const sized: CompositedTarget = {
			version: scene.version,
			texture,
			view: texture.createView(),
		};
		this.#sized = sized;
		return sized;
	}

	/**
	 * resizes AO, SSR, celestial, deferred lighting, and composite bind groups to match `scene` and
	 * `historyViews`
	 *
	 * @param scene the main pass's textures
	 * @param input render size, composited target view, and TAA history views for SSR
	 */
	resizePasses(
		scene: SceneTextures,
		input: {
			width: number;
			height: number;
			target: GPUTextureView;
			historyViews: [GPUTextureView, GPUTextureView];
		},
	): void {
		const { width, height, target, historyViews } = input;
		this.#ao.resize({ depth: scene.depth, gbufferB: scene.gbufferB, width, height });
		this.#reflections.resize({ scene, previousScenes: historyViews, width, height });
		this.#celestial.resize({ depth: scene.depth });
		this.#deferred.resize({
			scene,
			ao: this.#ao.output,
			reflections: this.#reflections.output.createView(),
		});
		// Allocate once for a moving camera. The depth pass, G-buffer and final color never use this size.
		const lightSize: [number, number] =
			width * height > LIGHT_GRID_MIN_PIXELS ? [width, Math.ceil(height / 2)] : [1, 1];
		const makeLightView = (label: string) =>
			this.#targets
				.create({
					label,
					size: lightSize,
					format: HDR_FORMAT,
					usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
				})
				.createView();
		this.#irradiance = makeLightView('diffuse lighting');
		this.#specular = makeLightView('residual lighting');
		this.#composite.resize({ scene, target, irradiance: this.#irradiance, specular: this.#specular });
	}

	/**
	 * writes frame and sky uniforms and encodes atmosphere LUTs, AO and SSR
	 *
	 * @param encoder this frame's encoder, after the main pass
	 * @param input camera, size, clocks, jitter, exposure, settings, and previous TAA history index
	 */
	encodePreDeferred(
		encoder: GPUCommandEncoder,
		input: {
			camera: Camera;
			width: number;
			height: number;
			time: number;
			frame: number;
			jitter: readonly [number, number];
			exposure: number;
			settings: PostSettings;
			froxels: boolean;
			previousScene: number;
		},
	): void {
		const settings = effectiveSettings(input.settings);
		const environment = this.#environment;
		const drifts =
			settings.flowNoise &&
			settings.heightFog &&
			environment.heightFog.flowNoise !== null &&
			this.#composite.hasFlowNoise;
		writeFrameUniforms(this.#data, {
			camera: input.camera,
			width: input.width,
			height: input.height,
			time: input.time,
			frame: input.frame,
			jitter: input.jitter,
			settings,
			exposure: input.exposure,
			environment,
			froxels: input.froxels && settings.heightFog ? this.#fog.sampling : null,
			flowNoise: drifts ? environment.heightFog.flowNoise : null,
			cloud: this.#celestial.hasCloud,
		});
		this.#lightStep =
			settings.lightStep &&
			input.width * input.height > LIGHT_GRID_MIN_PIXELS &&
			settings.debugView === 'lit' &&
			this.#deferred.gridReady
				? settings.lightStep
				: 0;
		this.#data[PostSlot.jitter * 4 + 3] = this.#lightStep;
		if (this.#lightStep) {
			this.#lightWidth = Math.ceil(input.width / this.#lightStep);
			this.#lightHeight = Math.ceil(input.height / 2);
		}
		this.#device.queue.writeBuffer(this.uniforms, 0, this.#data);
		this.#luts.encode(encoder, settings.sky ? this.#skySun : null);
		if (settings.ao && environment.post.ao !== null) {
			this.#ao.encode(encoder);
		}
		// with reflections off this still clears what composite reads
		this.#reflections.encode(encoder, {
			camera: input.camera,
			look: environment.post.ssr,
			enabled: settings.reflections,
			fast: settings.fastReflections,
			previousScene: input.previousScene,
		});
		this.#celestial.write(input.camera.position, environment.sunDirection, environment.sunIlluminance);
	}

	/**
	 * encodes deferred lighting into `scene.lit` and fog/sky compositing into the HDR scene target
	 *
	 * @param encoder this frame's encoder, after water depth
	 * @param frameGroup group 0 (`frame`) and its dynamic uniform offset
	 * @param target lit HDR output consumed by the composite
	 */
	encodeDeferredAndComposite(
		encoder: GPUCommandEncoder,
		frameGroup: { group: GPUBindGroup; offset: number },
		target: GPUTextureView,
	): void {
		// At rest keep sky and surfaces on the same HDR target. During movement
		// the second pass only needs light coefficients for visible surfaces.
		const pass = encoder.beginRenderPass({
			label: 'deferred lighting',
			colorAttachments: [{ view: target, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' }],
		});
		this.#celestial.encode(pass);
		if (!this.#lightStep) this.#deferred.encode(pass, frameGroup);
		pass.end();
		if (this.#lightStep) {
			const grid = encoder.beginRenderPass({
				label: 'surface lighting grid',
				colorAttachments: [
					{ view: this.#irradiance, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
					{ view: this.#specular, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
				],
			});
			grid.setViewport(0, 0, this.#lightWidth, this.#lightHeight, 0, 1);
			this.#deferred.encode(grid, frameGroup, true);
			grid.end();
		}
		this.#composite.encode(encoder);
	}

	/**
	 * copies the composited scene into `scene.litTexture`, which nothing reads after compositing, for the
	 * passes over it that refract it (the water, refracting effects)
	 *
	 * @param encoder this frame's encoder, after {@link encodeDeferredAndComposite}
	 * @param scene the main pass's textures
	 */
	copyComposite(encoder: GPUCommandEncoder, scene: SceneTextures): void {
		const sized = this.#sized;
		if (sized === null) {
			return;
		}
		encoder.copyTextureToTexture({ texture: sized.texture }, { texture: scene.litTexture }, [
			sized.texture.width,
			sized.texture.height,
		]);
	}

	/** frees the composer's GPU resources */
	destroy(): void {
		this.#targets.destroy();
		this.#luts.destroy();
		this.#ao.destroy();
		this.#reflections.destroy();
		this.#celestial.destroy();
		this.#deferred.destroy();
		this.uniforms.destroy();
	}
}
