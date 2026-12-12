import type { Vec3 } from '@endfield-noclip/package-format/values';

export type { Vec3 };

/** World coordinates, viewer angles and vertical field of view in radians. */
export type Pose = {
    position: Vec3;
    yaw: number;
    pitch: number;
    fovY: number;
};

/** Each anchor owns the outgoing segment. Durations are positive seconds. */
export type Segment = {
    duration: number;
    easing: 'linear' | 'smooth' | 'in' | 'out';
    path: 'line' | 'curve' | 'bezier' | 'orbit';
    control?: Vec3;
    center?: Vec3;
    /** Signed whole revolutions in addition to the shortest arc. */
    turns?: number;
    lookAt?: boolean;
};

export type Anchor = Pose & { segment: Segment };
export type Motion = {
    duration: number;
    times: number[];
    smoothed: boolean;
    sample: (seconds: number) => Pose;
};

export function snapshot({ position, yaw, pitch, fovY }: Pose): Pose {
    return { position: [...position], yaw, pitch, fovY };
}

export function anchor(pose: Pose, duration = 3): Anchor {
    return {
        ...snapshot(pose),
        segment: { duration, path: 'line', easing: 'linear' },
    };
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const shortest = (angle: number) =>
    Math.atan2(Math.sin(angle), Math.cos(angle));

function offsetMidpoint(a: Pose, b: Pose, scale: number): Vec3 {
    const [x, y, z] = a.position;
    const [bx, by, bz] = b.position;
    const distance = Math.hypot(bx - x, bz - z);
    // Duplicating an anchor is a natural way to start a full orbit or a vertical spiral.
    const angle = distance < 0.01 ? a.yaw : Math.atan2(z - bz, bx - x);
    const offset = Math.max(5, distance * scale);
    return [
        (x + bx) / 2 + offset * Math.sin(angle),
        (y + by) / 2,
        (z + bz) / 2 + offset * Math.cos(angle),
    ];
}

export const defaultCenter = (a: Pose, b: Pose) => offsetMidpoint(a, b, 0.5);
export const defaultControl = (a: Pose, b: Pose) => offsetMidpoint(a, b, 0.25);

function ease(mode: Segment['easing'], t: number) {
    switch (mode) {
        case 'smooth':
            return t * t * (3 - 2 * t);
        case 'in':
            return t * t;
        case 'out':
            return t * (2 - t);
        case 'linear':
            return t;
    }
}

function orbit(a: Anchor, b: Anchor, t: number): Vec3 {
    const [x, , z] = a.segment.center ?? defaultCenter(a, b);
    const [ax, ay, az] = a.position;
    const [bx, by, bz] = b.position;
    const r0 = Math.hypot(ax - x, az - z);
    const r1 = Math.hypot(bx - x, bz - z);
    const start = Math.atan2(ax - x, az - z);
    const end = Math.atan2(bx - x, bz - z);
    const turns = a.segment.turns ?? 1;
    let arc = r0 && r1 ? shortest(end - start) : 0;
    // Antipodes have two equally short arcs; keep the requested rotation direction.
    if (Math.abs(Math.abs(arc) - Math.PI) < 1e-10) {
        arc = turns < 0 ? -Math.PI : Math.PI;
    }
    const angle = (r0 ? start : end) + (turns * 2 * Math.PI + arc) * t;
    const r = mix(r0, r1, t);
    return [x + r * Math.sin(angle), mix(ay, by, t), z + r * Math.cos(angle)];
}

function positionAt(anchors: readonly Anchor[], i: number, t: number): Vec3 {
    const a = anchors[i];
    const b = anchors[i + 1];
    const { path, duration } = a.segment;
    if (path === 'orbit') return orbit(a, b, t);
    const control =
        path === 'bezier' && (a.segment.control ?? defaultControl(a, b));
    const prev = anchors[i - 1];
    const next = anchors[i + 2];
    function coordinate(k: number) {
        const start = a.position[k];
        const end = b.position[k];
        if (control) {
            return mix(mix(start, control[k], t), mix(control[k], end, t), t);
        }
        if (path === 'line') return mix(start, end, t);

        // Cubic Hermite with a shared velocity at each knot, even for unequal durations.
        const incoming = prev
            ? ((end - prev.position[k]) * duration) /
              (prev.segment.duration + duration)
            : end - start;
        const outgoing = next
            ? ((next.position[k] - start) * duration) /
              (duration + b.segment.duration)
            : end - start;
        return (
            mix(start, end, t * t * (3 - 2 * t)) +
            t * (1 - t) * ((1 - t) * incoming - t * outgoing)
        );
    }
    return [coordinate(0), coordinate(1), coordinate(2)];
}

function target(a: Anchor | undefined, b: Anchor | undefined) {
    if (a?.segment.path === 'orbit' && a.segment.lookAt && b) {
        return a.segment.center ?? defaultCenter(a, b);
    }
}

function facing(position: Vec3, center: Vec3 | undefined, fallback: Pose) {
    if (!center) return fallback;
    const x = center[0] - position[0];
    const y = center[1] - position[1];
    const z = center[2] - position[2];
    const horizontal = Math.hypot(x, z);
    return {
        yaw: horizontal ? Math.atan2(x, z) : fallback.yaw,
        pitch: horizontal || y ? Math.atan2(y, horizontal) : fallback.pitch,
    };
}

// Four-point Gauss-Legendre integration on each side of a knot. Splitting at
// the knots avoids moving a velocity jump to the filter's individual taps.
const quadrature = [
    [-0.8611363115940526, 0.3478548451374538],
    [-0.3399810435848563, 0.6521451548625461],
    [0.3399810435848563, 0.6521451548625461],
    [0.8611363115940526, 0.3478548451374538],
];

/** Tolerance is the maximum displacement in metres from the original motion.
 * Zero bypasses filtering, in particular for frame-by-frame recordings. */
export function compile(anchors: readonly Anchor[], tolerance = 0): Motion {
    let duration = 0;
    const times = anchors.map(({ segment }, i) => {
        const start = duration;
        if (i + 1 < anchors.length) duration += segment.duration;
        return start;
    });

    function poseAt(i: number, seconds: number): Pose {
        const a = anchors[i];
        const b = anchors[i + 1];
        const center = target(a, b);
        // Extend a locked orbit's endpoint orientation into its neighbouring free segments.
        const start = facing(
            a.position,
            center ?? target(anchors[i - 1], a),
            a,
        );
        if (!b || seconds <= times[i]) {
            return {
                position: [...a.position],
                yaw: start.yaw,
                pitch: start.pitch,
                fovY: a.fovY,
            };
        }
        const t = ease(
            a.segment.easing,
            (seconds - times[i]) / a.segment.duration,
        );
        const position = positionAt(anchors, i, t);
        const fovY = mix(a.fovY, b.fovY, t);
        if (center) return { position, fovY, ...facing(position, center, a) };
        const end = facing(b.position, target(b, anchors[i + 2]), b);
        return {
            position,
            yaw: start.yaw + shortest(end.yaw - start.yaw) * t,
            pitch: mix(start.pitch, end.pitch, t),
            fovY,
        };
    }

    // Average the original motion over a symmetric time window. The parabolic
    // weight vanishes at both ends and preserves uniform travel exactly.
    function blend(i: number, time: number, width: number, base: Pose): Pose {
        const position: Vec3 = [0, 0, 0];
        let yaw = 0,
            pitch = 0,
            fovY = 0;
        function integrate(segment: number, left: number, right: number) {
            if (right <= left) return;
            const half = (right - left) / 2;
            for (const [node, weight] of quadrature) {
                const u = left + (1 + node) * half;
                const w = weight * half * 0.75 * (1 - u * u);
                const p = poseAt(segment, time + u * width);
                for (let k = 0; k < 3; k++) position[k] += w * p.position[k];
                yaw += w * shortest(p.yaw - base.yaw);
                pitch += w * (p.pitch - base.pitch);
                fovY += w * (p.fovY - base.fovY);
            }
        }
        const left = Math.max(-1, (times[i] - time) / width);
        const right = Math.min(1, (times[i + 1] - time) / width);
        integrate(i - 1, -1, left);
        integrate(i, left, right);
        integrate(i + 1, right, 1);
        return {
            position,
            yaw: base.yaw + yaw,
            pitch: base.pitch + pitch,
            fovY: base.fovY + fovY,
        };
    }

    function span(i: number) {
        const { segment, position, yaw, pitch, fovY } = anchors[i];
        const next = anchors[i + 1];
        if (
            segment.path === 'line' &&
            yaw === next.yaw &&
            pitch === next.pitch &&
            fovY === next.fovY &&
            position.every((v, k) => v === next.position[k])
        )
            return 0;
        // Limit the angle inside a window so a tight orbit cannot collapse.
        if (segment.path === 'orbit')
            return (
                (segment.duration * 0.08) / (Math.abs(segment.turns ?? 1) + 0.5)
            );
        return segment.duration * 0.85;
    }

    const softLimit = tolerance * 0.85;
    const widths =
        tolerance > 0
            ? anchors.map(({ position }, i) => {
                  if (!i || i === anchors.length - 1) return 0;
                  let width = Math.min(span(i - 1), span(i));
                  // Tight corners need a shorter transition than nearly straight runs.
                  for (let attempt = 0; width > 0 && attempt < 16; attempt++) {
                      const p = blend(i, times[i], width, anchors[i]).position;
                      const offset = Math.hypot(
                          p[0] - position[0],
                          p[1] - position[1],
                          p[2] - position[2],
                      );
                      if (offset <= softLimit) return width;
                      width *= Math.min(0.9, Math.sqrt(softLimit / offset));
                  }
                  return 0;
              })
            : null;

    function sample(seconds: number): Pose {
        if (!anchors.length) throw new RangeError('Empty camera trajectory');
        let i = 0;
        let high = anchors.length;
        while (i + 1 < high) {
            const mid = (i + high) >>> 1;
            if (times[mid] <= seconds) i = mid;
            else high = mid;
        }
        if (!widths || seconds <= 0 || seconds >= duration)
            return poseAt(i, seconds);
        const t = (seconds - times[i]) / anchors[i].segment.duration;
        // smoothstep has zero slope at knots. With span <= 0.85 * duration
        // the window can reach only the two immediately adjacent segments.
        const width = mix(widths[i], widths[i + 1], ease('smooth', t));
        if (width <= 0) return poseAt(i, seconds);
        const base = poseAt(i, seconds);
        const pose = blend(i, seconds, width, base);
        // A curved segment can bow further between knots. Approach the bound
        // smoothly, leaving the knot velocities untouched.
        const original = base.position;
        const p = pose.position;
        const offset = Math.hypot(
            p[0] - original[0],
            p[1] - original[1],
            p[2] - original[2],
        );
        if (offset > softLimit) {
            const margin = tolerance - softLimit;
            const ratio =
                (softLimit +
                    margin * Math.tanh((offset - softLimit) / margin)) /
                offset;
            for (let k = 0; k < 3; k++) p[k] = mix(original[k], p[k], ratio);
        }

        // Keep an orbit's subject locked. Ease the adjacent free shot towards
        // the same direction before entering (and away from it after leaving).
        const lock = target(anchors[i], anchors[i + 1]);
        const before = target(anchors[i - 1], anchors[i]);
        const after = target(anchors[i + 1], anchors[i + 2]);
        const neighbor = t < 0.5 ? before : after;
        const center = lock ?? neighbor;
        if (center) {
            // Where two locked shots change subjects, keep the filtered
            // direction at the handoff and reacquire the new subject gradually.
            const edge = ease('smooth', Math.abs(t * 2 - 1));
            const weight = lock ? (neighbor ? 1 - edge : 1) : edge;
            const aim = facing(p, center, pose);
            pose.yaw += weight * shortest(aim.yaw - pose.yaw);
            pose.pitch = mix(pose.pitch, aim.pitch, weight);
        }
        return pose;
    }
    return { duration, times, sample, smoothed: !!widths?.some((w) => w > 0) };
}
