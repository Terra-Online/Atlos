import {
    Box3, BufferAttribute, BufferGeometry, Color, DirectionalLight, DoubleSide,
    Group, HemisphereLight, Mesh, MeshStandardMaterial, OrthographicCamera, Raycaster, Scene,
    Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh';
import { Evented } from 'leaflet';
import type { ZoomMap } from '@/pages/scale/scale';
import type { Geometry, Position, Terrain } from './region';
import type { WorldRegion } from './world';
import { elevationColor } from './elevation';
import { worldZDirection } from './floorMesh';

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

function meshGeometry(parts: readonly Geometry[], origin: Position, elevation: [number, number]) {
    const positions = new Float32Array(parts.reduce((total, part) => total + part.positions.length, 0));
    const indices = new Uint32Array(parts.reduce((total, part) => total + part.indices.length, 0));
    const colors = new Float32Array(positions.length);
    const color = new Color();
    let p = 0, k = 0;
    for (const source of parts) {
        for (let i = 0; i < source.positions.length; i += 3) {
            const y = source.positions[i + 1];
            positions[p + i] = source.positions[i] - origin[0];
            positions[p + i + 1] = y - origin[1];
            positions[p + i + 2] = (source.positions[i + 2] - origin[2]) * worldZDirection;
            elevationColor((y - elevation[0]) / (elevation[1] - elevation[0]), color).toArray(colors, p + i);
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
    geometry.setAttribute('color', new BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    return geometry;
}

export interface WorldLabel {
    subregion: string;
    x: number;
    y: number;
    visible: boolean;
    priority: number;
}

export function createWorldScene(host: HTMLDivElement, regions: WorldRegion[], mode: 'mesh', regionKey: string,
    onEnter: (subregion: string) => void,
    onLabels: (positions: WorldLabel[], width: number, height: number) => void) {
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
            region, origin: board.origin, holder, box, anchor,
            terrain: undefined as Terrain | undefined,
            surface: undefined as Surface | undefined,
        };
    }));
    const byId = new Map(areas.map((area) => [area.region.subregion, area]));
    const allBounds = new Box3();
    for (const { box } of areas) allBounds.union(box);
    const extent = allBounds.getSize(new Vector3()).length();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 1, extent * 5);
    const controls = new OrbitControls(camera, canvas);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    controls.enableDamping = !motion.matches;
    controls.dampingFactor = .23;
    controls.minPolarAngle = .11;
    controls.maxPolarAngle = Math.PI * .45;
    controls.maxZoom = 14;
    controls.zoomToCursor = true;
    camera.position.copy(allBounds.getCenter(controls.target)).addScaledVector(eyeDirection, extent * 1.35);
    controls.update();
    camera.updateMatrixWorld();
    const overviewSize = allBounds.clone().applyMatrix4(camera.matrixWorldInverse).getSize(new Vector3());
    const events = new ZoomEvents();
    let width = 0, height = 0, frame = 0, zoomBefore = camera.zoom;
    let hovered: string | undefined;
    let pointer: Vector2 | undefined;
    let gesture = false;
    let press: { id: number; x: number; y: number } | undefined;
    type Pose = { center: Vector3; zoom: number };
    let flight: { from: Pose; to: Pose; start: number; duration: number; done?: () => void } | undefined;
    const ray = new Raycaster();
    ray.firstHitOnly = true;
    const projected = new Vector3();
    const viewBounds = new Box3();
    const viewSize = new Vector3(), viewCenter = new Vector3(), pan = new Vector3(), upDirection = new Vector3();

    function invalidate() {
        if (!frame) frame = requestAnimationFrame(render);
    }
    function pose(): Pose { return { center: controls.target.clone(), zoom: camera.zoom }; }
    function apply({ center, zoom }: Pose) {
        camera.position.add(center.clone().sub(controls.target));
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
            apply(to);
            done?.();
            invalidate();
            return;
        }
        flight = { from: pose(), to, duration, start: performance.now(), done };
        invalidate();
    }
    function hit(point: Vector2) {
        ray.setFromCamera(point, camera);
        const targets: Surface[] = [];
        for (const { surface } of areas) if (surface) targets.push(surface);
        return ray.intersectObjects(targets, false)[0]?.object.userData.subregion as string | undefined;
    }
    function highlight(subregion?: string) {
        if (hovered === subregion) return;
        hovered = subregion;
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
        if (flight) {
            const current = flight;
            const t = Math.max(0, Math.min(1, (time - current.start) / current.duration));
            const p = t * t * (3 - 2 * t);
            apply({ center: current.from.center.clone().lerp(current.to.center, p),
                zoom: current.from.zoom * (current.to.zoom / current.from.zoom) ** p });
            if (t >= 1) stopFlight();
        } else controls.update();
        camera.updateMatrixWorld();
        limitPan();
        if (pointer && !gesture && !flight) highlight(hit(pointer));
        renderer.render(scene, camera);
        canvas.dataset.triangles = String(renderer.info.render.triangles);
        const labels = areas.map(({ region, anchor, box }) => {
            projected.copy(anchor).project(camera);
            const x = (projected.x + 1) * width / 2, y = (1 - projected.y) * height / 2;
            return { subregion: region.subregion, x, y,
                visible: Math.abs(projected.z) < 1 &&
                    x > 34 && x < width - 34 && y > 86 && y < height - 100,
                priority: box.max.x - box.min.x + (region.subregion === hovered ? 10000 : 0) };
        });
        onLabels(labels, width, height);
        if (zoomBefore !== camera.zoom) {
            zoomBefore = camera.zoom;
            events.fire('zoom');
            if (!flight) events.fire('zoomend');
        }
        if (flight) invalidate();
    }
    function resize() {
        const previousHeight = height;
        const previousMin = controls.minZoom;
        const previousZoom = camera.zoom;
        width = host.clientWidth;
        height = host.clientHeight;
        if (!width || !height) return;
        const half = extent / 2;
        camera.left = -half * width / height;
        camera.right = -camera.left;
        camera.top = half;
        camera.bottom = -half;
        controls.minZoom = fitZoom(overviewSize);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.setSize(width, height, false);
        camera.updateProjectionMatrix();
        if (!previousHeight || (!flight && previousZoom <= previousMin + 1e-6)) apply(fit(allBounds));
        else if (!flight) apply({ center: controls.target, zoom: previousZoom / previousMin * controls.minZoom });
        invalidate();
    }
    const coordinates = (event: PointerEvent) => {
        const rect = canvas.getBoundingClientRect();
        return new Vector2((event.clientX - rect.left) * 2 / rect.width - 1, 1 - (event.clientY - rect.top) * 2 / rect.height);
    };
    const pointers = new Set<number>();
    const down = (event: PointerEvent) => {
        pointers.add(event.pointerId);
        press = event.button === 0 && pointers.size === 1
            ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
    };
    const move = (event: PointerEvent) => {
        if (press && Math.hypot(press.x - event.clientX, press.y - event.clientY) > 6) press = undefined;
        if (event.pointerType !== 'touch') pointer = coordinates(event);
        invalidate();
    };
    const cancel = (event: PointerEvent) => { pointers.delete(event.pointerId); press = undefined; };
    const up = (event: PointerEvent) => {
        const clicked = pointers.size === 1 && press?.id === event.pointerId &&
            Math.hypot(press.x - event.clientX, press.y - event.clientY) <= 6;
        cancel(event);
        if (!clicked || flight) return;
        const selected = hit(coordinates(event));
        if (selected) onEnter(selected);
    };
    const leave = () => { pointer = undefined; highlight(); };
    const beginGesture = () => {
        gesture = true;
        stopFlight();
        highlight();
    };
    const endGesture = () => { gesture = false; invalidate(); };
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

    return {
        zoom,
        refresh: invalidate,
        mode,
        readyTerrain: (subregion: string) => byId.get(subregion)?.terrain,
        addTerrain(subregion: string, terrain: Terrain) {
            const area = byId.get(subregion);
            if (!area || area.terrain) return;
            const geometry = meshGeometry(terrain.batches, area.origin, area.region.elevation);
            const surface = new Mesh(geometry, new MeshStandardMaterial({ side: DoubleSide, vertexColors: true, roughness: .82 }));
            surface.userData.subregion = subregion;
            surface.raycast = (raycaster, hits) => {
                if (!raycaster.ray.intersectsBox(area.box)) return;
                geometry.boundsTree ??= new MeshBVH(geometry, { indirect: true });
                acceleratedRaycast.call(surface, raycaster, hits);
            };
            area.holder.add(surface);
            area.terrain = terrain;
            area.surface = surface;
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
            stopFlight();
            observer.disconnect();
            motion.removeEventListener('change', updateMotion);
            controls.dispose();
            cancelAnimationFrame(frame);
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
