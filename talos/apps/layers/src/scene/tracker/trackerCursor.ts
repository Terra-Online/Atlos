import {
    BufferGeometry, CircleGeometry, Color, CylinderGeometry, Float32BufferAttribute, FrontSide,
    GreaterDepth, Group, MathUtils, Mesh, MeshBasicMaterial, MeshStandardMaterial, RingGeometry, Vector3,
} from 'three';
import { Spring } from '../shared/motion.ts';
import { supportRay, supportTolerance, type FloorQueries } from '../region/terrainOcclusion.ts';
import styles from '../../styles/tokens.module.scss';

const groundInterval = 100;
const iconPixels = 30;
const pulseDuration = 1200;

const cursorColors = {
    core: [new Color(styles.trackerCoreDay), new Color(styles.trackerCoreNight)],
    coreEmissive: [new Color(styles.trackerCoreNight), new Color(styles.trackerCoreEmissiveNight)],
    frame: [new Color(styles.trackerFrameDay), new Color(styles.trackerFrameNight)],
    frameEmissive: [new Color(styles.trackerFrameEmissiveDay), new Color(styles.trackerFrameEmissiveNight)],
    rim: [new Color(styles.trackerFrameDay), new Color(styles.trackerRimNight)],
    shadow: [new Color(styles.trackerShadowDay), new Color(styles.trackerShadowNight)],
    ring: [new Color(styles.trackerRingDay), new Color(styles.trackerRingNight)],
} as const;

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

function groundProbe(floors: FloorQueries) {
    const last = new Vector3();
    let lastTime = -Infinity;
    let revision = -1;
    let height: number | undefined;
    let work: ReturnType<FloorQueries['query']> | undefined;
    const valid = () => revision === floors.revision;
    return {
        valid,
        update(position: Vector3, time: number, take?: () => boolean) {
            if (!valid()) {
                revision = floors.revision;
                work = undefined;
                lastTime = -Infinity;
            }
            if (!work && (lastTime === -Infinity || last.distanceToSquared(position) > 1e-12)) {
                if (time - lastTime < groundInterval - 1e-7) {
                    return { status: 'pending' as const, deadline: lastTime + groundInterval };
                }
                lastTime = time;
                last.copy(position);
                work = floors.query(supportRay(position), supportTolerance - 1e-7, Infinity, take);
            }
            if (work) {
                const next = work.next();
                if (!next.done) return { status: 'pending' as const };
                height = next.value?.point.y;
                work = undefined;
            }
            return height === undefined ? { status: 'miss' as const } : { status: 'hit' as const, height };
        },
        invalidate() {
            revision = -1;
            work = undefined;
        },
    };
}

export const trackerIconScale = (pixelsPerUnit: number) =>
    MathUtils.clamp(iconPixels / Math.max(pixelsPerUnit, 1e-6), 0.55, 20);

interface Frame {
    position: Vector3 | undefined;
    heading: number;
    pitch?: number;
    pixelsPerUnit: number;
    moving: boolean;
    reducedMotion: boolean;
    time: number;
    take?: () => boolean;
    budgetDeadline?: () => number;
}

export function createTrackerCursor(floors: FloorQueries, heightScale: number, dark: boolean, gameY?: (y: number) => number) {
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

    const probe = groundProbe(floors);
    const groundY = new Spring(0);
    const opacity = new Spring(0);
    let height: number | undefined;
    let visible = 0;
    let previousTime: number | undefined;
    let deadline = Infinity;
    const resetGround = () => {
        height = undefined;
        visible = 0;
        opacity.snap(0);
        ground.visible = false;
    };
    let wasMoving = false;
    let pulseStart = -Infinity;
    const setThemeMix = (mix: number) => {
        core.color.lerpColors(...cursorColors.core, mix);
        core.emissive.lerpColors(...cursorColors.coreEmissive, mix);
        core.emissiveIntensity = MathUtils.lerp(0.18, 0.28, mix);
        frame.color.lerpColors(...cursorColors.frame, mix);
        frame.emissive.lerpColors(...cursorColors.frameEmissive, mix);
        frame.emissiveIntensity = 0.24 * mix;
        rim.material.color.lerpColors(...cursorColors.rim, mix);
        shadow.material.color.lerpColors(...cursorColors.shadow, mix);
        ring.material.color.lerpColors(...cursorColors.ring, mix);
        stem.material.color.copy(ring.material.color);
    };
    const setTheme = (dark: boolean) => setThemeMix(dark ? 1 : 0);
    setTheme(dark);

    return {
        group,
        setTheme,
        setThemeMix,
        get deadline() { return deadline; },
        invalidateGround(reset = false) {
            probe.invalidate();
            resetGround();
            if (reset) {
                wasMoving = false;
                pulseStart = -Infinity;
                previousTime = undefined;
            }
        },
        update({ position, heading, pitch, pixelsPerUnit, moving, reducedMotion, time, take, budgetDeadline }: Frame) {
            deadline = Infinity;
            group.visible = Boolean(position);
            if (!position) return false;
            const dt = previousTime === undefined ? 0 : Math.max(0, (time - previousTime) / 1000);
            previousTime = time;
            if (reducedMotion || moving) pulseStart = -Infinity;
            else if (wasMoving) pulseStart = time;
            wasMoving = moving;

            const phase = (time - pulseStart) / pulseDuration;
            const pulse = phase < 1 ? Math.sin(Math.PI * phase) ** 2 : 0;
            const scale = trackerIconScale(pixelsPerUnit);
            body.scale.setScalar(scale);
            body.rotation.set(-MathUtils.clamp(pitch ?? 0, -Math.PI / 10, Math.PI / 10), heading, 0);
            body.position.copy(position);
            body.position.y += pulse * Math.min(0.12, 0.8 / Math.max(pixelsPerUnit, 1e-6));

            if (!probe.valid()) resetGround();
            // Integrate the old decoration first so a newly found surface affects subsequent frames.
            if (height !== undefined) groundY.step(height, dt, 0.14);
            opacity.step(visible, dt, 0.10);
            const hit = probe.update(position, time, take);
            if (hit.status === 'hit') {
                if (height === undefined || opacity.value === 0) groundY.snap(hit.height);
                height = hit.height;
                visible = 1;
            } else if (hit.status === 'miss') visible = 0;
            else deadline = hit.deadline ?? budgetDeadline?.() ?? time;
            if (reducedMotion) {
                if (height !== undefined) groundY.snap(height);
                opacity.snap(visible);
            }
            groundY.constrain(-Infinity, position.y);
            ground.visible = opacity.value > 0;
            if (ground.visible) {
                const altitude = body.position.y - groundY.value;
                const clearance = gameY ? gameY(position.y) - gameY(groundY.value) : (position.y - groundY.value) / heightScale;
                const reveal = MathUtils.smoothstep(clearance, 0.25, 0.45);
                ground.position.set(position.x, groundY.value, position.z);
                shadow.position.y = 0.025;
                shadow.material.opacity = opacity.value;
                ring.position.y = 0.045;
                ring.material.opacity = (0.58 - 0.18 * pulse) * opacity.value;
                stem.visible = reveal > 0;
                stem.material.opacity = 0.55 * opacity.value * reveal;
                stem.scale.y = altitude * reveal;
                stem.position.y = altitude - stem.scale.y / 2;
            }
            return phase < 1 || !opacity.settled(visible, 0.0001) ||
                (visible > 0 && height !== undefined && !groundY.settled(Math.min(height, position.y), 0.0001));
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
