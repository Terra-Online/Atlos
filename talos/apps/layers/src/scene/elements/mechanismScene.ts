import { elevationMatchesMechanism, type ElevationSlice } from '../../model/elevationCursor';
import {
    BoxGeometry, BufferGeometry, DoubleSide, Float32BufferAttribute, Group, MathUtils, Mesh,
    MeshStandardMaterial, TorusGeometry, Vector3,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { heightScale, worldZDirection } from '../region/floorMesh';
import { createLandmarkMaterial } from './landmarkMaterial';
import { createMaterialFade } from '../shared/materialFade.ts';
import { wheelOrientation, wheelPath } from './mechanismPath';
import type { Mechanism, Position, Region } from '../../model/region';
import styles from '../../styles/tokens.module.scss';

const turn = Math.PI * 2;
const colors = { rock: styles.mechanismRock, lotus: styles.mechanismLotus, board: styles.mechanismBoard };
type Platform = Exclude<Mechanism, { kind: 'wheel' }>;

function wheelGeometry(radius: number, halfWidth: number) {
    const parts: BufferGeometry[] = [];
    const thickness = Math.max(0.16, radius * 0.033);
    for (const offset of [-halfWidth, halfWidth]) {
        parts.push(new TorusGeometry(radius, thickness, 6, 48).translate(0, 0, offset));
    }
    parts.push(new BoxGeometry(thickness * 2, thickness * 2, halfWidth * 2 + thickness * 2));
    for (let spoke = 0; spoke < 8; spoke++) {
        const angle = turn * spoke / 8;
        const strut = new BoxGeometry(radius, thickness, thickness)
            .translate(radius / 2, 0, 0).rotateZ(angle);
        const paddle = new BoxGeometry(thickness, radius * 0.14, halfWidth * 2)
            .translate(radius, 0, 0).rotateZ(angle);
        parts.push(strut, paddle);
    }
    const geometry = mergeGeometries(parts);
    for (const part of parts) part.dispose();
    return geometry;
}

function platformGeometry({ vertices, indices, normals }: { vertices: number[]; indices: number[]; normals?: number[] }) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
    geometry.setIndex(indices);
    if (normals) geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3));
    else geometry.computeVertexNormals();
    return geometry;
}

function platformTrack(item: Platform, world: (point: Position) => Vector3,
    frame: Group, geometry: BufferGeometry, material: MeshStandardMaterial) {
    const points = item.path.map((point) => new Vector3(...point));
    const path = item.path.map(world);
    const distances = [0];
    for (let i = 1; i < points.length; i++) distances.push(distances[i - 1] + points[i].distanceTo(points[i - 1]));
    const length = distances[distances.length - 1];
    const first = points.findIndex((point) => Math.hypot(point.x - points[0].x, point.z - points[0].z) > 0.01);
    const initialYaw = first > 0 ? Math.atan2(points[first].x - points[0].x, points[first].z - points[0].z) : 0;
    const mesh = new Mesh(geometry, material);
    const heading = new Group();
    heading.add(mesh);
    frame.add(heading);
    if (item.body) {
        const [x, y, z] = item.body.rotation.map(MathUtils.degToRad);
        mesh.rotation.set(x, y, z, 'YXZ');
        mesh.scale.set(...item.body.scale);
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        const deck = new Vector3(0, geometry.boundingBox!.max.y, 0).multiply(mesh.scale).applyQuaternion(mesh.quaternion);
        // Keep the deck at its exaggerated map elevation and retain the model's own vertical proportions.
        mesh.position.y = deck.y * (heightScale - 1);
        mesh.receiveShadow = true;
    }
    return { path, mesh, sample(this: void, elapsed: number) {
        let distance = elapsed * item.rate;
        if (item.mode === 'loop') distance %= length;
        const backwards = item.mode === 'return' && distance % (length * 2) > length;
        if (item.mode === 'return') {
            distance %= length * 2;
            if (backwards) distance = length * 2 - distance;
        }
        distance = Math.min(distance, length);
        let low = 1, high = distances.length - 1;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (distances[mid] < distance) low = mid + 1;
            else high = mid;
        }
        const i = low, span = distances[i] - distances[i - 1];
        frame.position.copy(path[i - 1]).lerp(path[i], span > 0 ? (distance - distances[i - 1]) / span : 0);
        if (item.turns) {
            const x = points[i].x - points[i - 1].x, z = points[i].z - points[i - 1].z;
            if (Math.hypot(x, z) > 0.001) heading.rotation.y = Math.atan2(x, z) - initialYaw + (backwards ? Math.PI : 0);
        }
        return item.mode !== 'once' || distance < length;
    } };
}

function wheelTrack(item: Extract<Mechanism, { kind: 'wheel' }>, world: (point: Position) => Vector3,
    frame: Group, geometry: BufferGeometry, material: MeshStandardMaterial) {
    frame.position.copy(world(item.center));
    const carrier = new Group();
    carrier.quaternion.copy(wheelOrientation(item.axis));
    frame.add(carrier);
    const path = wheelPath(frame.position, carrier.quaternion, item.radius);
    const mesh = new Mesh(geometry, material);
    carrier.add(mesh);
    return { path, mesh, sample(this: void, elapsed: number) {
        mesh.rotation.z = (elapsed % item.period) * turn / item.period * item.sign;
        return true;
    } };
}

export function createMechanismLayer(region: Region, world: (point: Position) => Vector3, tierById: ReadonlyMap<number, number>) {
    const group = new Group();
    const materials = {
        rock: new MeshStandardMaterial({ color: colors.rock, roughness: 0.95 }),
        rockSurface: new MeshStandardMaterial({ color: colors.rock, side: DoubleSide, roughness: 0.95 }),
        lotus: new MeshStandardMaterial({ color: colors.lotus, side: DoubleSide, roughness: 0.72, depthWrite: false }),
        board: new MeshStandardMaterial({ color: colors.board, roughness: 0.82 }),
        boardSurface: new MeshStandardMaterial({ color: colors.board, side: DoubleSide, roughness: 0.82 }),
        wheel: createLandmarkMaterial(),
    };
    const wheels = new Map<string, BufferGeometry>();
    const models = new Map<string, BufferGeometry>();
    const getPlatform = (item: Platform) => {
        if (!item.body) return platformGeometry(item);
        const key = item.body.model;
        let geometry = models.get(key);
        if (!geometry) {
            const model = region.rockModels?.[key];
            if (!model) throw new Error('Missing floating platform geometry: ' + key);
            geometry = platformGeometry(model);
            models.set(key, geometry);
        }
        return geometry;
    };
    const getWheel = (item: Extract<Mechanism, { kind: 'wheel' }>) => {
        const key = `${item.radius}:${item.halfWidth}`;
        let geometry = wheels.get(key);
        if (!geometry) {
            geometry = wheelGeometry(item.radius, item.halfWidth);
            wheels.set(key, geometry);
        }
        return geometry;
    };
    const tracks = (region.mechanisms ?? []).map((item, index) => {
        const frame = new Group();
        frame.scale.set(1, item.kind === 'wheel' || item.body ? 1 : heightScale, worldZDirection);
        group.add(frame);
        const { path, mesh, sample } = item.kind === 'wheel'
            ? wheelTrack(item, world, frame, getWheel(item), materials.wheel)
            : platformTrack(item, world, frame, getPlatform(item),
                item.body || item.kind === 'lotus' ? materials[item.kind] : materials[`${item.kind}Surface`]);
        if (item.kind !== 'wheel' && !mesh.material.depthWrite) mesh.renderOrder = index + 1;
        sample(0);
        const segments: number[] = [];
        for (let i = 1; i < path.length; i++) segments.push(...path[i - 1], ...path[i]);
        const tiers = new Set(item.floors.map((id) => tierById.get(id)));
        return { item, mesh, sample, frame, segments, tiers };
    });
    const empty = new LineSegmentsGeometry();
    const line = new LineSegments2(empty,
        new LineMaterial({ color: styles.mechanismPath, linewidth: 1.5, dashed: true, dashSize: 4, gapSize: 2 }));
    const byFloor = new Map<number | null, LineSegmentsGeometry>();
    const buildPaths = (visible: typeof tracks) => {
        const paths: number[] = [];
        for (const { segments } of visible) paths.push(...segments);
        if (!paths.length) return empty;
        line.geometry = new LineSegmentsGeometry().setPositions(paths);
        line.computeLineDistances();
        return line.geometry;
    };
    for (const floor of [null, ...new Set(tierById.values())]) {
        byFloor.set(floor, buildPaths(tracks.filter(({ tiers }) => floor === null || tiers.has(floor))));
    }
    group.add(line);
    let pathsVisible = true;
    let wheelLandmarksVisible = true;
    let focused = tracks;
    let sliced: LineSegmentsGeometry | undefined;
    const clearSlice = () => {
        if (sliced && sliced !== empty) sliced.dispose();
        sliced = undefined;
    };
    const updatePaths = () => { line.visible = pathsVisible && line.geometry !== empty; };
    const updateFrames = () => {
        const visible = new Set(focused);
        for (const track of tracks) {
            track.frame.visible = visible.has(track) && (track.item.kind !== 'wheel' || wheelLandmarksVisible);
        }
    };
    const { wheel, ...platforms } = materials;
    const fadePlatforms = createMaterialFade(Object.values(platforms));
    const fadeWheel = createMaterialFade([wheel]);
    const fadePaths = createMaterialFade([line.material]);
    let elapsed = 0;
    let previous: number | undefined;
    return {
        group,
        fade(opacity: number, wheelOpacity = 1, pathOpacity = 1) {
            group.visible = opacity > 0;
            fadePlatforms(opacity);
            fadeWheel(opacity * wheelOpacity);
            fadePaths(opacity * pathOpacity);
            if (wheelLandmarksVisible !== (wheelOpacity > 0)) {
                wheelLandmarksVisible = wheelOpacity > 0;
                updateFrames();
            }
            pathsVisible = pathOpacity > 0;
            updatePaths();
        },
        focus(floor: number | null, slice: ElevationSlice | null = null) {
            if (!slice) {
                clearSlice();
                focused = tracks.filter(({ tiers }) => floor === null || tiers.has(floor));
                line.geometry = byFloor.get(floor) ?? empty;
            } else {
                const visible = tracks.filter(({ item }) => elevationMatchesMechanism(item, slice));
                if (!sliced || visible.length !== focused.length || !visible.every((track, i) => track === focused[i])) {
                    clearSlice();
                    sliced = buildPaths(visible);
                }
                focused = visible;
                line.geometry = sliced;
            }
            updateFrames();
            updatePaths();
        },
        restart() {
            elapsed = 0;
            previous = undefined;
            for (const { sample } of tracks) sample(0);
        },
        scaleDashes(scale: number) {
            if (line.material.dashScale !== scale) line.material.dashScale = scale;
        },
        update(time: number, playing: boolean) {
            if (!playing || !group.visible) {
                previous = undefined;
                return false;
            }
            if (previous !== undefined) elapsed += Math.min(time - previous, 100) / 1000;
            previous = time;
            let animate = false;
            for (const { frame, sample } of tracks) if (frame.visible && sample(elapsed)) animate = true;
            return animate;
        },
        dispose() {
            const geometries = new Set(tracks.map(({ mesh }) => mesh.geometry));
            for (const geometry of geometries) geometry.dispose();
            for (const material of Object.values(materials)) material.dispose();
            clearSlice();
            for (const geometry of new Set(byFloor.values())) if (geometry !== empty) geometry.dispose();
            empty.dispose();
            line.material.dispose();
            group.clear();
        },
    };
}
