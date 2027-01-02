import { animateMotionRows, rideRows, ROW_BYTES, ROW_WORDS, turnRows } from '../content/instance-rows.ts';
import { beginUploadBatch, flushUploadBatch } from '../gfx/staged-write.ts';
import type { ResidentInstances } from '../render/core/resident.ts';
import type { FrameSettings } from '../render/frame/frame-graph.ts';
import type { Camera, Plane } from '../scene/camera.ts';
import { SHADOW_LAYERS, offscreenCasters } from '../scene/shadow-volumes.ts';
import type { MeshSelection } from '../streaming/mesh-selection.ts';
import type { InstanceRange } from '../streaming/selection.ts';
import { TextureReduction } from '../streaming/texture-reduction.ts';
import { streamWholeTexture } from '../streaming/texture-requests.ts';

import type { EnvironmentLook } from './environment-state.ts';
import { DEFAULT_OPTIONS, type ViewerOptions } from './options.ts';
import type { Renderer } from './renderer.ts';
import type { LoadedScene } from './scene-loader.ts';
import { updateSkyTextures } from './sky-textures.ts';
import type { FrameTimes } from './stats.ts';

/** what one traversal selects for */
export interface TraversalInput {
	camera: Camera;
	motionLods: boolean;
	canopy: boolean;
	options: ViewerOptions;
	settings: FrameSettings;
	look: EnvironmentLook;
	/** the focused level's cells, whose content is boosted, or `null` */
	focusCells: Set<string> | null;
	/** the frame counter */
	index: number;
	/** the animation clock, s */
	time: number;
	/** elapsed time since the previous frame, s (0 when animations are paused, snapping transitions) */
	dt: number;
	/** water volumes' current offsets, by volume */
	waterOffsets: Float32Array;
	/** write the selection for the renderers too: the frame renders */
	prepare: boolean;
	showBounds: boolean;
	times: FrameTimes;
}

/**
 * one frame's selection and streaming: walks the tile tree, moves spinning and riding rows, selects mesh
 * LODs, requests sky, water and irradiance textures, updates the stream, and when the frame renders, writes
 * the selection for the renderers
 */
export class Traversal {
	/** the stream version as the last traversal began; a later one means content changed since */
	seenVersion = -1;
	/** tree nodes the last traversal visited */
	visited = 0;
	/** whether the last mesh selection drew particles, which frames of a still view re-evaluate */
	particlesShown = false;
	/**
	 * whether the last selection held spinning or riding rows, which move by the clock while the view holds
	 * still
	 */
	movingShown = false;
	/** whether any HLOD/detail, conditional, or dynamic-reach transition is currently cross-fading */
	fadingShown = false;
	/** lowers material texture resolution while the stream budget is full */
	readonly textureReduction = new TextureReduction();
	/** the frustum planes, rewritten each traversal */
	readonly #planes: Plane[] = [];
	/** the clock each resident block's spinning and riding rows were last moved to */
	readonly #movedTimes = new WeakMap<ResidentInstances, number>();
	/** last camera pose and stream state prepared for shadow casters */
	#shadowPose = new Float64Array(6).fill(Number.NaN);
	#shadowVersion = -1;
	#shadowTime = Number.NaN;
	#motionMask = 0;
	#mipRevision = 0;
	/** Whether the last prepared view can re-cull moving rows without changing its candidate set. */
	#reuseMotion = false;
	readonly #renderer: Renderer;

	/** @param renderer the renderers the selection is written for */
	constructor(renderer: Renderer) {
		this.#renderer = renderer;
	}

	/** Advance only the animation clock in a settled view with unchanged content and camera. */
	refreshAnimation(scene: LoadedScene, camera: Camera, time: number): boolean {
		if (!scene.meshes || (this.movingShown && !this.#reuseMotion)) {
			return false;
		}
		// A finer texture request can arrive after the stream went idle,
		// including in views whose only remaining motion is offscreen.
		if (!this.#renderer.meshes.gpuCulling && this.#mipRevision !== this.#renderer.meshes.mipRevision) return false;
		if (this.particlesShown) {
			const { targets } = this.#renderer;
			const aspect = targets.outputWidth / targets.outputHeight;
			const view = {
				time,
				eye: camera.position,
				widthPerDepth: 2 * Math.tan(camera.fovY / 2) * aspect,
				right: camera.right(),
				up: camera.up(),
				forward: camera.forward(),
			};
			if (this.#reuseMotion && !this.#renderer.meshes.gpuCulling) {
				if (!scene.meshes.relistParticles(view)) return false;
				const { buckets, gpu, particleLayers } = scene.meshes.selection;
				const spans = this.#renderer.instances.prepareList([], buckets);
				this.#renderer.meshes.prepare(buckets, spans, scene.textures, gpu);
				this.#renderer.frame.shadowLayers.markParticles(particleLayers);
			} else if (!scene.meshes.refreshParticles(view)) {
				return false;
			}
		}
		if (this.movingShown && time !== this.#shadowTime) {
			this.#moveRows(scene.selector.selection.instances, scene.stream, time);
			// Visible motion requires GPU retesting. Listed motion can only
			// reach this path when its complete sweep missed the draw list.
			this.#renderer.meshes.retestRows();
			this.#renderer.frame.shadowLayers.markMoving(this.#motionMask);
			this.#shadowTime = time;
		}
		return true;
	}

	/**
	 * @param scene the loaded package
	 * @param input what to select for
	 */
	run(scene: LoadedScene, input: TraversalInput): void {
		this.#reuseMotion = false;
		const { camera, options, settings, times } = input;
		const renderer = this.#renderer;
		const { targets, terrain, instances, meshes, water } = renderer;
		const stream = scene.stream;
		const mips = options.mipFeedback && targets.scene.mipFeedback !== null && !meshes.mipFeedbackStalled
			? meshes.mips
			: null;
		// While culling compiles the first depth sample is pending, not disabled.
		// Treating it as disabled can start a 4 MiB sky read inside a closed cabin.
		const depth = options.occlusionCulling && options.gpuCulling && !options.wireframe
			? (meshes.gpuCulling ? meshes.occlusion : null)
			: undefined;
		const opening = stream.visibility.pending;
		stream.visibility.update(
			camera,
			depth,
			stream.loading,
			performance.now(),
			settings.shadows ? renderer.shadows.volumes : undefined,
			mips !== null || depth !== undefined ? stream.version : undefined,
			targets.outputWidth / targets.outputHeight,
			meshes.texturedDraws > 0,
		);
		if (opening && !stream.visibility.pending && !stream.visibility.cruising && mips && !input.showBounds) {
			// Do not refine distant surfaces that only showed through a missing wall.
			meshes.reviewSurfaces();
			stream.visibility.invalidate();
		}
		stream.beginFrame(input.index);
		this.seenVersion = stream.version;
		// screen-space sizes are measured in output pixels, so the render scale trades shading only, not detail
		const aspect = targets.outputWidth / targets.outputHeight;
		const planes = camera.frustumPlanes(aspect, this.#planes);
		const { shadows } = settings;
		const { environment, celestial } = input.look;
		const view = {
			camera,
			planes,
			terrainFeedback: options.wireframe ? null : mips,
			foregroundPending: stream.visibility.pending,
			retainForeground: stream.loading && !stream.visibility.cruising && !stream.saturated && stream.stats.failed === 0,
			pixelFactor: camera.pixelFactor(targets.outputHeight),
			// with the lights whose shadow tiles wait for their casters, which this selection then covers
			casters: shadows
				? offscreenCasters(
						planes,
						environment.sunDirection,
						// Keep off-screen casters immediately beside the view while moving
						// through the village. Visible geometry keeps its full shadow volume.
						input.canopy ? { ...renderer.shadows.volumes, reach: 3 } : renderer.shadows.volumes,
						renderer.lights.shadows.casterSpheres(),
					)
				: null,
			dt: input.dt,
		};
		const prevFading = this.fadingShown;
		const selection = scene.selector.run(
			view,
			{
				...options,
				terrainSurface: options.terrainSurface && terrain.surfaces,
				terrainSplat: options.terrainSplat && terrain.surfaces,
			},
			input.focusCells,
		);
		this.visited = selection.visited;
		// spinning and riding rows move before instances are culled and listed by where they are
		this.movingShown = this.#moveRows(selection.instances, stream, input.time);
		times.span('tree');
		// per-instance LOD selection also requests geometry, so it runs before the stream update; it groups
		// instances by the shadow layers they reach, as fitted for this frame
		let meshSelection: MeshSelection | null = null;
		if (scene.meshes !== null && options.instances) {
			meshSelection = scene.meshes.run(selection.instances, {
				eye: camera.position,
				planes: view.planes,
				pixelFactor: view.pixelFactor,
				viewportHeight: targets.outputHeight,
				minPixels: options.minBoxPixels,
				motionLods: input.motionLods,
				nearDetail: options.detailDistance >= DEFAULT_OPTIONS.detailDistance,
				foliageDensity: options.foliageDensity,
				textureBias: options.textureBias + this.textureReduction.levels,
				unsupportedMaterials: options.unsupportedMaterials,
				missingContent: options.missingContent,
				gpuCulling: options.gpuCulling && meshes.gpuCulling,
				mips,
				casters: view.casters,
				shadowLayers: shadows ? renderer.shadows.volumes : null,
				// particles move by the clock the effects' shaders scroll by
				particles: {
					time: input.time,
					eye: camera.position,
					widthPerDepth: 2 * Math.tan(camera.fovY / 2) * aspect,
					right: camera.right(),
					up: camera.up(),
					forward: camera.forward(),
				},
			});
		}
		// An opaque cover waiting on the stream needs neither fresh shadow maps nor
		// animation frames. A residency change wakes traversal when the mesh arrives.
		this.fadingShown = selection.fading;
		this.particlesShown = meshSelection?.particles ?? false;
		if (meshSelection && !input.showBounds) this.movingShown = meshSelection.moving;
		times.span('mesh select');
		updateSkyTextures(
			{
				stream,
				textures: scene.textures,
				flowNoise: scene.pkg.environment.flowNoise,
				weather: scene.pkg.environment.weather ?? null,
			},
			{
				environment,
				celestial,
				forward: camera.forward(),
				eye: camera.position,
				planes: view.planes,
				pixelFactor: camera.pixelFactor(targets.height),
				skyVisible:
					settings.post.debugView === 'clouds' || (settings.post.sky && stream.visibility.skyVisible),
				// jitter stays within half a pixel, so no sample crosses the continuous top edge.
				// a bound cloud can also keep a stars-only celestial pass active below the horizon.
				panorama:
					settings.post.debugView === 'clouds' ||
					(settings.post.sky && (camera.pitch + camera.fovY / 2 >= -1e-5 || celestial.stars !== null)),
				flowNoise: options.flowNoise,
				rain: input.look.rain,
				snow: input.look.snow,
				weather: options.weather,
			},
			{
				composer: renderer.composer,
				post: renderer.post,
				bindings: renderer.bindings,
				weather: renderer.weather,
			},
		);
		if (options.instances) {
			scene.cloth.select(selection.instances, view.planes, camera.position, stream.visibility);
		}
		const windNoiseId = scene.cloth.ready ? (scene.pkg.cloth?.windNoiseTexture ?? null) : null;
		const windNoise =
			windNoiseId === null
				? null
				: streamWholeTexture({
						stream,
						textures: scene.textures,
						id: windNoiseId,
						kind: '2d',
						priority: 1e6,
					});
		renderer.cloth.setWindNoise(windNoise?.binding?.view ?? null);
		renderer.reflectionProbes.prepare({
			camera,
			width: targets.width,
			height: targets.height,
			planes: view.planes,
			stream,
			textures: scene.textures,
		});
		if (options.water) {
			water.prepare({
				eye: camera.position,
				planes: view.planes,
				stream,
				geometries: scene.pkg.geometries,
				textures: scene.textures,
				sun: environment.sunRaw,
				volumeOffsets: input.waterOffsets,
			});
		} else {
			water.clear();
		}
		times.span('sky, water');
		if (settings.irradiance) {
			renderer.irradiance.prepare(stream, camera.position, view.planes);
		}
		beginUploadBatch(renderer.device);
		try {
			stream.update(scene.textures);
			this.textureReduction.update(stream, input.index, stream.options.budgetBytes);
			scene.textures.commit();
		} finally {
			flushUploadBatch();
		}
		times.span('stream');
		if (!input.prepare) {
			return;
		}

		const eye = camera.position;
		terrain.prepare(options.terrain ? selection.patches : [], eye, shadows ? renderer.shadows.volumes : null);
		instances.rebase(eye);
		if (meshSelection === null) {
			instances.prepareRanges(options.instances && options.boxes && input.showBounds ? selection.instances : []);
			meshes.clear();
		} else {
			const spans = instances.prepareList(options.boxes && input.showBounds ? meshSelection.boxes : [], meshSelection.buckets);
			meshes.prepare(meshSelection.buckets, spans, scene.textures, meshSelection.gpu);
		}
		// skip invalidating cached shadow layers when only non-shadow-casting particles animated on a still view
		const pose = this.#shadowPose;
		// A fading caster is neither skinned nor static until the transition ends.
		const motionMask = this.fadingShown ? (1 << SHADOW_LAYERS) - 1 : (meshSelection?.movingLayers ?? 0);
		const poseChanged =
			pose[0] !== eye[0] ||
			pose[1] !== eye[1] ||
			pose[2] !== eye[2] ||
			pose[3] !== camera.yaw ||
			pose[4] !== camera.pitch ||
			pose[5] !== camera.fovY;
		if (
			poseChanged ||
			stream.version !== this.#shadowVersion ||
			(prevFading && !this.fadingShown)
		) {
			pose[0] = eye[0];
			pose[1] = eye[1];
			pose[2] = eye[2];
			pose[3] = camera.yaw;
			pose[4] = camera.pitch;
			pose[5] = camera.fovY;
			this.#shadowVersion = stream.version;
			renderer.frame.shadowLayers.invalidate();
		} else if (this.#shadowTime !== input.time || this.#motionMask !== motionMask) {
			renderer.frame.shadowLayers.markMoving(this.#motionMask | motionMask);
		}
		renderer.frame.shadowLayers.markParticles(meshSelection?.particleLayers ?? 0);
		// A staggered travel fit, a visibility handoff or a pending light tile
		// can change the caster set even if the next frame has no input.
		// Local packages allow placeholder boxes even after all their geometry
		// is resident. Keep ticking animations, but don't select the entire
		// scene again for offscreen rotors when there are no boxes to update.
		const offscreen = meshSelection !== null && !meshes.gpuCulling && !meshSelection.moving &&
			!meshSelection.boxes.length && !input.motionLods && !settings.prefill;
		this.#reuseMotion = (offscreen || (!!meshSelection?.reusable && !input.showBounds)) && !this.fadingShown &&
			!input.canopy && !view.casters?.lights.length && !renderer.shadows.reused &&
			!stream.visibility.pending && !stream.visibility.cruising && stream.version === this.seenVersion;
		this.#motionMask = motionMask;
		this.#mipRevision = meshes.mipRevision;
		this.#shadowTime = input.time;
		times.span('prepare');
	}

	/**
	 * turns the spinning rows of the selected blocks, and moves their riding rows, to the clock and rewrites
	 * them
	 *
	 * @param ranges the selected instance ranges
	 * @param time the animation clock, s
	 * @returns whether any selected block has spinning or riding rows
	 */
	#moveRows(ranges: readonly InstanceRange[], stream: LoadedScene['stream'], time: number): boolean {
		let shown = false;
		const clipOf = (blob: number) => {
			stream.want(blob, 1e6);
			const resident = stream.get(blob)?.resident;
			return resident?.kind === 'animation' ? resident.clip : null;
		};
		for (const { item } of ranges) {
			const resident = item.resident;
			if (
				resident?.kind !== 'instances' ||
				(resident.spins === null && resident.rides === null && resident.motions == null)
			) {
				continue;
			}
			shown = true;
			if (this.#movedTimes.get(resident) === time) {
				continue;
			}
			this.#movedTimes.set(resident, time);
			if (resident.spins !== null) {
				turnRows(resident.rowsF32, resident.spins, time);
				this.#writeRuns(resident, resident.spins.runs);
			}
			if (resident.motions != null && animateMotionRows(resident.rowsF32, resident.motions, time, clipOf)) {
				this.#writeRuns(resident, resident.motions.runs);
			} else if (resident.rides !== null) {
				rideRows(resident.rowsF32, resident.rides, time);
				this.#writeRuns(resident, resident.rides.runs);
			}
		}
		return shown;
	}

	/**
	 * @param resident a block whose rows changed on the CPU
	 * @param runs (first, end) pairs of the row ranges to upload
	 */
	#writeRuns(resident: ResidentInstances, runs: Uint32Array): void {
		for (let r = 0; r < runs.length; r += 2) {
			const first = runs[r];
			const count = runs[r + 1] - first;
			this.#renderer.instances.writeRows(
				resident.alloc.start + first,
				new Uint32Array(resident.rowsF32.buffer, first * ROW_BYTES, count * ROW_WORDS),
				count,
			);
		}
	}
}
