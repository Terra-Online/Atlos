import {
    Box3, BufferAttribute, BufferGeometry, CanvasTexture, DirectionalLight, HemisphereLight,
    Mesh, MeshStandardMaterial, OrthographicCamera,
    Points, PointsMaterial, Raycaster, Scene, Spherical, Vector2, Vector3, WebGLRenderer, type Material,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { Evented } from 'leaflet';
import type { ZoomMap } from '@/pages/scale/scale';
import { connectionKinds, visibleConnections, type Destination, type Position, type Region } from './region';
import { createFloorGeometry, createFloorMaterial, heightScale, worldZDirection } from './floorMesh';
import { facilityStyle } from './facilityStyle';
import { createTerrainOcclusion } from './terrainOcclusion';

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
    navigation?: Navigation;
}

class ZoomEvents extends Evented {}

const cameraDirection = new Vector3(0.73, 0.59, 1).normalize();
const flightTiming = { duration: 480, fadeDelay: 40, fadeDuration: 240, blurStart: 45, blurEnd: 290 };
const blurFrameBudget = 24;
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

function setOpacity(material: Material, opacity: number) {
    const transparent = opacity < 1;
    if (material.transparent !== transparent) {
        material.transparent = transparent;
        material.depthWrite = !transparent;
        material.needsUpdate = true;
    }
    material.opacity = opacity;
}

function endpointMask(shape: 'triangle' | 'circle') {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#fff';
    context.beginPath();
    if (shape === 'triangle') {
        context.moveTo(16, 2);
        context.lineTo(31, 29);
        context.lineTo(1, 29);
        context.closePath();
    } else {
        context.arc(16, 16, 15, 0, Math.PI * 2);
    }
    context.fill();
    return new CanvasTexture(canvas);
}
// A pad without a fixed target gets a dashed ring at its source.
const padRing = Array.from({ length: 17 }, (_, i) => {
    const angle = i * Math.PI / 8;
    return new Vector3(6 * Math.cos(angle), 0.75, 6 * Math.sin(angle));
});

export function createScene(host: HTMLDivElement, region: Region, onFloor: (id: number) => void,
    getInsets: () => { left: number; bottom: number }) {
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

    const origin = regionBounds(region).getCenter(new Vector3());
    const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
    const world = (position: Position) => viewPoint(position, origin);
    const worldBounds = new Box3();
    const floors = new Map<number, Mesh<BufferGeometry, MeshStandardMaterial>>();
    for (const batch of region.batches) {
        const geometry = createFloorGeometry(batch, origin, region.elevation);
        worldBounds.union(geometry.boundingBox!);
        const material = createFloorMaterial(origin.y);
        const mesh = new Mesh(geometry, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.floor = batch.id;
        floors.set(batch.id, mesh);
        scene.add(mesh);
    }

    const previewFloors: Mesh<BufferGeometry, MeshStandardMaterial>[] = [];
    const clearPreview = () => {
        if (!previewFloors.length) return;
        for (const mesh of previewFloors.splice(0)) {
            scene.remove(mesh);
            mesh.geometry.dispose();
            mesh.material.dispose();
        }
        renderer.shadowMap.needsUpdate = true;
    };
    const showPreview = (next: Region, frame: Vector3) => {
        clearPreview();
        const bounds = new Box3();
        for (const batch of next.batches) {
            const geometry = createFloorGeometry(batch, frame, next.elevation);
            bounds.union(geometry.boundingBox!);
            const mesh = new Mesh(geometry, createFloorMaterial(frame.y));
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            previewFloors.push(mesh);
            scene.add(mesh);
        }
        renderer.shadowMap.needsUpdate = true;
        return bounds;
    };

    const masks = { triangle: endpointMask('triangle'), circle: endpointMask('circle') };
    const connections = connectionKinds.map((kind) => {
        const { color, shape } = facilityStyle[kind];
        const dashed = kind === 'jumpMachine' || kind === 'launch';
        const lines = new LineSegments2(new LineSegmentsGeometry(), new LineMaterial({
            color, transparent: true, linewidth: dashed ? 1.5 : 1.3, dashed, dashSize: 4, gapSize: 3,
        }));
        const stops = new Points(new BufferGeometry(), new PointsMaterial({
            color, transparent: true, map: shape === 'square' ? null : masks[shape], alphaTest: shape === 'square' ? 0 : 0.15,
            size: shape === 'triangle' ? 8 : shape === 'circle' ? 7 : 5.5, sizeAttenuation: false,
        }));
        scene.add(lines, stops);
        return { kind, dashed, lines, stops };
    });
    const updateConnections = (floor: number | null) => {
        const visible = visibleConnections(region.connections, floor, tierById);
        for (const { kind, dashed, lines, stops } of connections) {
            const segments: number[] = [], points: number[] = [];
            for (const link of visible) {
                if (link.kind !== kind) continue;
                const path = link.positions.map(world);
                for (const point of path) points.push(...point);
                let linePath = path;
                if (kind === 'jumpMachine' && path.length === 1) {
                    linePath = padRing.map((offset) => path[0].clone().add(offset));
                } else if (dashed && path.length === 2) {
                    const [start, target] = path;
                    const apex = link.apex === undefined
                        ? Math.max(start.y, target.y) + 3 * heightScale : (link.apex - origin.y) * heightScale;
                    const bend = (Math.sqrt(apex - start.y) + Math.sqrt(apex - target.y)) ** 2;
                    linePath = Array.from({ length: 25 }, (_, i) => {
                        const t = i / 24;
                        const point = start.clone().lerp(target, t);
                        point.y += bend * t * (1 - t);
                        return point;
                    });
                }
                for (let i = 1; i < linePath.length; i += 1) {
                    segments.push(...linePath[i - 1], ...linePath[i]);
                }
            }
            lines.visible = segments.length > 0;
            lines.geometry.dispose();
            lines.geometry = new LineSegmentsGeometry();
            if (lines.visible) {
                lines.geometry.setPositions(segments);
                if (dashed) lines.computeLineDistances();
            }
            stops.visible = points.length > 0;
            stops.geometry.dispose();
            stops.geometry = new BufferGeometry();
            stops.geometry.setAttribute('position', new BufferAttribute(new Float32Array(points), 3));
        }
    };
    updateConnections(null);

    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 6000);
    const terrain = createTerrainOcclusion(camera);
    const controls = new OrbitControls(camera, canvas);
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.minPolarAngle = 0.12;
    controls.enableDamping = !reducedMotion.matches;
    controls.dampingFactor = 0.36;
    controls.zoomToCursor = true;
    controls.minZoom = 0.3;
    controls.maxZoom = 16;
    const size = worldBounds.getSize(new Vector3());
    const span = Math.max(size.x, size.z, size.y);
    camera.far = Math.max(camera.far, span * 4);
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
    const overviewTarget = worldBounds.getCenter(new Vector3());
    camera.position.copy(overviewTarget).add(offset);
    controls.target.copy(overviewTarget);
    controls.update();

    let activeFloor: number | null = null;
    let overview: View | undefined;
    let frame = 0;
    let disposed = false;
    let onRender: ((time: number, opacity: number) => void) | undefined;
    let motion: Motion | undefined;
    let cancelNavigation: (() => void) | undefined;
    let outgoingOpacity = 1;
    const updateFloorAppearance = () => {
        for (const [id, mesh] of floors) {
            const muted = activeFloor !== null && activeFloor !== tierById.get(id);
            const castsShadow = !muted && outgoingOpacity === 1;
            if (mesh.castShadow !== castsShadow) renderer.shadowMap.needsUpdate = true;
            mesh.castShadow = castsShadow;
            mesh.receiveShadow = !muted;
            mesh.visible = outgoingOpacity > 0;
            setOpacity(mesh.material, (muted ? 0.13 : 1) * outgoingOpacity);
        }
    };
    const fadeSource = (opacity: number) => {
        if (opacity === outgoingOpacity) return;
        outgoingOpacity = opacity;
        updateFloorAppearance();
        for (const { lines, stops } of connections) {
            for (const object of [lines, stops]) {
                const position = object.geometry.getAttribute(object instanceof LineSegments2 ? 'instanceStart' : 'position');
                object.visible = opacity > 0 && Boolean(position?.count);
                // Keep facilities on the same shader variant throughout the flight.
                object.material.depthWrite = opacity === 1;
                object.material.opacity = opacity;
            }
        }
    };
    const setFlightBlur = (radius = 0) => {
        const filter = radius > 0 ? `blur(${radius}px)` : '';
        if (canvas.style.filter !== filter) canvas.style.filter = filter;
    };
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
    const readView = (): View => ({ eye: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom });
    const applyView = (view: View) => {
        // Consume the last gesture's residual motion before imposing the scripted camera pose.
        if (controls.enableDamping) {
            controls.enableDamping = false;
            controls.update();
        }
        camera.position.copy(view.eye);
        controls.target.copy(view.target);
        camera.zoom = view.zoom;
        camera.updateProjectionMatrix();
        controls.update();
    };
    const projected = new Vector3();
    const project = (position: Vector3) => {
        projected.copy(position).project(camera);
        return projected;
    };
    const flightStart = new Spherical();
    const flightEnd = new Spherical();
    let previousZoom = camera.zoom;
    const render = (time: number) => {
        frame = 0;
        let finish: ((view: View) => void) | undefined;
        if (motion) {
            const { from, to, navigation } = motion;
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
            const target = from.target.clone().lerp(to.target, ease);
            const eye = from.eye.clone().lerp(to.eye, ease);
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
            applyView({ eye, target, zoom: from.zoom + (to.zoom - from.zoom) * ease });
        } else {
            controls.enableDamping = !reducedMotion.matches;
            controls.update();
        }
        const dashScale = Math.max(0.65, canvas.height * camera.zoom / (renderer.getPixelRatio() * frameHeight));
        for (const { dashed, lines } of connections) if (dashed) lines.material.dashScale = dashScale;
        renderer.render(scene, camera);
        if (onRender && outgoingOpacity > 0) {
            // Dimmed floors provide context during floor inspection and should let its points show through.
            const opaque = [...floors.values()].filter(({ visible, material }) => visible && material.opacity === outgoingOpacity);
            terrain.update([...opaque, ...previewFloors].map(({ geometry }) => geometry));
        }
        onRender?.(time, outgoingOpacity);
        if (previousZoom !== camera.zoom) {
            previousZoom = camera.zoom;
            events.fire('zoom');
            if (!motion) events.fire('zoomend');
        }
        canvas.dataset.calls = String(renderer.info.render.calls);
        if (finish) finish(readView());
        if (motion) invalidate();
    };
    function invalidate() {
        if (!disposed && !frame) frame = requestAnimationFrame(render);
    }

    const fit = (meshes: Iterable<Mesh<BufferGeometry>>, inset = { left: 0, bottom: 0 }, view = camera) => {
        const projectedBounds = new Box3();
        view.updateMatrixWorld();
        const inverse = view.matrixWorldInverse;
        const point = new Vector3();
        for (const mesh of meshes) {
            const positions = mesh.geometry.getAttribute('position');
            for (let i = 0; i < positions.count; i += 1) {
                projectedBounds.expandByPoint(point.fromBufferAttribute(positions, i).applyMatrix4(inverse));
            }
        }
        const s = projectedBounds.getSize(new Vector3());
        const width = camera.right - camera.left, height = camera.top - camera.bottom;
        const left = inset.left / host.clientWidth, bottom = inset.bottom / host.clientHeight;
        const zoom = Math.min(width * (1 - left) / Math.max(s.x, 1), height * (1 - bottom) / Math.max(s.y, 1)) * 0.82;
        const center = projectedBounds.getCenter(new Vector3());
        center.x -= width * left / (2 * zoom);
        center.y -= height * bottom / (2 * zoom);
        return {
            target: center.applyMatrix4(view.matrixWorld),
            zoom,
            size: s,
        };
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
    const resize = () => {
        const { clientWidth: width, clientHeight: height } = host;
        if (!width || !height) return;
        const ratio = Math.min(devicePixelRatio, 2);
        if (mounted && renderer.getPixelRatio() === ratio &&
            canvas.width === Math.floor(width * ratio) && canvas.height === Math.floor(height * ratio)) return;
        camera.top = frameHeight / 2;
        camera.bottom = -camera.top;
        camera.right = camera.top * width / height;
        camera.left = -camera.right;
        if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
        renderer.setSize(width, height, false);
        if (motion?.navigation) {
            motion.to = motion.navigation.fit();
        } else if (!mounted || activeFloor !== null) {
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
    resize();

    const focus = (id: number | null, floorId?: number) => {
        if (cancelNavigation) return;
        if (id === activeFloor && floorId === undefined) return;
        if (activeFloor === null && id !== null) overview = readView();
        activeFloor = id;
        updateFloorAppearance();
        renderer.shadowMap.needsUpdate = true;
        updateConnections(id);
        const straight = motion?.straight;
        const floor = floorId === undefined ? undefined : floors.get(floorId);
        let view = straight ? getStraightView(id, floor) : overview;
        if (!straight && id !== null) {
            const { target, zoom } = fit(floor ? [floor] : tierMeshes(id), getInsets());
            view = { eye: camera.position.clone().sub(controls.target).add(target), target, zoom };
        }
        if (view) motion = { from: readView(), to: view, start: performance.now(), straight };
        invalidate();
    };
    const cancelMotion = () => {
        if (cancelNavigation) return;
        motion = undefined;
        controls.enableDamping = !reducedMotion.matches;
    };
    controls.addEventListener('change', invalidate);
    controls.addEventListener('start', cancelMotion);
    reducedMotion.addEventListener('change', invalidate);

    const pointers = new Set<number>();
    let press: { id: number; x: number; y: number } | undefined;
    const pointerDown = (event: PointerEvent) => {
        pointers.add(event.pointerId);
        press = event.button === 0 && pointers.size === 1
            ? { id: event.pointerId, x: event.clientX, y: event.clientY }
            : undefined;
    };
    const pointerMove = (event: PointerEvent) => {
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) press = undefined;
    };
    const pointerCancel = (event: PointerEvent) => { pointers.delete(event.pointerId); press = undefined; };
    const ray = new Raycaster();
    const pointerUp = (event: PointerEvent) => {
        const click = press?.id === event.pointerId && pointers.size === 1
            && Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 6;
        pointerCancel(event);
        if (!click || cancelNavigation) return;
        const rect = canvas.getBoundingClientRect();
        ray.setFromCamera(new Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
            -(event.clientY - rect.top) / rect.height * 2 + 1), camera);
        const hit = ray.intersectObjects([...floors.values()], false)[0];
        const tier = tierById.get(hit?.object.userData.floor as number);
        if (tier) onFloor(tier);
    };
    canvas.addEventListener('pointerdown', pointerDown);
    canvas.addEventListener('pointermove', pointerMove);
    canvas.addEventListener('pointerup', pointerUp);
    canvas.addEventListener('pointercancel', pointerCancel);

    const zoom = Object.assign(events, {
        options: { zoomSnap: 0 },
        getZoom: () => Math.log2(camera.zoom),
        getMinZoom: () => Math.log2(controls.minZoom),
        getMaxZoom: () => Math.log2(controls.maxZoom),
        setZoom(level: number, options?: { animate?: boolean }) {
            if (cancelNavigation) return;
            const zoom = Math.max(controls.minZoom, Math.min(controls.maxZoom, 2 ** level));
            const view = readView();
            if (options?.animate) motion = { from: view, to: { ...view, zoom }, start: performance.now() };
            else {
                motion = undefined;
                applyView({ ...view, zoom });
            }
            invalidate();
        },
        zoomIn(delta: number) { this.setZoom(this.getZoom() + delta, { animate: true }); },
        zoomOut(delta: number) { this.setZoom(this.getZoom() - delta, { animate: true }); },
        dragging: {
            enabled: () => controls.enabled,
            enable: () => { if (!cancelNavigation) controls.enabled = true; },
            disable: () => { controls.enabled = false; },
        },
    }) satisfies ZoomMap;

    const moveTo = (position: Position, minimumZoom: number) => {
        if (cancelNavigation) return;
        const target = world(position);
        motion = {
            from: readView(),
            to: { eye: camera.position.clone().sub(controls.target).add(target), target,
                zoom: Math.max(camera.zoom, minimumZoom, motion?.to.zoom ?? 0) },
            start: performance.now(),
        };
        invalidate();
    };

    return {
        level: region.level,
        focus, world, project, invalidate,
        isMarkerOccluded: terrain.hides,
        zoom,
        resetView() {
            if (cancelNavigation) return;
            focus(null);
            const to = getStraightView(null);
            motion = { from: readView(), to, start: performance.now(), straight: true };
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
                motion = {
                    from, to, start: performance.now(),
                    navigation: {
                        fit,
                        finish: (view) => resolve({ target: sourcePoint(view.target, frame), height: frameHeight / view.zoom }),
                        blur: { fastFrames: 0 },
                    },
                };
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
        paint() {
            cancelAnimationFrame(frame);
            render(performance.now());
        },
        locate(position: Position, zoomIn = false) {
            const zoom = zoomIn ? camera.zoom * Math.SQRT2 : 0;
            moveTo(position, Math.min(controls.maxZoom, Math.max(2, zoom)));
        },
        floorCenter: (id: number) => floors.get(id)?.geometry.boundingBox?.getCenter(new Vector3()),
        afterRender(callback: (time: number, opacity: number) => void) {
            if (!disposed) {
                onRender = callback;
                invalidate();
            }
            return () => {
                if (onRender === callback) onRender = undefined;
            };
        },
        dispose() {
            disposed = true;
            cancelNavigation?.();
            onRender = undefined;
            cancelAnimationFrame(frame);
            reducedMotion.removeEventListener('change', invalidate);
            observer.disconnect();
            controls.dispose();
            clearPreview();
            for (const object of [...floors.values(), ...connections.flatMap(({ lines, stops }) => [lines, stops])]) {
                object.geometry.dispose();
                object.material.dispose();
            }
            masks.triangle.dispose();
            masks.circle.dispose();
            key.shadow.dispose();
            renderer.dispose();
            renderer.forceContextLoss();
            canvas.remove();
        },
    };
}

export type MapScene = ReturnType<typeof createScene>;
