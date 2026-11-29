import {
    BufferGeometry, CircleGeometry, CylinderGeometry, DoubleSide, Float32BufferAttribute, FrontSide,
    GreaterDepth, Group, MathUtils, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, Ray, RingGeometry, Vector3,
} from 'three';
import { MeshBVH } from 'three-mesh-bvh';

const groundInterval = 100;
const rayStart = 0.04;
const iconPixels = 30;
const pulseDuration = 1200;

function insetPolygon(ring: readonly [number, number][], distance: number): [number, number][] {
    const normals = ring.map(([x0, z0], i) => {
        const [x1, z1] = ring[(i + 1) % ring.length];
        const dx = x1 - x0;
        const dz = z1 - z0;
        const length = Math.hypot(dx, dz);
        // Ring winds CW from +Y, so (dz, -dx) points inward.
        return [dz / length, -dx / length] as const;
    });
    return ring.map(([px, pz], i) => {
        const [nx0, nz0] = normals[(i + ring.length - 1) % ring.length];
        const [nx1, nz1] = normals[i];
        const det = nx0 * nz1 - nz0 * nx1;
        return [
            px + distance * (nz1 - nz0) / det,
            pz + distance * (nx0 - nx1) / det,
        ];
    });
}

function iconGeometry() {
    // Matches the 2D locator icon silhouette (icon_char.png) as a thin chamfered 3D badge.
    const outer: readonly [number, number][] = [[0, 0.6], [0.405, -0.4], [0, -0.21], [-0.405, -0.4]];
    const bevel = insetPolygon(outer, 0.016);
    const inner = insetPolygon(outer, 0.06);
    const yBottom = 0.04;
    const yMidBot = 0.056;
    const yMidTop = 0.114;
    const yTop = 0.13;
    const positions: number[] = [];
    const point = ([x, z]: readonly [number, number], y: number): [number, number, number] => [x, y, z];
    const tri = (a: number[], b: number[], c: number[]) => {
        positions.push(...a, ...b, ...c);
    };

    // Group 0: inner white core (top + bottom caps)
    tri(point(inner[0], yTop), point(inner[1], yTop), point(inner[2], yTop));
    tri(point(inner[0], yTop), point(inner[2], yTop), point(inner[3], yTop));
    tri(point(inner[0], yBottom), point(inner[2], yBottom), point(inner[1], yBottom));
    tri(point(inner[0], yBottom), point(inner[3], yBottom), point(inner[2], yBottom));

    // Group 1: unified charcoal casing (top border, 45° top bevel, side wall, 45° bottom bevel, bottom border)
    for (let i = 0; i < outer.length; i++) {
        const j = (i + 1) % outer.length;
        tri(point(bevel[i], yTop), point(bevel[j], yTop), point(inner[j], yTop));
        tri(point(bevel[i], yTop), point(inner[j], yTop), point(inner[i], yTop));
        tri(point(bevel[i], yTop), point(outer[i], yMidTop), point(outer[j], yMidTop));
        tri(point(bevel[i], yTop), point(outer[j], yMidTop), point(bevel[j], yTop));
        tri(point(outer[i], yMidTop), point(outer[i], yMidBot), point(outer[j], yMidBot));
        tri(point(outer[i], yMidTop), point(outer[j], yMidBot), point(outer[j], yMidTop));
        tri(point(outer[i], yMidBot), point(bevel[i], yBottom), point(bevel[j], yBottom));
        tri(point(outer[i], yMidBot), point(bevel[j], yBottom), point(outer[j], yMidBot));
        tri(point(bevel[i], yBottom), point(inner[j], yBottom), point(bevel[j], yBottom));
        tri(point(bevel[i], yBottom), point(inner[i], yBottom), point(inner[j], yBottom));
    }

    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.addGroup(0, 12, 0);
    geometry.addGroup(12, 120, 1);
    return geometry;
}

function groundProbe(floors: readonly Mesh<BufferGeometry>[], heightScale: number) {
    const entries = floors.map((mesh) => {
        mesh.updateWorldMatrix(true, false);
        const geometry = mesh.geometry;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        return {
            mesh,
            bounds: geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld),
            inverse: new Matrix4().copy(mesh.matrixWorld).invert(),
            tree: undefined as MeshBVH | undefined,
        };
    });
    const ray = new Ray();
    const origin = new Vector3();
    const direction = new Vector3(0, -1, 0);
    const point = new Vector3();
    const last = new Vector3();
    let lastTime = -Infinity;
    let height: number | undefined;
    let invalidated = true;
    const samePlace = (position: Vector3) => Math.hypot(last.x - position.x, last.z - position.z) <= 0.25 &&
        Math.abs(last.y - position.y) <= 0.4 * heightScale;
    const cached = (position: Vector3) => {
        // A lower position can cross the previously hit surface even inside the cache cell.
        if (!invalidated && samePlace(position) && (height === undefined || height <= position.y)) return height;
        return undefined;
    };
    const update = (position: Vector3, time: number) => {
        const dirty = invalidated || !samePlace(position) || (height !== undefined && height > position.y);
        if (!dirty) return { height, pending: false };
        if (time - lastTime < groundInterval) return { height: cached(position), pending: true };
        lastTime = time;
        invalidated = false;
        last.copy(position);
        height = undefined;
        origin.copy(position);
        origin.y += rayStart;
        for (const entry of entries) {
            const { bounds, mesh, inverse } = entry;
            const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            if (!mesh.visible || !materials.some((material) => material.visible && material.depthWrite) ||
                position.x < bounds.min.x || position.x > bounds.max.x ||
                position.z < bounds.min.z || position.z > bounds.max.z || position.y < bounds.min.y) continue;
            entry.tree ??= new MeshBVH(mesh.geometry, { indirect: true });
            ray.set(origin, direction).applyMatrix4(inverse);
            // Start with a small clearance, but exclude every intersection above the cursor.
            const near = ray.origin.distanceTo(point.copy(position).applyMatrix4(inverse));
            const hit = entry.tree.raycastFirst(ray, DoubleSide, Math.max(0, near - 1e-7));
            if (!hit) continue;
            const y = hit.point.applyMatrix4(mesh.matrixWorld).y;
            if (y <= position.y + 1e-7 && (height === undefined || y > height)) height = Math.min(y, position.y);
        }
        return { height, pending: false };
    };
    return {
        update,
        clearance(position: Vector3) {
            const y = cached(position);
            return y === undefined ? undefined : (position.y - y) / heightScale;
        },
        invalidate(reset: boolean) {
            invalidated = true;
            if (reset) lastTime = -Infinity;
        },
    };
}

interface Frame {
    position: Vector3 | undefined;
    heading: number;
    pitch?: number;
    pixelsPerUnit: number;
    moving: boolean;
    reducedMotion: boolean;
    time: number;
}

export function createTrackerCursor(floors: readonly Mesh<BufferGeometry>[], heightScale: number, dark: boolean) {
    const group = new Group();
    group.visible = false;
    const body = new Group();
    body.rotation.order = 'YXZ';
    const geometry = iconGeometry();
    const core = new MeshStandardMaterial({ roughness: 0.48, metalness: 0.02 });
    const frame = new MeshStandardMaterial({ roughness: 0.36, metalness: 0.22 });
    const icon = new Mesh(geometry, [core, frame]);
    icon.renderOrder = 4;
    const rim = new Mesh(geometry, new MeshBasicMaterial({
        transparent: true, opacity: 0.24, depthFunc: GreaterDepth, depthWrite: false, side: FrontSide,
        // Negative bias puts the second pass in front of its own solid depth, which fails GreaterDepth.
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
    }));
    rim.renderOrder = 6;
    body.add(icon, rim);

    const shadowGeometry = new CircleGeometry(1.05, 32).rotateX(-Math.PI / 2);
    const shadowColors: number[] = [1, 1, 1, 0.30];
    for (let i = 1; i < shadowGeometry.getAttribute('position').count; i++) shadowColors.push(1, 1, 1, 0);
    shadowGeometry.setAttribute('color', new Float32BufferAttribute(shadowColors, 4));
    const shadow = new Mesh(shadowGeometry,
        new MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
    const ring = new Mesh(new RingGeometry(0.72, 0.80, 36).rotateX(-Math.PI / 2),
        new MeshBasicMaterial({ transparent: true, opacity: 0.58, depthWrite: false }));
    ring.renderOrder = 1;
    const stem = new Mesh(new CylinderGeometry(0.035, 0.035, 1, 8),
        new MeshBasicMaterial({ transparent: true, opacity: 0.55, depthWrite: false }));
    const ground = new Group();
    ground.add(shadow, ring, stem);
    group.add(body, ground);

    const probe = groundProbe(floors, heightScale);
    let wasMoving = false;
    let pulseStart = -Infinity;
    const setTheme = (dark: boolean) => {
        core.color.setHex(dark ? 0xffffff : 0xfafaf8);
        core.emissive.setHex(dark ? 0xf2f2ee : 0xffffff);
        core.emissiveIntensity = dark ? 0.28 : 0.18;
        frame.color.setHex(dark ? 0x454543 : 0x2f2f2d);
        frame.emissive.setHex(dark ? 0x242422 : 0x000000);
        frame.emissiveIntensity = dark ? 0.24 : 0;
        rim.material.color.setHex(dark ? 0xfff0a0 : 0x333330);
        shadow.material.color.setHex(dark ? 0x000914 : 0x101927);
        ring.material.color.setHex(dark ? 0xf5d442 : 0xc49506);
        stem.material.color.copy(ring.material.color);
    };
    setTheme(dark);

    return {
        group,
        setTheme,
        groundClearance: (position: Vector3) => probe.clearance(position),
        invalidateGround(reset = false) {
            probe.invalidate(reset);
            if (reset) {
                wasMoving = false;
                pulseStart = -Infinity;
            }
        },
        update({ position, heading, pitch, pixelsPerUnit, moving, reducedMotion, time }: Frame) {
            group.visible = Boolean(position);
            if (!position) return false;
            if (reducedMotion || moving) pulseStart = -Infinity;
            else if (wasMoving) pulseStart = time;
            wasMoving = moving;

            const phase = (time - pulseStart) / pulseDuration;
            const pulse = phase < 1 ? Math.sin(Math.PI * phase) ** 2 : 0;
            const scale = MathUtils.clamp(iconPixels / Math.max(pixelsPerUnit, 1e-6), 0.55, 20);
            body.scale.setScalar(scale);
            body.rotation.set(-(pitch ?? 0), heading, 0);
            body.position.copy(position);
            body.position.y += pulse * Math.min(0.12, 0.8 / Math.max(pixelsPerUnit, 1e-6));

            const hit = probe.update(position, time);
            ground.visible = hit.height !== undefined;
            if (hit.height !== undefined) {
                const altitude = position.y - hit.height;
                ground.position.set(position.x, hit.height, position.z);
                shadow.position.y = 0.025;
                ring.position.y = 0.045;
                ring.material.opacity = 0.58 - 0.18 * pulse;
                stem.visible = altitude > 0.35 * heightScale;
                stem.scale.y = body.position.y - hit.height;
                stem.position.y = stem.scale.y / 2;
            }
            return hit.pending || phase < 1;
        },
        dispose() {
            group.removeFromParent();
            group.clear();
            for (const entry of [geometry, shadowGeometry, ring.geometry, stem.geometry]) entry.dispose();
            for (const entry of [core, frame, rim.material, shadow.material, ring.material, stem.material]) {
                entry.dispose();
            }
        },
    };
}
