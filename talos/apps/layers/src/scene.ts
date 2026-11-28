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
import type { BehaviorRoute } from '@/data/marker/behavior';
import type { ZoomMap } from '@/pages/scale/scale';
import type { LayerCamera, LayerSnapshot, LayerView } from '@/store/viewState';
import type { Sprite } from '@/services/map/core/canvas/canvasMarkerPaint';
import { CanvasSpriteBatch } from '@/services/map/core/canvas/canvasSpriteBatch';
import { connectionKinds, loadLandmark, visibleConnections, type Destination, type Position, type Region } from './region';
import { createLandmark } from './landmarkScene';
import { createFloorGeometry, createFloorMaterial, heightScale, worldZDirection } from './floorMesh';
import { facilityStyle } from './facilityStyle';
import { createMechanismLayer } from './mechanismScene';
import { anchorClearance, createTerrainOcclusion } from './terrainOcclusion';
import { projectPortalArrow } from './portalArrow';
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
    navigation?: Navigation;
}

class ZoomEvents extends Evented {}
type PickMarker = (x: number, y: number) => HTMLElement | undefined;
type DrawMarker = (key: HTMLElement, sprite: Sprite, x: number, y: number, alpha: number, depth: number) => void;

const cameraDirection = new Vector3(0.73, 0.59, 1).normalize();
const flightTiming = { duration: 480, fadeDelay: 40, fadeDuration: 240, blurStart: 45, blurEnd: 290 };
const blurFrameBudget = 24;
const placeRadius = 60;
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

function endpointMask(shape: 'triangle' | 'circle' | 'diamond') {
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
    } else if (shape === 'diamond') {
        context.moveTo(16, 1);
        context.lineTo(31, 16);
        context.lineTo(16, 31);
        context.lineTo(1, 16);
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
    renderer.localClippingEnabled = true;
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
    let landmarkRequest: AbortController | undefined;
    const mechanisms = region.mechanisms?.length ? createMechanismLayer(region, world, tierById) : undefined;
    if (mechanisms) scene.add(mechanisms.group);
    let mechanismPlayback = false;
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

    const behaviorLines: LineSegments2[] = [];
    const clearBehaviorRoutes = () => {
        for (const line of behaviorLines) {
            scene.remove(line);
            line.geometry.dispose();
            line.material.dispose();
        }
        behaviorLines.length = 0;
    };
    const masks = { triangle: endpointMask('triangle'), circle: endpointMask('circle'), diamond: endpointMask('diamond') };
    const connections = connectionKinds.map((kind) => {
        const { color, shape } = facilityStyle[kind];
        const dashed = kind === 'jumpMachine' || kind === 'launch';
        const lines = new LineSegments2(new LineSegmentsGeometry(), new LineMaterial({
            color, transparent: true, linewidth: dashed ? 1.5 : 1.3, dashed, dashSize: 4, gapSize: 3,
        }));
        const stops = new Points(new BufferGeometry(), new PointsMaterial({
            color, transparent: true, map: shape === 'square' ? null : masks[shape], alphaTest: shape === 'square' ? 0 : 0.15,
            size: shape === 'triangle' ? 8 : shape === 'square' ? 5.5 : 7, sizeAttenuation: false,
        }));
        scene.add(lines, stops);
        return { kind, dashed, lines, stops };
    });
    const updateConnections = (floor: number | null) => {
        mechanisms?.focus(floor);
        const visible = visibleConnections(region.connections, floor, tierById);
        for (const { kind, dashed, lines, stops } of connections) {
            const segments: number[] = [], points: number[] = [];
            for (const link of visible) {
                if (link.kind !== kind) continue;
                const path = link.positions.map(world);
                for (const [i, point] of path.entries()) {
                    if (kind !== 'bridge' || i === 0 || i === path.length - 1) points.push(...point);
                }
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
    controls.dampingFactor = 0.24;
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
    let pickMarker: PickMarker | undefined;
    let markerSprites: CanvasSpriteBatch | undefined;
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
        for (const line of behaviorLines) {
            line.material.opacity = opacity;
            line.visible = opacity > 0;
        }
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
    const readView = (): View => ({ eye: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom });
    const saveCamera = (view: View): LayerCamera => ({
        eye: sourcePoint(view.eye, origin),
        target: sourcePoint(view.target, origin),
        height: frameHeight / view.zoom,
    });
    const restoreCamera = (view: LayerCamera): View => ({
        eye: world(view.eye),
        target: world(view.target),
        zoom: Math.max(controls.minZoom, Math.min(controls.maxZoom, frameHeight / view.height)),
    });
    const viewChanged = () => {
        if (!cancelNavigation) events.fire('viewchange');
        invalidate();
    };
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
    const hitPoint = new Vector3();
    let viewportWidth = 0;
    let viewportHeight = 0;
    const markerPixelOccluded = (x: number, y: number, depth: number) => terrain.hides(
        hitPoint.set(x * 2 / viewportWidth - 1, 1 - y * 2 / viewportHeight, depth).unproject(camera),
    );
    const addMarkerSprite: DrawMarker = (key, sprite, x, y, alpha, depth) => {
        // Use the same small clearance as pointer picking for points authored inside a surface.
        const nearBias = 2 * anchorClearance / (camera.far - camera.near);
        markerSprites?.add(key, sprite, x, y, alpha * outgoingOpacity, Math.max(-1, depth - nearBias));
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
        for (const line of behaviorLines) if (line.material.dashed) line.material.dashScale = dashScale;
        mechanisms?.scaleDashes(dashScale);
        const animatingMechanisms = mechanisms?.update(time, mechanismPlayback && !cancelNavigation);
        const animatingLandmark = landmark?.update(time, mechanismPlayback && !cancelNavigation);
        renderer.render(scene, camera);
        if (onRender && outgoingOpacity > 0) {
            // Dimmed floors provide context during floor inspection and should let its points show through.
            const opaque = [...floors.values()].filter(({ visible, material }) => visible && material.depthWrite);
            terrain.update([...opaque, ...previewFloors].map(({ geometry }) => geometry));
            readHoverBounds();
        }
        onRender?.(time, outgoingOpacity);
        if (previousZoom !== camera.zoom) {
            previousZoom = camera.zoom;
            events.fire('zoom');
            if (!motion) events.fire('zoomend');
        }
        canvas.dataset.calls = String(renderer.info.render.calls);
        if (finish) finish(readView());
        if (motion || animatingMechanisms || animatingLandmark) invalidate();
    };
    function invalidate() {
        if (!disposed && !frame) frame = requestAnimationFrame(render);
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
        for (const mesh of meshes) {
            const positions = mesh.geometry.getAttribute('position');
            for (let i = 0; i < positions.count; i += 1) {
                projectedBounds.expandByPoint(point.fromBufferAttribute(positions, i).applyMatrix4(inverse));
            }
        }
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
    const resize = () => {
        const { clientWidth: width, clientHeight: height } = host;
        if (!width || !height) return;
        // Occlusion is sampled between marker style writes. Read layout only on resize.
        viewportWidth = width;
        viewportHeight = height;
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
        viewChanged();
    };
    const cancelMotion = () => {
        if (cancelNavigation) return;
        motion = undefined;
        controls.enableDamping = !reducedMotion.matches;
    };
    controls.addEventListener('change', viewChanged);
    controls.addEventListener('start', cancelMotion);
    reducedMotion.addEventListener('change', invalidate);

    const pointers = new Set<number>();
    let press: { id: number; x: number; y: number } | undefined;
    let pendingMarker: HTMLElement | undefined;
    let hoverPointer: { clientX: number; clientY: number } | undefined;
    let hoverBounds: DOMRect | undefined;
    let hovered: HTMLElement | undefined;
    const markerAt = (x: number, y: number) => cancelNavigation ? undefined : pickMarker?.(x, y);
    const readHoverBounds = () => {
        // Hit testing runs after annotation styles are written, so read bounds up front.
        if (hoverPointer && pickMarker && !cancelNavigation) hoverBounds = canvas.getBoundingClientRect();
    };
    const hoveredMarker = () => {
        const next = hoverPointer && hoverBounds &&
            markerAt(hoverPointer.clientX - hoverBounds.left, hoverPointer.clientY - hoverBounds.top);
        if (next !== hovered) {
            hovered = next;
            canvas.style.cursor = hovered ? 'pointer' : '';
        }
        return hovered;
    };
    const pointerDown = (event: PointerEvent) => {
        pendingMarker = undefined;
        pointers.add(event.pointerId);
        press = event.button === 0 && pointers.size === 1
            ? { id: event.pointerId, x: event.clientX, y: event.clientY }
            : undefined;
    };
    const pointerMove = (event: PointerEvent) => {
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) press = undefined;
        if (event.pointerType === 'touch') return;
        hoverPointer = { clientX: event.clientX, clientY: event.clientY };
        if (frame) return;
        readHoverBounds();
        const previous = hovered;
        if (hoveredMarker() !== previous) invalidate();
    };
    const pointerLeave = () => {
        hoverPointer = undefined;
        const previous = hovered;
        if (hoveredMarker() !== previous) invalidate();
    };
    const pointerCancel = (event: PointerEvent) => { pointers.delete(event.pointerId); press = undefined; };
    const ray = new Raycaster();
    const pointerUp = (event: PointerEvent) => {
        const click = press?.id === event.pointerId && pointers.size === 1
            && Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 6;
        pointerCancel(event);
        if (!click || cancelNavigation) return;
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left, y = event.clientY - rect.top;
        pendingMarker = markerAt(x, y);
        if (pendingMarker) return;
        ray.setFromCamera(new Vector2(x / rect.width * 2 - 1, 1 - y / rect.height * 2), camera);
        const hit = ray.intersectObjects([...floors.values()], false)[0];
        const tier = tierById.get(hit?.object.userData.floor as number);
        if (tier) onFloor(tier);
    };
    canvas.addEventListener('pointerdown', pointerDown);
    canvas.addEventListener('pointermove', pointerMove);
    canvas.addEventListener('pointerleave', pointerLeave);
    canvas.addEventListener('pointerup', pointerUp);
    canvas.addEventListener('pointercancel', pointerCancel);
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

    const moveTo = (target: Vector3, zoom: number) => {
        if (cancelNavigation) return;
        const from = readView();
        motion = {
            from,
            to: { eye: from.eye.clone().sub(from.target).add(target), target, zoom },
            start: performance.now(),
        };
        invalidate();
    };

    return {
        level: region.level,
        focus, world, project, invalidate,
        showBehaviorRoutes(routes: BehaviorRoute[]) {
            if (disposed || (!routes.length && !behaviorLines.length)) return;
            clearBehaviorRoutes();
            for (const kind of ['aurylene', 'butterfly'] as const) {
                const color = kind === 'aurylene' ? styles.auryleneRouteColor : styles.butterflyRouteColor;
                for (const dashed of kind === 'butterfly' ? [false, true] : [false]) {
                    const segments: number[] = [];
                    for (const route of routes) {
                        if (route.kind !== kind || route.dashed !== dashed) continue;
                        const path = route.points.map(world);
                        for (let i = 1; i < path.length; i++) segments.push(...path[i - 1], ...path[i]);
                    }
                    if (!segments.length) continue;
                    const line = new LineSegments2(new LineSegmentsGeometry().setPositions(segments), new LineMaterial({
                        color, dashed, linewidth: 2.5, dashSize: 4, gapSize: 3,
                        transparent: true, opacity: outgoingOpacity, depthWrite: false,
                    }));
                    if (dashed) line.computeLineDistances();
                    line.visible = outgoingOpacity > 0;
                    behaviorLines.push(line);
                    scene.add(line);
                }
            }
            invalidate();
        },
        showLandmarks(visible: boolean) {
            if (landmark) {
                landmark.group.visible = visible;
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
        portalArrow: (bearing: [number, number]) => projectPortalArrow(bearing, camera.matrixWorldInverse),
        markerPixelOccluded,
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
        restore(view: LayerView) {
            activeFloor = view.floor;
            overview = view.overview ? restoreCamera(view.overview) : readView();
            updateFloorAppearance();
            updateConnections(activeFloor);
            applyView(restoreCamera(view));
            invalidate();
        },
        snapshotView(): LayerSnapshot | undefined {
            // The outgoing camera is in the destination's frame during a crossing.
            if (cancelNavigation) return undefined;
            return {
                regionKey: region.regionKey, subregionKey: region.subregion, level: region.level,
                view: { ...saveCamera(readView()), floor: activeFloor, overview: overview && saveCamera(overview) },
            };
        },
        onViewChange(listener: () => void) {
            events.on('viewchange', listener);
            return () => events.off('viewchange', listener);
        },
        paint() {
            cancelAnimationFrame(frame);
            render(performance.now());
        },
        locate(position: Position) {
            moveTo(world(position), Math.max(camera.zoom, 2, motion?.to.zoom ?? 0));
        },
        focusPlace(position: Position, pushIn = false) {
            camera.updateMatrixWorld();
            const center = world(position).applyMatrix4(camera.matrixWorldInverse);
            const radius = pushIn ? Math.min(placeRadius, frameHeight / camera.zoom * 0.28) : placeRadius;
            // A zoom cap relative to the whole scene can keep a point in a large scene far away.
            if (pushIn) controls.maxZoom = Math.max(controls.maxZoom, frameHeight / (2 * radius));
            // Frame the surroundings of a site without a separate floor mesh.
            const bounds = new Box3().setFromCenterAndSize(center, new Vector3(2 * radius, 2 * radius, 0));
            const { target, zoom } = fitProjectedBounds(bounds, getInsets(), camera, controls.maxZoom);
            moveTo(target, zoom);
        },
        floorCenter: (id: number) => floors.get(id)?.geometry.boundingBox?.getCenter(new Vector3()),
        afterRender(callback: (time: number, opacity: number) => void, pick: PickMarker) {
            if (!disposed) {
                onRender = callback;
                pickMarker = pick;
                invalidate();
            }
            return () => {
                if (onRender === callback) {
                    onRender = undefined;
                    pickMarker = undefined;
                    hoveredMarker();
                }
            };
        },
        dispose() {
            disposed = true;
            cancelNavigation?.();
            onRender = undefined;
            pickMarker = undefined;
            cancelAnimationFrame(frame);
            canvas.removeEventListener('webglcontextrestored', restoreMarkerContext);
            reducedMotion.removeEventListener('change', invalidate);
            observer.disconnect();
            controls.dispose();
            clearPreview();
            landmarkRequest?.abort();
            landmark?.dispose();
            mechanisms?.dispose();
            clearBehaviorRoutes();
            for (const object of [...floors.values(), ...connections.flatMap(({ lines, stops }) => [lines, stops])]) {
                object.geometry.dispose();
                object.material.dispose();
            }
            for (const texture of Object.values(masks)) texture.dispose();
            markerSprites?.dispose();
            key.shadow.dispose();
            renderer.dispose();
            renderer.forceContextLoss();
            canvas.remove();
        },
    };
}

export type MapScene = ReturnType<typeof createScene>;
