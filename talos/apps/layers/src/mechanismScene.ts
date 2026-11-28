import {
    BoxGeometry, BufferGeometry, DoubleSide, Float32BufferAttribute, Group, Mesh,
    MeshStandardMaterial, TorusGeometry, Vector3,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { heightScale, worldZDirection } from './floorMesh';
import type { Mechanism, Position, Region } from './region';

const forward = new Vector3(0, 0, 1);
const turn = Math.PI * 2;
const colors = { rock: '#ecc7a2', lotus: '#83e2ca', wheel: '#ffc36f' };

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
    const geometry = mergeGeometries(parts)!;
    for (const part of parts) part.dispose();
    return geometry;
}

function platformTrack(item: Extract<Mechanism, { kind: 'rock' | 'lotus' }>, world: (point: Position) => Vector3, frame: Group) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(item.vertices, 3));
    geometry.setIndex(item.indices);
    geometry.computeVertexNormals();
    const points = item.path.map((point) => new Vector3(...point));
    const path = item.path.map(world);
    const distances = [0];
    for (let i = 1; i < points.length; i++) distances.push(distances[i - 1] + points[i].distanceTo(points[i - 1]));
    const length = distances[distances.length - 1];
    const first = points.findIndex((point) => Math.hypot(point.x - points[0].x, point.z - points[0].z) > 0.01);
    const initialYaw = first > 0 ? Math.atan2(points[first].x - points[0].x, points[first].z - points[0].z) : 0;
    const mesh = new Mesh(geometry, new MeshStandardMaterial({
        color: colors[item.kind], side: DoubleSide, roughness: 0.72, depthWrite: false,
    }));
    mesh.renderOrder = 1;
    frame.add(mesh);
    return { path, mesh, sample(elapsed: number) {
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
            if (Math.hypot(x, z) > 0.001) mesh.rotation.y = Math.atan2(x, z) - initialYaw + (backwards ? Math.PI : 0);
        }
        return item.mode !== 'once' || distance < length;
    } };
}

function wheelTrack(item: Extract<Mechanism, { kind: 'wheel' }>, world: (point: Position) => Vector3, frame: Group) {
    frame.position.copy(world(item.center));
    const carrier = new Group();
    carrier.quaternion.setFromUnitVectors(forward, new Vector3(...item.axis).normalize());
    frame.add(carrier);
    const local = new Vector3();
    const path = Array.from({ length: 65 }, (_, i) => {
        const angle = i * turn / 64;
        const { x, y, z } = local.set(item.radius * Math.cos(angle), item.radius * Math.sin(angle), 0)
            .applyQuaternion(carrier.quaternion);
        return new Vector3(x, y, z * worldZDirection).add(frame.position);
    });
    const mesh = new Mesh(wheelGeometry(item.radius, item.halfWidth),
        new MeshStandardMaterial({ color: colors.wheel, roughness: 0.76, depthWrite: false }));
    mesh.renderOrder = 1;
    carrier.add(mesh);
    return { path, mesh, sample(elapsed: number) {
        mesh.rotation.z = (elapsed % item.period) * turn / item.period * item.sign;
        return true;
    } };
}

export function createMechanismLayer(region: Region, world: (point: Position) => Vector3, tierById: ReadonlyMap<number, number>) {
    const group = new Group();
    const tracks = (region.mechanisms ?? []).map((item) => {
        const frame = new Group();
        frame.scale.set(1, item.kind === 'wheel' ? 1 : heightScale, worldZDirection);
        group.add(frame);
        const track = item.kind === 'wheel' ? wheelTrack(item, world, frame) : platformTrack(item, world, frame);
        track.sample(0);
        return { ...track, item, frame };
    });
    const line = new LineSegments2(new LineSegmentsGeometry(),
        new LineMaterial({ color: '#a3f2ef', linewidth: 1.5, dashed: true, dashSize: 4, gapSize: 2 }));
    group.add(line);
    let elapsed = 0;
    let previous: number | undefined;
    return {
        group,
        focus(floor: number | null) {
            const paths: number[] = [];
            for (const { frame, item, path } of tracks) {
                frame.visible = floor === null || item.floors.some((id) => tierById.get(id) === floor);
                if (!frame.visible) continue;
                for (let i = 1; i < path.length; i++) paths.push(...path[i - 1], ...path[i]);
            }
            line.visible = paths.length > 0;
            line.geometry.dispose();
            line.geometry = new LineSegmentsGeometry();
            if (paths.length) {
                line.geometry.setPositions(paths);
                line.computeLineDistances();
            }
        },
        restart() {
            elapsed = 0;
            previous = undefined;
            for (const { sample } of tracks) sample(0);
        },
        scaleDashes(scale: number) { line.material.dashScale = scale; },
        update(time: number, playing: boolean) {
            if (!playing) {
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
            for (const { mesh } of tracks) {
                mesh.geometry.dispose();
                mesh.material.dispose();
            }
            line.geometry.dispose();
            line.material.dispose();
            group.clear();
        },
    };
}
