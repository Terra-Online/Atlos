import {
    Box3, BufferAttribute, BufferGeometry, DirectionalLight, HemisphereLight,
    LineBasicMaterial, LineSegments, Mesh, MeshStandardMaterial, OrthographicCamera,
    Points, PointsMaterial, Raycaster, Scene, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Evented } from 'leaflet';
import type { ZoomMap } from '@/pages/scale/scale';
import type { Position, Region } from './region';
import { createFloorGeometry, createFloorMaterial, heightScale, worldZDirection } from './floorMesh';
import { connectionColors } from './elevation';

interface View {
    eye: Vector3;
    target: Vector3;
    zoom: number;
}

class ZoomEvents extends Evented {}

const cameraDirection = new Vector3(0.73, 0.59, 1).normalize();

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
    const sky = new HemisphereLight('#f5f8ff', '#a8a393', 1.22);
    const key = new DirectionalLight('#fff8ed', 2.05);
    key.position.set(-550, 670, 460);
    const fill = new DirectionalLight('#e6f0ff', 0.63);
    fill.position.set(450, 260, -540);
    scene.add(sky, key, fill);

    const sourceBounds = new Box3();
    for (const { positions } of region.batches) {
        sourceBounds.union(new Box3().setFromArray(positions));
    }
    const origin = sourceBounds.getCenter(new Vector3());
    const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
    const world = ([x, y, z]: Position) =>
        new Vector3(x - origin.x, (y - origin.y) * heightScale, (z - origin.z) * worldZDirection);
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

    const connections = (['rope', 'lift', 'launch'] as const).map((kind) => {
        const lines = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: connectionColors[kind] }));
        const stops = new Points(new BufferGeometry(), new PointsMaterial({
            color: connectionColors[kind], size: kind === 'launch' ? 4 : 5, sizeAttenuation: false,
        }));
        scene.add(lines, stops);
        return { kind, lines, stops };
    });
    const updateConnections = (floor: number | null) => {
        for (const { kind, lines, stops } of connections) {
            const segments: number[] = [], points: number[] = [];
            for (const link of region.connections) {
                if (link.kind !== kind || (floor !== null && !link.floors.some((id) => tierById.get(id) === floor))) continue;
                const path = link.positions.map(world);
                for (let i = 0; i < path.length; i += 1) {
                    points.push(...path[i]);
                    if (i) segments.push(...path[i - 1], ...path[i]);
                }
            }
            for (const [object, values] of [[lines, segments], [stops, points]] as const) {
                object.geometry.dispose();
                object.geometry = new BufferGeometry();
                object.geometry.setAttribute('position', new BufferAttribute(new Float32Array(values), 3));
            }
        }
    };
    updateConnections(null);

    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 6000);
    const controls = new OrbitControls(camera, canvas);
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.minPolarAngle = 0.12;
    controls.enableDamping = false;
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
    key.shadow.normalBias = 0.5;
    key.shadow.bias = -0.00006;
    key.shadow.intensity = 0.62;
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
    let viewRevision = 0;
    let onRender: ((time: number, viewRevision: number) => void) | undefined;
    let motion: { from: View; to: View; start: number; straight?: boolean } | undefined;
    const events = new ZoomEvents();
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const readView = (): View => ({ eye: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom });
    const applyView = (view: View) => {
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
    let previousZoom = camera.zoom;
    const render = (time: number) => {
        frame = 0;
        if (motion) {
            const t = reducedMotion.matches ? 1 : Math.min(1, (time - motion.start) / 440);
            const ease = t * t * (3 - 2 * t);
            const { from, to } = motion;
            if (t >= 1) motion = undefined;
            applyView({
                eye: from.eye.clone().lerp(to.eye, ease),
                target: from.target.clone().lerp(to.target, ease),
                zoom: from.zoom + (to.zoom - from.zoom) * ease,
            });
        }
        renderer.render(scene, camera);
        onRender?.(time, viewRevision);
        if (previousZoom !== camera.zoom) {
            previousZoom = camera.zoom;
            events.fire('zoom');
            if (!motion) events.fire('zoomend');
        }
        canvas.dataset.calls = String(renderer.info.render.calls);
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
        if (!mounted || activeFloor !== null) {
            const meshes = activeFloor === null ? floors.values() : tierMeshes(activeFloor);
            const { target, zoom } = fit(meshes, activeFloor === null ? undefined : getInsets());
            const next = { eye: camera.position.clone().sub(controls.target).add(target), target, zoom };
            if (motion) motion.to = next;
            else applyView(next);
        }
        mounted = true;
        camera.updateProjectionMatrix();
        viewRevision += 1;
        invalidate();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();

    const focus = (id: number | null, floorId?: number) => {
        if (id === activeFloor && floorId === undefined) return;
        if (activeFloor === null && id !== null) overview = readView();
        activeFloor = id;
        for (const [floor, mesh] of floors) {
            const muted = id !== null && id !== tierById.get(floor);
            mesh.castShadow = !muted;
            mesh.receiveShadow = !muted;
            mesh.material.opacity = muted ? 0.13 : 1;
            if (mesh.material.transparent !== muted) {
                mesh.material.transparent = muted;
                mesh.material.depthWrite = !muted;
                mesh.material.needsUpdate = true;
            }
        }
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
    const cancelMotion = () => { motion = undefined; };
    controls.addEventListener('change', () => {
        viewRevision += 1;
        invalidate();
    });
    controls.addEventListener('start', cancelMotion);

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
        if (!click) return;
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
            enable: () => { controls.enabled = true; },
            disable: () => { controls.enabled = false; },
        },
    }) satisfies ZoomMap;

    const moveTo = (position: Position, minimumZoom: number) => {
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
        focus, world, project, invalidate,
        depthScale: (camera.far - camera.near) / 6000,
        zoom,
        resetView() {
            focus(null);
            const to = getStraightView(null);
            motion = { from: readView(), to, start: performance.now(), straight: true };
            invalidate();
        },
        arrive(position: Position) {
            const { target, zoom, size } = fit(floors.values());
            const entrance = world(position).applyMatrix4(camera.matrixWorldInverse);
            const center = target.clone().applyMatrix4(camera.matrixWorldInverse);
            // Offset toward the return entrance using part of the overview margin.
            const marginX = ((camera.right - camera.left) / zoom - size.x) * 0.32;
            const marginY = ((camera.top - camera.bottom) / zoom - size.y) * 0.32;
            center.x += Math.max(-marginX, Math.min(marginX, entrance.x - center.x));
            center.y += Math.max(-marginY, Math.min(marginY, entrance.y - center.y));
            const destination = center.applyMatrix4(camera.matrixWorld);
            motion = {
                from: readView(),
                to: { eye: camera.position.clone().sub(controls.target).add(destination), target: destination, zoom },
                start: performance.now(),
            };
            invalidate();
        },
        locate(position: Position, close: boolean) {
            moveTo(position, close ? 2 : camera.zoom);
        },
        expandCluster(position: Position, zoomLevel: number) {
            moveTo(position, 2 ** zoomLevel);
        },
        floorCenter: (id: number) => floors.get(id)?.geometry.boundingBox?.getCenter(new Vector3()),
        afterRender(callback: (time: number, viewRevision: number) => void) {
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
            onRender = undefined;
            cancelAnimationFrame(frame);
            observer.disconnect();
            controls.dispose();
            for (const object of [...floors.values(), ...connections.flatMap(({ lines, stops }) => [lines, stops])]) {
                object.geometry.dispose();
                object.material.dispose();
            }
            key.shadow.dispose();
            renderer.dispose();
            renderer.forceContextLoss();
            canvas.remove();
        },
    };
}

export type MapScene = ReturnType<typeof createScene>;
