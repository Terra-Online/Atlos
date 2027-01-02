import { cameraValues, NO_TRIGGER_MEMORY } from '@atlos/world-format/camera';
import {
	conditionResults,
	groupsShown,
	resolveSceneValues,
} from '@atlos/world-format/conditions';
import type { LevelInfo, PackageManifest } from '@atlos/world-format/manifest';
import {
	companionStates,
	isPointView,
	type CompanionControl,
	type PointView,
} from '@atlos/world-format/oem';
import type { PhotoFilter } from '@atlos/world-format/photo-filters';
import type { MissionInfo, StatesInfo } from '@atlos/world-format/states';
import { areasShownIn, zonesAt, zonesAround } from '@atlos/world-format/stream-areas';
import type { Vec3 } from '@atlos/world-format/values';
import type { WaterSurfaceEntry } from '@atlos/world-format/water';

import { KeyedEventEmitter } from '@mary-ext/simple-event-emitter';

import { ROW_BYTES, ROW_WORDS } from '../content/instance-rows.ts';
import { type AppliedVolume, sameApplied } from '../environment/blend.ts';
import { windClockRate } from '../environment/environment.ts';
import { limitOptions } from '../gfx/workload.ts';
import {
	type GfxDevice, type GraphicsInfo, type GraphicsRecovery, type OpenFallback, type ReportGraphics, type StopGraphics,
	createGfxDevice, graphicsFailure, GraphicsContextUnavailable, openFallbackDevice, openWebGLDevice,
} from '../gfx/device.ts';
import { discardPreparedAdapter } from '../gfx/preferred-adapter.ts';
import { compareStrings } from '../math/compare.ts';
import { DecodePool, DecoderLost } from '../package/decode-pool.ts';
import type { PackageSource } from '../package/package-source.ts';
import { openViewerPackage } from '../package/viewer-package.ts';
import type { ResidentInstances } from '../render/core/resident.ts';
import { MotionLighting } from '../render/core/settings.ts';
import { frameSettings } from '../render/frame/frame-graph.ts';
import { SETTLE_FRAMES } from '../render/post/temporal-aa.ts';
import { revealRadii } from '../scene-states/fire-seed.ts';
import { volumesForLevel } from '../scene-states/listing.ts';
import { SceneState } from '../scene-states/scene-state.ts';
import { WaterLevels, type WaterVolumeState } from '../scene-states/water-levels.ts';
import { Camera } from '../scene/camera.ts';
import { groundHeight as heightAt } from '../scene/ground.ts';
import { cellIdAt, levelCellIds, levelPose, levelsByCell, overviewPose } from '../scene/level-pose.ts';
import { type CameraPose, NoclipControls } from '../scene/noclip-controls.ts';
import { pointPreview } from '../scene/point-preview.ts';
import { pointViewKey, readPointView, writePointView } from '../scene/point-view-cache.ts';

import { EnvironmentState } from './environment-state.ts';
import { FrameQueue } from './frame-queue.ts';
import { DEFAULT_OPTIONS, type ViewerOptions, postSettings } from './options.ts';
import { Renderer, type OverlayFrame } from './renderer.ts';
import { type LevelEntry, type LoadedScene, openScene } from './scene-loader.ts';
import { type ViewerStats, FrameTimes, STATS_INTERVAL, collectStats, emptyStats } from './stats.ts';
import { Traversal } from './traversal.ts';

/** the irradiance volume of a package without one */
const EMPTY_IRRADIANCE = { keys: new Uint32Array(), blobs: new Uint32Array(), groups: new Uint32Array() };

/** what a {@link Viewer.subscribe} listener watches */
export type ViewerTopic = 'state' | 'environment' | 'stats';

/** option categories dirtied by {@link Viewer.setOptions} and flushed once at the start of the frame */
const OptionDirty = {
	None: 0,
	Targets: 1 << 0,
	Antialiasing: 1 << 1,
	Visibility: 1 << 2,
	Budget: 1 << 3,
	Shadows: 1 << 4,
	Texels: 1 << 5,
} as const;
export type { OverlayFrame } from './renderer.ts';

/** the running viewer */
export class Viewer {
	#overlays = new Set<(frame: OverlayFrame) => void>();
	#animatedOverlays = new Set<(frame: OverlayFrame) => void>();
	#baseStates: StatesInfo | null = null;
	#cameraListeners = new Set<() => void>();
	#photoFilters: readonly PhotoFilter[] = [];

	addOverlay(encode: (frame: OverlayFrame) => void, options?: { animated?: boolean }): () => void {
		this.#overlays.add(encode);
		if (options?.animated) this.#animatedOverlays.add(encode);
		this.#dirty = true;
		return () => {
			this.#overlays.delete(encode);
			this.#animatedOverlays.delete(encode);
			this.#dirty = true;
		};
	}

	/**
	 * Draw one display overlay without reloading the full swapchain attachment.
	 * @param draw final draw in the tonemap pass; leave the pass open. Use addOverlay for separate passes.
	 * @returns cleanup scoped to this registration
	 */
	setDisplayOverlay(
		draw: (pass: GPURenderPassEncoder, frame: Pick<OverlayFrame, 'device' | 'format' | 'width' | 'height'>) => void,
	): () => void {
		const { post, targets, device } = this.#renderer;
		const overlay = (pass: GPURenderPassEncoder) => draw(pass, {
			device,
			format: targets.colorFormat,
			width: targets.outputWidth,
			height: targets.outputHeight,
		});
		post.displayOverlay = overlay;
		this.#dirty = true;
		return () => {
			if (post.displayOverlay === overlay) {
				post.displayOverlay = undefined;
				this.#dirty = true;
			}
		};
	}

	subscribeCamera(listener: () => void): () => void {
		this.#cameraListeners.add(listener);
		return () => this.#cameraListeners.delete(listener);
	}

	setCompanion(controls: readonly CompanionControl[], missions: readonly MissionInfo[]): void {
		const pkg = this.scene?.pkg,
			base = this.#baseStates;
		if (!pkg || !base) {
			return;
		}
		pkg.manifest.states = companionStates(base, { controls: [...controls], missions: [...missions] });
		this.#sceneState.setPackage(pkg.manifest.states);
		this.#updateVisibility();
		this.#emitState();
	}

	async framePoint(
		target: Vec3,
		signal: AbortSignal,
		options?: { baked?: PointView; animate: boolean },
	): Promise<PointView | null> {
		signal.throwIfAborted();
		const scene = this.scene;
		if (!scene || target.length !== 3 || !target.every(Number.isFinite)) {
			return null;
		}
		this.#unsettledPose = null;
		const initial: CameraPose = {
			position: [target[0], target[1] + 6, target[2] - 10],
			yaw: 0,
			pitch: -Math.atan2(6, 10),
		};
		if (options?.animate) {
			this.controls.flyTo(initial);
		} else {
			this.controls.cancelFlight();
			this.#setPose(initial);
		}
		this.#dirty = true;
		const states = scene.pkg.manifest.states;
		const areas = states.streamAreas;
		let visibleAreas: ReadonlySet<number> | null = null;
		if (areas && this.options.streamAreas) {
			let zones = zonesAt(areas, target);
			if (zones.size === 0) {
				zones = zonesAround(areas, target);
			}
			visibleAreas = areasShownIn(areas, zones);
		}
		const picks = new Map([
			...cameraValues(states.controls, target, visibleAreas, NO_TRIGGER_MEMORY).values,
			...this.scenePicksByIndex,
		]);
		const shown = groupsShown(states, conditionResults(states, resolveSceneValues(states, picks)));
		// SHA verification is asynchronous. Do not issue a screenful of
		// requests from the temporary camera while awaiting a baked view.
		const checking = options?.baked && !options.animate ? options.baked : null;
		this.#openingView = checking;
		let key: string;
		try {
			key = await pointViewKey(scene.pkg.manifest.generation, this.level, target, shown);
		} finally {
			if (this.#openingView === checking) {
				this.#openingView = null;
			}
		}
		signal.throwIfAborted();
		if (this.scene !== scene) {
			return null;
		}
		const baked = options?.baked?.key === key && isPointView(options.baked) ? options.baked : null;
		if (baked?.focus && !options?.animate && this.options.instances) {
			scene.stream.startView(baked.focus, scene.textures);
		}
		let pose = baked ?? readPointView(key);
		if (pose === null) {
			let pendingTerrain = false;
			pose = await pointPreview(
				scene.pkg,
				this.#pool,
				target,
				states,
				this.#level === null ? null : scene.pkg.manifest.levels.indexOf(this.#level),
				picks,
				(x, z) => {
					const height = heightAt(scene.ground, x, z);
					pendingTerrain ||= height === undefined;
					return height ?? null;
				},
				signal,
			);
			if (!pendingTerrain && !signal.aborted && this.scene === scene) {
				writePointView(key, pose);
			}
		}
		signal.throwIfAborted();
		if (this.scene !== scene) {
			return null;
		}
		this.#unsettledPose = null;
		if (options?.animate) {
			this.controls.flyTo(pose);
		} else {
			this.controls.cancelFlight();
			this.#setPose(pose);
		}
		this.#dirty = true;
		return { key, clear: false, ...pose };
	}

	focusAt(point: Vec3): boolean {
		const forward = this.camera.forward();
		const distance = point.reduce((sum, value, i) => sum + (value - this.camera.position[i]) * forward[i], 0);
		if (!Number.isFinite(distance) || distance < this.camera.near) {
			return false;
		}
		this.setOptions({ depthOfField: true, focusDistance: distance });
		return true;
	}

	/** @returns the terrain beneath the camera, when resident */
	get groundHeight(): number | null {
		return this.scene === null
			? null
			: (heightAt(this.scene.ground, this.camera.position[0], this.camera.position[2]) ?? null);
	}
	/** @param id level to prioritize @param options whether to fly there */
	showLevel(id: string, options: { fly?: boolean } = {}): void {
		const level = this.#levelInfo(id);
		const scene = this.scene;
		if (!level || !scene) {
			return;
		}
		this.#setLevel(level, scene.pkg.manifest);
		this.#blendEnvironment({ force: true, dt: 0 });
		if (options.fly !== false) {
			this.flyToLevel(id);
		}
		this.#updateVisibility();
	}
	/** @returns installed photo filters */
	get photoFilters(): readonly PhotoFilter[] {
		return this.#photoFilters;
	}
	/** @param filters validated library */
	setPhotoFilters(filters: readonly PhotoFilter[]): void {
		this.setOptions({ photoFilter: null });
		this.#photoFilters = filters;
		this.#emitState();
	}

	readonly camera = new Camera();
	readonly controls: NoclipControls;
	readonly options: ViewerOptions = structuredClone(DEFAULT_OPTIONS);

	get guarded(): boolean {
		return this.#gfx.guarded;
	}
	stats: ViewerStats;
	/** bumped when the package, the options or the current level change; a cheap snapshot for the UI */
	stateRevision = 0;
	/** bumped when {@link stats} change */
	statsRevision = 0;
	/** bumped when {@link environmentName} or {@link appliedVolumes} change as the camera moves */
	environmentRevision = 0;
	scene: LoadedScene | null = null;

	readonly #gfx: GfxDevice;
	readonly #renderer: Renderer;
	readonly #traversal: Traversal;
	readonly #pool: DecodePool;
	readonly #waterLevels = new WaterLevels();
	/** the package's scene controls and the visibility groups they show */
	readonly #sceneState: SceneState;
	/** unsubscribes the loaded scene's selector from {@link #sceneState} on unload */
	#unsubscribeSelector: (() => void) | null = null;
	/** the current level's environment, blended at the camera */
	readonly #environment = new EnvironmentState();
	readonly #times = new FrameTimes();
	readonly #events = new KeyedEventEmitter<Record<ViewerTopic, []>>();
	#dirtyOptions: number = OptionDirty.None;
	#raf = 0;
	#frame = 0;
	#sceneSubmissions = 0;
	#lastTime = 0;
	#lastStats = 0;
	#statsKey = '';
	/** what the panels last saw of the blended environment, so a re-blend notifies only when that changes */
	#lastEnvironmentName: string | null = null;
	#lastAppliedVolumes: readonly AppliedVolume[] = [];
	#lastDraws = 0;
	#loadGeneration = 0;
	#dirty = true;
	/** compiled pipelines when the last frame began */
	#seenPipelines = 0;
	/** frames still to render so the temporal antialiasing settles after the view stopped changing */
	#settleFrames = 0;
	readonly #motionLighting = new MotionLighting();
	/** Independent of travel so animation pressure can never shrink a still image. */
	readonly #animationLighting = new MotionLighting();
	/** the current level's cells, whose content streams right after what's near the camera */
	#focusCells: Set<string> | null = null;
	/**
	 * the current level: the one last flown to, then the one owning the cell the camera moves into. its base
	 * environment is what the volumes blend over, and the UI lists its controls first. `null` when the package
	 * has no level with content
	 */
	#level: LevelInfo | null = null;
	/**
	 * the cell under the camera when {@link #level} was last decided, so only moving into another cell changes
	 * it; `null` until a flight lands, since a level's vantage point can sit over a neighbour's cells
	 */
	#levelCell: string | null = null;
	/** the loaded package's levels by owned cell */
	#levelsByCell: ReadonlyMap<string, LevelInfo> = new Map();
	/**
	 * the first view after loading, when it was posed before the coarse terrain was resident (at the spawn
	 * height); it's re-posed over the ground once that lands, unless the camera moved first
	 */
	#unsettledPose: CameraPose | null = null;
	#openingView: PointView | null = null;
	#prefillAt: number | null = null;
	/**
	 * the animation time everything that moves by the clock reads, s. it advances only on rendered frames while
	 * `animate` is on, so animation pauses when the view idles and resumes where it stopped
	 */
	#time = 0;
	readonly #frameQueue: FrameQueue;
	#nextRefresh = 0;
	/** the wind clock (`Frame.wind.x`), which advances with {@link #time} at the wind's rate */
	#windClock = 0;
	/**
	 * redraws when the page is shown again: Firefox re-shows a hidden tab's last frame with red and blue
	 * swapped, and an idle view would otherwise never present a new one
	 */
	readonly #onVisibilityChange = (): void => {
		if (document.visibilityState === 'visible') {
			this.#lastTime = this.#nextRefresh = 0;
			this.#dirty = true;
		} else {
			this.#frameQueue.cancel();
		}
	};
	/** the frame loop's callback, made once */
	readonly #onFrame = (refresh: number): void => {
		this.#raf = requestAnimationFrame(this.#onFrame);
		// A GPU completion can wake a blocked tick before the browser delivers
		// an older animation callback. Rendering both submits frames in pairs.
		if (document.hidden || refresh <= this.#lastTime) return;
		if (this.#gfx.guarded) {
			if (refresh < this.#nextRefresh - 0.25) return;
			const interval = 1000 / 30;
			this.#nextRefresh = (refresh - this.#nextRefresh >= interval ? refresh : this.#nextRefresh) + interval;
		}
		this.#frameQueue.request(this.#tick, refresh);
	};
	/** rewrites a row a water volume floats, made once */
	readonly #writeFloater = (resident: ResidentInstances, row: number): void => {
		this.#renderer.instances.writeRows(
			resident.alloc.start + row,
			new Uint32Array(resident.rowsF32.buffer, row * ROW_BYTES, ROW_WORDS),
			1,
		);
	};

	private constructor(gfx: GfxDevice, canvas: HTMLCanvasElement, onLost: (reason: string) => void) {
		this.#frameQueue = new FrameQueue(
			gfx.guarded ? () => onLost('GPU work timed out. Rendering has stopped.') : undefined, gfx.guarded, onLost,
		);
		limitOptions(this.options, gfx.guarded);
		this.#gfx = gfx;
		const renderer = new Renderer(gfx, canvas, this.#environment.look, this.camera.near, onLost);
		this.#renderer = renderer;
		this.#traversal = new Traversal(renderer);
		this.#pool = new DecodePool(Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) >> 1)));
		this.#sceneState = new SceneState(this.options);
		this.#sceneState.subscribe('values', (values) => this.#waterLevels.follow(values));
		for (const consumer of [
			renderer.water,
			renderer.lights,
			renderer.irradiance,
			renderer.reflectionProbes,
		]) {
			this.#sceneState.subscribe('groups', (shown) => consumer.setGroupsShown(shown));
		}
		this.#sceneState.setPackage(null);
		this.controls = new NoclipControls(this.camera, canvas);
		this.stats = emptyStats(gfx);
	}

	/**
	 * @param canvas the canvas to render into
	 * @param onLost called if the GPU device is lost
	 * @param signal abandons the creation; once aborted, the canvas is left untouched
	 * @param profileGpu request per-pass timestamps only if a consumer will show them
	 * @returns a running viewer
	 * @throws {GfxUnsupportedError} without a usable graphics backend
	 * @throws the signal's reason when aborted
	 */
	static async create(
		canvas: HTMLCanvasElement,
		onLost: (reason: string) => void,
		signal: AbortSignal,
		profileGpu = true,
		defaultAdapter: boolean | GPUPowerPreference = false,
		beforeDevice?: (guarded: boolean) => boolean | void,
		graphics?: ReportGraphics,
		fallback?: OpenFallback,
		recovery?: GraphicsRecovery,
	): Promise<Viewer> {
		let status: GraphicsInfo | undefined;
		let viewer: Viewer | undefined;
		let gfx: GfxDevice;
		const stopped: StopGraphics = (reason, failure) => {
			if (signal.aborted) return;
			if (status?.stage === 'renderer') {
				const progress = !viewer ? 'setup' : viewer.scene === null ? 'no-scene' : viewer.#sceneSubmissions;
				const scene = viewer?.scene;
				const targets = viewer && viewer.#renderer.targets;
				graphics?.({
					...status, progress, failure: graphicsFailure(reason) ?? failure,
					fenceWaitMs: viewer && viewer.#frameQueue.fenceWaitMs,
					layoutValidation: gfx?.layoutValidation,
					workload: viewer && targets && {
						scene: scene?.pkg.manifest.scene.id,
						level: viewer.level ?? undefined,
						output: [targets.outputWidth, targets.outputHeight],
						residentBytes: scene?.stream.stats.residentBytes ?? 0,
						textureBytes: scene?.textures.bytes ?? 0,
						poolBytes: viewer.stats.poolBytes,
						budgetMiB: viewer.options.budgetMiB,
					},
				});
			}
			onLost(reason);
		};
		const report: ReportGraphics = (info, recovered) => {
			status = info;
			graphics?.(info, recovered);
		};
		const open = fallback && (() => fallback(canvas, signal, stopped));
		const webglRetry = recovery?.webgl;
		if (webglRetry && open) {
			signal.throwIfAborted();
			discardPreparedAdapter();
			gfx = await openWebGLDevice(webglRetry.reason, {
				backend: 'webgl2', fallbackFrom: webglRetry.from, stage: 'adapter',
				preference: 'default', reduced: webglRetry.reduced,
			}, signal, report, open);
		} else {
			try {
				gfx = await createGfxDevice(stopped, profileGpu, defaultAdapter, signal, beforeDevice, report);
			} catch (cause) {
				if (!open) throw cause;
				gfx = await openFallbackDevice(cause, status, signal, report, open, recovery?.reduced);
			}
		}
		const decoderFailed = () => {
			if (status) graphics?.({ ...status, stage: 'decoder' });
		};
		// An abandoned viewer must not reconfigure a replacement's canvas context.
		if (signal.aborted) {
			gfx.device.destroy();
			throw signal.reason;
		}
		try {
			viewer = new Viewer(gfx, canvas, stopped);
		} catch (error) {
			if (error instanceof DecoderLost) decoderFailed();
			if (error instanceof GraphicsContextUnavailable && status) {
				report({ ...status, progress: 'setup', failure: 'no-context' });
			}
			// Constructor failure must not leave a live device and its allocations behind.
			gfx.device.destroy();
			throw error;
		}
		viewer.#pool.onUnavailable = (error) => {
			if (signal.aborted) return;
			decoderFailed();
			onLost(error.message);
		};
		viewer.#raf = requestAnimationFrame(viewer.#onFrame);
		document.addEventListener('visibilitychange', viewer.#onVisibilityChange);
		return viewer;
	}

	// #region package

	/**
	 * opens a package and starts streaming it, replacing any loaded one.
	 *
	 * @param source where the package lives
	 * @param initialLevel id of the level to look over first; when absent from the package, the first level
	 *   with content
	 * @param onProgress loading phases for the UI
	 */
	async load(
		source: PackageSource,
		initialLevel: string | null,
		onProgress: (phase: string) => void,
		loadOptions: { preserveCamera?: boolean } = {},
	): Promise<void> {
		this.unload();
		const generation = this.#loadGeneration;
		const pkg = await openViewerPackage(source, onProgress);
		if (generation !== this.#loadGeneration) {
			throw new DOMException('Scene superseded', 'AbortError');
		}
		const manifest = pkg.manifest;
		this.#baseStates = manifest.states;
		const renderer = this.#renderer;
		renderer.setIrradiance(pkg.irradiance, manifest.irradianceRegions);
		const scene = openScene(pkg, {
			particlesReady: () => {
				this.#dirty = true;
				renderer.frame.shadowLayers.invalidate();
			},
			loadCloth: (data, pages) => {
				renderer.cloth.load(data, pages);
				this.#dirty = true;
			},
			device: this.#gfx.device,
			bc: this.#gfx.features.textureCompressionBc,
			pool: this.#pool,
			terrain: renderer.terrain,
			instances: renderer.instances,
			meshes: renderer.meshes,
			irradiance: renderer.irradiance,
			waterLevels: this.#waterLevels,
			guarded: this.#gfx.guarded,
			budgetBytes: this.options.budgetMiB * 2 ** 20,
			maxTexels: this.options.maxTexels,
		});
		this.scene = scene;
		this.#sceneSubmissions = 0;
		this.#prefillAt = source.rangeWindow && !loadOptions.preserveCamera ? 0 : null;
		this.#unsubscribeSelector = this.#sceneState.subscribe('groups', (shown) =>
			scene.selector.setGroupsShown(shown),
		);
		this.#sceneState.setPackage(manifest.states);
		const showable = manifest.levels.filter((level) => level.instances > 0);
		const level = showable.find((candidate) => candidate.id === initialLevel) ?? showable[0] ?? null;
		this.#level = level;
		this.#levelCell = null;
		this.#levelsByCell = levelsByCell(manifest);
		renderer.post.resetExposure();
		renderer.water.setTable(pkg.water);
		this.#waterLevels.setVolumes(pkg.water.volumes);
		renderer.lights.setLights(pkg.lights.lights);
		const probeFmt = pkg.reflectionProbes.probes.some((p) => {
			const entry = pkg.textures.entry(p.texture);
			return entry?.status === 'ready' && entry.format === 'rgb9e5ufloat';
		})
			? 'rgb9e5ufloat'
			: 'bc6h-rgb-ufloat';
		if (renderer.reflectionProbes.setProbes(pkg.reflectionProbes.probes, probeFmt)) {
			renderer.bindings.rebuild();
		}
		this.#updateVisibility();
		this.#waterLevels.settle();
		this.#applyEnvironment();
		if (loadOptions.preserveCamera) {
			this.#unsettledPose = null;
		} else if (level === null) {
			this.#setPose(overviewPose(manifest));
		} else {
			this.#focusCells = levelCellIds(manifest, level);
			const { pose, settled } = this.#levelPose(scene, level);
			this.#setPose(pose);
			this.#unsettledPose = settled ? null : pose;
		}
		this.#dirty = true;
		renderer.frame.shadowLayers.invalidate();
		this.#emitState();
		onProgress('streaming');
	}

	/** drops the loaded package and its GPU content */
	unload(): void {
		this.#loadGeneration++;
		this.scene?.cloth.destroy();
		const renderer = this.#renderer;
		renderer.cloth.load(null);
		renderer.cloth.setWindNoise(null);
		this.scene?.stream.destroy();
		this.scene?.particles.destroy();
		this.scene?.textures.destroy();
		renderer.meshes.releaseMaterials();
		// the destroyed store's sky and weather textures
		renderer.composer.clearTextures();
		renderer.post.clearTextures();
		renderer.weather.clearTextures();
		renderer.bindings.setReflection(null, 1);
		renderer.bindings.set('shadowRamp', null);
		this.scene = null;
		this.#prefillAt = null;
		this.#unsubscribeSelector?.();
		this.#unsubscribeSelector = null;

		this.#baseStates = null;
		this.#sceneState.setPackage(null);
		this.options.environmentPin = null;
		this.#environment.fades.reset();
		renderer.setIrradiance(EMPTY_IRRADIANCE, []);
		renderer.water.setTable(null);
		this.#waterLevels.setVolumes([]);
		renderer.lights.setLights([]);
		renderer.reflectionProbes.setProbes([]);
		renderer.terrain.setSplat(null);
		this.#level = null;
		this.#levelCell = null;
		this.#levelsByCell = new Map();
		this.#unsettledPose = null;
		this.#focusCells = null;
		this.#applyEnvironment();
		this.#dirty = true;
		this.#emitState();
	}

	/** @returns the loaded package's levels (the same array until the package changes) */
	levels(): LevelEntry[] {
		return this.scene?.levels ?? [];
	}

	/** @returns the loaded package's manifest, or `null` without a package */
	get manifest(): PackageManifest | null {
		return this.scene?.pkg.manifest ?? null;
	}

	/** @returns the loaded package's water surfaces; none without a package */
	get waterSurfaces(): readonly WaterSurfaceEntry[] {
		return this.scene?.pkg.water.surfaces ?? [];
	}

	// #endregion

	// #region environment

	/** lights the scene with the current level's environment, or the defaults */
	#applyEnvironment(): void {
		this.#environment.setBase(this.#level?.environment ?? null);
		this.#blendEnvironment({ force: true, dt: 0 });
	}

	/**
	 * makes a level current: its base environment is what the next blend starts from, and its cells stream next
	 * after what's near the camera
	 */
	#setLevel(level: LevelInfo, manifest: PackageManifest): void {
		this.#level = level;
		this.#focusCells = levelCellIds(manifest, level);
		this.#environment.setBase(level.environment);
		this.#emitState();
	}

	/**
	 * follows the camera into a cell another level owns, once any flight has landed
	 *
	 * @returns whether the current level changed
	 */
	#followCameraLevel(): boolean {
		const manifest = this.scene?.pkg.manifest;
		if (manifest === undefined || this.controls.flying) {
			return false;
		}
		const cell = cellIdAt(manifest.tree, this.camera.position);
		const last = this.#levelCell;
		this.#levelCell = cell;
		if (last === null || cell === last) {
			return false;
		}
		const level = this.#levelsByCell.get(cell);
		if (level === undefined || level === this.#level) {
			return false;
		}
		this.#setLevel(level, manifest);
		return true;
	}

	/**
	 * re-blends the environment volumes at the camera when it moved, a fade is running or the options changed,
	 * and relights the scene if the result differs
	 *
	 * @param options.force blend even if nothing changed
	 * @param options.dt seconds since the last frame, which time-faded volumes advance by
	 */
	#blendEnvironment({ force, dt }: { force: boolean; dt: number }): void {
		const look = this.#environment.update(
			{
				scene: this.scene?.pkg,
				eye: this.camera.position,
				volumes: this.options.environmentVolumes,
				pinnedPhase: this.options.environmentPin,
				photoFilter: this.#photoFilters.find((f) => f.id === this.options.photoFilter) ?? null,
				loaded: this.#sceneState.conditionResults,
				dt,
			},
			{ force },
		);
		if (look === null) {
			return;
		}
		this.#renderer.setEnvironment(look, this.camera.near);
		this.#dirty = true;
		// the look changes on most frames while the camera moves through a volume's fade, and the panels that
		// don't show it (the scene conditions panel takes over 100 ms) mustn't re-render with it
		const name = look.environment.name;
		const applied = this.#environment.applied;
		if (name !== this.#lastEnvironmentName || !sameApplied(this.#lastAppliedVolumes, applied)) {
			this.#lastEnvironmentName = name;
			this.#lastAppliedVolumes = applied;
			this.environmentRevision++;
			this.#notify('environment');
		}
	}

	/** @returns the name of the environment profile lighting the camera, or `null` for the defaults */
	get environmentName(): string | null {
		return this.#environment.look.environment.name;
	}

	/**
	 * what the meshes drawn last frame are drawn without, for the gaps view's legend
	 *
	 * @returns each gap among the drawn materials' looks (`MaterialLook.gaps`), with how many materials have it
	 *   and the distance to the nearest instance of one, nearest first
	 */
	gapsInView(): { gap: string; materials: number; nearest: number }[] {
		const rows = new Map<string, { gap: string; materials: Set<number>; nearest: number }>();
		for (const bucket of this.scene?.meshes?.selection.buckets ?? []) {
			for (const gap of bucket.look.gaps) {
				const row = rows.getOrInsertComputed(gap, () => ({ gap, materials: new Set(), nearest: Infinity }));
				row.materials.add(bucket.material);
				row.nearest = Math.min(row.nearest, bucket.nearest);
			}
		}
		const list = rows
			.values()
			.map(({ gap, materials, nearest }) => ({
				gap,
				materials: materials.size,
				nearest,
			}))
			.toArray();
		list.sort((a, b) => a.nearest - b.nearest);
		return list;
	}

	/** @returns the environment volumes applied at the camera, in order */
	get appliedVolumes(): readonly AppliedVolume[] {
		return this.#environment.applied;
	}

	/** @returns the phases the volumes listed for the current level apply, for pinning one: index and name */
	environmentPhases(): { index: number; name: string }[] {
		const pkg = this.scene?.pkg;
		const level = this.currentLevelIndex;
		if (pkg === undefined || level === null) {
			return [];
		}
		const indices = new Set<number>();
		for (const { volume } of volumesForLevel(pkg, level)) {
			if (volume.phase !== null) {
				indices.add(volume.phase);
			}
		}
		const phases = indices
			.values()
			.map((index) => ({ index, name: pkg.environment.phases[index].name }))
			.toArray();
		phases.sort((a, b) => compareStrings(a.name, b.name));
		return phases;
	}

	// #endregion

	// #region camera and levels

	#levelInfo(id: string): LevelInfo | undefined {
		return this.scene?.pkg.manifest.levels.find((candidate) => candidate.id === id);
	}

	/** @returns {@link levelPose} under the current options and scene values */
	#levelPose(scene: LoadedScene, level: LevelInfo): { pose: CameraPose; settled: boolean } {
		return levelPose(scene.ground, level, {
			environmentVolumes: this.options.environmentVolumes,
			loaded: this.#sceneState.conditionResults,
		});
	}

	#setPose({ position, yaw, pitch }: CameraPose): void {
		this.camera.position = [...position];
		this.camera.yaw = yaw;
		this.camera.pitch = pitch;
		// a cut: the last frames show somewhere else
		this.#renderer.cut();
		for (const listener of this.#cameraListeners) {
			listener();
		}
	}

	/** re-poses the first view over the ground once the coarse terrain lands; drops it if the camera moved */
	#settleFirstPose(): boolean {
		const pending = this.#unsettledPose;
		const level = this.#level;
		const scene = this.scene;
		if (pending === null || level === null || scene === null) {
			return false;
		}
		const camera = this.camera;
		if (
			camera.yaw !== pending.yaw ||
			camera.pitch !== pending.pitch ||
			camera.position.some((value, axis) => value !== pending.position[axis])
		) {
			this.#unsettledPose = null;
			return false;
		}
		const { pose, settled } = this.#levelPose(scene, level);
		if (!settled) {
			return false;
		}
		this.#setPose(pose);
		this.#unsettledPose = null;
		return true;
	}

	/**
	 * flies to view a point from the south, above and behind it
	 *
	 * @param target Unity-space point to look at
	 * @param distance how far back to stand, in metres
	 */
	flyToPoint(target: Vec3, distance: number): void {
		const back = Math.max(distance, 10);
		const up = back * 0.6;
		this.controls.flyTo({
			position: [target[0], target[1] + up, target[2] - back],
			yaw: 0,
			pitch: -Math.atan2(up, back),
		});
		this.#dirty = true;
	}

	/**
	 * makes a level current and flies to a vantage point over it; every level shows either way
	 *
	 * @param id level id
	 */
	flyToLevel(id: string): void {
		const level = this.#levelInfo(id);
		const scene = this.scene;
		if (level === undefined || scene === null) {
			return;
		}
		this.#setLevel(level, scene.pkg.manifest);
		this.#blendEnvironment({ force: true, dt: 0 });
		this.controls.flyTo(this.#levelPose(scene, level).pose);
		// the vantage point can sit over a neighbour's cells, so the cell the flight lands in doesn't count
		this.#levelCell = null;
		this.#dirty = true;
	}

	/** @returns the current level's id, or `null` when the package has no level with content */
	get level(): string | null {
		return this.#level?.id ?? null;
	}

	/**
	 * @returns the current level's manifest entry (the one last flown to or moved into), or `null` when the
	 *   package has no level with content
	 */
	get currentLevel(): LevelInfo | null {
		return this.#level;
	}

	/** @returns {@link currentLevel} 's index into the manifest's levels, or `null` */
	get currentLevelIndex(): number | null {
		const index = this.#level === null ? -1 : (this.manifest?.levels.indexOf(this.#level) ?? -1);
		return index === -1 ? null : index;
	}

	// #endregion

	// #region scene states

	/** @returns every scene control's current value, by index into the manifest's controls */
	get sceneValuesByIndex(): readonly number[] {
		return this.#sceneState.values;
	}

	/** @returns the values the user picked, by control index; other controls follow their default or formula */
	get scenePicksByIndex(): ReadonlyMap<number, number> {
		return this.#sceneState.picks;
	}

	/** Stable control IDs form the host contract; package indexes stay internal. */
	get sceneValues(): Readonly<Record<string, number>> {
		return Object.fromEntries(
			(this.manifest?.states.controls ?? []).map((c, i) => [c.id, this.#sceneState.values[i] ?? c.default]),
		);
	}

	get scenePicks(): Readonly<Record<string, number>> {
		const controls = this.manifest?.states.controls ?? [];
		return Object.fromEntries(
			[...this.#sceneState.picks].flatMap(([i, value]) => (controls[i] ? [[controls[i].id, value]] : [])),
		);
	}

	/** @returns per conditional set of the loaded package, whether the selected scene values satisfy it */
	get conditionResults(): readonly boolean[] {
		return this.#sceneState.conditionResults;
	}

	/**
	 * @returns the stream areas shown at the camera, or `null` when every area shows (the option is off or the
	 *   package has no stream areas)
	 */
	get visibleStreamAreas(): ReadonlySet<number> | null {
		return this.#sceneState.visibleStreamAreas;
	}

	/** @returns every gameplay water volume of the package, with its fill now and the fill it's moving to */
	get waterVolumes(): WaterVolumeState[] {
		return this.#waterLevels.states;
	}

	/**
	 * @param control a stable control ID from the host, or a package index from the built-in panels
	 * @param value one of its values, or `null` to drop the pick so it follows its default or formula again
	 */
	setSceneValue(control: string | number, value: number | null): void {
		if (typeof control === 'number') {
			this.setSceneValues(new Map([[control, value]]));
		} else {
			this.setSceneValues({ [control]: value });
		}
	}

	/**
	 * sets several controls at once, re-evaluating visibility once
	 *
	 * @param values a host record keyed by stable control ID, or a panel Map keyed by package index; `null`
	 *   drops a pick, and unknown controls and unsupported values are ignored
	 */
	setSceneValues(values: ReadonlyMap<number, number | null> | Readonly<Record<string, number | null>>): void {
		const controls = this.manifest?.states.controls ?? [];
		const indexed =
			values instanceof Map
				? values
				: new Map(
						Object.entries(values).flatMap(([id, value]) => {
							const index = controls.findIndex((control) => control.id === id);
							return index < 0 ? [] : [[index, value] as const];
						}),
					);
		if (!this.#sceneState.pick(indexed)) {
			return;
		}
		this.#updateVisibility();
		this.#emitState();
	}

	/** restores scene control and environment preview defaults for the current package */
	resetSceneValues(): void {
		this.#sceneState.resetPicks();
		this.options.environmentPin = null;
		this.#environment.fades.reset();
		this.#updateVisibility();
		this.#waterLevels.settle();
		this.#emitState();
	}

	/** re-evaluates the scene state for the camera, and redraws */
	#updateVisibility(): void {
		this.#sceneState.evaluate(this.camera.position);
		this.scene?.stream.visibility.invalidate(performance.now());
		this.#renderer.frame.shadowLayers.invalidate();
		this.#dirty = true;
	}

	// #endregion

	// #region options and stats

	/** @param patch options to change */
	setOptions(patch: Partial<ViewerOptions>): void {
		if (patch.photoFilter !== undefined || patch.photoLutStrength !== undefined) {
			const id = patch.photoFilter === undefined ? this.options.photoFilter : patch.photoFilter;
			const filter = this.#photoFilters.find((entry) => entry.id === id) ?? null;
			const strength = patch.photoLutStrength ?? this.options.photoLutStrength;
			if (id !== null && filter === null) {
				throw new Error(`unknown photo filter ${id}`);
			}
			if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
				throw new RangeError('photo LUT contribution must be between 0 and 1');
			}
			this.#renderer.post.setPhotoLut(filter, strength);
			if (patch.photoFilter !== undefined && id !== this.options.photoFilter) {
				this.#renderer.post.setPhotoEffects(filter, this.camera, this.#time);
				this.#renderer.post.resetAntialiasing();
			}
		}
		Object.assign(this.options, patch);
		limitOptions(this.options, this.#gfx.guarded);
		this.options.aperture = Number.isFinite(this.options.aperture)
			? Math.min(32, Math.max(1.4, this.options.aperture))
			: DEFAULT_OPTIONS.aperture;
		this.options.focusDistance = Number.isFinite(this.options.focusDistance)
			? Math.min(10000, Math.max(0.1, this.options.focusDistance))
			: DEFAULT_OPTIONS.focusDistance;
		if (
			patch.depthOfField !== undefined ||
			patch.aperture !== undefined ||
			patch.focusDistance !== undefined
		) {
			this.#renderer.post.resetFocus();
			this.#renderer.post.resetAntialiasing();
		}
		// Dragging compensation changes post-processing only. Keep the last depth
		// feedback and shadow cache valid, including while a new selection is loading.
		let dirty = this.#dirtyOptions;
		if (patch.exposure === undefined || Object.keys(patch).length !== 1) dirty |= OptionDirty.Shadows;
		if (patch.renderScale !== undefined) {
			dirty |= OptionDirty.Targets;
		}
		if (patch.antialiasing !== undefined || patch.fastAntialiasing !== undefined || patch.debugView !== undefined) {
			dirty |= OptionDirty.Antialiasing;
		}
		if (patch.streamAreas !== undefined) {
			dirty |= OptionDirty.Visibility;
		}
		if (patch.budgetMiB !== undefined) {
			dirty |= OptionDirty.Budget;
		}
		if (patch.maxTexels !== undefined) {
			dirty |= OptionDirty.Texels;
		}
		this.#dirtyOptions = dirty;
		this.#dirty = true;
		this.#emitState();
	}

	/** flushes coalesced {@link setOptions} side effects once before the frame updates */
	#flushOptionChanges(): void {
		const dirty = this.#dirtyOptions;
		if (dirty === OptionDirty.None) {
			return;
		}
		this.#dirtyOptions = OptionDirty.None;
		this.scene?.stream.visibility.invalidate(performance.now());
		const { post, targets, frame } = this.#renderer;
		if ((dirty & OptionDirty.Targets) !== 0) {
			targets.renderScale = Math.min(1, Math.max(0.25, this.options.renderScale));
		}
		if ((dirty & OptionDirty.Antialiasing) !== 0) {
			post.setAntialiasing(this.options.antialiasing);
			post.resetAntialiasing();
		}
		if ((dirty & OptionDirty.Visibility) !== 0) {
			this.#updateVisibility();
		}
		if ((dirty & OptionDirty.Budget) !== 0 && this.scene !== null) {
			this.scene.stream.options.budgetBytes = this.options.budgetMiB * 2 ** 20;
		}
		if ((dirty & OptionDirty.Texels) !== 0 && this.scene !== null) {
			this.scene.textures.maxTexels = this.options.maxTexels;
		}
		if ((dirty & OptionDirty.Shadows) !== 0) {
			frame.shadowLayers.invalidate();
		}
	}

	/**
	 * @param topic which revision stream to watch
	 * @param listener called when that topic's revision changes (stats at most about four times a second)
	 * @returns unsubscribe
	 */
	subscribe(topic: ViewerTopic, listener: () => void): () => void {
		return this.#events.subscribe(topic, listener);
	}

	#emitState(): void {
		this.stateRevision++;
		this.#notify('state');
	}

	#notify(topic: ViewerTopic): void {
		this.#events.emit(topic);
	}

	/** refreshes {@link stats}, notifying subscribers only if something changed */
	#publishStats(): void {
		const renderer = this.#renderer;
		const stats = collectStats(this.stats, {
			times: this.#times,
			profiler: renderer.profiler,
			post: renderer.post,
			terrain: renderer.terrain,
			instances: renderer.instances,
			meshes: renderer.meshes,
			terrainShown: this.options.terrain,
			draws: this.#lastDraws,
			visited: this.#traversal.visited,
			textureReduction: this.#traversal.textureReduction.levels,
			scene: this.scene,
			pools: renderer.pools,
			camera: this.camera,
			speed: this.controls.effectiveSpeed,
		});
		const key = JSON.stringify(stats);
		if (key === this.#statsKey) {
			return;
		}
		this.#statsKey = key;
		this.stats = stats;
		this.statsRevision++;
		this.#notify('stats');
	}

	// #endregion

	// #region frame loop

	readonly #tick = (): void => {
		if (this.#openingView) {
			return;
		}
		// Use the actual start of each tick, including the wait for a GPU slot. Reusing
		// refresh timestamps would alternate 16 and 33 ms steps while rendering at 40 Hz.
		const time = performance.now();
		const elapsed = this.#lastTime === 0 ? 1 / 60 : (time - this.#lastTime) / 1000;
		// Keep the simulation stable after a stall without hiding the stall in the statistics.
		const dt = Math.min(0.1, elapsed);
		this.#lastTime = time;
		this.#times.begin();
		this.#flushOptionChanges();
		const renderer = this.#renderer;
		const traversal = this.#traversal;

		this.controls.groundHeight = this.groundHeight;
		const moved = this.controls.update(dt) || this.#settleFirstPose();
		if (moved) {
			for (const listener of this.#cameraListeners) {
				listener();
			}
		}
		const watered = this.#waterLevels.update(dt, this.options.waterLevelRate);
		this.#waterLevels.applyFloaters(this.#writeFloater);
		if (watered || this.#sceneState.follow(this.camera.position)) {
			renderer.frame.shadowLayers.invalidate();
			this.#dirty = true;
		}
		const nativeAA = this.options.antialiasing && this.options.renderScale === 1;
		const visibility = this.scene?.stream.visibility;
		const { outputWidth, outputHeight } = renderer.targets;
		const largeOutput = nativeAA && !this.#gfx.guarded && outputWidth * outputHeight > 6_000_000;
		const adaptive = visibility !== undefined && (visibility.outdoor || visibility.wuling || largeOutput) &&
			this.options.antialiasing &&
			!this.options.depthOfField && this.options.debugView === 'lit';
		// Count the release hold while velocity eases out. The remaining motion
		// still updates the camera, visibility and temporal history every frame.
		const lightStep = this.#motionLighting.update(
			moved && !this.controls.coasting && (nativeAA || adaptive),
			time,
			adaptive && !this.#gfx.guarded && (largeOutput || (visibility.wuling && visibility.outdoor)) && !visibility.pending,
			largeOutput && adaptive,
		);
		const changedLevel = this.#followCameraLevel();
		// Keep the user's scale as a ceiling. TAA reconstructs the native output and
		// still views automatically return to the chosen raster and detail distance.
		const pixels = adaptive ? this.#motionLighting.motionPixels(time, this.#level) : undefined;
		const pressure = pixels !== undefined && this.#motionLighting.underPressure;
		const canopy = pressure && visibility?.wuling === true && this.level === 'map02_lv003';
		const minScale = pressure && visibility?.wuling ? (pixels < 2_000_000 ? 0.53 : 0.60) : 0.75;
		// Relative scale floors calibrated at laptop resolution otherwise
		// defeat the scene pixel budget at UHD. Never exceed 2x temporal
		// reconstruction here. Level, texture and shadow selection use output pixels.
		let resized: boolean;
		if (pressure && largeOutput) {
			const budget = visibility?.wuling ? 2_120_000 : visibility?.outdoor ? 2_700_000 : pixels;
			resized = renderer.targets.update(Math.min(pixels, budget), 0.5);
		} else if (pressure && this.level === 'map01_lv001') {
			resized = renderer.targets.update(2_700_000, 0.675);
		} else if (pressure && this.level === 'map01_lv006') {
			resized = renderer.targets.update(3_100_000, 0.7);
		} else {
			resized = renderer.targets.update(pixels, minScale);
		}
		const flight = pixels !== undefined &&
			renderer.targets.height < Math.round(renderer.targets.outputHeight * renderer.targets.renderScale);
		this.#blendEnvironment({ force: changedLevel, dt });
		this.#times.span('controls');
		const scene = this.scene;
		const options = this.options;
		// pipeline variants compile on first use (stencil effects), and draw once ready
		const compiled = renderer.pipelines.size !== this.#seenPipelines;
		this.#seenPipelines = renderer.pipelines.size;
		if (resized || compiled) {
			// A new pipeline needs another material review, but its appearance
			// does not remove existing occluders or change the projection.
			scene?.stream.visibility.invalidate(resized ? performance.now() : undefined);
		}
		const look = this.#environment.look;
		const weatherAnimated =
			options.weather &&
			((look.rain !== null &&
				((look.rain.enable && look.rain.intensity > 0) ||
					(look.rain.enableWetness &&
						look.rain.wetness > 0 &&
						((look.rain.rippleNormalStrength ?? 0) > 0 ||
							(look.rain.rippleWaveNormalStrength ?? 0) > 0 ||
							(look.rain.verticalFlowNormalStrength ?? 0) > 0)))) ||
				(look.snow !== null && look.snow.enable && look.snow.intensity > 0));
		const changed =
			this.#dirty ||
			renderer.water.visibilityChanged ||
			moved ||
			watered ||
			resized ||
			options.continuous ||
			compiled ||
			(options.animate && (traversal.fadingShown || weatherAnimated)) ||
			(scene !== null && scene.stream.version !== traversal.seenVersion) ||
			// a local light's shadow tile waits for its casters to be selected and drawn
			renderer.lights.shadows.pending;
		this.#dirty = false;
		// the temporal antialiasing converges over a few more jittered frames of the same view
		let settling = false;
		if (changed) {
			this.#settleFrames = options.antialiasing || options.depthOfField ? SETTLE_FRAMES : 0;
		} else if (this.#settleFrames > 0) {
			this.#settleFrames--;
			settling = true;
		}
		// keep rendering while the exposure adapts. it meters only while the view changes or settles: water and
		// particles change what it meters every frame, so a meter that kept running would never let it settle
		const settings = frameSettings(options, scene !== null, postSettings(options, scene !== null));
		// Spinning casters keep outdoor and lit interior views running.
		// On sustained overruns, adapt the lighting grid alone. Keep the
		// raster, material detail and shadow maps at their original size.
		const animatedLight = this.#animationLighting.update(
			nativeAA && !moved && !flight && !options.depthOfField && options.animate &&
				settings.shadows && renderer.meshes.animatedShadowLayers !== 0 &&
				(visibility?.outdoor === true || settings.localLights) && scene?.stream.idle === true,
			time,
		);
		settings.post.lightStep = nativeAA ? (flight && moved ? 2 : lightStep || animatedLight) : 0;
		if (flight) {
			// Spend the motion budget on material detail instead of long reflection rays.
			settings.post.fastReflections = true;
			// In the busiest outdoor cells use the existing reflection probes during
			// sustained motion. Leave ambient occlusion, water and TAA intact.
			if (pressure && visibility?.wuling && pixels <= 2_500_000) settings.post.reflections = false;
			// Only narrow the current sample grid under sustained load. The
			// resolve shader still requires at least 1.5x upscaling in both axes.
			// Preserve the selected history filter, including the guarded preset.
			settings.post.compactReconstruction = pressure && (largeOutput || visibility?.wuling === true);
			// The densest sectors can now approach a 2x reconstruction.
			// Ramp contrast recovery with the actual ratio, never the region.
			const ratio = renderer.targets.outputHeight / renderer.targets.height;
			settings.post.sharpen = largeOutput && pressure
				? 0.45 + Math.min(0.1, Math.max(0, (ratio - 1.8) * 0.6)) : 0.45;
		}
		// Forget provisional exposure while the first surfaces come in.
		const opening = visibility?.pending && !visibility.cruising;
		const adapting = renderer.post.adaptExposure(settings.post, opening ? Math.min(dt * 4, 0.12) : dt, {
			metering: changed || settling,
		});
		// During a cold open the mesh bounds are useful occluders, but never
		// present a provisional depth pass. Keep both movement and textureless
		// scenes responsive, and never re-enter prefill during a flight.
		const preview = !!scene?.pkg.source.rangeWindow && settings.lit && !settings.wireframe;
		let reveal = false;
		if (this.#prefillAt !== null) {
			if (this.#prefillAt === 0) this.#prefillAt = time;
			const age = time - this.#prefillAt;
			if (!preview || moved || flight || age >= 460 ||
				(age >= 90 && (renderer.meshes.texturedDraws >= 24 || scene?.stream.idle))) {
				this.#prefillAt = null;
				reveal = true;
				// Drop the last provisional depth sample before culling the first visible frame.
				scene?.stream.visibility.invalidate(time);
				renderer.meshes.reset();
				this.#dirty = true;
			} else {
				settings.prefill = true;
				this.#dirty = true;
			}
		}
		const render =
			changed || reveal || !!settings.prefill ||
			settling ||
			(scene !== null && options.mipFeedback && renderer.meshes.needsMipFrame) ||
			adapting ||
			(options.animate &&
				(traversal.movingShown ||
					this.#animatedOverlays.size > 0 ||
					renderer.cloth.active ||
					renderer.post.photoEffectsActive ||
					(settings.shadows && renderer.meshes.animatedShadowLayers !== 0)));
		if (render && options.animate) {
			this.#time += dt;
			this.#windClock += windClockRate(look.environment.wind) * dt;
		}
		// In a settled view the GPU can test fresh rotor and path transforms
		// against the same swept selection. Listed or pose-dependent rows fall back.
		const moving = options.animate && (traversal.particlesShown || traversal.movingShown);
		const refreshed = scene !== null && render && moving && !changed && !reveal &&
			!settings.prefill && scene.stream.idle && !traversal.textureReduction.raising &&
			(!traversal.movingShown || (!flight && !canopy && !renderer.meshes.needsMipFrame)) &&
			traversal.refreshAnimation(scene, this.camera, this.#time);
		const traverse =
			scene !== null &&
			!refreshed &&
			((render && (changed || moving || reveal)) || !scene.stream.idle || traversal.textureReduction.raising);
		if (settings.shadows && (traverse || render)) {
			// once a frame, for both the mesh selection, which groups instances by the layers they reach, and the
			// shadow passes
			const { width, height } = renderer.targets;
			const reduced = visibility?.wuling === true && pressure;
			if (renderer.shadows.setTravelSize(reduced)) {
				renderer.bindings.rebuild();
				renderer.frame.shadowLayers.invalidate(true);
			}
			// Stagger the middle cascades in Valley too, keeping its full-size depth map.
			// A late frame is a particularly bad time to force all cascades.
			// fit() still checks each footprint, the sun and the camera motion.
			const travel = pressure && (reduced || visibility?.outdoor) && render && traverse && moved &&
				elapsed < (largeOutput ? 0.1 : 0.065);
			renderer.shadows.fit(this.camera, width / height, look.environment.sunDirection, travel ? this.#frame : undefined, canopy);
		}
		if (scene !== null && traverse) {
			this.#frame++;
			traversal.run(scene, {
				camera: this.camera,
				canopy,
				motionLods: pressure && flight && visibility?.wuling === true && visibility.outdoor,
				options,
				settings,
				look,
				focusCells: this.#focusCells,
				index: this.#frame,
				time: this.#time,
				dt: options.animate ? dt : 0,
				waterOffsets: this.#waterLevels.offsets,
				prepare: render,
				showBounds: !preview || !!settings.prefill,
				times: this.#times,
			});
		}
		if (render) {
			// A blank first histogram can overexpose the next few seconds of
			// scenery. Wait for a textured draw or the bounded foreground pass.
			if (visibility?.outdoor && visibility.pending && look.environment.autoExposure.mode === 'auto' &&
				renderer.meshes.texturedDraws === 0) {
				settings.post.autoExposure = false;
			}
			this.#lastDraws = renderer.render({
				camera: this.camera,
				settings,
				look,
				// Fog and reflection samples advance on rendered frames even
				// when a stationary view can reuse its visibility traversal.
				index: this.#sceneSubmissions + 1,
				time: this.#time,
				dt: options.animate ? dt : 0,
				windClock: this.#windClock,
				terrain: scene?.pkg.manifest.terrain,
				weather: scene?.pkg.environment.weather ?? null,
				revealRadii: revealRadii(scene?.pkg.manifest.fireSeed ?? null, this.#sceneState.values),
				content: { version: scene?.stream.version ?? 0, idle: scene?.stream.idle ?? true },
				options,
				times: this.#times,
				overlays: this.#overlays,
			});
			if (reveal && preview && !moved && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
				this.controls.element.animate([{ opacity: 0.1 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
			}
			this.#frameQueue.submitted(this.#gfx.device.queue);
			if (scene) this.#sceneSubmissions++;
			this.#times.rendered(elapsed);
		} else if (traverse && scene.stream.version !== traversal.seenVersion) {
			// Streaming can upload or replace resident buffers without presenting.
			// Bound that work too, without adding fences to network-only ticks.
			this.#frameQueue.submitted(this.#gfx.device.queue);
		}
		this.#motionLighting.observeNative(time, render && adaptive && largeOutput &&
			!moved && !flight && !compiled && !resized && scene?.stream.idle === true);
		if (render || traverse) {
			this.#times.worked();
		}

		if (time - this.#lastStats > STATS_INTERVAL) {
			this.#lastStats = time;
			this.#publishStats();
		}
	};

	/** stops the loop and frees everything */
	destroy(): void {
		cancelAnimationFrame(this.#raf);
		this.#frameQueue.cancel();
		document.removeEventListener('visibilitychange', this.#onVisibilityChange);
		this.unload();
		this.controls.destroy();
		this.#overlays.clear();
		this.#renderer.post.displayOverlay = undefined;
		this.#animatedOverlays.clear();
		this.#cameraListeners.clear();
		this.#pool.destroy();
		this.#renderer.destroy();
	}

	// #endregion
}
