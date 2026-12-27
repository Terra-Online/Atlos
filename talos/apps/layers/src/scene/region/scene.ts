import { VisibilityFade, fadeProgress } from '../shared/visibilityFade.ts';
import {
    Box3, BufferGeometry, Color, DirectionalLight, HemisphereLight,
    Matrix4, Mesh, MeshStandardMaterial, OrthographicCamera, Plane,
    Raycaster, Scene, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { ZoomEvents } from './zoomEvents.ts';
import { getActiveThemeSwitch } from '@/platform/theme';
import type { ZoomMap } from '@/services/map/types';
import type { Raster } from '@/services/heatmap/client';
import { useUiPrefsStore } from '@/store/uiPrefs';
import type { LayerCamera, LayerSnapshot, LayerView } from '@/store/viewState';
import type { Sprite } from '@/services/map/core/canvas/canvasMarkerPaint';
import { CanvasSpriteBatch } from '@/services/map/core/canvas/canvasSpriteBatch';
import { loadLandmark, type Destination, type FacilityKind, type Landmark, type Position, type Region } from '../../model/region';
import { createLandmark } from '../elements/landmarkScene';
import { createFacilityLayer } from '../elements/facilityScene';
import { defaultCameraDirection, createFloorGeometry, createFloorMaterial, createFloorSliceMaterials, createFadingFloorMaterial,
    createLayerFrame, getFloorFitPoints, heightScale, refineFloorFitBounds, regionBounds } from './floorMesh';
import type { ElevationSlice } from '../../model/elevationCursor';
import { createFloorHeatmap } from './floorHeatmap.ts';
import { createMechanismLayer } from '../elements/mechanismScene';
import { anchorClearance, createFloorQueries, createTerrainOcclusion, createTrackerQueryBudget, supportRay } from './terrainOcclusion';
import { createPortalProjection, projectPortalArrow } from '../../components/portal/portalArrow';
import { createOrbitControls, createOrbitInterpolation, createOrbitPivot } from './orbitControls';
import { createBehaviorLayer } from '../elements/behaviorLayer';
import type { SpatialScene } from '../elements/behaviorScene';
import { createTrackerCamera, trackerZoom, type ManualChannels, type TrackerSample, type TrackerView } from '../tracker/trackerCamera';
import { createTrackerCursor, trackerIconScale } from '../tracker/trackerCursor';
import { createTrackerTerrain } from '../tracker/trackerTerrain';
import { createThemeBlend } from '../shared/themeBlend';
import { fitRegionCamera, prepareRegionFraming, type FramingLayout } from './regionFraming.ts';
import styles from '../../styles/tokens.module.scss';

interface View {
    eye: Vector3;
    target: Vector3;
    zoom: number;
}

export interface RegionView {
    eye?: Position;
    target: Position;
    height: number;
    automatic?: boolean;
}

interface Navigation {
    duration: number;
    zoomArc: number;
    fit: () => View;
    finish: (view: View) => void;
    blur?: { previousFrame?: number; fastFrames: number };
}

interface Motion {
    from: View;
    to: View;
    start: number;
    straight?: boolean;
    remember?: boolean;
    navigation?: Navigation;
}

type PickMarker = (x: number, y: number) => HTMLElement | undefined;
type DrawMarker = (key: HTMLElement, sprite: Sprite, x: number, y: number, alpha: number, depth: number) => void;
type AnnotationFrame = Readonly<{ width: number; height: number; opacity: number; projection: number; markers: number }>;

const flightTiming = { fadeDelay: 40, fadeDuration: 240, blurStart: 45, blurEnd: 290 };
const blurFrameBudget = 7.5;
const mutedOpacity = 0.13;
const placeRadius = 60;
const clickSlop = 6;

export function createRegionGraphics(host?: HTMLDivElement) {
    const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    // The development build retains full shader diagnostics. On the release path
    // reading every info log can drain the GPU queue once per program.
    if (import.meta.env.PROD) renderer.debug.checkShaderErrors = false;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = false;
    const canvas = renderer.domElement;
    canvas.setAttribute('aria-label', 'Regional 3D map');
    canvas.dataset.mapCanvas = '';
    host?.appendChild(canvas);
    return {
        renderer,
        scenery: undefined as ReturnType<typeof buildScenery> | undefined,
        sprites: undefined as CanvasSpriteBatch | undefined,
        dispose() {
            this.scenery?.dispose();
            this.scenery = undefined;
            this.sprites?.dispose();
            this.sprites = undefined;
            renderer.dispose();
            if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
            canvas.remove();
        },
    };
}

// Only region assets live across a handoff. Controls, store subscriptions and
// dynamic overlays always belong to one mounted view.
function buildScenery(region: Region, dark: boolean, prepared?: Map<number, BufferGeometry>) {
    const scene = new Scene();
    const sky = new HemisphereLight(styles.skyDay, styles.groundDay, 0.94);
    const key = new DirectionalLight(styles.keyDay, 2.36);
    key.position.set(-550, 670, 460);
    const fill = new DirectionalLight(styles.regionFill, 0.43);
    fill.position.set(450, 260, -540);
    scene.add(sky, key, fill);

    const bounds = regionBounds(region);
    const layerFrame = createLayerFrame(bounds, region.level);
    const { gap, origin, world } = layerFrame;
    const elevationOrigin = gap ? undefined : origin.y;
    const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
    const mechanisms = region.mechanisms?.length ? createMechanismLayer(region, world, tierById) : undefined;
    if (mechanisms) scene.add(mechanisms.group);
    const worldBounds = new Box3();
    const floors = new Map<number, Mesh<BufferGeometry, MeshStandardMaterial>>();
    const solidFloor = createFadingFloorMaterial(elevationOrigin);
    const mutedFloor = createFloorMaterial(elevationOrigin, true);
    mutedFloor.opacity = mutedOpacity;
    for (const batch of region.batches) {
        const geometry = prepared?.get(batch.id) ?? createFloorGeometry(batch, layerFrame, region.elevation);
        worldBounds.union(geometry.boundingBox!);
        const mesh = new Mesh(geometry, solidFloor.material);
        // Keep the batch order where coplanar opaque shards overlap.
        mesh.renderOrder = -1 / (floors.size + 1);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.floor = batch.id;
        mesh.userData.trackerSupportIndexCount = batch.indices.length;
        floors.set(batch.id, mesh);
        scene.add(mesh);
    }

    const facilities = createFacilityLayer(region.connections, world, tierById, heightScale,
        dark ? styles.bridgeNight : styles.bridgeDay, dark ? 1 : 0);
    scene.add(facilities.group);
    const size = worldBounds.getSize(new Vector3());
    const span = Math.max(size.x, size.z, size.y);
    if (span > 1000) key.position.setLength(span * 1.85);
    const shadowExtent = span * 0.8;
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    Object.assign(key.shadow.camera, { left: -shadowExtent, right: shadowExtent, top: shadowExtent,
        bottom: -shadowExtent, near: 25, far: span * 4 });
    key.shadow.camera.updateProjectionMatrix();
    key.shadow.normalBias = 0.36;
    key.shadow.bias = -0.00006;
    key.shadow.intensity = 0.76;
    return {
        region, scene, layerFrame, lowestY: layerFrame.worldY(bounds.min.y), tierById, worldBounds, span,
        floors, solidFloor, mutedFloor, facilities, mechanisms, elevationOrigin,
        shadowsReady: false,
        landmark: undefined as ReturnType<typeof createLandmark> | undefined,
        trees: new WeakMap<BufferGeometry, import('three-mesh-bvh').MeshBVH>(),
        dispose() {
            this.landmark?.dispose();
            mechanisms?.dispose();
            facilities.dispose();
            for (const mesh of floors.values()) mesh.geometry.dispose();
            solidFloor.material.dispose();
            mutedFloor.dispose();
            key.shadow.dispose();
        },
    };
}

export type RegionGraphics = ReturnType<typeof createRegionGraphics>;

export interface GraphicsCache {
    take: (region: Region) => RegionGraphics | undefined;
    canPark: () => boolean;
    park: (graphics: RegionGraphics) => void;
}

/** A click can take ownership of the scene between any two preparation steps. */
export function prepareRegionGraphics(region: Region, landmark: Promise<Landmark | undefined>, signal: AbortSignal) {
    const graphics = createRegionGraphics();
    const { renderer } = graphics;
    const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    async function prepare() {
        let model: Landmark | undefined;
        void landmark.then((value) => { model = value; });
        const scenery = graphics.scenery = buildScenery(region, document.documentElement.dataset.theme === 'dark');
        const preparing = () => !signal.aborted && graphics.scenery === scenery;
        const { scene, span, facilities, mechanisms, layerFrame } = scenery;
        facilities.focus(null);
        mechanisms?.focus(null);

        await nextTask();
        if (!preparing()) return;
        const camera = new OrthographicCamera(-span, span, span, -span, 0.1, span * 4);
        camera.position.copy(defaultCameraDirection(region.level)).multiplyScalar(span * 2);
        camera.lookAt(0, 0, 0);
        renderer.compile(scene, camera);

        await nextTask();
        if (!preparing()) return;
        prepareRegionFraming(region, layerFrame.world);
        if (model) scenery.landmark = createLandmark(model, layerFrame.world([0, 0, 0]), scenery.lowestY);

        await nextTask();
        if (!preparing()) return;
        if (scenery.landmark) {
            scene.add(scenery.landmark.group);
            renderer.localClippingEnabled = scenery.landmark.hasClipping;
        }
        // Preallocate the full-window buffer, leaving larger MSAA allocations to the active view.
        const ratio = Math.min(devicePixelRatio, 2);
        if (innerWidth * innerHeight * ratio * ratio <= 4 * 1024 * 1024) {
            renderer.setDrawingBufferSize(innerWidth, innerHeight, ratio);
        }
        renderer.shadowMap.needsUpdate = true;
        renderer.render(scene, camera);
        scenery.shadowsReady = true;
        if (scenery.landmark) scene.remove(scenery.landmark.group);
        await nextTask();
        if (!preparing()) return;
        renderer.resetState();
        graphics.sprites = CanvasSpriteBatch.withDepth(renderer.getContext() as WebGL2RenderingContext);
        renderer.resetState();
    }
    return { graphics, ready: prepare() };
}

export function createScene(host: HTMLDivElement, region: Region, onFloor: (id: number) => void,
    getInsets: () => { left: number; bottom: number }, initialDark = host.ownerDocument.documentElement.dataset.theme === 'dark',
    sharedGraphics?: RegionGraphics, prepared?: Map<number, BufferGeometry>,
    getFramingLayout?: (region: Region) => FramingLayout) {
    const graphics = sharedGraphics ?? createRegionGraphics(host);
    const { renderer } = graphics;
    renderer.shadowMap.needsUpdate = !graphics.scenery?.shadowsReady;
    renderer.localClippingEnabled = false;
    const canvas = renderer.domElement;
    canvas.style.filter = '';
    canvas.style.cursor = '';
    const retained = graphics.scenery;
    graphics.scenery = undefined;
    const scenery = retained ?? buildScenery(region, initialDark, prepared);
    const { scene, layerFrame, lowestY, tierById, worldBounds, span, floors, solidFloor, mutedFloor,
        facilities, mechanisms, elevationOrigin } = scenery;
    const { gap, origin, world, worldY, game, gameY } = layerFrame;
    let landmark: ReturnType<typeof createLandmark> | undefined;
    const landmarkMeshes: Mesh[] = [];
    let landmarkRequest: AbortController | undefined;
    let mechanismPlayback = false;
    const heatmap = createFloorHeatmap(origin, region.level);
    let heatmapRaster: Raster | undefined;
    let heatmapFloor: ReturnType<typeof createFadingFloorMaterial> | undefined;
    const base = floors.get(0);
    let elevationSlice: ElevationSlice | null = null;
    let basePass: { materials: ReturnType<typeof createFloorSliceMaterials>; overlay: Mesh<BufferGeometry, MeshStandardMaterial> }
        | undefined;
    const previewFloors: Mesh<BufferGeometry, MeshStandardMaterial>[] = [];
    let previewMaterial: ReturnType<typeof createFadingFloorMaterial> | undefined;
    let previewGeometries: Map<number, BufferGeometry> | undefined;
    let previewDestination: Region | undefined;
    let occludersDirty = true;
    const clearPreview = () => {
        previewMaterial?.material.dispose();
        previewMaterial = undefined;
        for (const geometry of previewGeometries?.values() ?? []) geometry.dispose();
        previewGeometries = undefined;
        previewDestination = undefined;
        if (!previewFloors.length) return;
        occludersDirty = true;
        for (const mesh of previewFloors.splice(0)) scene.remove(mesh);
        if (!disposed) {
            syncFloorQueries();
            renderer.shadowMap.needsUpdate = true;
        }
    };
    const showPreview = (next: Region, frame: ReturnType<typeof createLayerFrame>, translation: Vector3) => {
        clearPreview();
        const bounds = new Box3();
        previewMaterial = createFadingFloorMaterial(frame.gap ? undefined : frame.origin.y, 0);
        previewGeometries = new Map();
        for (const batch of next.batches) {
            const geometry = createFloorGeometry(batch, frame, next.elevation);
            previewGeometries.set(batch.id, geometry);
            const mesh = new Mesh(geometry, previewMaterial.material);
            mesh.position.copy(translation);
            bounds.union(geometry.boundingBox!.clone().translate(mesh.position));
            mesh.visible = false;
            mesh.renderOrder = -1 / (floors.size + previewFloors.length + 1);
            mesh.receiveShadow = true;
            previewFloors.push(mesh);
            scene.add(mesh);
        }
        occludersDirty = true;
        syncFloorQueries();
        renderer.shadowMap.needsUpdate = true;
        return bounds;
    };

    const bridgeDay = new Color(styles.bridgeDay);
    const bridgeNight = new Color(styles.bridgeNight);
    const bridgeInk = new Color();
    const themeBlend = createThemeBlend();
    let dark = initialDark;
    let appliedMix = dark ? 1 : 0;
    if (retained) {
        facilities.setBridgeColor(dark ? bridgeNight : bridgeDay);
        facilities.setThemeMix(appliedMix);
    }
    const updateConnections = (floor: number | null) => {
        mechanisms?.focus(floor, elevationSlice);
        facilities.focus(floor, elevationSlice);
    };
    updateConnections(null);

    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 6000);
    // Submit shader links together before fitting the camera and measuring the HUD.
    if (!retained && renderer.extensions?.has('KHR_parallel_shader_compile')) renderer.compile(scene, camera);
    const floorMeshes = Array.from(floors.values());
    const floorQueries = createFloorQueries(floorMeshes, scenery.trees);
    const terrain = createTerrainOcclusion(camera, floorQueries);
    const floorGeometries = floorMeshes.map(({ geometry }) => geometry);
    const warmFloors = () => floorQueries.warm(floorGeometries);
    let stopFloorWarmup = warmFloors();
    const syncFloorQueries = () => floorQueries.sync(previewFloors, base && elevationSlice?.sliceBase ? {
        mesh: base, min: worldY(elevationSlice.min), max: worldY(elevationSlice.max),
    } : null, landmarkMeshes, renderer.localClippingEnabled);
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const controls = createOrbitControls(camera, canvas, reducedMotion);
    const orbitPivot = createOrbitPivot(controls, camera);
    let trackerOrbitPointer: number | undefined;
    const clearOrbitPivot = () => {
        trackerOrbitPointer = undefined;
        orbitPivot.clear();
    };
    controls.minZoom = 0.3;
    let manualMaxZoom = 16;
    const syncZoomCeiling = () => {
        // Above the manual limit, native controls can hold or reduce the visible zoom.
        controls.maxZoom = Math.max(manualMaxZoom, camera.zoom);
    };
    syncZoomCeiling();
    camera.far = Math.max(camera.far, span * 4);
    const behavior = createBehaviorLayer(world, 2 * anchorClearance / (camera.far - camera.near));
    scene.add(behavior.group);
    const frameHeight = span * 1.35;
    const direction = defaultCameraDirection(region.level);
    const offset = direction.clone().multiplyScalar(span * 2);
    const trackerCamera = createTrackerCamera({
        world, span, heightScale, defaultHeading: Math.atan2(-direction.x, -direction.z),
        defaultElevation: Math.asin(direction.y),
    });
    const trackerBudget = createTrackerQueryBudget();
    const trackerTerrain = createTrackerTerrain(floorQueries.sight, floorQueries.support, trackerBudget, floorQueries.captureSight,
        gap ? (y, metres) => worldY(gameY(y) + metres) : undefined);
    let packetSupport: {
        binding: string | undefined;
        packet: TrackerSample;
        revision: number;
        work?: ReturnType<typeof floorQueries.support>;
    } | undefined;
    const trackerCursor = createTrackerCursor(floorQueries, heightScale, dark, gap ? gameY : undefined);
    const detachListeners = new Set<() => void>();
    const gestureListeners = new Set<() => void>();
    scene.add(trackerCursor.group);
    const overviewTarget = worldBounds.getCenter(new Vector3());
    camera.position.copy(overviewTarget).add(offset);
    controls.target.copy(overviewTarget);
    controls.update();

    let defaultFraming = true;
    let defaultArrival: Position | undefined;
    let activeFloor: number | null = null;
    let automaticFloorReset = false;
    let overview: View | undefined;
    let eligibleOverview = true;
    let frame = 0;
    let disposed = false;
    let onRender: ((time: number, state: AnnotationFrame) => void) | undefined;
    let pickMarker: PickMarker | undefined;
    const spriteKeys = new Set<HTMLElement>();
    let motion: Motion | undefined;
    const startMotion = (next: Motion) => {
        clearOrbitPivot();
        motion = next;
    };
    let cancelNavigation: (() => void) | undefined;
    let outgoingOpacity = 1;
    const visibility = new VisibilityFade();
    let landmarksVisible: boolean | undefined;
    let detailOpacity = 1;
    let revealStart: number | undefined;
    const markerOpacity = () => outgoingOpacity * detailOpacity;
    const annotationFrame = { width: 0, height: 0, opacity: 1, projection: 0, markers: 0 };
    let hoverDirty = false;
    const updateFloorAppearance = () => {
        const opaque = outgoingOpacity === 1;
        mutedFloor.opacity = mutedOpacity * outgoingOpacity;
        solidFloor.setOpacity(outgoingOpacity);
        heatmapFloor?.setOpacity(outgoingOpacity);
        const slice = basePass && elevationSlice?.sliceBase ? basePass : undefined;
        if (basePass) basePass.overlay.visible = Boolean(slice && outgoingOpacity > 0);
        if (base && basePass) base.customDepthMaterial = slice?.materials.shadow;
        if (slice) {
            slice.materials.muted.opacity = mutedFloor.opacity;
            slice.materials.setOpacity(outgoingOpacity);
        }
        let batchIndex = 0;
        for (const [id, mesh] of floors) {
            const sliced = mesh === base && slice;
            const tier = tierById.get(id) ?? 0;
            const heated = !elevationSlice && tier === (activeFloor ?? 0) && tier === heatmapRaster?.scene.floor;
            const muted = elevationSlice ? !sliced && !elevationSlice.activeBatchIds.has(id) :
                activeFloor !== null && activeFloor !== tierById.get(id);
            const castsShadow = !muted && opaque;
            if (mesh.castShadow !== castsShadow) renderer.shadowMap.needsUpdate = true;
            mesh.castShadow = castsShadow;
            mesh.receiveShadow = !muted;
            const wroteDepth = mesh.visible && mesh.material.depthWrite;
            mesh.visible = outgoingOpacity > .001;
            mesh.material = sliced ? sliced.materials.opaque : muted ? mutedFloor :
                (heated ? heatmapFloor?.material : undefined) ?? solidFloor.material;
            batchIndex++;
            mesh.renderOrder = muted ? 0 : -1 / batchIndex;
            occludersDirty ||= wroteDepth !== (mesh.visible && mesh.material.depthWrite);
        }
        syncFloorQueries();
    };
    const setElevationSlice = (slice: ElevationSlice | null) => {
        if (slice) defaultFraming = false;
        if (disposed || slice === elevationSlice) return;
        elevationSlice = slice;
        if (base && slice?.sliceBase) {
            if (!basePass) {
                const materials = createFloorSliceMaterials(elevationOrigin);
                const overlay = new Mesh(base.geometry, materials.muted);
                basePass = { materials, overlay };
                scene.add(overlay);
            }
            basePass.materials.band.set(slice.min, slice.max);
        }
        occludersDirty = true;
        renderer.shadowMap.needsUpdate = true;
        updateFloorAppearance();
        updateConnections(activeFloor);
        invalidate();
    };
    const fadeSource = (opacity: number) => {
        if (opacity === outgoingOpacity) return;
        outgoingOpacity = opacity;
        updateFloorAppearance();
        updateDetailOpacity();
    };
    const updateDetailOpacity = () => {
        const opacity = markerOpacity();
        facilities.fade(opacity, visibility.opacity);
        behavior.fade(opacity);
        mechanisms?.fade(opacity, visibility.opacity.get('wheel'), visibility.opacity.get('mechanism'));
        if (landmark) {
            const alpha = opacity * (visibility.opacity.get('landmark') ?? 1);
            landmark.group.visible = alpha > 0;
            landmark.fade(alpha);
            renderer.localClippingEnabled = alpha > 0 && landmark.hasClipping;
        }
    };
    const mountLandmark = (model: ReturnType<typeof createLandmark>) => {
        landmark = scenery.landmark = model;
        scene.add(model.group);
        model.group.traverse((object) => {
            if (object instanceof Mesh && object.geometry instanceof BufferGeometry) landmarkMeshes.push(object as Mesh);
        });
    };
    const reveal = (enabled?: boolean) => {
        if (!enabled || reducedMotion.matches) return;
        stopFloorWarmup();
        revealStart = performance.now();
        detailOpacity = 0;
        updateDetailOpacity();
    };
    const setFlightBlur = (radius = 0) => {
        const filter = radius > 0 ? `blur(${radius}px)` : '';
        if (canvas.style.filter !== filter) canvas.style.filter = filter;
    };
    const restoreMarkerContext = () => {
        graphics.sprites?.dispose();
        graphics.sprites = undefined;
        spriteKeys.clear();
        renderer.shadowMap.needsUpdate = true;
        invalidate();
    };
    canvas.addEventListener('webglcontextrestored', restoreMarkerContext);
    const sampleFlightBlur = (navigation: Navigation, time: number, elapsed: number) => {
        const blur = navigation.blur;
        if (!blur || elapsed >= flightTiming.blurEnd) {
            setFlightBlur();
            return;
        }
        const fast = blur.previousFrame !== undefined && time - blur.previousFrame <= blurFrameBudget;
        // Wait for two fast frames, then stop filtering if compositing falls behind.
        if (!fast && blur.fastFrames === 2) {
            navigation.blur = undefined;
            setFlightBlur();
            return;
        }
        blur.fastFrames = fast ? Math.min(2, blur.fastFrames + 1) : 0;
        blur.previousFrame = time;
        const phase = Math.max(0, (elapsed - flightTiming.blurStart) / (flightTiming.blurEnd - flightTiming.blurStart));
        setFlightBlur(blur.fastFrames === 2 ? Math.round(8 * Math.sin(Math.PI * phase)) / 10 : 0);
    };
    const events = new ZoomEvents();
    let zoomEndTimer: number | undefined;
    const readView = (): View => ({ eye: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom });
    const saveCamera = (view: View): LayerCamera => ({
        eye: game(view.eye),
        target: game(view.target),
        height: frameHeight / view.zoom,
    });
    const restoreCamera = (view: LayerCamera): View => ({
        eye: world(view.eye),
        target: world(view.target),
        zoom: frameHeight / view.height,
    });
    let trackerView: TrackerView | undefined;
    let pendingTrackerView: TrackerView | undefined;
    // A mode change does not change the origin of the camera pose.
    let eligiblePose = true;
    let lastEligibleView: LayerSnapshot | undefined;
    let rememberOnControlChange = false;
    const snapshotView = (): LayerSnapshot | undefined => {
        // The outgoing camera is in the destination's frame during a crossing.
        if (cancelNavigation) return undefined;
        return {
            regionKey: region.regionKey, subregionKey: region.subregion, level: region.level,
            view: { ...saveCamera(readView()), floor: activeFloor, automatic: defaultFraming || undefined,
                overview: eligibleOverview && overview ? saveCamera(overview) : undefined,
                ...(gap && { cameraFrameVersion: gap.cameraFrameVersion }) },
        };
    };
    const snapshotRememberedView = () => eligiblePose && !trackerView?.follow ? snapshotView() : lastEligibleView;
    const markTemporaryPose = () => {
        if (!eligiblePose) return;
        if (!trackerView?.follow) lastEligibleView = snapshotView() ?? lastEligibleView;
        eligiblePose = false;
    };
    let suppressViewChange = false;
    let orbitAnimating = false;
    const interruptControlMotion = () => {
        clearOrbitPivot();
        controls.clearDamping();
        orbitAnimating = false;
    };
    const viewChanged = () => {
        if (!suppressViewChange && !cancelNavigation) events.fire('viewchange');
        invalidate();
    };
    const applyView = (view: View, source: 'script' | 'manual' | 'tracker' | 'handoff' = 'script') => {
        rememberOnControlChange = false;
        if (source !== 'tracker') {
            orbitAnimating = false;
            clearOrbitPivot();
        }
        const wasSuppressed = suppressViewChange;
        suppressViewChange ||= source === 'tracker';
        try {
            // Consume residual motion before imposing the scripted camera pose.
            if (controls.enableDamping) {
                controls.enableDamping = false;
                controls.update();
            }
            const becameEligible = source === 'manual' && !eligiblePose;
            if (source === 'manual') eligiblePose = true;
            const previousZoom = camera.zoom;
            camera.position.copy(view.eye);
            controls.target.copy(view.target);
            const preserveZoom = source === 'tracker' || source === 'handoff';
            camera.zoom = preserveZoom ? view.zoom : Math.min(view.zoom, controls.maxZoom);
            if (source === 'handoff') camera.far = Math.max(camera.far, view.eye.distanceTo(overviewTarget) + span * 2);
            syncZoomCeiling();
            camera.updateProjectionMatrix();
            // The last step of a motion can be too small for a controls change event.
            if (!controls.update() && (becameEligible || previousZoom !== camera.zoom)) viewChanged();
        } finally {
            suppressViewChange = wasSuppressed;
        }
    };
    const projected = new Vector3();
    const project = (position: Vector3) => {
        projected.copy(position).project(camera);
        return projected;
    };
    const hitPoint = new Vector3();
    const lastViewMatrix = new Matrix4();
    const lastProjectionMatrix = new Matrix4();
    const lastProjectionInverse = new Matrix4();
    const terrainHidesPixel = (x: number, y: number, depth: number) => {
        // Input can arrive after OrbitControls has moved the camera and before the next sprite pass.
        hitPoint.set(x * 2 / annotationFrame.width - 1, 1 - y * 2 / annotationFrame.height, depth)
            .applyMatrix4(lastProjectionInverse).applyMatrix4(lastViewMatrix);
        return terrain.hides(hitPoint);
    };
    const addMarkerSprite: DrawMarker = (key, sprite, x, y, alpha, depth) => {
        // Use the same small clearance as pointer picking for points authored inside a surface.
        const nearBias = 2 * anchorClearance / (camera.far - camera.near);
        graphics.sprites?.add(key, sprite, x, y, alpha * markerOpacity(), Math.max(-1, depth - nearBias));
        spriteKeys.add(key);
    };
    const interpolateOrbit = createOrbitInterpolation();
    const animatedView = { eye: new Vector3(), target: new Vector3(), zoom: 1 };
    let previousZoom = camera.zoom;
    let previousCalls = -1;
    let previousDashScale: number | undefined;
    let workTimer: ReturnType<typeof setTimeout> | undefined;
    let trackerOwned = false;
    const cancelTrackerWork = () => {
        clearTimeout(workTimer);
        workTimer = undefined;
    };
    const render = (time: number) => {
        cancelTrackerWork();
        const previousRevision = floorQueries.revision;
        const fading = revealStart !== undefined || visibility.animating;
        if (fading) {
            if (revealStart !== undefined) {
                detailOpacity = fadeProgress(time - revealStart, 200, reducedMotion.matches);
                if (detailOpacity === 1) {
                    revealStart = undefined;
                    if (!cancelNavigation) stopFloorWarmup = warmFloors();
                }
            }
            visibility.update(time, reducedMotion.matches);
            updateDetailOpacity();
        }
        const animatingLandmark = landmark?.update(time, mechanismPlayback && !cancelNavigation);
        // Camera motion alone cannot change world-space occluders.
        if (animatingLandmark || fading || cancelNavigation) syncFloorQueries();
        trackerBudget.beginFrame(time);
        occludersDirty ||= previousRevision !== floorQueries.revision;
        frame = 0;
        let finish: ((view: View) => void) | undefined;
        const { width, height } = annotationFrame;
        const insets = trackerView?.follow || trackerCamera.ownsCamera ? getInsets() : { left: 0, bottom: 0 };
        const trackerFrame = {
            width: Math.max(width, 1), height: Math.max(height, 1),
            left: Math.min(insets.left, Math.max(width - 1, 0)),
            bottom: Math.min(insets.bottom, Math.max(height - 1, 0)),
            frameHeight, minZoom: controls.minZoom, maxZoom: manualMaxZoom, reducedMotion: reducedMotion.matches,
            minPolarAngle: controls.minPolarAngle, maxPolarAngle: controls.maxPolarAngle,
        };
        const canTrack = !motion && !cancelNavigation && !(centerOnPosition && interactionHeld());
        let deadline = Infinity;
        const packet = trackerCamera.currentSample;
        if (packet && !cancelNavigation) {
            const binding = trackerView?.bindingKey;
            const revision = floorQueries.revision;
            if (packetSupport?.revision !== revision && packetSupport) trackerCamera.invalidateSupport();
            if (!packetSupport || packetSupport.packet !== packet ||
                packetSupport.binding !== binding || packetSupport.revision !== revision) {
                packetSupport = { packet, revision, binding,
                    work: floorQueries.support(supportRay(world(packet.position)), 0, Infinity, trackerBudget.take) };
            }
            const hit = packetSupport.work?.next();
            if (hit?.done) {
                packetSupport.work = undefined;
                trackerCamera.setSupport(packet, hit.value
                    ? { status: 'hit', clearance: Math.max(0, packet.position[1] - gameY(hit.value.point.y)) }
                    : { status: 'miss' }, time);
            } else if (hit) deadline = trackerBudget.deadline;
        }
        if (canTrack && trackerCamera.ownsCamera) {
            const requiredZoom = trackerZoom({ ...trackerFrame, maxZoom: Infinity });
            trackerFrame.maxZoom = manualMaxZoom = Math.max(manualMaxZoom, requiredZoom);
            syncZoomCeiling();
        }
        const willTrack = canTrack && trackerCamera.ownsCamera;
        if (willTrack && !trackerOwned) {
            const visible = readView();
            orbitAnimating = false;
            orbitPivot.clear();
            suppressViewChange = true;
            try {
                controls.clearDamping();
                applyView(visible, 'tracker');
            } finally {
                suppressViewChange = false;
            }
        }
        trackerOwned = willTrack;
        const tracked = trackerCamera.update(time, trackerFrame,
            { eye: camera.position, target: controls.target, zoom: camera.zoom }, canTrack);
        if (motion) {
            const { from, to, navigation, remember } = motion;
            const duration = navigation?.duration ?? 440;
            const t = reducedMotion.matches ? 1 : Math.max(0, Math.min(1, (time - motion.start) / duration));
            const ease = t * t * (3 - 2 * t);
            if (navigation) {
                const elapsed = t * duration;
                fadeSource(1 - fadeProgress(elapsed - flightTiming.fadeDelay,
                    Math.max(flightTiming.fadeDuration, duration * .58), reducedMotion.matches));
                if (previewMaterial) {
                    const opacity = fadeProgress(elapsed, duration * .78, reducedMotion.matches);
                    previewMaterial.setOpacity(opacity);
                    for (const mesh of previewFloors) {
                        mesh.visible = opacity > .001;
                        if (!mesh.castShadow && opacity === 1) {
                            mesh.castShadow = true;
                            renderer.shadowMap.needsUpdate = true;
                        }
                    }
                }
                sampleFlightBlur(navigation, time, elapsed);
            }
            if (t >= 1) {
                finish = navigation?.finish;
                motion = undefined;
            }
            const { eye, target } = animatedView;
            if (navigation) {
                interpolateOrbit(eye, target, from, to, ease);
                animatedView.zoom = from.zoom * (to.zoom / from.zoom) ** ease /
                    (1 + navigation.zoomArc * 4 * ease * (1 - ease));
            } else {
                target.lerpVectors(from.target, to.target, ease);
                eye.lerpVectors(from.eye, to.eye, ease);
                animatedView.zoom = from.zoom + (to.zoom - from.zoom) * ease;
            }
            applyView(animatedView, navigation ? 'handoff' : t >= 1 && remember && !trackerView?.follow ? 'manual' : 'script');
        } else if (tracked.pose) {
            const view = tracked.pose;
            if (view.zoom !== camera.zoom || view.eye.distanceToSquared(camera.position) > 1e-12 ||
                view.target.distanceToSquared(controls.target) > 1e-12) {
                markTemporaryPose();
                applyView(view, 'tracker');
            }
        } else if (!cancelNavigation && orbitAnimating) {
            controls.enableDamping = !reducedMotion.matches;
            orbitAnimating = controls.update();
        }
        const pixelsPerUnit = canvas.height * camera.zoom / (renderer.getPixelRatio() * frameHeight);
        deadline = Math.min(deadline, tracked.deadline);
        if (tracked.resetTerrain) trackerTerrain.cancel();
        const terrainFrame = canTrack && !interactionHeld() && trackerCamera.terrainFrame();
        let turning = false;
        if (terrainFrame) {
            deadline = Math.min(deadline, trackerTerrain.update(time, {
                ...terrainFrame, revision: floorQueries.sightVisibilityRevision, near: camera.near, far: camera.far,
                iconHeight: trackerIconScale(pixelsPerUnit) * 0.13,
            }));
            const turn = trackerTerrain.takeTurn();
            if (turn) {
                trackerCamera.setTerrain(turn.yaw, turn.elevation);
                turning = true;
            }
        } else trackerTerrain.cancel();
        const animatingCursor = trackerCursor.update({
            position: cancelNavigation ? undefined : tracked.position,
            heading: tracked.heading, pitch: tracked.pitch, moving: tracked.moving, pixelsPerUnit,
            reducedMotion: reducedMotion.matches, time,
            take: trackerBudget.take, budgetDeadline: () => trackerBudget.deadline,
        });
        deadline = Math.min(deadline, trackerCursor.deadline);
        if (deadline > time && Number.isFinite(deadline)) {
            workTimer = setTimeout(invalidate, Math.max(0, deadline - performance.now()));
        }
        const resumeTracker = !canTrack && !motion && !cancelNavigation && !interactionHeld() && trackerCamera.ownsCamera;
        const animatingTracker = tracked.animating || animatingCursor || turning || resumeTracker || deadline <= time;
        const dashScale = Math.max(0.65, pixelsPerUnit);
        if (dashScale !== previousDashScale) {
            previousDashScale = dashScale;
            facilities.scaleDashes(dashScale);
            mechanisms?.scaleDashes(dashScale);
        }
        const animatingMechanisms = mechanisms?.update(time, mechanismPlayback && !cancelNavigation);
        const animatingBehavior = behavior.update(time, !reducedMotion.matches && !cancelNavigation, pixelsPerUnit, camera);
        const mix = themeBlend.update(dark, getActiveThemeSwitch(), time, reducedMotion.matches);
        if (mix !== appliedMix) {
            facilities.setBridgeColor(bridgeInk.lerpColors(bridgeDay, bridgeNight, mix));
            facilities.setThemeMix(mix);
            trackerCursor.setThemeMix(mix);
            appliedMix = mix;
        }
        renderer.render(scene, camera);
        const cameraChanged = !lastViewMatrix.equals(camera.matrixWorld) || !lastProjectionMatrix.equals(camera.projectionMatrix);
        if (cameraChanged) {
            lastViewMatrix.copy(camera.matrixWorld);
            lastProjectionMatrix.copy(camera.projectionMatrix);
            lastProjectionInverse.copy(camera.projectionMatrixInverse);
        }
        if (cameraChanged || occludersDirty) terrain.update();
        if (cameraChanged || occludersDirty || annotationFrame.opacity !== markerOpacity()) {
            annotationFrame.projection += 1;
            annotationFrame.opacity = markerOpacity();
        }
        occludersDirty = false;
        onRender?.(time, annotationFrame);
        if (previousZoom !== camera.zoom) {
            previousZoom = camera.zoom;
            window.clearTimeout(zoomEndTimer);
            zoomEndTimer = window.setTimeout(() => events.fire('zoomend'), 120);
            events.fire('zoom');
        }
        if (previousCalls !== renderer.info.render.calls) {
            previousCalls = renderer.info.render.calls;
            canvas.dataset.calls = String(previousCalls);
        }
        if (finish) finish(readView());
        if (zoomHeld && !motion) {
            zoomHeld = false;
            releaseTracker();
        }
        // Let the last pinned damping frame render before the tracker seeds its return.
        const resumeFollow = !orbitPivot.isSettling && trackerCamera.finishOrbit(readView());
        notifyGesture();
        if (motion || orbitAnimating || animatingMechanisms || animatingLandmark || animatingBehavior || animatingTracker ||
            resumeFollow || themeBlend.animating || revealStart !== undefined || visibility.animating) invalidate();
    };
    function invalidate() {
        if (!disposed && !frame) frame = requestAnimationFrame(render);
    }
    function invalidateMarkers() {
        annotationFrame.markers += 1;
        invalidate();
    }

    const fitProjectedBounds = (projectedBounds: Box3, inset = { left: 0, bottom: 0 }, view = camera, maxZoom = Infinity) => {
        const s = projectedBounds.getSize(new Vector3());
        const width = camera.right - camera.left, height = camera.top - camera.bottom;
        const left = inset.left / host.clientWidth, bottom = inset.bottom / host.clientHeight;
        const fitZoom = Math.min(width * (1 - left) / Math.max(s.x, 1), height * (1 - bottom) / Math.max(s.y, 1));
        const zoom = Math.min(fitZoom * 0.82, maxZoom);
        const center = projectedBounds.getCenter(new Vector3());
        center.x -= width * left / (2 * zoom);
        center.y -= height * bottom / (2 * zoom);
        return {
            target: center.applyMatrix4(view.matrixWorld),
            zoom,
            size: s,
        };
    };
    const fit = (meshes: Iterable<Mesh<BufferGeometry>>, inset?: { left: number; bottom: number }, view = camera) => {
        const projectedBounds = new Box3();
        view.updateMatrixWorld();
        const inverse = new Matrix4();
        const point = new Vector3();
        const fitted: Mesh<BufferGeometry>[] = [];
        for (const mesh of meshes) {
            const { geometry } = mesh;
            mesh.updateWorldMatrix(true, false);
            inverse.multiplyMatrices(view.matrixWorldInverse, mesh.matrixWorld);
            const fitPoints = getFloorFitPoints(geometry);
            if (fitPoints) {
                for (const vertex of fitPoints) projectedBounds.expandByPoint(point.copy(vertex).applyMatrix4(inverse));
                fitted.push(mesh);
                continue;
            }
            const positions = geometry.getAttribute('position');
            for (let i = 0; i < positions.count; i += 1) {
                projectedBounds.expandByPoint(point.fromBufferAttribute(positions, i).applyMatrix4(inverse));
            }
        }
        for (const mesh of fitted) {
            inverse.multiplyMatrices(view.matrixWorldInverse, mesh.matrixWorld);
            refineFloorFitBounds(mesh.geometry, projectedBounds, inverse);
        }
        return fitProjectedBounds(projectedBounds, inset, view);
    };
    const tierMeshes = (tier: number) => [...floors].filter(([id]) => tierById.get(id) === tier).map(([, mesh]) => mesh);
    const regionFit = (next: Region, project: typeof world, arrival?: Position): View => {
        const layout = getFramingLayout?.(next) ?? {
            width: Math.max(1, host.clientWidth), height: Math.max(1, host.clientHeight),
            occluders: [], portals: new Map(),
        };
        const { eye, target, height } = fitRegionCamera(next, layout, project, arrival);
        return { eye, target, zoom: frameHeight / height };
    };
    const getStraightView = (tier: number | null, floor?: Mesh<BufferGeometry>): View => {
        if (tier === null) return regionFit(region, world);
        const straight = camera.clone();
        straight.position.copy(overviewTarget).add(offset);
        straight.lookAt(overviewTarget);
        const { target, zoom } = fit(floor ? [floor] : tierMeshes(tier), getInsets(), straight);
        return { eye: target.clone().add(offset), target, zoom };
    };
    const refitDefault = () => {
        if (disposed || !host.clientWidth || !host.clientHeight || !defaultFraming || activeFloor !== null ||
            elevationSlice || trackerCamera.ownsCamera || cancelNavigation) return;
        const next = regionFit(region, world, defaultArrival);
        if (motion?.straight) motion.to = next;
        else if (!motion) applyView(next, 'handoff');
    };
    let mounted = false;
    let canvasRect = canvas.getBoundingClientRect();
    const cacheCanvasRect = () => {
        const rect = canvas.getBoundingClientRect();
        if (rect.left !== canvasRect.left || rect.top !== canvasRect.top) {
            hoverDirty = true;
            invalidate();
        }
        canvasRect = rect;
    };
    const resize = () => {
        cacheCanvasRect();
        const { clientWidth: width, clientHeight: height } = host;
        if (!width || !height) return;
        if (annotationFrame.width !== width || annotationFrame.height !== height) {
            annotationFrame.width = width;
            annotationFrame.height = height;
            annotationFrame.projection += 1;
        }
        const ratio = Math.min(devicePixelRatio, 2);
        const sameSize = renderer.getPixelRatio() === ratio &&
            canvas.width === Math.floor(width * ratio) && canvas.height === Math.floor(height * ratio);
        if (mounted && sameSize) return;
        camera.top = frameHeight / 2;
        camera.bottom = -camera.top;
        camera.right = camera.top * width / height;
        camera.left = -camera.right;
        if (!sameSize) {
            if (renderer.getPixelRatio() === ratio) renderer.setSize(width, height, false);
            else renderer.setDrawingBufferSize(width, height, ratio);
        }
        behavior.resize(ratio, Number.parseFloat(getComputedStyle(host.ownerDocument.documentElement).fontSize) || 16);
        if (motion?.navigation) motion.to = motion.navigation.fit();
        else refitDefault();
        mounted = true;
        camera.updateProjectionMatrix();
        invalidate();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    const insetHost = host.closest('[data-map-ui-hidden]');
    const invalidateTrackerLayout = () => { if (trackerCamera.ownsCamera) invalidate(); };
    const insetObserver = insetHost && new MutationObserver(invalidateTrackerLayout);
    if (insetHost) insetObserver?.observe(insetHost, { attributes: true, attributeFilter: ['data-map-ui-hidden'] });
    const stopWatchingInsets = useUiPrefsStore.subscribe((next, previous) => {
        if (next.sidebarOpen !== previous.sidebarOpen || next.sidebarWidth !== previous.sidebarWidth ||
            next.mobileDrawerSnapIndex !== previous.mobileDrawerSnapIndex) invalidateTrackerLayout();
    });
    window.addEventListener('resize', resize);
    window.addEventListener('scroll', cacheCanvasRect, { passive: true, capture: true });
    resize();

    const focus = (id: number | null, floorId?: number, explicit = true, remember = explicit) => {
        clearOrbitPivot();
        if (cancelNavigation) return;
        // An explicit All Floors selection can confirm a previous automatic reset.
        if (id === activeFloor && floorId === undefined && !(explicit && automaticFloorReset)) return;
        if (activeFloor === null && id !== null) {
            overview = readView();
            eligibleOverview = eligiblePose;
        }
        if (explicit || id !== null) defaultFraming = false;
        const straight = motion?.straight;
        if (!remember || (!straight && id === null && !eligibleOverview)) markTemporaryPose();
        automaticFloorReset = !explicit;
        activeFloor = id;
        updateFloorAppearance();
        updateConnections(id);
        const floor = floorId === undefined ? undefined : floors.get(floorId);
        let view = straight ? getStraightView(id, floor) : overview;
        if (!straight && id !== null) {
            const { target, zoom } = fit(floor ? [floor] : tierMeshes(id), getInsets());
            view = { eye: camera.position.clone().sub(controls.target).add(target), target, zoom };
        }
        if (view) startMotion({
            from: readView(), to: view, start: performance.now(), straight,
            remember: remember && Boolean(straight || id !== null || eligibleOverview),
        });
        viewChanged();
    };
    const cancelMotion = () => {
        if (cancelNavigation) return;
        motion = undefined;
        if (zoomHeld) {
            zoomHeld = false;
            releaseTracker();
        }
        controls.enableDamping = !reducedMotion.matches;
    };
    controls.addEventListener('change', () => {
        syncZoomCeiling();
        if (rememberOnControlChange && !suppressViewChange) {
            eligiblePose = true;
            rememberOnControlChange = false;
        }
        if (controls.enableDamping && !suppressViewChange) orbitAnimating = true;
        viewChanged();
    });
    reducedMotion.addEventListener('change', invalidate);

    const pointers = new Map<number, { x: number; y: number; latestX: number; latestY: number; controlX: number; controlY: number;
        touch: boolean; drag: boolean; moved: boolean; rotate: boolean }>();
    let twoFingerActive = false;
    controls.addEventListener('start', () => {
        twoFingerActive = pointers.size === 2 && [...pointers.values()].every((pointer) => pointer.touch);
        cancelMotion();
    });
    controls.addEventListener('end', () => { twoFingerActive = false; });
    let wheelTimer: ReturnType<typeof setTimeout> | undefined;
    let zoomHeld = false;
    let centerOnPosition = false;
    const interactionHeld = () => Boolean(pointers.size || wheelTimer !== undefined || zoomHeld ||
        orbitPivot.isSettling || trackerCamera.isGestureHeld);
    let previousInteraction = false;
    const notifyGesture = () => {
        const next = interactionHeld();
        if (next === previousInteraction) return;
        previousInteraction = next;
        if (!next && pendingTrackerView) setTrackerView(pendingTrackerView);
        for (const listener of gestureListeners) listener();
    };
    const holdTracker = () => {
        const held = trackerCamera.isGestureHeld;
        trackerCamera.hold();
        if (!held && trackerCamera.isGestureHeld) {
            trackerTerrain.cancel();
            cancelTrackerWork();
            notifyGesture();
            invalidate();
        }
    };
    const releaseTracker = () => {
        if (wheelTimer !== undefined || zoomHeld || pointers.size || !trackerCamera.isGestureHeld) return;
        trackerCamera.release(!reducedMotion.matches && orbitPivot.isSettling, readView());
        notifyGesture();
        invalidate();
    };
    const clearManualTimers = () => {
        clearTimeout(wheelTimer);
        wheelTimer = undefined;
        zoomHeld = false;
    };
    const detachTracker = () => {
        const held = trackerCamera.isGestureHeld;
        if (!trackerCamera.detach()) return;
        clearManualTimers();
        cancelTrackerWork();
        trackerTerrain.cancel(true);
        if (held) notifyGesture();
        for (const listener of detachListeners) listener();
        invalidate();
    };
    const beginManual = (channels: ManualChannels) => {
        defaultFraming = false;
        const temporary = trackerCamera.beginManual(channels, readView());
        if (temporary) markTemporaryPose();
        else detachTracker();
        rememberOnControlChange = !temporary;
        trackerOwned = false;
        controls.enableDamping = !reducedMotion.matches;
        return !temporary;
    };
    const canDolly = (direction: number) => direction > 0 ? camera.zoom < controls.maxZoom * (1 - 1e-12) :
        direction < 0 && camera.zoom > controls.minZoom * (1 + 1e-12);
    const pointerWheel = (event: WheelEvent) => {
        if (!controls.enabled || !controls.enableZoom || [...pointers.values()].some((pointer) => pointer.drag)) return;
        if (!canDolly(-event.deltaY)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        interruptControlMotion();
        zoomHeld = false;
        holdTracker();
        beginManual({ zoom: true });
        if (centerOnPosition) {
            clearTimeout(wheelTimer);
            wheelTimer = setTimeout(() => {
                wheelTimer = undefined;
                releaseTracker();
                notifyGesture();
            }, 120);
            notifyGesture();
        }
    };
    let press: { id: number; x: number; y: number } | undefined;
    let pendingMarker: HTMLElement | undefined;
    let hoverX = NaN, hoverY = NaN;
    let hovered: HTMLElement | undefined;
    const markerAt = (x: number, y: number) => cancelNavigation ? undefined : pickMarker?.(x, y);
    const hoveredMarker = (targetsChanged = false) => {
        if (!hoverDirty && !targetsChanged) return hovered;
        hoverDirty = false;
        const next = Number.isNaN(hoverX) ? undefined : markerAt(hoverX - canvasRect.left, hoverY - canvasRect.top);
        if (next !== hovered) {
            hovered = next;
            canvas.style.cursor = hovered ? 'pointer' : '';
        }
        return hovered;
    };
    const ray = new Raycaster();
    const pickOpaqueTerrain = (ray: Raycaster) => {
        syncFloorQueries();
        return floorQueries.first(ray.ray, ray.near, ray.far);
    };
    const pointerNdc = new Vector2();
    const pivotRay = new Raycaster();
    const pivotPlane = new Plane(new Vector3(0, 1, 0));
    const pivotPoint = new Vector3();
    const pickOrbitPivot = (id: number, x: number, y: number) => {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        // Input may arrive between renders. Refresh matrices without advancing the controls.
        camera.updateMatrixWorld();
        pivotRay.near = camera.near;
        pivotRay.far = camera.far;
        pivotRay.setFromCamera(pointerNdc.set((x - rect.left) / rect.width * 2 - 1,
            1 - (y - rect.top) / rect.height * 2), camera);
        const hit = pickOpaqueTerrain(pivotRay) ??
            (!elevationSlice && floorQueries.first(pivotRay.ray, pivotRay.near, pivotRay.far, 'muted'));
        if (hit) orbitPivot.start(id, hit.point);
        else {
            pivotPlane.constant = -controls.target.y;
            const planeHit = pivotRay.ray.intersectPlane(pivotPlane, pivotPoint) ??
                pivotRay.ray.closestPointToPoint(controls.target, pivotPoint);
            orbitPivot.start(id, worldBounds.clampPoint(planeHit, pivotPoint));
        }
    };
    const pointerDown = (event: PointerEvent) => {
        pendingMarker = undefined;
        // A third touch ends the native pinch without an 'end' event or a restart when it lifts.
        twoFingerActive = false;
        const touch = event.pointerType === 'touch';
        const modified = event.shiftKey || event.ctrlKey || event.metaKey;
        // OrbitControls swaps its configured rotate and pan actions under these modifiers.
        const rotate = touch ? controls.enableRotate : (event.button === 0 ? !modified :
            (event.button === 1 || event.button === 2) && modified);
        const drag = controls.enabled && (touch ? controls.enableRotate || controls.enablePan || controls.enableZoom :
            rotate ? controls.enableRotate : event.button <= 2 && controls.enablePan);
        const wasTracking = trackerCamera.ownsCamera;
        const { clientX: x, clientY: y } = event;
        pointers.set(event.pointerId, { x, y, latestX: x, latestY: y, controlX: x, controlY: y,
            touch, drag, moved: false, rotate });
        if (drag) interruptControlMotion();
        holdTracker();
        if (drag && rotate && pointers.size === 1) {
            if (wasTracking || centerOnPosition) trackerOrbitPointer = event.pointerId;
            else pickOrbitPivot(event.pointerId, event.clientX, event.clientY);
        }
        notifyGesture();
        press = event.button === 0 && pointers.size === 1
            ? { id: event.pointerId, x: event.clientX, y: event.clientY }
            : undefined;
    };
    const pointerDrag = (event: PointerEvent) => {
        const pointer = pointers.get(event.pointerId);
        if (!pointer?.drag) return;
        pointer.latestX = event.clientX;
        pointer.latestY = event.clientY;
        if (pointers.size === 1 && !pointer.moved &&
            Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) <= clickSlop) {
            if (controls.enabled) event.stopPropagation();
            return;
        }
        const first = !pointer.moved;
        pointer.moved = true;
        if (press?.id === event.pointerId) press = undefined;
        if (!controls.enabled) return;
        const previousX = pointer.controlX;
        const previousY = pointer.controlY;
        pointer.controlX = pointer.latestX;
        pointer.controlY = pointer.latestY;
        if (pointer.touch) {
            const otherTouches = [...pointers.values()].filter((candidate) => candidate.touch && candidate !== pointer);
            if (otherTouches.length > 1) return;
            if (otherTouches.length === 1) {
                if (!twoFingerActive) return;
                const other = otherTouches[0];
                // Use the last positions delivered to OrbitControls, including across the finger transition.
                const previousSpread = Math.hypot(previousX - other.controlX, previousY - other.controlY);
                const spread = Math.hypot(pointer.controlX - other.controlX, pointer.controlY - other.controlY);
                const zoom = controls.enableZoom && canDolly(spread - previousSpread);
                const pan = controls.enablePan && controls.panSpeed !== 0 &&
                    (pointer.controlX !== previousX || pointer.controlY !== previousY);
                if (zoom || pan) beginManual({ zoom });
                return;
            }
            if (!controls.enableRotate) return;
        }
        if (!first && !trackerCamera.ownsCamera &&
            (!trackerCamera.isGestureHeld || trackerCamera.isFree)) return;
        beginManual({ orbit: pointer.rotate });
        if (trackerOrbitPointer === event.pointerId) {
            trackerOrbitPointer = undefined;
            pickOrbitPivot(event.pointerId, pointer.x, pointer.y);
        }
    };
    const pointerMove = (event: PointerEvent) => {
        if (event.pointerType === 'touch') return;
        hoverX = event.clientX;
        hoverY = event.clientY;
        hoverDirty = true;
        if (frame) return;
        const previous = hovered;
        if (hoveredMarker() !== previous) invalidate();
    };
    const pointerLeave = () => {
        hoverX = NaN;
        hoverDirty = true;
        const previous = hovered;
        if (hoveredMarker() !== previous) invalidate();
    };
    const pointerCancel = (event: PointerEvent) => {
        if (!pointers.delete(event.pointerId)) return;
        if (trackerOrbitPointer === event.pointerId) trackerOrbitPointer = undefined;
        orbitPivot.release(event.pointerId);
        press = undefined;
        if (pointers.size === 1) {
            const [id, pointer] = pointers.entries().next().value!;
            if (pointer.touch && controls.enableRotate) {
                pointer.x = pointer.latestX;
                pointer.y = pointer.latestY;
                pointer.rotate = true;
                pointer.moved = false;
                trackerOrbitPointer = id;
            }
        }
        if (!pointers.size) rememberOnControlChange = false;
        releaseTracker();
        notifyGesture();
    };
    const cancelPointers = () => {
        if (pointers.size) controls.clearPointers();
        pointers.clear();
        twoFingerActive = false;
        rememberOnControlChange = false;
        press = undefined;
        clearOrbitPivot();
        clearManualTimers();
        releaseTracker();
        notifyGesture();
    };
    const lostCapture = (event: PointerEvent) => {
        if (!pointers.has(event.pointerId)) return;
        const view = canvas.ownerDocument.defaultView;
        const init = { pointerId: event.pointerId, pointerType: event.pointerType, bubbles: true };
        const cancel = view?.PointerEvent ? new view.PointerEvent('pointercancel', init) :
            Object.assign(new (view?.Event ?? Event)('pointercancel', { bubbles: true }),
                { pointerId: event.pointerId, pointerType: event.pointerType });
        canvas.dispatchEvent(cancel);
    };
    const pointerUp = (event: PointerEvent) => {
        if (!pointers.has(event.pointerId)) return;
        const click = press?.id === event.pointerId && pointers.size === 1
            && Math.hypot(event.clientX - press.x, event.clientY - press.y) <= clickSlop;
        pointerCancel(event);
        if (!click || cancelNavigation) return;
        const rect = canvasRect;
        const x = event.clientX - rect.left, y = event.clientY - rect.top;
        pendingMarker = markerAt(x, y);
        if (pendingMarker) return;
        ray.setFromCamera(pointerNdc.set(x / rect.width * 2 - 1, 1 - y / rect.height * 2), camera);
        const hit = elevationSlice ? pickOpaqueTerrain(ray) : ray.intersectObjects(floorMeshes, false)[0];
        const tier = tierById.get(hit?.object.userData.floor as number);
        if (tier) onFloor(tier);
    };
    // Consume single-pointer click slop before OrbitControls receives pointermove on the document.
    canvas.addEventListener('pointerdown', pointerDown, true);
    canvas.ownerDocument.addEventListener('pointermove', pointerDrag, true);
    canvas.ownerDocument.addEventListener('pointerup', pointerUp, true);
    canvas.addEventListener('pointermove', pointerMove);
    canvas.addEventListener('wheel', pointerWheel, { capture: true, passive: false });
    canvas.addEventListener('pointerleave', pointerLeave);
    canvas.ownerDocument.addEventListener('pointercancel', pointerCancel, true);
    canvas.addEventListener('lostpointercapture', lostCapture);
    window.addEventListener('blur', cancelPointers);
    // A native click handler makes the canvas a tap target alongside the DOM labels.
    const pointerClick = () => {
        const marker = pendingMarker;
        pendingMarker = undefined;
        marker?.click();
    };
    canvas.addEventListener('click', pointerClick);

    const zoom = Object.assign(events, {
        options: { zoomSnap: 0 },
        getZoom: () => Math.log2(camera.zoom),
        getMinZoom: () => Math.log2(controls.minZoom),
        getMaxZoom: () => Math.log2(manualMaxZoom),
        setZoom(level: number, options?: { animate?: boolean }) {
            if (cancelNavigation) return;
            const zoom = Math.max(controls.minZoom, Math.min(manualMaxZoom, 2 ** level));
            if (Math.abs(Math.log(zoom / (motion?.to.zoom ?? camera.zoom))) < 1e-12) return;
            interruptControlMotion();
            holdTracker();
            const remember = beginManual({ zoom: true });
            const view = readView();
            if (options?.animate && !reducedMotion.matches) {
                zoomHeld = true;
                notifyGesture();
                startMotion({ from: view, to: { ...view, zoom }, start: performance.now(), remember });
            } else {
                zoomHeld = false;
                motion = undefined;
                applyView({ ...view, zoom }, remember ? 'manual' : 'script');
                releaseTracker();
            }
            invalidate();
        },
        zoomIn(delta: number) { this.setZoom(this.getZoom() + delta, { animate: true }); },
        zoomOut(delta: number) { this.setZoom(this.getZoom() - delta, { animate: true }); },
        dragging: {
            enabled: () => controls.enabled,
            enable: () => { if (!cancelNavigation) controls.enabled = true; },
            disable: () => { clearOrbitPivot(); controls.enabled = false; },
        },
    }) satisfies ZoomMap;

    const moveTo = (target: Vector3, zoom: number, remember = true) => {
        if (cancelNavigation) return;
        defaultFraming = false;
        const from = readView();
        startMotion({
            from,
            to: { eye: from.eye.clone().sub(from.target).add(target), target, zoom },
            start: performance.now(),
            remember,
        });
        invalidate();
    };

    function setTrackerView(view: TrackerView) {
        if (disposed) return;
        const bindingChanged = view.bindingKey !== trackerView?.bindingKey;
        if (view.follow && view.centerOnPosition && !trackerView?.follow && interactionHeld()) {
            // Finish the detached gesture in its original mode, including its pinned damping tail.
            pendingTrackerView = view;
            if (!bindingChanged) return;
            // Apply the new binding before its first sample arrives.
            view = { ...view, follow: false, returnId: 0 };
        } else pendingTrackerView = undefined;
        if (!bindingChanged && !view.centerOnPosition && centerOnPosition && trackerCamera.isFree) {
            detachTracker();
            view = { ...view, follow: false };
        }
        if (view.follow && trackerView && !trackerView.follow) {
            lastEligibleView = snapshotRememberedView() ?? lastEligibleView;
            rememberOnControlChange = false;
        }
        trackerView = view;
        centerOnPosition = view.centerOnPosition;
        const held = trackerCamera.isGestureHeld;
        if (!trackerCamera.setView(view)) return;
        if (held && !trackerCamera.isGestureHeld) notifyGesture();
        if (view.follow && view.centerOnPosition && pointers.size) {
            holdTracker();
        } else if (trackerCamera.ownsCamera && !view.centerOnPosition && pointers.size) {
            clearOrbitPivot();
        }
        trackerTerrain.cancel(bindingChanged);
        if (bindingChanged) {
            packetSupport = undefined;
            trackerCursor.invalidateGround(true);
        }
        cancelTrackerWork();
        invalidate();
    }

    const arrowProjection = createPortalProjection();
    return {
        level: region.level,
        focus, setElevationSlice, world, project, invalidate, invalidateMarkers, refitDefault,
        setTrackerSample(sample: TrackerSample | null): void {
            if (disposed) return;
            if (sample && sample.level !== region.level) return;
            const change = trackerCamera.setSample(sample);
            if (!change) return;
            if (change === 'reset') {
                packetSupport = undefined;
                trackerCursor.invalidateGround(true);
                trackerTerrain.cancel();
                cancelTrackerWork();
            }
            invalidate();
        },
        setTrackerView,
        get isGestureHeld() { return interactionHeld(); },
        get trackerPreferences() { return trackerCamera.preferences; },
        get trackerBinding() { return trackerView?.bindingKey; },
        onGestureChange(listener: () => void) {
            gestureListeners.add(listener);
            return () => { gestureListeners.delete(listener); };
        },
        onTrackerDetach(listener: () => void): () => void {
            if (!disposed) detachListeners.add(listener);
            return () => { detachListeners.delete(listener); };
        },
        setTheme(nextDark: boolean) {
            if (disposed || dark === nextDark) return;
            dark = nextDark;
            invalidate();
        },
        setHiddenFacilities(hidden: ReadonlySet<FacilityKind>) {
            if (disposed) return;
            visibility.setHidden(hidden, reducedMotion.matches);
            updateDetailOpacity();
            invalidate();
        },
        showBehavior(next?: SpatialScene, animate = false) {
            if (!disposed && behavior.set(next, animate)) invalidate();
        },
        showLandmarks(visible: boolean) {
            if (disposed) return;
            const initial = landmarksVisible === undefined;
            const immediate = initial || reducedMotion.matches;
            landmarksVisible = visible;
            visibility.set('wheel', visible, immediate);
            // A prepared model is already resident. No late arrival to fade in.
            if (visible && !landmark && scenery.landmark) mountLandmark(scenery.landmark);
            if (landmark) visibility.set('landmark', visible, immediate);
            updateDetailOpacity();
            invalidate();
            if (landmark) {
                if (immediate) syncFloorQueries();
                return;
            }
            if (!visible) {
                landmarkRequest?.abort();
                landmarkRequest = undefined;
            } else if (region.landmark && !landmarkRequest) {
                const request = new AbortController();
                landmarkRequest = request;
                void loadLandmark(region, request.signal).then((geometry) => {
                    if (!geometry || request.signal.aborted) return;
                    mountLandmark(createLandmark(geometry, world([0, 0, 0]), lowestY));
                    visibility.set('landmark', false, true);
                    visibility.set('landmark', true, reducedMotion.matches, initial ? 220 : undefined);
                    updateDetailOpacity();
                    syncFloorQueries();
                    invalidate();
                }).catch((error: unknown) => {
                    if (!request.signal.aborted) console.warn('Landmark geometry unavailable:', error);
                }).finally(() => {
                    if (landmarkRequest === request) landmarkRequest = undefined;
                });
            }
        },
        playMechanisms(playing: boolean) {
            if ((!mechanisms && !region.landmark?.rotors?.length) || mechanismPlayback === playing) return;
            if (playing) {
                mechanisms?.restart();
                landmark?.restart();
            }
            mechanismPlayback = playing;
            invalidate();
        },
        portalArrow: (bearing: [number, number]) => projectPortalArrow(bearing, camera.matrixWorldInverse, arrowProjection),
        markerPixelOccluded: terrainHidesPixel,
        markerTargetOccluded(left: number, top: number, size: number, depth: number) {
            const x = left + size / 2, y = top + size / 2, radius = size * 0.32;
            return terrainHidesPixel(x, y, depth) && terrainHidesPixel(x - radius, y, depth) &&
                terrainHidesPixel(x + radius, y, depth) && terrainHidesPixel(x, y - radius, depth) &&
                terrainHidesPixel(x, y + radius, depth);
        },
        hoveredMarker,
        drawMarkerSprites(count: number, draw: (add: DrawMarker) => void) {
            if (disposed || !count) return;
            const context = renderer.getContext() as WebGL2RenderingContext;
            if (context.isContextLost()) return;
            // The shared sprite atlas draws directly into Three's multisampled framebuffer.
            renderer.resetState();
            try {
                const markerSprites = graphics.sprites ??= CanvasSpriteBatch.withDepth(context);
                markerSprites.begin(canvas.width, canvas.height, renderer.getPixelRatio(), count);
                draw(addMarkerSprite);
                markerSprites.end();
            } finally {
                renderer.resetState();
            }
        },
        releaseMarkerSprite(key: HTMLElement) {
            if (spriteKeys.delete(key)) graphics.sprites?.release(key);
        },
        zoom,
        resetView() {
            if (cancelNavigation) return;
            detachTracker();
            setElevationSlice(null);
            focus(null);
            defaultFraming = true;
            defaultArrival = undefined;
            const to = getStraightView(null);
            startMotion({ from: readView(), to, start: performance.now(), straight: true, remember: true });
            invalidate();
        },
        navigate(next: Region, destination: Destination, signal: AbortSignal, targetCamera?: LayerCamera) {
            if (disposed || signal.aborted || reducedMotion.matches) return Promise.resolve(undefined);
            cancelNavigation?.();
            const from = readView();
            const nextFrame = createLayerFrame(regionBounds(next), next.level);
            const nextOrigin = nextFrame.origin.toArray();
            let translation = world(nextOrigin);
            if (next.scene !== region.scene || nextFrame.gap !== gap) {
                // Align independent frames at paired entrances or the menu's screen-side anchor.
                const entrance = nextFrame.world(destination.arrival ?? nextOrigin);
                const anchor = destination.departure && destination.arrival
                    ? world(destination.departure)
                    : from.target.clone().addScaledVector(new Vector3().setFromMatrixColumn(camera.matrixWorld, 0),
                        (camera.right - camera.left) / from.zoom * 0.65);
                translation = anchor.sub(entrance);
            }
            const bounds = showPreview(next, nextFrame, translation);
            const center = bounds.getCenter(new Vector3());
            const nextSize = bounds.getSize(new Vector3());
            const nextSpan = Math.max(nextSize.x, nextSize.y, nextSize.z);
            const nextWorld = (point: Position) => nextFrame.world(point).add(translation);
            const fit = targetCamera
                ? () => ({ eye: nextWorld(targetCamera.eye), target: nextWorld(targetCamera.target), zoom: frameHeight / targetCamera.height })
                : () => regionFit(next, nextWorld, destination.arrival);
            const to = fit();
            const crossing = from.target.distanceTo(to.target) / (frameHeight / from.zoom);
            const duration = 400 + 420 * Math.min(1, crossing / 2);
            const zoomArc = Math.min(1.1, crossing * .55);
            const far = camera.far;
            camera.far = Math.max(far, from.eye.distanceTo(center) + nextSpan * 2,
                to.eye.distanceTo(overviewTarget) + span * 2);
            camera.updateProjectionMatrix();
            const wasEnabled = controls.enabled;
            controls.enabled = false;
            return new Promise<RegionView | undefined>((resolve) => {
                const abort = () => {
                    signal.removeEventListener('abort', abort);
                    cancelNavigation = undefined;
                    motion = undefined;
                    if (!disposed) {
                        controls.enabled = wasEnabled;
                        camera.far = far;
                        clearPreview();
                        fadeSource(1);
                        setFlightBlur();
                        applyView(from, 'handoff');
                        if (revealStart === undefined) stopFloorWarmup = warmFloors();
                        invalidate();
                    }
                    resolve(undefined);
                };
                stopFloorWarmup();
                cancelNavigation = abort;
                signal.addEventListener('abort', abort, { once: true });
                startMotion({
                    from, to, start: performance.now(),
                    navigation: {
                        fit, duration, zoomArc,
                        finish: (view) => {
                            previewDestination = next;
                            resolve({
                                eye: nextFrame.game(view.eye.clone().sub(translation)),
                                target: nextFrame.game(view.target.clone().sub(translation)),
                                height: frameHeight / view.zoom, automatic: !targetCamera,
                            });
                        },
                        blur: { fastFrames: 0 },
                    },
                });
                invalidate();
            });
        },
        takePreparedRegion(next: Region) {
            if (previewDestination !== next) return;
            const geometries = previewGeometries;
            previewGeometries = undefined;
            previewDestination = undefined;
            return geometries;
        },
        open(position?: Position, view?: RegionView, options?: { reveal?: boolean }) {
            defaultFraming = !view || Boolean(view.automatic);
            defaultArrival = position;
            if (view) {
                const target = world(view.target);
                applyView({ eye: view.eye ? world(view.eye) : target.clone().add(offset), target, zoom: frameHeight / view.height },
                    view.eye ? 'handoff' : 'script');
            } else {
                refitDefault();
            }
            reveal(options?.reveal);
            invalidate();
        },
        restore(view: LayerView, options?: { reveal?: boolean; arrival?: Position }) {
            // A different nonlinear frame can change both the angle and scale of a saved pose.
            const refit = Boolean(gap && gap.cameraFrameVersion !== view.cameraFrameVersion);
            defaultFraming = refit && view.floor === null;
            defaultArrival = defaultFraming ? options?.arrival : undefined;
            activeFloor = view.floor;
            automaticFloorReset = false;
            overview = !refit && view.overview ? restoreCamera(view.overview) : view.floor !== null ? readView() : undefined;
            eligibleOverview = Boolean(!refit && view.overview) || eligiblePose;
            updateFloorAppearance();
            updateConnections(activeFloor);
            const pose = refit
                ? view.floor === null ? regionFit(region, world, defaultArrival) : getStraightView(view.floor)
                : restoreCamera(view);
            applyView(pose, 'handoff');
            reveal(options?.reveal);
            invalidate();
        },
        deferRemembering() {
            // Locator arrivals and shared point previews keep the previous manual snapshot in storage.
            eligiblePose = eligibleOverview = false;
        },
        snapshotView, snapshotRememberedView,
        snapshotLiveCamera: () => saveCamera(readView()),
        onViewChange(listener: () => void) {
            events.on('viewchange', listener);
            return () => events.off('viewchange', listener);
        },
        paint() {
            cancelAnimationFrame(frame);
            render(performance.now());
        },
        locate(position: Position) {
            detachTracker();
            moveTo(world(position), Math.max(camera.zoom, 2, motion?.to.zoom ?? 0));
        },
        focusPlace(position: Position, pushIn = false) {
            detachTracker();
            camera.updateMatrixWorld();
            const center = world(position).applyMatrix4(camera.matrixWorldInverse);
            const radius = pushIn ? Math.min(placeRadius, frameHeight / camera.zoom * 0.28) : placeRadius;
            // A zoom cap relative to the whole scene can keep a point in a large scene far away.
            if (pushIn) {
                manualMaxZoom = Math.max(manualMaxZoom, frameHeight / (2 * radius));
                syncZoomCeiling();
            }
            // Frame the surroundings of a site without a separate floor mesh.
            const bounds = new Box3().setFromCenterAndSize(center, new Vector3(2 * radius, 2 * radius, 0));
            const { target, zoom } = fitProjectedBounds(bounds, getInsets(), camera, manualMaxZoom);
            moveTo(target, zoom, !pushIn);
        },
        floorCenter: (id: number) => floors.get(id)?.geometry.boundingBox?.getCenter(new Vector3()),
        setHeatmap(raster: Raster | undefined) {
            if (disposed || (raster && raster.scene.levelId !== region.level) || raster === heatmapRaster) return;
            heatmapRaster = raster;
            heatmap.setRaster(raster);
            if (raster) heatmapFloor ??= createFadingFloorMaterial(elevationOrigin, outgoingOpacity, undefined, heatmap);
            updateFloorAppearance();
            invalidate();
        },
        afterRender(callback: (time: number, state: AnnotationFrame) => void, pick: PickMarker) {
            if (!disposed) {
                onRender = callback;
                pickMarker = pick;
                invalidate();
            }
            return () => {
                if (onRender === callback) {
                    onRender = undefined;
                    pickMarker = undefined;
                    hoveredMarker(true);
                }
            };
        },
        dispose(retain = false) {
            if (disposed) return;
            disposed = true;
            themeBlend.dispose();
            detachListeners.clear();
            gestureListeners.clear();
            clearManualTimers();
            cancelTrackerWork();
            trackerTerrain.cancel();
            window.clearTimeout(zoomEndTimer);
            cancelNavigation?.();
            onRender = undefined;
            pickMarker = undefined;
            cancelAnimationFrame(frame);
            canvas.removeEventListener('webglcontextrestored', restoreMarkerContext);
            canvas.removeEventListener('pointerdown', pointerDown, true);
            canvas.removeEventListener('pointermove', pointerMove);
            canvas.removeEventListener('wheel', pointerWheel, true);
            canvas.removeEventListener('pointerleave', pointerLeave);
            canvas.removeEventListener('lostpointercapture', lostCapture);
            canvas.removeEventListener('click', pointerClick);
            canvas.ownerDocument.removeEventListener('pointermove', pointerDrag, true);
            canvas.ownerDocument.removeEventListener('pointerup', pointerUp, true);
            canvas.ownerDocument.removeEventListener('pointercancel', pointerCancel, true);
            window.removeEventListener('blur', cancelPointers);
            reducedMotion.removeEventListener('change', invalidate);
            observer.disconnect();
            insetObserver?.disconnect();
            stopWatchingInsets();
            window.removeEventListener('resize', resize);
            window.removeEventListener('scroll', cacheCanvasRect, true);
            controls.dispose();
            for (const id of pointers.keys()) {
                if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
            }
            pointers.clear();
            clearPreview();
            floorQueries.dispose();
            landmarkRequest?.abort();
            scene.remove(behavior.group, trackerCursor.group);
            behavior.dispose();
            trackerCursor.dispose();
            if (basePass) {
                if (base) base.customDepthMaterial = undefined;
                scene.remove(basePass.overlay);
                basePass.materials.dispose();
                basePass = undefined;
            }
            heatmap.setRaster(undefined);
            heatmapFloor?.material.dispose();
            for (const key of spriteKeys) graphics.sprites?.release(key);
            spriteKeys.clear();
            if (retain && sharedGraphics) {
                scenery.shadowsReady = !renderer.shadowMap.needsUpdate && !elevationSlice && activeFloor === null &&
                    outgoingOpacity === 1 && !motion?.navigation;
                if (landmark) {
                    scene.remove(landmark.group);
                    landmark.restart();
                }
                mechanisms?.restart();
                mechanisms?.fade(1);
                facilities.fade(1, new Map());
                solidFloor.setOpacity(1);
                mutedFloor.opacity = mutedOpacity;
                let order = 0;
                for (const mesh of floors.values()) {
                    mesh.material = solidFloor.material;
                    mesh.visible = mesh.castShadow = mesh.receiveShadow = true;
                    mesh.customDepthMaterial = undefined;
                    mesh.renderOrder = -1 / ++order;
                }
                renderer.renderLists.dispose();
                graphics.scenery = scenery;
            } else scenery.dispose();
            if (!sharedGraphics) graphics.dispose();
        },
    };
}

export type MapScene = ReturnType<typeof createScene>;
