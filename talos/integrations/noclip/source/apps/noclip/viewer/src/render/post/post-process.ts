import type { PhotoFilter } from '@endfield/noclip-format/photo-filters';

import type { TgpuRoot } from 'typegpu';

import type { Grading } from '../../environment/color-grading.ts';
import type { Environment } from '../../environment/environment.ts';
import type { LensFlareLook } from '../../environment/lens-flare-look.ts';
import type { PipelineCache } from '../../gfx/pipeline-cache.ts';
import type { Camera } from '../../scene/camera.ts';
import type { StreamedTexture } from '../../streaming/texture-requests.ts';
import { bloomContributes } from '../core/post-uniforms.ts';
import type { SceneTextures } from '../core/render-targets.ts';
import { type PostSettings, effectiveSettings, postExposure } from '../core/settings.ts';

import { AutoExposure } from './auto-exposure.ts';
import { Bloom } from './bloom.ts';
import { DepthOfField } from './depth-of-field.ts';
import { LensFlares } from './lens-flare.ts';
import { LightShafts } from './light-shafts.ts';
import { PhotoParticles } from './photo-particles.ts';
import { TemporalAA } from './temporal-aa.ts';
import { Tonemap } from './tonemap.ts';

const sameVec = (a: readonly number[], b: readonly number[]): boolean => {
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) {
			return false;
		}
	}
	return true;
};

const sameGrading = (a: Grading, b: Grading): boolean =>
	a === b ||
	(a.postExposure === b.postExposure &&
		a.hueShift === b.hueShift &&
		a.saturation === b.saturation &&
		a.contrast === b.contrast &&
		a.splitBalance === b.splitBalance &&
		sameVec(a.colorBalance, b.colorBalance) &&
		sameVec(a.colorFilter, b.colorFilter) &&
		sameVec(a.channelMixer[0], b.channelMixer[0]) &&
		sameVec(a.channelMixer[1], b.channelMixer[1]) &&
		sameVec(a.channelMixer[2], b.channelMixer[2]) &&
		sameVec(a.shadows, b.shadows) &&
		sameVec(a.midtones, b.midtones) &&
		sameVec(a.highlights, b.highlights) &&
		sameVec(a.limits, b.limits) &&
		sameVec(a.lift, b.lift) &&
		sameVec(a.gamma, b.gamma) &&
		sameVec(a.gain, b.gain) &&
		sameVec(a.splitShadows, b.splitShadows) &&
		sameVec(a.splitHighlights, b.splitHighlights));

/** the post-scene views sized with the scene textures */
interface Sized {
	version: number;
	histories: readonly GPUTexture[];
	historyViews: [GPUTextureView, GPUTextureView];
	composited: GPUTextureView;
	compositedTexture: GPUTexture;
	depth: GPUTextureView;
}

/**
 * post-scene rendering chain: light shafts, lens flare, temporal antialiasing, auto exposure, bloom, and
 * tonemapping to the swapchain
 */
export class PostProcess {
	/** Single-pass host artwork drawn on top of the graded image. */
	displayOverlay?: (pass: GPURenderPassEncoder) => void;
	#device: GPUDevice;
	#lightShafts: LightShafts;
	#lensFlares: LensFlares;
	#taa: TemporalAA;
	#autoExposure: AutoExposure;
	#bloom: Bloom;
	#tonemap: Tonemap;
	#focus: DepthOfField | null = null;
	#photoParticles: PhotoParticles | null = null;
	#sized: Sized | null = null;
	#environment: Environment;

	/**
	 * @param root the TypeGPU root
	 * @param pipelines the pipeline cache, which compiles the auto exposure and lens flare passes
	 * @param options swapchain format, shared `Post` uniform buffer, clamping sampler, and starting environment
	 */
	constructor(
		root: TgpuRoot,
		pipelines: PipelineCache,
		options: {
			swapchainFormat: GPUTextureFormat;
			postHdrFormat: GPUTextureFormat;
			postUniforms: GPUBuffer;
			sampler: GPUSampler;
			environment: Environment;
		},
	) {
		const { swapchainFormat, postHdrFormat, postUniforms, sampler, environment } = options;
		this.#autoExposure = new AutoExposure(root, pipelines);
		this.#lightShafts = new LightShafts(root, pipelines, postUniforms, postHdrFormat);
		this.#lensFlares = new LensFlares(root, pipelines);
		this.#taa = new TemporalAA(root, pipelines, postUniforms, postHdrFormat);
		this.#bloom = new Bloom(root, pipelines, postUniforms, sampler, postHdrFormat);
		this.#tonemap = new Tonemap(root, pipelines, postUniforms, sampler, swapchainFormat);
		this.#environment = environment;
		this.#device = root.device;
	}

	/**
	 * @param filter selected look
	 * @param strength contribution of the look's LUT
	 */
	setPhotoLut(filter: PhotoFilter | null, strength: number): void {
		this.#tonemap.setPhotoLut(filter, strength);
	}

	/**
	 * @param filter selected look
	 * @param camera the camera pose used to anchor photo effects
	 * @param time the current animation clock
	 */
	setPhotoEffects(filter: PhotoFilter | null, camera: Camera, time: number): void {
		if (this.#photoParticles === null && (filter?.effects?.length ?? 0) > 0) {
			this.#photoParticles = new PhotoParticles(this.#device);
		}
		this.#photoParticles?.set(filter, camera, time);
	}

	/** @returns whether the selected photo look needs animation frames */
	get photoEffectsActive(): boolean {
		return this.#photoParticles?.active ?? false;
	}

	/** @returns bytes of the post chain's render targets */
	get bytes(): number {
		return this.#bloom.bytes + this.#taa.bytes + this.#lightShafts.bytes + (this.#focus?.bytes ?? 0);
	}

	/**
	 * binds lens flare textures as they stream in
	 *
	 * @param lookup returns each lens flare image's streamed texture by texture-table id
	 */
	setLensFlareTextures(lookup: (texture: number) => StreamedTexture | null): void {
		this.#lensFlares.setTextures(lookup);
	}

	/** unbinds lens flare textures before the store that holds them is destroyed */
	clearTextures(): void {
		this.#lensFlares.setTextures(() => null);
	}

	/**
	 * updates the post-processing environment settings and sun lens flare look
	 *
	 * @param environment the shown level's environment
	 * @param lensFlare the sun's lens flare (`null`: none)
	 */
	setEnvironment(environment: Environment, lensFlare: LensFlareLook | null): void {
		const prev = this.#environment;
		this.#environment = environment;
		this.#lensFlares.setLook(lensFlare);
		if (!sameGrading(prev.grading, environment.grading)) {
			this.#tonemap.invalidateLut();
		}
	}

	/** drops the temporal antialiasing history after a camera cut */
	reset(): void {
		this.#taa.reset();
		this.resetFocus();
	}

	/** drops temporal depth-of-field history after focus changes */
	resetFocus(): void {
		this.#focus?.reset();
	}

	/** @param enabled whether the temporal antialiasing jitters and accumulates; off passes the frame through */
	setAntialiasing(enabled: boolean): void {
		this.#taa.enabled = enabled;
	}

	/** drops the antialiasing's history alone, after a change of what the view shows */
	resetAntialiasing(): void {
		this.#taa.reset();
	}

	/**
	 * advances the antialiasing's jitter. call once per rendered frame, before writing the main pass's
	 * uniforms.
	 *
	 * @param width the main pass's width, px
	 * @param height the main pass's height, px
	 * @param outputHeight the output height, px
	 * @returns this frame's jitter in NDC, to add to the projection (zero with antialiasing off)
	 */
	nextJitter(width: number, height: number, outputHeight: number): readonly [x: number, y: number] {
		return this.#taa.nextJitter(width, height, outputHeight);
	}

	/** @returns this frame's current jitter in NDC */
	get jitter(): readonly [x: number, y: number] {
		return this.#taa.jitter;
	}

	/** @returns this frame's place in the jitter cycle, from 1; 0 with antialiasing off */
	get jitterPhase(): number {
		return this.#taa.phase;
	}

	/** @returns index of the previous resolved history texture (0 or 1) */
	get previousIndex(): number {
		return this.#taa.previousIndex;
	}

	/**
	 * writes the previous frame's camera reprojection for water reflections and returns its resolved scene view
	 *
	 * @param out destination for the camera history floats
	 * @param eye current camera world position
	 * @returns the previous resolved HDR scene view, or `null` when unavailable
	 */
	previousScene(out: Float32Array, eye: readonly [number, number, number]): GPUTextureView | null {
		return this.#taa.previous(out, eye);
	}

	/** jumps the auto exposure straight to its next reading (a new package or level) */
	resetExposure(): void {
		this.#autoExposure.reset();
	}

	/**
	 * moves the auto exposure towards its target. call once per frame, before deciding whether to render.
	 *
	 * @param settings the post settings
	 * @param dt seconds since the last frame
	 * @param options.metering whether this frame's histogram may move the target
	 * @returns whether the exposure is still moving, so the caller keeps rendering
	 */
	adaptExposure(settings: PostSettings, dt: number, options: { metering: boolean }): boolean {
		const look = effectiveSettings(settings).autoExposure ? this.#environment.autoExposure : null;
		return this.#autoExposure.update(look, dt, options);
	}

	/** @returns the auto exposure's adjustment, EV */
	get exposureEv(): number {
		return Math.log2(this.#autoExposure.exposure);
	}

	/**
	 * @param settings the post settings
	 * @returns the linear exposure the chain shows the scene at; 1 in debug views
	 */
	exposure(settings: PostSettings): number {
		return postExposure(effectiveSettings(settings), this.#autoExposure);
	}

	/** starts reading back this frame's auto exposure histogram; call after submitting */
	afterSubmit(): void {
		this.#autoExposure.afterSubmit();
	}

	/**
	 * resizes TAA, light shafts, lens flares, bloom, and tonemap targets when `scene.version` changes
	 *
	 * @param scene the main pass's textures
	 * @param input composited target view and render/output sizes
	 * @returns whether a resize occurred, plus the TAA history views for SSR
	 */
	ensureSized(
		scene: SceneTextures,
		input: {
			composited: GPUTextureView;
			compositedTexture: GPUTexture;
			width: number;
			height: number;
			outputWidth: number;
			outputHeight: number;
		},
	): { resized: boolean; historyViews: [GPUTextureView, GPUTextureView] } {
		const current = this.#sized;
		if (current !== null && current.version === scene.version) {
			return { resized: false, historyViews: current.historyViews };
		}
		const { composited, width, height, outputWidth, outputHeight } = input;
		this.#taa.resize({
			scene: composited,
			depth: scene.depth,
			velocity: scene.velocity,
			width,
			height,
			outputWidth,
			outputHeight,
		});
		const histories = this.#taa.histories;
		// Bloom and tone mapping only consume the native-size TAA output.
		let historyViews: [GPUTextureView, GPUTextureView];
		if (current?.histories === histories) {
			historyViews = current.historyViews;
		} else {
			historyViews = [histories[0].createView(), histories[1].createView()];
			this.#bloom.resize({ histories, outputWidth, outputHeight });
			this.#tonemap.resize({ histories, bloom: this.#bloom.result });
		}
		this.#lightShafts.resize({ scene, composited, width, height });
		this.#lensFlares.resize({ scene, composited });
		this.#focus?.release();
		this.#sized = { version: scene.version, histories, historyViews, composited, compositedTexture: input.compositedTexture, depth: scene.depth };
		return { resized: true, historyViews };
	}

	/**
	 * encodes the post-scene passes to the swapchain: light shafts, lens flare, temporal antialiasing, auto
	 * exposure, bloom, and tonemapping
	 *
	 * @param encoder this frame's encoder, after the passes over the composited scene
	 * @param input swapchain view, camera, render and output sizes, and settings
	 */
	encode(
		encoder: GPUCommandEncoder,
		input: {
			swapchain: GPUTextureView;
			time: number;
			scene: SceneTextures;
			afterDepthOfField: (encoder: GPUCommandEncoder, target: GPUTextureView) => void;
			camera: Camera;
			width: number;
			height: number;
			outputWidth: number;
			outputHeight: number;
			settings: PostSettings;
		},
	): void {
		const { swapchain, camera, width, height, outputWidth, outputHeight } = input;
		const settings = effectiveSettings(input.settings);
		const environment = this.#environment;
		const sized = this.#sized;
		if (sized === null) {
			return;
		}
		if (settings.debugView === 'lit') {
			this.#photoParticles?.encode(encoder, {
				time: input.time,
				target: sized.composited,
				depth: sized.depth,
				camera,
				aspect: width / height,
				exposure: postExposure(settings, this.#autoExposure),
			});
			this.#lightShafts.encode(encoder, { camera, aspect: width / height, look: environment.lightShaft });
			if (settings.depthOfField) {
				this.#focus ??= new DepthOfField(this.#device);
				this.#focus.encode(encoder, {
					camera,
					jitter: this.#taa.jitter,
					scene: sized.compositedTexture,
					depth: input.scene.depth,
					waterDepth: input.scene.waterDepth,
					settings: {
						aperture: settings.aperture,
						focusDistance: settings.focusDistance,
						nearRadius: 10,
						farRadius: 10,
						temporalFactor: 0.3,
					},
				});
			}
		}
		input.afterDepthOfField(encoder, sized.composited);
		if (settings.debugView === 'lit') {
			this.#lensFlares.encode(encoder, { camera, width, height });
		}
		if (!settings.depthOfField) {
			this.#focus?.release();
		}
		const resolved = this.#taa.encode(encoder, camera, settings.fastAntialiasing, settings.compactReconstruction);
		if (settings.autoExposure) {
			this.#autoExposure.encode(
				encoder,
				{ view: sized.historyViews[resolved], width: outputWidth, height: outputHeight },
				environment.autoExposure,
			);
		}
		if (bloomContributes(settings.bloom, environment.post.bloom)) {
			this.#bloom.encode(encoder, { history: resolved, half: environment.post.bloom?.half ?? true });
		}
		this.#tonemap.encode(encoder, {
			swapchain,
			history: resolved,
			tonemap: settings.tonemapper,
			overlay: this.displayOverlay,
		});
	}

	/** frees the post chain's GPU resources */
	destroy(): void {
		this.#photoParticles?.destroy();
		this.#focus?.destroy();
		this.#bloom.destroy();
		this.#autoExposure.destroy();
		this.#taa.destroy();
		this.#lightShafts.destroy();
		this.#lensFlares.destroy();
		this.#tonemap.destroy();
	}
}
