import {
    Box3, BufferAttribute, BufferGeometry, Color, DirectionalLight, DoubleSide,
    Group, HemisphereLight, Matrix4, Mesh, MeshStandardMaterial, OrthographicCamera, Quaternion, Raycaster, Scene,
    Vector2, Vector3, WebGLRenderer, type Intersection,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh';
import { Evented } from 'leaflet';
import { getActiveThemeSwitch } from '@/platform/theme';
import type { ZoomMap } from '@/pages/scale/scale';
import type { WorldView } from '@/store/viewState';
import type { FacilityKind, Geometry, Position, Terrain } from './region';
import { worldElevation, type WorldRegion } from './world';
import { elevationColor } from './elevation';
import { worldZDirection } from './floorMesh';
import { createFacilityLayer } from './facilityScene';
import { createOrbitControls } from './orbitControls';
import { createThemeBlend } from './themeBlend';
import styles from './layers.module.scss';

const padding = 200;
const gap = 145;
// Suiming's scene has an independent origin. This is its approximate center
// in map02 coordinates, taken from the overview's directional map cue.
const suimingCenter: Position = [575, 250, -900];
const eyeDirection = new Vector3(.1, 1.13, .83).normalize();
class ZoomEvents extends Evented {}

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
        suiming.y = main.y + suimingCenter[1] - main.origin[1] - (suiming.center.y - suiming.origin[1]);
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
        elevationColor((positions[i + 1] + origin - min) / span, color).toArray(colors.array, i);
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
            positions[p + i + 1] = y - origin[1];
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
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    return geometry;
}

export interface WorldLabel {
    subregion: string;
    x: number;
    y: number;
    inDepthRange: boolean;
    visible: boolean;
    priority: number;
}

export function createWorldScene(host: HTMLDivElement, regions: WorldRegion[], mode: 'mesh', regionKey: string,
    onEnter: (subregion: string) => void,
    onLabels: (positions: WorldLabel[], width: number, height: number) => void,
    onHover: (subregion?: string) => void,
    initialView?: WorldView, onViewChange?: () => void, pickLabel?: (x: number, y: number) => string | undefined) {
    if (!regions.length || regions.some((region) => region.regionKey !== regionKey))
        throw new Error('The mesh overview requires a single region');
    const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    const canvas = renderer.domElement;
    canvas.dataset.worldCanvas = '';
    host.append(canvas);
    const scene = new Scene();
    const fill = new HemisphereLight('#fcfbf8', '#475567', 2.05);
    const key = new DirectionalLight('#fff4db', 2.25);
    key.position.set(-2400, 3900, -1200);
    scene.add(fill, key);
    const markerColor = '#d3a650';
    type Surface = Mesh<BufferGeometry, MeshStandardMaterial>;
    const areas = arrange(regions).flatMap((board) => board.regions.map((region) => {
        const holder = new Group();
        holder.position.set(board.x, board.y, board.z);
        scene.add(holder);
        const world = ([x, y, z]: Position) => new Vector3(
            x - board.origin[0] + board.x, y - board.origin[1] + board.y,
            (z - board.origin[2]) * worldZDirection + board.z);
        const box = new Box3().setFromPoints([world(region.bounds.min), world(region.bounds.max)]);
        const anchor = box.getCenter(new Vector3());
        anchor.y = box.max.y + 55;
        return {
            region, origin: board.origin, world, holder, box, anchor,
            label: { subregion: region.subregion, x: 0, y: 0, inDepthRange: false, visible: false, priority: 0 },
            terrain: undefined as Terrain | undefined,
            surface: undefined as Surface | undefined,
        };
    }));
    const labels = areas.map(({ label }) => label);
    const byId = new Map(areas.map((area) => [area.region.subregion, area]));
    const commonElevation = worldElevation(regions);
    let normalized = true;
    const connections = areas.flatMap(({ region, world }) => (region.connections ?? []).map((link) => ({
        ...link, positions: link.positions.map((point) => world(point).toArray()),
        apex: link.apex === undefined ? undefined : world([0, link.apex, 0]).y,
    })));
    const bridgeDay = new Color(styles.bridgeDay);
    const bridgeNight = new Color(styles.bridgeNight);
    const bridgeInk = new Color();
    let dark = host.ownerDocument.documentElement.dataset.theme === 'dark';
    let appliedMix = dark ? 1 : 0;
    const themeBlend = createThemeBlend();
    const facilities = createFacilityLayer(connections, (point) => new Vector3(...point), new Map(), 1,
        dark ? bridgeNight : bridgeDay, appliedMix);
    facilities.focus(null);
    scene.add(facilities.group);
    const mechanismSegments: number[] = [];
    const forward = new Vector3(0, 0, 1);
    for (const { region, world } of areas) for (const item of region.mechanismPaths ?? []) {
        const path = 'path' in item ? item.path : (() => {
            const axis = new Vector3(...item.axis).normalize();
            const turn = new Vector3();
            const rotation = new Quaternion().setFromUnitVectors(forward, axis);
            const center = new Vector3(...item.center);
            return Array.from({ length: 65 }, (_, index) => {
                const angle = index * Math.PI / 32;
                return turn.set(item.radius * Math.cos(angle), item.radius * Math.sin(angle), 0)
                    .applyQuaternion(rotation).add(center).toArray();
            });
        })();
        for (let i = 1; i < path.length; i++) mechanismSegments.push(...world(path[i - 1]), ...world(path[i]));
    }
    const mechanismLine = mechanismSegments.length
        ? new LineSegments2(new LineSegmentsGeometry().setPositions(mechanismSegments),
            new LineMaterial({ color: '#a3f2ef', linewidth: 1.5, dashed: true, dashSize: 4, gapSize: 2 }))
        : undefined;
    if (mechanismLine) {
        mechanismLine.computeLineDistances();
        scene.add(mechanismLine);
    }
    const allBounds = new Box3();
    for (const { box } of areas) allBounds.union(box);
    const extent = allBounds.getSize(new Vector3()).length();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 1, extent * 5);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const controls = createOrbitControls(camera, canvas, motion);
    controls.minPolarAngle = .11;
    controls.maxPolarAngle = Math.PI * .45;
    controls.maxZoom = 14;
    camera.position.copy(allBounds.getCenter(controls.target)).addScaledVector(eyeDirection, extent * 1.35);
    controls.update();
    camera.updateMatrixWorld();
    const overviewSize = allBounds.clone().applyMatrix4(camera.matrixWorldInverse).getSize(new Vector3());
    const events = new ZoomEvents();
    let zoomEndTimer: number | undefined;
    let width = 0, height = 0, pixelRatio = 0, frame = 0, hoverFrame = 0, zoomBefore = camera.zoom;
    let paused = false;
    let triangles = -1;
    let previousDashScale = 0;
    let hovered: string | undefined;
    let hasPointer = false, hoverDirty = false;
    const pointer = new Vector2();
    const ndc = new Vector2();
    let gesture = false;
    let press: { id: number; x: number; y: number } | undefined;
    type Pose = { center: Vector3; zoom: number };
    let flight: { from: Pose; to: Pose; start: number; duration: number; done?: () => void } | undefined;
    const ray = new Raycaster();
    ray.firstHitOnly = true;
    const targets: Surface[] = [];
    const hits: Intersection[] = [];
    const warmQueue = new Set<BufferGeometry>();
    let cancelWarm: (() => void) | undefined;
    const projected = new Vector3();
    const previousView = new Matrix4();
    const previousProjection = new Matrix4();
    const viewBounds = new Box3();
    const viewSize = new Vector3(), viewCenter = new Vector3(), pan = new Vector3(), upDirection = new Vector3();
    const flightCenter = new Vector3(), cameraDelta = new Vector3();

    function invalidate() {
        if (paused || frame) return;
        if (hoverFrame) {
            cancelAnimationFrame(hoverFrame);
            hoverFrame = 0;
        }
        frame = requestAnimationFrame(render);
    }
    function pose(): Pose { return { center: controls.target.clone(), zoom: camera.zoom }; }
    function apply(center: Vector3, zoom: number) {
        camera.position.add(cameraDelta.subVectors(center, controls.target));
        controls.target.copy(center);
        camera.zoom = clampZoom(zoom);
        camera.updateProjectionMatrix();
        controls.update();
    }
    function fitZoom(size: Vector3) {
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
        return { center: center.applyMatrix4(camera.matrixWorld), zoom };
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
    const stopFlight = () => {
        const previous = flight;
        flight = undefined;
        previous?.done?.();
    };
    function startFlight(to: Pose, duration: number, done?: () => void) {
        stopFlight();
        controls.enableDamping = false;
        controls.update();
        controls.enableDamping = !motion.matches;
        if (motion.matches) {
            apply(to.center, to.zoom);
            done?.();
            invalidate();
            return;
        }
        flight = { from: pose(), to, duration, start: performance.now(), done };
        invalidate();
    }
    function scheduleWarm() {
        if (paused || cancelWarm || !warmQueue.size) return;
        const buildNext = () => {
            cancelWarm = undefined;
            for (const geometry of warmQueue) {
                warmQueue.delete(geometry);
                if (geometry.boundsTree) continue;
                geometry.boundsTree = new MeshBVH(geometry, { indirect: true });
                break;
            }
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
        if (label) return label;
        ndc.set(u * 2 - 1, 1 - v * 2);
        ray.setFromCamera(ndc, camera);
        const selected = ray.intersectObjects(targets, false, hits)[0]?.object.userData.subregion as string | undefined;
        hits.length = 0;
        return selected;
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
        for (const { region, surface } of areas) {
            const selected = region.subregion === hovered;
            if (surface) {
                surface.material.emissive.set(selected ? markerColor : '#000000');
                surface.material.emissiveIntensity = selected ? .3 : .16;
            }
        }
        invalidate();
    }
    function render(time: number) {
        frame = 0;
        const wasFlying = !!flight;
        if (flight) {
            const current = flight;
            const t = Math.max(0, Math.min(1, (time - current.start) / current.duration));
            const p = t * t * (3 - 2 * t);
            apply(flightCenter.lerpVectors(current.from.center, current.to.center, p),
                current.from.zoom * (current.to.zoom / current.from.zoom) ** p);
            if (t >= 1) stopFlight();
        } else controls.update();
        camera.updateMatrixWorld();
        limitPan();
        const cameraMoved = !previousView.equals(camera.matrixWorldInverse) ||
            !previousProjection.equals(camera.projectionMatrix);
        if (cameraMoved) {
            previousView.copy(camera.matrixWorldInverse);
            previousProjection.copy(camera.projectionMatrix);
            onViewChange?.();
        }
        const dashScale = Math.max(.65, height * camera.zoom / extent);
        if (dashScale !== previousDashScale) {
            previousDashScale = dashScale;
            facilities.scaleDashes(dashScale);
            if (mechanismLine) mechanismLine.material.dashScale = dashScale;
        }
        for (const { anchor, box, label } of areas) {
            projected.copy(anchor).project(camera);
            const x = (projected.x + 1) * width / 2, y = (1 - projected.y) * height / 2;
            label.x = x;
            label.y = y;
            label.inDepthRange = Math.abs(projected.z) < 1;
            label.visible = label.inDepthRange && x > 34 && x < width - 34 && y > 86 && y < height - 100;
            label.priority = box.max.x - box.min.x + (label.subregion === hovered ? 10000 : 0);
        }
        onLabels(labels, width, height);
        // Use the same bounds as the newly projected labels when the camera moves.
        if (hoverDirty || cameraMoved || wasFlying) updateHover();
        const mix = themeBlend.update(dark, getActiveThemeSwitch(), time, motion.matches);
        if (mix !== appliedMix) {
            facilities.setBridgeColor(bridgeInk.lerpColors(bridgeDay, bridgeNight, mix));
            facilities.setThemeMix(mix);
            appliedMix = mix;
        }
        renderer.render(scene, camera);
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
        if (flight || themeBlend.animating) invalidate();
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
            apply(new Vector3(...initialView.target), initialView.zoom);
        } else if (!previousHeight || (!flight && previousZoom <= previousMin + 1e-6)) {
            const { center, zoom } = fit(allBounds);
            apply(center, zoom);
        } else if (!flight) apply(controls.target, previousZoom / previousMin * controls.minZoom);
        invalidate();
    }
    const pointers = new Set<number>();
    const down = (event: PointerEvent) => {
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
    const cancel = (event: PointerEvent) => { pointers.delete(event.pointerId); press = undefined; };
    const up = (event: PointerEvent) => {
        const clicked = pointers.size === 1 && press?.id === event.pointerId &&
            Math.hypot(press.x - event.clientX, press.y - event.clientY) <= 6;
        cancel(event);
        if (!clicked || flight) return;
        const selected = hit(event.clientX, event.clientY);
        if (selected) onEnter(selected);
    };
    const leave = () => { hasPointer = false; highlight(); };
    const beginGesture = () => {
        gesture = true;
        stopFlight();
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
    motion.addEventListener('change', updateMotion);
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
            const next = { center: controls.target.clone(), zoom: clampZoom(2 ** level) };
            if (options?.animate) startFlight(next, 240);
            else { stopFlight(); apply(next.center, next.zoom); invalidate(); }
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
        if (paused === value) return;
        paused = value;
        if (paused) {
            observer.disconnect();
            stopFlight();
            hasPointer = false;
            highlight();
            window.clearTimeout(zoomEndTimer);
            cancelAnimationFrame(frame);
            cancelAnimationFrame(hoverFrame);
            frame = hoverFrame = 0;
            cancelWarm?.();
            cancelWarm = undefined;
        } else {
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
            return width ? { target: controls.target.toArray(), zoom: camera.zoom } : undefined;
        },
        setNormalizedElevation(value: boolean) {
            if (value === normalized) return;
            normalized = value;
            for (const { region, origin, surface } of areas) {
                if (surface) colorTerrain(surface.geometry, origin[1], normalized ? commonElevation : region.elevation);
            }
            invalidate();
        },
        setHiddenFacilities(hidden: ReadonlySet<FacilityKind>) {
            facilities.setHidden(hidden);
            if (mechanismLine) mechanismLine.visible = !hidden.has('mechanism');
            invalidate();
        },
        setBridgeTheme(nextDark: boolean) {
            if (dark === nextDark) return;
            dark = nextDark;
            invalidate();
        },
        readyTerrain: (subregion: string) => byId.get(subregion)?.terrain,
        addTerrain(subregion: string, terrain: Terrain) {
            const area = byId.get(subregion);
            if (!area || area.terrain) return;
            const geometry = meshGeometry(terrain.batches, area.origin, normalized ? commonElevation : area.region.elevation);
            // The orbit can expose back faces on steep NavMesh slopes even when their normals point up.
            const surface = new Mesh(geometry, new MeshStandardMaterial({ side: DoubleSide, vertexColors: true, roughness: .82 }));
            surface.userData.subregion = subregion;
            surface.raycast = (raycaster, hits) => {
                if (!raycaster.ray.intersectsBox(area.box)) return;
                geometry.boundsTree ??= new MeshBVH(geometry, { indirect: true });
                acceleratedRaycast.call(surface, raycaster, hits);
            };
            area.holder.add(surface);
            surface.updateWorldMatrix(true, false);
            area.terrain = terrain;
            area.surface = surface;
            targets.push(surface);
            warmQueue.add(geometry);
            scheduleWarm();
            scheduleHover();
            invalidate();
        },
        focus(_regionKey: string | null) {
            highlight();
            startFlight(fit(allBounds), 350);
        },
        enter(subregion: string, signal: AbortSignal) {
            const area = byId.get(subregion);
            if (!area || signal.aborted || motion.matches) return Promise.resolve();
            return new Promise<void>((resolve) => {
                stopFlight();
                controls.enabled = false;
                const abort = () => stopFlight();
                signal.addEventListener('abort', abort, { once: true });
                startFlight(fit(area.box), 420, () => {
                    signal.removeEventListener('abort', abort);
                    controls.enabled = true;
                    resolve();
                });
            });
        },
        dispose() {
            setPaused(true);
            themeBlend.dispose();
            observer.disconnect();
            window.removeEventListener('resize', resize);
            window.removeEventListener('scroll', scheduleHover, true);
            motion.removeEventListener('change', updateMotion);
            controls.dispose();
            warmQueue.clear();
            facilities.dispose();
            mechanismLine?.geometry.dispose();
            mechanismLine?.material.dispose();
            for (const { surface } of areas) {
                surface?.geometry.dispose();
                surface?.material.dispose();
            }
            renderer.dispose();
            renderer.forceContextLoss();
            canvas.remove();
        },
    };
}

export type WorldScene = ReturnType<typeof createWorldScene>;
