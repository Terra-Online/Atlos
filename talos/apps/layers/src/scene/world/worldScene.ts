import { VisibilityFade } from '../shared/visibilityFade.ts';
import {
    Box3, BufferAttribute, BufferGeometry, Color, DirectionalLight,
    Group, HemisphereLight, Matrix4, Mesh, OrthographicCamera, Raycaster, Scene,
    Vector2, Vector3, WebGLRenderer, type Intersection,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { acceleratedRaycast, estimateMemoryInBytes, MeshBVH } from 'three-mesh-bvh';
import { ZoomEvents } from '../region/zoomEvents.ts';
import { getActiveThemeSwitch } from '@/platform/theme';
import type { ZoomMap } from '@/services/map/types';
import type { LayerCamera, WorldView } from '@/store/viewState';
import type { FacilityKind, Geometry, Position, Region, Terrain } from '../../model/region';
import { canRetainGraphics, expireGraphics } from '../../model/retention.ts';
import { worldElevation, type WorldRegion } from '../../model/world';
import { elevationColor } from '../../model/elevation';
import { defaultCameraDirection, createWorldTerrainMaterial, heightScale, indexedNormals, projectLayerPoint, unprojectLayerPoint,
    setMeshBounds, worldZDirection, type WorldTerrainMaterial } from '../region/floorMesh';
import { createFacilityLayer } from '../elements/facilityScene';
import { createOrbitControls, createOrbitInterpolation } from '../region/orbitControls';
import { createThemeBlend } from '../shared/themeBlend';
import { wheelOrientation, wheelPath } from '../elements/mechanismPath';
import { createWorldTrigger, type TriggerCache } from './worldTrigger';
import { fitRegionCamera, type FramingLayout } from '../region/regionFraming.ts';
import styles from '../../styles/tokens.module.scss';

const padding = 200;
const gap = 145;
// Suiming's scene has an independent origin. This is its approximate center
// in map02 coordinates, taken from the overview's directional map cue.
const suimingCenter: Position = [575, 250, -900];
const eyeDirection = new Vector3(.1, 1.13, .83).normalize();

function arrange(regions: WorldRegion[]) {
    const boxes = new Map<string, { bounds: Box3; regions: WorldRegion[] }>();
    for (const region of regions) {
        let entry = boxes.get(region.scene);
        if (!entry) boxes.set(region.scene, entry = { bounds: new Box3(), regions: [] });
        entry.regions.push(region);
        entry.bounds.expandByPoint(new Vector3(...region.bounds.min)).expandByPoint(new Vector3(...region.bounds.max));
    }
    const boards = [...boxes.values()].map(({ bounds, regions }) => {
        const center = bounds.getCenter(new Vector3());
        const size = bounds.getSize(new Vector3());
        const origin: Position = [center.x, bounds.min.y, center.z];
        return { origin, center, regions, width: size.x + 2 * padding, depth: size.z + 2 * padding, x: 0, y: 0, z: 0 };
    }).sort((a, b) => b.width * b.depth - a.width * a.depth);
    const [right, left, ...insets] = boards;
    if (!left) return boards;
    const insetWidth = insets.reduce((sum, board) => sum + board.width, 0) + gap * Math.max(0, insets.length - 1);
    const leftWidth = Math.max(left.width, insetWidth);
    left.x = leftWidth / 2;
    left.z = left.depth / 2;
    right.x = leftWidth + gap + right.width / 2;
    right.z = right.depth / 2;
    let x = (leftWidth - insetWidth) / 2;
    for (const board of insets) {
        board.x = x + board.width / 2;
        board.z = left.depth + gap + board.depth / 2;
        x += board.width + gap;
    }
    const centerX = (leftWidth + gap + right.width) / 2;
    const centerZ = Math.max(...boards.map(({ z, depth }) => z + depth / 2)) / 2;
    for (const board of boards) {
        board.x -= centerX;
        board.z -= centerZ;
    }
    const main = boards.find((board) => board.regions.some(({ scene }) => scene === 'map02'));
    const suiming = boards.find((board) => board.regions.some(({ subregion }) => subregion === 'WL_16'));
    if (main && suiming && main !== suiming) {
        suiming.x = main.x + suimingCenter[0] - main.origin[0];
        suiming.y = main.y + (suimingCenter[1] - main.origin[1] - (suiming.center.y - suiming.origin[1])) * heightScale;
        suiming.z = main.z + (suimingCenter[2] - main.origin[2]) * worldZDirection;
    }
    return boards;
}

function colorTerrain(geometry: BufferGeometry, origin: number, [min, max]: [number, number]) {
    const { array: positions } = geometry.getAttribute('position');
    const colors = geometry.getAttribute('color') as BufferAttribute;
    const span = Math.max(1, max - min);
    const color = new Color();
    for (let i = 0; i < positions.length; i += 3) {
        elevationColor((positions[i + 1] / heightScale + origin - min) / span, color).toArray(colors.array, i);
    }
    colors.needsUpdate = true;
}

function meshGeometry(parts: readonly Geometry[], origin: Position, elevation: [number, number]) {
    const positions = new Float32Array(parts.reduce((total, part) => total + part.positions.length, 0));
    const IndexArray = positions.length / 3 <= 0xffff ? Uint16Array : Uint32Array;
    const indices = new IndexArray(parts.reduce((total, part) => total + part.indices.length, 0));
    let p = 0, k = 0;
    for (const source of parts) {
        for (let i = 0; i < source.positions.length; i += 3) {
            const y = source.positions[i + 1];
            positions[p + i] = source.positions[i] - origin[0];
            positions[p + i + 1] = (y - origin[1]) * heightScale;
            positions[p + i + 2] = (source.positions[i + 2] - origin[2]) * worldZDirection;
        }
        const base = p / 3;
        for (let i = 0; i < source.indices.length; i += 3) {
            indices[k++] = source.indices[i] + base;
            indices[k++] = source.indices[i + 2] + base;
            indices[k++] = source.indices[i + 1] + base;
        }
        p += source.positions.length;
    }
    const geometry = new BufferGeometry()
        .setAttribute('position', new BufferAttribute(positions, 3)).setIndex(new BufferAttribute(indices, 1));
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(positions.length), 3));
    colorTerrain(geometry, origin[1], elevation);
    geometry.setAttribute('normal', new BufferAttribute(indexedNormals(positions, indices), 3));
    setMeshBounds(geometry, positions);
    return geometry;
}

type Prepared = { terrain: Terrain; geometry: BufferGeometry };
type Overview = { regions: WorldRegion[]; pieces: Map<string, Prepared>; triggers: TriggerCache; normalized: boolean };
let recent: (Overview & { cancel: () => void }) | undefined;

function takeOverview(regions: WorldRegion[]) {
    const saved = recent;
    recent = undefined;
    saved?.cancel();
    // The manifest objects also bind board origins, ordering and both elevation ranges.
    if (saved && saved.regions.length === regions.length && saved.regions.every((region, i) => regions[i] === region))
        return saved;
    return undefined;
}

function rememberOverview(overview: Overview) {
    recent?.cancel();
    recent = undefined;
    if (!overview.pieces.size) return;
    // Count raw terrain once (batches share a buffer), merged attributes and both kinds of BVH.
    const raw = new Set<ArrayBufferLike>();
    let bytes = 0;
    for (const { terrain, geometry } of overview.pieces.values()) {
        for (const { positions, indices } of terrain.batches) raw.add(positions.buffer).add(indices.buffer);
        if (geometry.boundsTree) bytes += estimateMemoryInBytes(geometry.boundsTree);
        else {
            bytes += geometry.index!.array.byteLength;
            for (const attribute of Object.values(geometry.attributes)) bytes += attribute.array.byteLength;
        }
    }
    for (const buffer of raw) bytes += buffer.byteLength;
    for (const { board } of overview.triggers.values()) bytes += estimateMemoryInBytes(board.tree) + board.faceOwner.length * 8;
    if (bytes <= 80 * 1024 * 1024) {
        recent = { ...overview, cancel: expireGraphics(() => { recent = undefined; }) };
    }
}

export interface WorldLabel {
    subregion: string;
    x: number;
    y: number;
    inDepthRange: boolean;
    visible: boolean;
    priority: number;
    opacity: number;
}

type Pose = { eye: Vector3; target: Vector3; zoom: number };
type FlightStatus = 'finished' | 'aborted';
type Entry = { status: 'finished'; view: LayerCamera & { automatic: boolean } } | { status: 'aborted' };
const smooth = (progress: number) => progress * progress * (3 - 2 * progress);

function createMechanismPaths(region: WorldRegion, world: (point: Position) => Vector3) {
    const segments: number[] = [];
    for (const item of region.mechanismPaths ?? []) {
        const path = 'path' in item ? item.path.map(world) : wheelPath(world(item.center), wheelOrientation(item.axis), item.radius);
        for (let i = 1; i < path.length; i++) segments.push(...path[i - 1], ...path[i]);
    }
    if (!segments.length) return;
    const line = new LineSegments2(new LineSegmentsGeometry().setPositions(segments),
        new LineMaterial({ color: styles.mechanismPath, linewidth: 1.5, dashed: true, dashSize: 4, gapSize: 2, transparent: true }));
    line.computeLineDistances();
    return line;
}

export function createWorldScene(host: HTMLDivElement, regions: WorldRegion[], mode: 'mesh', regionKey: string,
    onEnter: (subregion: string) => void,
    onLabels: (positions: WorldLabel[], width: number, height: number) => void,
    onHover: (subregion?: string) => void,
    initialView?: WorldView, onViewChange?: () => void, pickLabel?: (x: number, y: number) => string | undefined,
    getFramingLayout?: (region: Region) => FramingLayout) {
    if (!regions.length || regions.some((region) => region.regionKey !== regionKey))
        throw new Error('The mesh overview requires a single region');
    const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    const canvas = renderer.domElement;
    canvas.dataset.worldCanvas = '';
    host.append(canvas);
    const scene = new Scene();
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = false;
    const sky = new HemisphereLight();
    const key = new DirectionalLight();
    const fill = new DirectionalLight();
    const themeColors = (day: string, night: string) => [new Color(day), new Color(night)] as const;
    const skyColors = themeColors(styles.skyDay, styles.skyNight);
    const groundColors = themeColors(styles.groundDay, styles.groundNight);
    const keyColors = themeColors(styles.keyDay, styles.keyNight);
    const fillColors = themeColors(styles.overviewFillDay, styles.overviewFillNight);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -.00015;
    key.shadow.normalBias = 2;
    fill.position.set(1, .55, .6);
    scene.add(sky, key, key.target, fill);
    const bridgeDay = new Color(styles.bridgeDay);
    const bridgeNight = new Color(styles.bridgeNight);
    const bridgeInk = new Color();
    let dark = host.ownerDocument.documentElement.dataset.theme === 'dark';
    let appliedMix = -1;
    const themeBlend = createThemeBlend();
    const saved = takeOverview(regions);
    const trigger = createWorldTrigger(scheduleHover, saved?.triggers);
    type Surface = Mesh<BufferGeometry, WorldTerrainMaterial['material']>;
    const areas = arrange(regions).flatMap((board) => board.regions.map((region) => {
        const holder = new Group();
        holder.position.set(board.x, board.y, board.z);
        scene.add(holder);
        const sourceOrigin = new Vector3(...board.origin);
        const world = (point: Position) => projectLayerPoint(point, sourceOrigin).add(holder.position);
        const box = new Box3().setFromPoints([world(region.bounds.min), world(region.bounds.max)]);
        const anchor = box.getCenter(new Vector3());
        anchor.y = box.max.y + 55;
        const source = (point: Vector3) => unprojectLayerPoint(point.clone().sub(holder.position), sourceOrigin);
        const facilities = createFacilityLayer(region.connections ?? [], world, new Map(), heightScale,
            dark ? bridgeNight : bridgeDay, dark ? 1 : 0);
        facilities.focus(null);
        const mechanismLine = createMechanismPaths(region, world);
        scene.add(facilities.group);
        if (mechanismLine) scene.add(mechanismLine);
        return {
            region, origin: board.origin, world, source, holder, box, anchor, facilities, mechanismLine,
            label: { subregion: region.subregion, x: 0, y: 0, inDepthRange: false, visible: false, priority: 0, opacity: 1 },
            terrain: undefined as Terrain | undefined,
            surface: undefined as Surface | undefined,
            shading: undefined as WorldTerrainMaterial | undefined,
            opacity: 1, hover: 0, dim: 0, fromHover: 0, fromDim: 0,
        };
    }));
    const labels = areas.map(({ label }) => label);
    const byId = new Map(areas.map((area) => [area.region.subregion, area]));
    const commonElevation = worldElevation(regions);
    let normalized = true;
    const visibility = new VisibilityFade();
    const allBounds = new Box3();
    for (const { box } of areas) allBounds.union(box);
    const worldSize = allBounds.getSize(new Vector3());
    const extent = Math.max(1, worldSize.length());
    const legacyExtent = Math.max(1, Math.hypot(worldSize.x, worldSize.y / heightScale, worldSize.z));
    allBounds.getCenter(key.target.position);
    key.position.copy(key.target.position).addScaledVector(new Vector3(-.62, 1, -.42), extent);
    const shadowCamera = key.shadow.camera;
    shadowCamera.position.copy(key.position);
    shadowCamera.lookAt(key.target.position);
    shadowCamera.updateMatrixWorld();
    const shadowBounds = allBounds.clone().applyMatrix4(shadowCamera.matrixWorldInverse).expandByScalar(12);
    Object.assign(shadowCamera, {
        left: shadowBounds.min.x, right: shadowBounds.max.x, bottom: shadowBounds.min.y, top: shadowBounds.max.y,
        near: Math.max(.1, -shadowBounds.max.z), far: -shadowBounds.min.z,
    });
    shadowCamera.updateProjectionMatrix();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 1, extent * 5);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const controls = createOrbitControls(camera, canvas, motion);
    controls.maxZoom = 14;
    camera.position.copy(allBounds.getCenter(controls.target)).addScaledVector(eyeDirection, extent * 1.35);
    controls.update();
    camera.updateMatrixWorld();
    const overviewSize = allBounds.clone().applyMatrix4(camera.matrixWorldInverse).getSize(new Vector3());
    const events = new ZoomEvents();
    let zoomEndTimer: number | undefined;
    let width = 0, height = 0, pixelRatio = 0, frame = 0, hoverFrame = 0, zoomBefore = camera.zoom;
    let paused = false, disposed = false;
    let triangles = -1;
    let previousDashScale = 0;
    let hovered: string | undefined;
    let hasPointer = false, hoverDirty = false;
    const pointer = new Vector2();
    const ndc = new Vector2();
    let gesture = false;
    let press: { id: number; x: number; y: number } | undefined;
    const pointers = new Set<number>();
    function resetPointers() {
        pointers.clear();
        press = undefined;
        gesture = false;
    }
    type Transfer = { area: string; leaving?: boolean; finishPose?: () => Pose; done?: (status: FlightStatus) => void };
    let flight: ({ from: Pose; to: Pose; start: number; duration: number } & Partial<Transfer>) | undefined;
    let hoverStart: number | undefined;
    let holdingEntry = false;
    let transferOverview: Pose | undefined;
    const ray = new Raycaster();
    ray.firstHitOnly = true;
    const targets: Surface[] = [];
    const hits: Intersection[] = [];
    const warmQueue = new Set<BufferGeometry>();
    let warmFirst: BufferGeometry | undefined;
    let cancelWarm: (() => void) | undefined;
    let shadowDirty = false;
    let hasTerrainShadows = false;
    let shadowTimer: ReturnType<typeof setTimeout> | undefined;
    const projected = new Vector3();
    const previousView = new Matrix4();
    const previousProjection = new Matrix4();
    const viewBounds = new Box3();
    const viewSize = new Vector3(), viewCenter = new Vector3(), pan = new Vector3(), upDirection = new Vector3();
    const animated = { eye: new Vector3(), target: new Vector3(), zoom: 1 };
    const interpolateOrbit = createOrbitInterpolation();

    function invalidate() {
        if (paused || frame) return;
        if (hoverFrame) {
            cancelAnimationFrame(hoverFrame);
            hoverFrame = 0;
        }
        frame = requestAnimationFrame(render);
    }
    function pose(): Pose { return { eye: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom }; }
    function apply({ eye, target, zoom }: Pose, scripted = false) {
        camera.position.copy(eye);
        controls.target.copy(target);
        camera.zoom = zoom;
        camera.updateProjectionMatrix();
        if (!scripted) {
            controls.update();
            return;
        }
        // OrbitControls clamps orthographic zoom even while input is disabled.
        const { minZoom, maxZoom } = controls;
        controls.minZoom = Math.min(minZoom, zoom);
        controls.maxZoom = Math.max(maxZoom, zoom);
        try {
            controls.update();
        } finally {
            controls.minZoom = minZoom;
            controls.maxZoom = maxZoom;
        }
    }
    function panPose(target: Vector3, zoom: number): Pose {
        return { eye: camera.position.clone().sub(controls.target).add(target), target, zoom };
    }
    function viewPose(view: WorldView): Pose {
        const target = new Vector3(...view.target);
        // Older snapshots used the same board offsets with unscaled heights.
        const legacy = view.version === undefined && view.eye === undefined && view.height === undefined;
        if (legacy) target.y *= heightScale;
        const zoom = view.height ? extent / view.height : legacy ? view.zoom * extent / legacyExtent : view.zoom;
        return view.eye ? { eye: new Vector3(...view.eye), target, zoom } : panPose(target, zoom);
    }
    function fitRegionPose(area: typeof areas[number]): Pose {
        const fitBox = area.box.clone();
        for (const portal of area.region.portals ?? []) fitBox.expandByPoint(area.world(portal));
        const target = fitBox.getCenter(new Vector3());
        const size = fitBox.getSize(new Vector3());
        const span = Math.max(1, size.x, size.y, size.z);
        const eye = target.clone().addScaledVector(defaultCameraDirection(area.region.level), span * 2);
        const fitCamera = camera.clone();
        fitCamera.position.copy(eye);
        fitCamera.lookAt(target);
        fitCamera.updateMatrixWorld();
        fitBox.applyMatrix4(fitCamera.matrixWorldInverse).getSize(size);
        const viewHeight = Math.max(size.y, size.x * Math.max(1, height) / Math.max(1, width), 1) / .82;
        return { eye, target, zoom: extent / viewHeight };
    }
    function fitZoom(size: Vector3) {
        if (!width || !height) return 1;
        const horizontalMargin = width < 680 ? Math.min(90, width * .28) : width * .16;
        const portrait = width < 680 && height > width;
        return Math.min(
            (camera.right - camera.left) * (1 - horizontalMargin / width) / Math.max(1, size.x),
            (camera.top - camera.bottom) * (portrait ? .69 : .82) / Math.max(1, size.y), controls.maxZoom);
    }
    function fit(bounds: Box3): Pose {
        camera.updateMatrixWorld();
        const view = viewBounds.copy(bounds).applyMatrix4(camera.matrixWorldInverse);
        const center = view.getCenter(new Vector3());
        const zoom = clampZoom(fitZoom(view.getSize(viewSize)));
        if (width < 680 && height > width) {
            // Leave space for the region rail and the controls above the bottom drawer.
            center.x -= (camera.right - camera.left) * .032 / zoom;
            center.y -= (camera.top - camera.bottom) * .075 / zoom;
        }
        return panPose(center.applyMatrix4(camera.matrixWorld), zoom);
    }
    const clampZoom = (zoom: number) => Math.max(controls.minZoom, Math.min(controls.maxZoom, zoom));
    function limitPan() {
        viewBounds.copy(allBounds).applyMatrix4(camera.matrixWorldInverse);
        viewBounds.getCenter(viewCenter);
        viewBounds.getSize(viewSize);
        const spanX = (camera.right - camera.left) / camera.zoom;
        const spanY = (camera.top - camera.bottom) / camera.zoom;
        // A little slack keeps the fitted overview and the outermost labels
        // movable, while the screen-space bounds prevent dragging past them.
        const limitX = Math.max(spanX * .05, (viewSize.x - spanX) / 2 + spanX * .19);
        const limitY = Math.max(spanY * .09, (viewSize.y - spanY) / 2 + spanY * .19);
        const x = viewCenter.x - Math.max(-limitX, Math.min(limitX, viewCenter.x));
        const y = viewCenter.y - Math.max(-limitY, Math.min(limitY, viewCenter.y));
        if (!x && !y) return;
        pan.setFromMatrixColumn(camera.matrixWorld, 0).multiplyScalar(x)
            .addScaledVector(upDirection.setFromMatrixColumn(camera.matrixWorld, 1), y);
        controls.target.add(pan);
        camera.position.add(pan);
        camera.updateMatrixWorld();
    }
    function flushShadows() {
        clearTimeout(shadowTimer);
        shadowTimer = undefined;
        if (paused || !shadowDirty) return;
        shadowDirty = false;
        renderer.shadowMap.needsUpdate = true;
        invalidate();
    }
    function markShadows(firstVisible = false) {
        shadowDirty = true;
        if (paused) return;
        if (firstVisible && !hasTerrainShadows) {
            hasTerrainShadows = true;
            flushShadows();
        } else if (!flight) {
            clearTimeout(shadowTimer);
            shadowTimer = setTimeout(flushShadows, 130);
        }
    }
    function restoreShadows() {
        shadowDirty = true;
        flushShadows();
    }
    function fadeArea(area: typeof areas[number], opacity: number) {
        if (opacity === area.opacity) return;
        area.opacity = opacity;
        if (area.surface) {
            if (area.surface.castShadow !== (opacity === 1)) markShadows(opacity === 1);
            area.surface.visible = opacity > .001;
            area.surface.castShadow = opacity === 1;
            area.shading?.setOpacity(opacity);
        }
        updateFacilityOpacity(area);
    }
    function updateFacilityOpacity(area: typeof areas[number]) {
        area.facilities.fade(area.opacity, visibility.opacity);
        if (area.mechanismLine) {
            const alpha = area.opacity * (visibility.opacity.get('mechanism') ?? 1);
            area.mechanismLine.material.opacity = alpha;
            area.mechanismLine.material.depthWrite = alpha === 1;
            area.mechanismLine.visible = alpha > 0;
        }
    }
    function settleFlight(status: FlightStatus) {
        const previous = flight;
        if (!previous) return;
        flight = undefined;
        if (status === 'aborted') resetPointers();
        if (status === 'aborted' && previous.area) {
            if (transferOverview) apply(transferOverview, true);
            for (const area of areas) fadeArea(area, 1);
        }
        if (previous.leaving || status === 'aborted') transferOverview = undefined;
        flushShadows();
        trigger.setPaused(paused);
        scheduleWarm();
        previous.done?.(status);
        scheduleHover();
        invalidate();
    }
    const stopFlight = () => settleFlight('aborted');

    function startFlight(to: Pose, duration: number, options?: Transfer) {
        stopFlight();
        resetPointers();
        controls.clearDamping();
        flight = { from: pose(), to, duration, start: performance.now(), ...options };
        clearTimeout(shadowTimer);
        shadowTimer = undefined;
        cancelWarm?.();
        cancelWarm = undefined;
        trigger.setPaused(true);
        prioritizeWarm(options?.area);
        if (motion.matches) paint();
        invalidate();
    }
    function prioritizeWarm(subregion?: string) {
        const geometry = subregion && byId.get(subregion)?.surface?.geometry;
        if (geometry && warmQueue.has(geometry)) warmFirst = geometry;
        if (!flight) scheduleWarm();
    }
    function scheduleWarm() {
        if (paused || flight || cancelWarm || !warmQueue.size) return;
        const buildNext = () => {
            cancelWarm = undefined;
            if (paused || flight) return;
            const geometry = warmFirst && warmQueue.has(warmFirst) ? warmFirst : warmQueue.values().next().value;
            warmFirst = undefined;
            if (!geometry) return;
            warmQueue.delete(geometry);
            geometry.boundsTree ??= new MeshBVH(geometry, { indirect: true, targetLeafSize: 48 });
            scheduleHover();
            scheduleWarm();
        };
        if (typeof requestIdleCallback === 'function') {
            const id = requestIdleCallback(buildNext, { timeout: 250 });
            cancelWarm = () => cancelIdleCallback(id);
        } else {
            const id = window.setTimeout(buildNext, 16);
            cancelWarm = () => clearTimeout(id);
        }
    }
    function hit(x: number, y: number) {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const u = (x - rect.left) / rect.width, v = (y - rect.top) / rect.height;
        if (u < 0 || u >= 1 || v < 0 || v >= 1) return;
        const label = pickLabel?.(u * width, v * height);
        if (label) {
            prioritizeWarm(label);
            return label;
        }
        ndc.set(u * 2 - 1, 1 - v * 2);
        ray.setFromCamera(ndc, camera);
        const selected = ray.intersectObjects(targets, false, hits)[0]?.object.userData.subregion as string | undefined;
        hits.length = 0;
        if (selected) {
            prioritizeWarm(selected);
            return selected;
        }
        const owner = trigger.pick(ray);
        if (owner && byId.get(owner)!.opacity > 0) {
            prioritizeWarm(owner);
            return owner;
        }
        return undefined;
    }
    function scheduleHover() {
        if (paused || !hasPointer || gesture || flight) return;
        hoverDirty = true;
        if (frame || hoverFrame) return;
        hoverFrame = requestAnimationFrame(() => {
            hoverFrame = 0;
            updateHover();
        });
    }
    function updateHover() {
        hoverDirty = false;
        if (hasPointer && !gesture && !flight) highlight(hit(pointer.x, pointer.y));
    }
    function highlight(subregion?: string) {
        if (hovered === subregion) return;
        hovered = subregion;
        onHover(subregion);
        canvas.style.cursor = hovered ? 'pointer' : '';
        for (const area of areas) {
            area.fromHover = area.hover;
            area.fromDim = area.dim;
        }
        hoverStart = performance.now();
        invalidate();
    }
    function render(time: number) {
        frame = 0;
        if (visibility.animating) {
            visibility.update(time, motion.matches);
            for (const area of areas) updateFacilityOpacity(area);
        }
        const wasFlying = !!flight;
        let finished = false;
        if (flight) {
            const current = flight;
            const t = motion.matches ? 1 : Math.max(0, Math.min(1, (time - current.start) / current.duration));
            const p = smooth(t);
            if (t === 1) apply(current.finishPose?.() ?? current.to, Boolean(current.area));
            else {
                interpolateOrbit(animated.eye, animated.target, current.from, current.to, p);
                animated.zoom = current.from.zoom * (current.to.zoom / current.from.zoom) ** p;
                apply(animated, Boolean(current.area));
            }
            if (current.area) for (const area of areas) fadeArea(area,
                area.region.subregion === current.area ? 1 : current.leaving ? p : 1 - p);
            finished = t >= 1;
        } else if (!holdingEntry) controls.update();
        camera.updateMatrixWorld();
        if (!wasFlying && !holdingEntry) limitPan();
        if (hoverStart !== undefined) {
            const t = motion.matches ? 1 : Math.max(0, Math.min(1, (time - hoverStart) / 180));
            const p = smooth(t);
            for (const area of areas) {
                const selected = hovered === area.region.subregion;
                area.hover = area.fromHover + (Number(selected) - area.fromHover) * p;
                area.dim = area.fromDim + (Number(Boolean(hovered) && !selected) - area.fromDim) * p;
                if (area.shading) {
                    area.shading.uniforms.hover.value = area.hover;
                    area.shading.uniforms.dim.value = area.dim;
                }
            }
            if (t >= 1) hoverStart = undefined;
        }
        const cameraMoved = !previousView.equals(camera.matrixWorldInverse) ||
            !previousProjection.equals(camera.projectionMatrix);
        if (cameraMoved) {
            previousView.copy(camera.matrixWorldInverse);
            previousProjection.copy(camera.projectionMatrix);
            if (!holdingEntry && !flight?.area) onViewChange?.();
        }
        const dashScale = Math.max(.65, height * camera.zoom / extent);
        if (dashScale !== previousDashScale) {
            previousDashScale = dashScale;
            for (const { facilities, mechanismLine } of areas) {
                facilities.scaleDashes(dashScale);
                if (mechanismLine) mechanismLine.material.dashScale = dashScale;
            }
        }
        for (const { anchor, box, label, opacity, dim } of areas) {
            projected.copy(anchor).project(camera);
            const x = (projected.x + 1) * width / 2, y = (1 - projected.y) * height / 2;
            label.x = x;
            label.y = y;
            label.inDepthRange = Math.abs(projected.z) < 1;
            label.visible = label.inDepthRange && x > 34 && x < width - 34 && y > 86 && y < height - 100;
            label.opacity = opacity * (1 - .4 * dim);
            label.priority = box.max.x - box.min.x + (label.subregion === hovered ? 10000 : 0);
        }
        onLabels(labels, width, height);
        // Use the same bounds as the newly projected labels when the camera moves.
        if (hoverDirty || cameraMoved || wasFlying) updateHover();
        const mix = themeBlend.update(dark, getActiveThemeSwitch(), time, motion.matches);
        if (mix !== appliedMix) {
            bridgeInk.lerpColors(bridgeDay, bridgeNight, mix);
            sky.color.lerpColors(...skyColors, mix);
            sky.groundColor.lerpColors(...groundColors, mix);
            sky.intensity = .96 - .28 * mix;
            key.color.lerpColors(...keyColors, mix);
            key.intensity = 2.35 - .95 * mix;
            fill.color.lerpColors(...fillColors, mix);
            fill.intensity = .48 + .14 * mix;
            for (const { facilities, shading } of areas) {
                facilities.setBridgeColor(bridgeInk);
                facilities.setThemeMix(mix);
                if (shading) shading.uniforms.themeMix.value = mix;
            }
            appliedMix = mix;
        }
        if (finished) flushShadows();
        renderer.render(scene, camera);
        if (finished) settleFlight('finished');
        if (triangles !== renderer.info.render.triangles) {
            triangles = renderer.info.render.triangles;
            canvas.dataset.triangles = String(triangles);
        }
        if (zoomBefore !== camera.zoom) {
            zoomBefore = camera.zoom;
            window.clearTimeout(zoomEndTimer);
            zoomEndTimer = window.setTimeout(() => events.fire('zoomend'), 120);
            events.fire('zoom');
        }
        if (flight || hoverStart !== undefined || themeBlend.animating || visibility.animating) invalidate();
    }
    function paint() {
        if (paused || !width || !height) return;
        cancelAnimationFrame(frame);
        render(performance.now());
    }
    function resize() {
        if (paused) return;
        scheduleHover();
        const nextWidth = host.clientWidth, nextHeight = host.clientHeight;
        const nextRatio = Math.min(window.devicePixelRatio, 2);
        if (!nextWidth || !nextHeight || (width === nextWidth && height === nextHeight && pixelRatio === nextRatio)) return;
        const previousHeight = height;
        const previousMin = controls.minZoom;
        const previousZoom = camera.zoom;
        width = nextWidth;
        height = nextHeight;
        const half = extent / 2;
        camera.left = -half * width / height;
        camera.right = -camera.left;
        camera.top = half;
        camera.bottom = -half;
        controls.minZoom = fitZoom(overviewSize);
        if (pixelRatio !== nextRatio) renderer.setPixelRatio(pixelRatio = nextRatio);
        renderer.setSize(width, height, false);
        camera.updateProjectionMatrix();
        if (!previousHeight && initialView) {
            const initial = viewPose(initialView);
            controls.minZoom = Math.min(controls.minZoom, initial.zoom);
            controls.maxZoom = Math.max(controls.maxZoom, initial.zoom);
            apply(initial);
        } else if (!previousHeight || (!flight && previousZoom <= previousMin + 1e-6)) {
            apply(fit(allBounds));
        } else if (!flight) apply({ ...pose(), zoom: clampZoom(previousZoom / previousMin * controls.minZoom) });
        invalidate();
    }
    const down = (event: PointerEvent) => {
        if (paused) return;
        pointers.add(event.pointerId);
        press = event.button === 0 && pointers.size === 1
            ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
    };
    const move = (event: PointerEvent) => {
        if (press && Math.hypot(press.x - event.clientX, press.y - event.clientY) > 6) press = undefined;
        if (event.pointerType === 'touch') return;
        hasPointer = true;
        pointer.set(event.clientX, event.clientY);
        scheduleHover();
    };
    const cancel = (event: PointerEvent) => {
        pointers.delete(event.pointerId);
        if (press?.id === event.pointerId) press = undefined;
    };
    const up = (event: PointerEvent) => {
        const clicked = pointers.size === 1 && press?.id === event.pointerId &&
            Math.hypot(press.x - event.clientX, press.y - event.clientY) <= 6;
        cancel(event);
        if (!clicked) return;
        const selected = hit(event.clientX, event.clientY);
        if (selected) onEnter(selected);
    };
    const leave = () => { hasPointer = false; highlight(); };
    const beginGesture = () => {
        stopFlight();
        gesture = true;
        transferOverview = undefined;
        highlight();
    };
    const endGesture = () => { gesture = false; invalidate(); scheduleHover(); };
    const updateMotion = () => { controls.enableDamping = !motion.matches; invalidate(); };
    controls.addEventListener('start', beginGesture);
    controls.addEventListener('end', endGesture);
    controls.addEventListener('change', invalidate);
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', cancel);
    canvas.addEventListener('pointerleave', leave);
    canvas.addEventListener('webglcontextrestored', restoreShadows);
    motion.addEventListener('change', updateMotion);
    window.addEventListener('pointerup', cancel);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', resetPointers);
    window.addEventListener('resize', resize);
    window.addEventListener('scroll', scheduleHover, { passive: true, capture: true });
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();

    const zoom = Object.assign(events, {
        options: { zoomSnap: 0 },
        getZoom: () => Math.log2(camera.zoom),
        getMinZoom: () => Math.log2(controls.minZoom),
        getMaxZoom: () => Math.log2(controls.maxZoom),
        setZoom(level: number, options?: { animate?: boolean }) {
            if (flight?.done) return;
            transferOverview = undefined;
            const next = { ...pose(), zoom: clampZoom(2 ** level) };
            if (options?.animate) startFlight(next, 240);
            else { stopFlight(); apply(next); invalidate(); }
        },
        zoomIn(delta: number) { this.setZoom(this.getZoom() + delta, { animate: true }); },
        zoomOut(delta: number) { this.setZoom(this.getZoom() - delta, { animate: true }); },
        dragging: {
            enabled: () => controls.enabled,
            enable: () => { if (!flight?.done) controls.enabled = true; },
            disable: () => { controls.enabled = false; },
        },
    }) satisfies ZoomMap;

    function setPaused(value: boolean) {
        if (disposed) return;
        if (value) resetPointers();
        if (paused === value) return;
        paused = value;
        trigger.setPaused(paused || Boolean(flight));
        if (paused) {
            observer.disconnect();
            stopFlight();
            holdingEntry = false;
            if (transferOverview) apply(transferOverview);
            transferOverview = undefined;
            for (const area of areas) fadeArea(area, 1);
            hasPointer = false;
            highlight();
            window.clearTimeout(zoomEndTimer);
            cancelAnimationFrame(frame);
            cancelAnimationFrame(hoverFrame);
            frame = hoverFrame = 0;
            cancelWarm?.();
            cancelWarm = undefined;
            clearTimeout(shadowTimer);
            shadowTimer = undefined;
        } else {
            flushShadows();
            observer.observe(host);
            resize();
            invalidate();
            scheduleWarm();
        }
    }

    return {
        zoom,
        refresh() { invalidate(); scheduleHover(); },
        setPaused,
        mode,
        snapshotView(): WorldView | undefined {
            if (!width) return;
            const { target, eye, zoom } = transferOverview ?? pose();
            return { target: target.toArray(), eye: eye.toArray(), zoom, height: extent / zoom, version: 2 };
        },
        setNormalizedElevation(value: boolean) {
            if (disposed || value === normalized) return;
            normalized = value;
            for (const { region, origin, surface } of areas) {
                if (surface) colorTerrain(surface.geometry, origin[1], normalized ? commonElevation : region.elevation);
            }
            invalidate();
        },
        setHiddenFacilities(hidden: ReadonlySet<FacilityKind>) {
            visibility.setHidden(hidden, motion.matches);
            for (const area of areas) updateFacilityOpacity(area);
            invalidate();
        },
        setBridgeTheme(nextDark: boolean) {
            if (dark === nextDark) return;
            dark = nextDark;
            invalidate();
        },
        readyTerrain: (subregion: string) => byId.get(subregion)?.terrain ?? saved?.pieces.get(subregion)?.terrain,
        complete() {
            if (!flight) flushShadows();
            trigger.complete();
        },
        addTerrain(subregion: string, terrain: Terrain, level?: string) {
            const area = byId.get(subregion);
            if (disposed || !area || (level && area.region.level !== level) || area.terrain?.binary === terrain.binary) return;
            if (area.surface) {
                area.holder.remove(area.surface);
                targets.splice(targets.indexOf(area.surface), 1);
                warmQueue.delete(area.surface.geometry);
                area.surface.geometry.dispose();
                area.surface.material.dispose();
            }
            const cached = saved?.pieces.get(subregion);
            saved?.pieces.delete(subregion);
            const elevation = normalized ? commonElevation : area.region.elevation;
            const reused = cached?.terrain.binary === terrain.binary ? cached.geometry : undefined;
            const geometry = reused ?? meshGeometry(terrain.batches, area.origin, elevation);
            if (reused && saved?.normalized !== normalized) colorTerrain(geometry, area.origin[1], elevation);
            // The orbit can expose back faces on steep NavMesh slopes even when their normals point up.
            const shading = createWorldTerrainMaterial(area.origin[1]);
            shading.uniforms.themeMix.value = Math.max(0, appliedMix);
            shading.uniforms.hover.value = area.hover;
            shading.uniforms.dim.value = area.dim;
            shading.setOpacity(area.opacity);
            const surface = new Mesh(geometry, shading.material);
            surface.visible = area.opacity > .001;
            surface.castShadow = area.opacity === 1;
            surface.receiveShadow = true;
            surface.userData.subregion = subregion;
            surface.raycast = (raycaster, hits) => {
                if (!surface.visible || !raycaster.ray.intersectsBox(area.box)) return;
                if (!geometry.boundsTree && trigger.has(subregion)) return;
                acceleratedRaycast.call(surface, raycaster, hits);
            };
            area.holder.add(surface);
            surface.updateWorldMatrix(true, false);
            area.terrain = terrain;
            area.surface = surface;
            area.shading = shading;
            trigger.register(subregion, area.region.scene, geometry, surface.matrixWorld);
            targets.push(surface);
            if (!geometry.boundsTree) warmQueue.add(geometry);
            prioritizeWarm(flight?.area ?? hovered);
            markShadows(surface.castShadow);
            scheduleHover();
            invalidate();
        },
        focus(_regionKey: string | null) {
            holdingEntry = false;
            transferOverview = undefined;
            for (const area of areas) fadeArea(area, 1);
            highlight();
            startFlight(fit(allBounds), 350);
        },
        enter(subregion: string, signal: AbortSignal, options?: { targetCamera?: LayerCamera; region?: Region; arrival?: Position }): Promise<Entry> {
            const area = byId.get(subregion);
            if (!area || signal.aborted || paused) return Promise.resolve({ status: 'aborted' });
            stopFlight();
            transferOverview ??= pose();
            highlight();
            const targetCamera = options?.targetCamera;
            const region = options?.region;
            const fitDestination = !targetCamera && region && region.level === area.region.level && getFramingLayout
                ? () => {
                    const framed = fitRegionCamera(region, getFramingLayout(region), area.world, options?.arrival);
                    return { ...framed, zoom: extent / framed.height };
                } : undefined;
            const to = targetCamera
                ? { eye: area.world(targetCamera.eye), target: area.world(targetCamera.target), zoom: extent / targetCamera.height }
                : fitDestination?.() ?? fitRegionPose(area);
            camera.far = Math.max(camera.far, to.eye.distanceTo(allBounds.getCenter(new Vector3())) + extent * 2);
            return new Promise((resolve) => {
                const wasEnabled = controls.enabled;
                controls.enabled = false;
                holdingEntry = true;
                const abort = () => stopFlight();
                signal.addEventListener('abort', abort, { once: true });
                // Layout can change during the flight, including a switch to compact controls.
                startFlight(to, 420, { area: subregion, finishPose: motion.matches ? undefined : fitDestination, done(status) {
                    signal.removeEventListener('abort', abort);
                    controls.enabled = wasEnabled;
                    holdingEntry = status === 'finished';
                    resolve(status === 'finished' ? {
                        status, view: { eye: area.source(camera.position), target: area.source(controls.target),
                            height: (camera.top - camera.bottom) / camera.zoom, automatic: !targetCamera },
                    } : { status });
                } });
            });
        },
        leaveFrom(subregion: string, fromCamera: LayerCamera, targetOverview?: WorldView, signal?: AbortSignal) {
            const area = byId.get(subregion);
            if (!area || paused || signal?.aborted) return;
            stopFlight();
            holdingEntry = false;
            highlight();
            const to = targetOverview ? viewPose(targetOverview) : transferOverview ?? pose();
            transferOverview = to;
            if (!motion.matches) {
                controls.clearDamping();
                camera.far = Math.max(camera.far, area.world(fromCamera.eye).distanceTo(to.target) + extent * 2);
                apply({ eye: area.world(fromCamera.eye), target: area.world(fromCamera.target), zoom: extent / fromCamera.height }, true);
                for (const sibling of areas) fadeArea(sibling, Number(sibling === area));
                holdingEntry = true;
                paint();
                holdingEntry = false;
            }
            return new Promise<FlightStatus>((resolve) => {
                const wasEnabled = controls.enabled;
                controls.enabled = false;
                const abort = () => stopFlight();
                signal?.addEventListener('abort', abort, { once: true });
                startFlight(to, 460, { area: subregion, leaving: true, done(status) {
                    controls.enabled = wasEnabled;
                    signal?.removeEventListener('abort', abort);
                    resolve(status);
                } });
            });
        },
        paint,
        dispose() {
            if (disposed) return;
            setPaused(true);
            disposed = true;
            canvas.removeEventListener('webglcontextrestored', restoreShadows);
            themeBlend.dispose();
            observer.disconnect();
            window.removeEventListener('pointerup', cancel);
            window.removeEventListener('pointercancel', cancel);
            window.removeEventListener('blur', resetPointers);
            window.removeEventListener('resize', resize);
            window.removeEventListener('scroll', scheduleHover, true);
            motion.removeEventListener('change', updateMotion);
            controls.dispose();
            warmQueue.clear();
            const retain = canRetainGraphics() && areas.every(({ terrain, region }) => !terrain || terrain.binary === region.terrain?.binary);
            const triggers = trigger.dispose(retain);
            const pieces = new Map<string, Prepared>();
            key.shadow.dispose();
            for (const { facilities, mechanismLine, surface, terrain, region } of areas) {
                facilities.dispose();
                mechanismLine?.geometry.dispose();
                mechanismLine?.material.dispose();
                surface?.geometry.dispose();
                surface?.material.dispose();
                // dispose() detaches the renderer's GPU buffers. Only transfer CPU data
                // after the previous scene has relinquished exclusive color ownership.
                if (retain && surface && terrain) {
                    pieces.set(region.subregion, {
                        terrain: { binary: terrain.binary, batches: terrain.batches }, geometry: surface.geometry,
                    });
                }
            }
            renderer.dispose();
            renderer.forceContextLoss();
            canvas.remove();
            rememberOverview({ regions, pieces, triggers, normalized });
        },
    };
}

export type WorldScene = ReturnType<typeof createWorldScene>;
