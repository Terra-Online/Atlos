import {
    Box3, BufferGeometry, Color, DirectionalLight, HemisphereLight,
    Matrix4, Mesh, MeshStandardMaterial, OrthographicCamera, Plane,
    Raycaster, Scene, Spherical, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { Evented } from 'leaflet';
import { getActiveThemeSwitch } from '@/platform/theme';
import type { ZoomMap } from '@/pages/scale/scale';
import { useUiPrefsStore } from '@/store/uiPrefs';
import type { LayerCamera, LayerSnapshot, LayerView } from '@/store/viewState';
import type { Sprite } from '@/services/map/core/canvas/canvasMarkerPaint';
import { CanvasSpriteBatch } from '@/services/map/core/canvas/canvasSpriteBatch';
import { loadLandmark, type Destination, type FacilityKind, type Position, type Region } from './region';
import { createLandmark } from './landmarkScene';
import { createFacilityLayer } from './facilityScene';
import { cameraDirection, createFloorGeometry, createFloorMaterial, createFloorSliceMaterials, getFloorFitPoints, heightScale, refineFloorFitBounds,
    worldZDirection } from './floorMesh';
import type { ElevationSlice } from './elevationCursor';
import { createMechanismLayer } from './mechanismScene';
import { anchorClearance, createFloorQueries, createTerrainOcclusion, createTrackerQueryBudget, supportRay } from './terrainOcclusion';
import { createPortalProjection, projectPortalArrow } from './portalArrow';
import { createOrbitControls, createOrbitPivot } from './orbitControls';
import { createBehaviorLayer } from './behaviorLayer';
import type { SpatialScene } from './behaviorScene';
import { createTrackerCamera, trackerZoom, type ManualChannels, type TrackerSample, type TrackerView } from './trackerCamera';
import { createTrackerCursor, trackerIconScale } from './trackerCursor';
import { createTrackerTerrain } from './trackerTerrain';
import { createThemeBlend } from './themeBlend';
import styles from './layers.module.scss';

interface View {
    eye: Vector3;
    target: Vector3;
    zoom: number;
}

export interface RegionView {
    target: Position;
    height: number;
}

interface Navigation {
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

class ZoomEvents extends Evented {}
type PickMarker = (x: number, y: number) => HTMLElement | undefined;
type DrawMarker = (key: HTMLElement, sprite: Sprite, x: number, y: number, alpha: number, depth: number) => void;
type AnnotationFrame = Readonly<{ width: number; height: number; opacity: number; projection: number; markers: number }>;

const flightTiming = { duration: 480, fadeDelay: 40, fadeDuration: 240, blurStart: 45, blurEnd: 290 };
const blurFrameBudget = 7.5;
const mutedOpacity = 0.13;
const placeRadius = 60;
const clickSlop = 6;
const boundsCache = new WeakMap<Region, Box3>();

function regionBounds(region: Region) {
    let bounds = boundsCache.get(region);
    if (!bounds) {
        bounds = new Box3();
        for (const { positions } of region.batches) bounds.union(new Box3().setFromArray(positions));
        boundsCache.set(region, bounds);
    }
    return bounds;
}

function sourcePoint({ x, y, z }: Vector3, origin: Vector3): Position {
    return [x + origin.x, y / heightScale + origin.y, z / worldZDirection + origin.z];
}

function viewPoint([x, y, z]: Position, origin: Vector3) {
    return new Vector3(x - origin.x, (y - origin.y) * heightScale, (z - origin.z) * worldZDirection);
}

export function createScene(host: HTMLDivElement, region: Region, onFloor: (id: number) => void,
    getInsets: () => { left: number; bottom: number }, initialDark = host.ownerDocument.documentElement.dataset.theme === 'dark') {
    const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    const canvas = renderer.domElement;
    canvas.setAttribute('aria-label', 'Regional 3D map');
    canvas.dataset.mapCanvas = '';
    host.appendChild(canvas);

    const scene = new Scene();
    const sky = new HemisphereLight('#f5f8ff', '#8e8a87', 0.94);
    const key = new DirectionalLight('#fff8ed', 2.36);
    key.position.set(-550, 670, 460);
    const fill = new DirectionalLight('#e6f0ff', 0.43);
    fill.position.set(450, 260, -540);
    scene.add(sky, key, fill);

    const bounds = regionBounds(region);
    const origin = bounds.getCenter(new Vector3());
    const lowestY = (bounds.min.y - origin.y) * heightScale;
    const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
    const world = (position: Position) => viewPoint(position, origin);
    let landmark: ReturnType<typeof createLandmark> | undefined;
    const landmarkMeshes: Mesh[] = [];
    let landmarkRequest: AbortController | undefined;
    const mechanisms = region.mechanisms?.length ? createMechanismLayer(region, world, tierById) : undefined;
    if (mechanisms) scene.add(mechanisms.group);
    let mechanismPlayback = false;
    const worldBounds = new Box3();
    const floors = new Map<number, Mesh<BufferGeometry, MeshStandardMaterial>>();
    const opaqueFloor = createFloorMaterial(origin.y);
    const mutedFloor = createFloorMaterial(origin.y, true);
    mutedFloor.opacity = mutedOpacity;
    const fadingFloor = createFloorMaterial(origin.y, true);
    for (const batch of region.batches) {
        const geometry = createFloorGeometry(batch, origin, region.elevation);
        worldBounds.union(geometry.boundingBox!);
        const mesh = new Mesh(geometry, opaqueFloor);
        // Keep the batch order where coplanar opaque shards overlap.
        mesh.renderOrder = -1 / (floors.size + 1);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.floor = batch.id;
        mesh.userData.trackerSupportIndexCount = batch.indices.length;
        floors.set(batch.id, mesh);
        scene.add(mesh);
    }

    const base = floors.get(0);
    let elevationSlice: ElevationSlice | null = null;
    let basePass: { materials: ReturnType<typeof createFloorSliceMaterials>; overlay: Mesh<BufferGeometry, MeshStandardMaterial> }
        | undefined;
    const previewFloors: Mesh<BufferGeometry, MeshStandardMaterial>[] = [];
    let previewMaterial: MeshStandardMaterial | undefined;
    let occludersDirty = true;
    let stopPreviewWarmup: (() => void) | undefined;
    const clearPreview = () => {
        previewMaterial?.dispose();
        previewMaterial = undefined;
        if (!previewFloors.length) return;
        stopPreviewWarmup?.();
        stopPreviewWarmup = undefined;
        occludersDirty = true;
        for (const mesh of previewFloors.splice(0)) {
            scene.remove(mesh);
            mesh.geometry.dispose();
        }
        syncFloorQueries();
        renderer.shadowMap.needsUpdate = true;
    };
    const showPreview = (next: Region, frame: Vector3) => {
        clearPreview();
        const bounds = new Box3();
        previewMaterial = createFloorMaterial(frame.y);
        for (const batch of next.batches) {
            const geometry = createFloorGeometry(batch, frame, next.elevation);
            bounds.union(geometry.boundingBox!);
            const mesh = new Mesh(geometry, previewMaterial);
            mesh.renderOrder = -1 / (floors.size + previewFloors.length + 1);
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            previewFloors.push(mesh);
            scene.add(mesh);
        }
        occludersDirty = true;
        syncFloorQueries();
        stopPreviewWarmup = floorQueries.warm(previewFloors.map(({ geometry }) => geometry));
        renderer.shadowMap.needsUpdate = true;
        return bounds;
    };

    const bridgeDay = new Color(styles.bridgeDay);
    const bridgeNight = new Color(styles.bridgeNight);
    const bridgeInk = new Color();
    const themeBlend = createThemeBlend();
    let dark = initialDark;
    let appliedMix = dark ? 1 : 0;
    const facilities = createFacilityLayer(region.connections, world, tierById, heightScale,
        dark ? bridgeNight : bridgeDay, appliedMix);
    scene.add(facilities.group);
    const updateConnections = (floor: number | null) => {
        mechanisms?.focus(floor, elevationSlice);
        facilities.focus(floor, elevationSlice);
    };
    updateConnections(null);

    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 6000);
    const floorMeshes = Array.from(floors.values());
    const floorQueries = createFloorQueries(floorMeshes);
    const terrain = createTerrainOcclusion(camera, floorQueries);
    floorQueries.warm(floorMeshes.map(({ geometry }) => geometry));
    const syncFloorQueries = () => floorQueries.sync(previewFloors, base && elevationSlice?.sliceBase ? {
        mesh: base, min: (elevationSlice.min - origin.y) * heightScale, max: (elevationSlice.max - origin.y) * heightScale,
    } : null, landmarkMeshes, renderer.localClippingEnabled);
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const controls = createOrbitControls(camera, canvas, reducedMotion);
    const orbitPivot = createOrbitPivot(controls, camera);
    let trackerOrbitPointer: number | undefined;
    const clearOrbitPivot = () => {
        trackerOrbitPointer = undefined;
        orbitPivot.clear();
    };
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.minPolarAngle = 0.12;
    controls.minZoom = 0.3;
    let manualMaxZoom = 16;
    const syncZoomCeiling = () => {
        // Above the manual limit, native controls can hold or reduce the visible zoom.
        controls.maxZoom = Math.max(manualMaxZoom, camera.zoom);
    };
    syncZoomCeiling();
    const size = worldBounds.getSize(new Vector3());
    const span = Math.max(size.x, size.z, size.y);
    camera.far = Math.max(camera.far, span * 4);
    const behavior = createBehaviorLayer(world, 2 * anchorClearance / (camera.far - camera.near));
    scene.add(behavior.group);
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
    const frameHeight = span * 1.35;
    const offset = cameraDirection.clone().multiplyScalar(span * 2);
    const trackerCamera = createTrackerCamera({
        world, span, heightScale, defaultHeading: Math.atan2(-cameraDirection.x, -cameraDirection.z),
        defaultElevation: Math.asin(cameraDirection.y),
    });
    const trackerBudget = createTrackerQueryBudget();
    const trackerTerrain = createTrackerTerrain(floorQueries.sight, floorQueries.support, trackerBudget, floorQueries.captureSight);
    let packetSupport: {
        binding: string | undefined;
        packet: TrackerSample;
        revision: number;
        work?: ReturnType<typeof floorQueries.support>;
    } | undefined;
    const trackerCursor = createTrackerCursor(floorQueries, heightScale, dark);
    const detachListeners = new Set<() => void>();
    const gestureListeners = new Set<() => void>();
    scene.add(trackerCursor.group);
    const overviewTarget = worldBounds.getCenter(new Vector3());
    camera.position.copy(overviewTarget).add(offset);
    controls.target.copy(overviewTarget);
    controls.update();

    let activeFloor: number | null = null;
    let automaticFloorReset = false;
    let overview: View | undefined;
    let eligibleOverview = true;
    let frame = 0;
    let disposed = false;
    let onRender: ((time: number, state: AnnotationFrame) => void) | undefined;
    let pickMarker: PickMarker | undefined;
    let markerSprites: CanvasSpriteBatch | undefined;
    let motion: Motion | undefined;
    const startMotion = (next: Motion) => {
        clearOrbitPivot();
        motion = next;
    };
    let cancelNavigation: (() => void) | undefined;
    let outgoingOpacity = 1;
    const annotationFrame = { width: 0, height: 0, opacity: 1, projection: 0, markers: 0 };
    let hoverDirty = false;
    const updateFloorAppearance = () => {
        const opaque = outgoingOpacity === 1;
        mutedFloor.opacity = mutedOpacity * outgoingOpacity;
        fadingFloor.opacity = outgoingOpacity;
        const slice = basePass && elevationSlice?.sliceBase ? basePass : undefined;
        if (basePass) basePass.overlay.visible = Boolean(slice && outgoingOpacity > 0);
        if (base && basePass) base.customDepthMaterial = slice?.materials.shadow;
        if (slice) {
            slice.materials.muted.opacity = mutedFloor.opacity;
            slice.materials.fading.opacity = outgoingOpacity;
        }
        let batchIndex = 0;
        for (const [id, mesh] of floors) {
            const sliced = mesh === base && slice;
            const muted = elevationSlice ? !sliced && !elevationSlice.activeBatchIds.has(id) :
                activeFloor !== null && activeFloor !== tierById.get(id);
            const castsShadow = !muted && opaque;
            if (mesh.castShadow !== castsShadow) renderer.shadowMap.needsUpdate = true;
            mesh.castShadow = castsShadow;
            mesh.receiveShadow = !muted;
            const wroteDepth = mesh.visible && mesh.material.depthWrite;
            mesh.visible = outgoingOpacity > 0;
            mesh.material = sliced ? (opaque ? sliced.materials.opaque : sliced.materials.fading) :
                muted ? mutedFloor : opaque ? opaqueFloor : fadingFloor;
            batchIndex++;
            mesh.renderOrder = castsShadow ? -1 / batchIndex : 0;
            occludersDirty ||= wroteDepth !== (mesh.visible && mesh.material.depthWrite);
        }
        syncFloorQueries();
    };
    const setElevationSlice = (slice: ElevationSlice | null) => {
        if (disposed || slice === elevationSlice) return;
        elevationSlice = slice;
        if (base && slice?.sliceBase) {
            if (!basePass) {
                const materials = createFloorSliceMaterials(origin.y);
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
        facilities.fade(opacity);
        behavior.fade(opacity);
    };
    const setFlightBlur = (radius = 0) => {
        const filter = radius > 0 ? `blur(${radius}px)` : '';
        if (canvas.style.filter !== filter) canvas.style.filter = filter;
    };
    const restoreMarkerContext = () => {
        markerSprites?.dispose();
        markerSprites = undefined;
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
        eye: sourcePoint(view.eye, origin),
        target: sourcePoint(view.target, origin),
        height: frameHeight / view.zoom,
    });
    const restoreCamera = (view: LayerCamera): View => ({
        eye: world(view.eye),
        target: world(view.target),
        zoom: Math.max(controls.minZoom, Math.min(manualMaxZoom, frameHeight / view.height)),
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
            view: { ...saveCamera(readView()), floor: activeFloor, overview: eligibleOverview && overview ? saveCamera(overview) : undefined },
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
    const applyView = (view: View, source: 'script' | 'manual' | 'tracker' = 'script') => {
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
            camera.position.copy(view.eye);
            controls.target.copy(view.target);
            // Only the tracker can increase zoom above the manual limit.
            camera.zoom = source === 'tracker' ? view.zoom : Math.min(view.zoom, controls.maxZoom);
            syncZoomCeiling();
            camera.updateProjectionMatrix();
            // The last step of a motion can be too small for a controls change event.
            if (!controls.update() && becameEligible) viewChanged();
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
        markerSprites?.add(key, sprite, x, y, alpha * outgoingOpacity, Math.max(-1, depth - nearBias));
    };
    const flightStart = new Spherical();
    const flightEnd = new Spherical();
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
        const animatingLandmark = landmark?.update(time, mechanismPlayback && !cancelNavigation);
        syncFloorQueries();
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
                    ? { status: 'hit', clearance: Math.max(0, world(packet.position).y - hit.value.point.y) / heightScale }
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
            const duration = navigation ? flightTiming.duration : 440;
            const t = reducedMotion.matches ? 1 : Math.max(0, Math.min(1, (time - motion.start) / duration));
            const ease = t * t * (3 - 2 * t);
            if (navigation) {
                const elapsed = t * duration;
                const fade = Math.max(0, Math.min(1, (elapsed - flightTiming.fadeDelay) / flightTiming.fadeDuration));
                fadeSource(1 - fade * fade * (3 - 2 * fade));
                sampleFlightBlur(navigation, time, elapsed);
            }
            if (t >= 1) {
                finish = navigation?.finish;
                motion = undefined;
            }
            const target = animatedView.target.copy(from.target).lerp(to.target, ease);
            const eye = animatedView.eye.copy(from.eye).lerp(to.eye, ease);
            if (navigation) {
                // Keep the orbit radius even when the starting view faces away from the destination.
                flightStart.setFromVector3(eye.copy(from.eye).sub(from.target));
                flightEnd.setFromVector3(eye.copy(to.eye).sub(to.target));
                const turn = flightEnd.theta - flightStart.theta;
                const shortestTurn = Math.atan2(Math.sin(turn), Math.cos(turn));
                eye.setFromSphericalCoords(
                    flightStart.radius + (flightEnd.radius - flightStart.radius) * ease,
                    flightStart.phi + (flightEnd.phi - flightStart.phi) * ease,
                    flightStart.theta + shortestTurn * ease,
                ).add(target);
            }
            animatedView.zoom = from.zoom + (to.zoom - from.zoom) * ease;
            applyView(animatedView, t >= 1 && remember && !trackerView?.follow ? 'manual' : 'script');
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
        if (cameraChanged || occludersDirty || annotationFrame.opacity !== outgoingOpacity) {
            annotationFrame.projection += 1;
            annotationFrame.opacity = outgoingOpacity;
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
            resumeFollow || themeBlend.animating) invalidate();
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
        const inverse = view.matrixWorldInverse;
        const point = new Vector3();
        const prepared: BufferGeometry[] = [];
        for (const { geometry } of meshes) {
            const fitPoints = getFloorFitPoints(geometry);
            if (fitPoints) {
                for (const vertex of fitPoints) projectedBounds.expandByPoint(point.copy(vertex).applyMatrix4(inverse));
                prepared.push(geometry);
                continue;
            }
            const positions = geometry.getAttribute('position');
            for (let i = 0; i < positions.count; i += 1) {
                projectedBounds.expandByPoint(point.fromBufferAttribute(positions, i).applyMatrix4(inverse));
            }
        }
        for (const geometry of prepared) refineFloorFitBounds(geometry, projectedBounds, inverse);
        return fitProjectedBounds(projectedBounds, inset, view);
    };
    const tierMeshes = (tier: number) => [...floors].filter(([id]) => tierById.get(id) === tier).map(([, mesh]) => mesh);
    const getStraightView = (tier: number | null, floor?: Mesh<BufferGeometry>): View => {
        const straight = camera.clone();
        straight.position.copy(overviewTarget).add(offset);
        straight.lookAt(overviewTarget);
        const { target, zoom } = tier === null
            ? fit(floors.values(), undefined, straight)
            : fit(floor ? [floor] : tierMeshes(tier), getInsets(), straight);
        return { eye: target.clone().add(offset), target, zoom };
    };
    const getOverviewView = (meshes: Iterable<Mesh<BufferGeometry>>, center: Vector3, eyeOffset: Vector3, entrance?: Vector3): View => {
        const view = camera.clone();
        view.position.copy(center).add(eyeOffset);
        view.lookAt(center);
        const { target, zoom, size } = fit(meshes, undefined, view);
        if (entrance) {
            const p = entrance.clone().applyMatrix4(view.matrixWorldInverse);
            target.applyMatrix4(view.matrixWorldInverse);
            const marginX = ((view.right - view.left) / zoom - size.x) * 0.32;
            const marginY = ((view.top - view.bottom) / zoom - size.y) * 0.32;
            target.x += Math.max(-marginX, Math.min(marginX, p.x - target.x));
            target.y += Math.max(-marginY, Math.min(marginY, p.y - target.y));
            target.applyMatrix4(view.matrixWorld);
        }
        return { eye: target.clone().add(eyeOffset), target, zoom };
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
        if (mounted && renderer.getPixelRatio() === ratio &&
            canvas.width === Math.floor(width * ratio) && canvas.height === Math.floor(height * ratio)) return;
        camera.top = frameHeight / 2;
        camera.bottom = -camera.top;
        camera.right = camera.top * width / height;
        camera.left = -camera.right;
        if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
        renderer.setSize(width, height, false);
        behavior.resize(ratio, Number.parseFloat(getComputedStyle(host.ownerDocument.documentElement).fontSize) || 16);
        if (motion?.navigation) {
            motion.to = motion.navigation.fit();
        } else if (!mounted || (activeFloor !== null && !trackerCamera.ownsCamera)) {
            const meshes = activeFloor === null ? floors.values() : tierMeshes(activeFloor);
            const { target, zoom } = fit(meshes, activeFloor === null ? undefined : getInsets());
            const next = { eye: camera.position.clone().sub(controls.target).add(target), target, zoom };
            if (motion) motion.to = next;
            else applyView(next);
        }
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

    const focus = (id: number | null, floorId?: number, explicit = true) => {
        clearOrbitPivot();
        if (cancelNavigation) return;
        // An explicit All Floors selection can confirm a previous automatic reset.
        if (id === activeFloor && floorId === undefined && !(explicit && automaticFloorReset)) return;
        if (activeFloor === null && id !== null) {
            overview = readView();
            eligibleOverview = eligiblePose;
        }
        const straight = motion?.straight;
        if (!explicit || (!straight && id === null && !eligibleOverview)) markTemporaryPose();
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
            remember: explicit && Boolean(straight || id !== null || eligibleOverview),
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
    canvas.addEventListener('click', () => {
        const marker = pendingMarker;
        pendingMarker = undefined;
        marker?.click();
    });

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

    const moveTo = (target: Vector3, zoom: number) => {
        if (cancelNavigation) return;
        const from = readView();
        startMotion({
            from,
            to: { eye: from.eye.clone().sub(from.target).add(target), target, zoom },
            start: performance.now(),
            remember: true,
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
        focus, setElevationSlice, world, project, invalidate, invalidateMarkers,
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
            facilities.setHidden(hidden);
            mechanisms?.setPathsVisible(!hidden.has('mechanism'));
            invalidate();
        },
        showBehavior(next?: SpatialScene, animate = false) {
            if (!disposed && behavior.set(next, animate)) invalidate();
        },
        showLandmarks(visible: boolean) {
            if (mechanisms?.showWheelLandmarks(visible)) invalidate();
            if (landmark) {
                if (landmark.group.visible === visible) return;
                landmark.group.visible = visible;
                renderer.localClippingEnabled = visible && landmark.hasClipping;
                syncFloorQueries();
                invalidate();
            } else if (!visible) {
                landmarkRequest?.abort();
                landmarkRequest = undefined;
            } else if (region.landmark && !landmarkRequest) {
                const request = new AbortController();
                landmarkRequest = request;
                void loadLandmark(region, request.signal).then((geometry) => {
                    if (!geometry || request.signal.aborted) return;
                    landmark = createLandmark(geometry, viewPoint([0, 0, 0], origin), lowestY);
                    scene.add(landmark.group);
                    landmark.group.traverse((object) => {
                        if (object instanceof Mesh) landmarkMeshes.push(object);
                    });
                    renderer.localClippingEnabled = landmark.group.visible && landmark.hasClipping;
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
            const context = renderer.getContext() as WebGL2RenderingContext;
            if (!count || context.isContextLost()) return;
            // The shared sprite atlas draws directly into Three's multisampled framebuffer.
            renderer.resetState();
            try {
                markerSprites ??= CanvasSpriteBatch.withDepth(context);
                markerSprites.begin(canvas.width, canvas.height, renderer.getPixelRatio(), count);
                draw(addMarkerSprite);
                markerSprites.end();
            } finally {
                renderer.resetState();
            }
        },
        releaseMarkerSprite(key: HTMLElement) { markerSprites?.release(key); },
        zoom,
        resetView() {
            if (cancelNavigation) return;
            detachTracker();
            focus(null);
            const to = getStraightView(null);
            startMotion({ from: readView(), to, start: performance.now(), straight: true, remember: true });
            invalidate();
        },
        navigate(next: Region, destination: Destination, signal: AbortSignal) {
            if (disposed || signal.aborted || reducedMotion.matches) return Promise.resolve(undefined);
            cancelNavigation?.();
            const from = readView();
            let frame = origin;
            if (next.scene !== region.scene) {
                // Align paired entrances in independent scenes. A menu switch
                // instead brings the new scene in from the right of the view.
                const entrance = regionBounds(next).getCenter(new Vector3());
                if (destination.arrival) entrance.fromArray(destination.arrival);
                const anchor = destination.departure && destination.arrival
                    ? world(destination.departure)
                    : from.target.clone().addScaledVector(new Vector3().setFromMatrixColumn(camera.matrixWorld, 0),
                        (camera.right - camera.left) / from.zoom * 0.65);
                frame = new Vector3(entrance.x - anchor.x, entrance.y - anchor.y / heightScale,
                    entrance.z - anchor.z / worldZDirection);
            }
            const bounds = showPreview(next, frame);
            const center = bounds.getCenter(new Vector3());
            const nextSize = bounds.getSize(new Vector3());
            const nextSpan = Math.max(nextSize.x, nextSize.y, nextSize.z);
            const nextOffset = cameraDirection.clone().multiplyScalar(nextSpan * 2);
            const entrance = destination.arrival && viewPoint(destination.arrival, frame);
            const fit = () => getOverviewView(previewFloors, center, nextOffset, entrance);
            const to = fit();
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
                        applyView(from);
                        invalidate();
                    }
                    resolve(undefined);
                };
                cancelNavigation = abort;
                signal.addEventListener('abort', abort, { once: true });
                startMotion({
                    from, to, start: performance.now(),
                    navigation: {
                        fit,
                        finish: (view) => resolve({ target: sourcePoint(view.target, frame), height: frameHeight / view.zoom }),
                        blur: { fastFrames: 0 },
                    },
                });
                invalidate();
            });
        },
        open(position?: Position, view?: RegionView) {
            if (view) {
                const target = world(view.target);
                applyView({ eye: target.clone().add(offset), target, zoom: frameHeight / view.height });
            } else {
                applyView(getOverviewView(floors.values(), overviewTarget, offset, position && world(position)));
            }
            invalidate();
        },
        restore(view: LayerView) {
            activeFloor = view.floor;
            automaticFloorReset = false;
            overview = view.overview ? restoreCamera(view.overview) : readView();
            eligibleOverview = Boolean(view.overview) || eligiblePose;
            updateFloorAppearance();
            updateConnections(activeFloor);
            applyView(restoreCamera(view));
            invalidate();
        },
        snapshotView, snapshotRememberedView,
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
            moveTo(target, zoom);
        },
        floorCenter: (id: number) => floors.get(id)?.geometry.boundingBox?.getCenter(new Vector3()),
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
        dispose() {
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
            clearPreview();
            floorQueries.dispose();
            landmarkRequest?.abort();
            landmark?.dispose();
            mechanisms?.dispose();
            facilities.dispose();
            behavior.dispose();
            trackerCursor.dispose();
            if (basePass) {
                if (base) base.customDepthMaterial = undefined;
                scene.remove(basePass.overlay);
                basePass.materials.dispose();
                basePass = undefined;
            }
            for (const mesh of floors.values()) mesh.geometry.dispose();
            for (const material of [opaqueFloor, mutedFloor, fadingFloor]) material.dispose();
            markerSprites?.dispose();
            key.shadow.dispose();
            renderer.dispose();
            renderer.forceContextLoss();
            canvas.remove();
        },
    };
}

export type MapScene = ReturnType<typeof createScene>;
