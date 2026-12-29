import { CatmullRomCurve3, Vector3 } from 'three';
import type { GamePoint } from '@/data/marker/behavior';
import type { jumpArc } from './jumpArc';

type Arc = NonNullable<ReturnType<typeof jumpArc>>;
type Sample = { point: GamePoint; t: number };
const distance = (a: GamePoint, b: GamePoint) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function fitArc(arc: Arc, samples: Sample[]) {
    samples.sort((a, b) => a.t - b.t);
    if (samples[0].t > 0) samples.unshift({ t: 0, point: arc.point(0) });
    if (samples[samples.length - 1].t < 1) samples.push({ t: 1, point: arc.point(1) });
    const path = [samples[0].point];
    for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i];
        const left = arc.point(a.t), right = arc.point(b.t);
        const steps = Math.max(1, Math.ceil((b.t - a.t) * 24));
        for (let j = 1; j < steps; j++) {
            const u = j / steps;
            const p = arc.point(a.t + (b.t - a.t) * u);
            // The collectibles can sit above the player arc. Interpolate their
            // measured offsets so the curve goes through each actual XYZ.
            for (let axis = 0; axis < 3; axis++)
                p[axis] += (a.point[axis] - left[axis]) * (1 - u) + (b.point[axis] - right[axis]) * u;
            path.push(p);
        }
        path.push(b.point);
    }
    return path;
}

function smoothChain(points: GamePoint[]) {
    if (points.length < 3) return points;
    const curve = new CatmullRomCurve3(points.map(([x, y, z]) => new Vector3(x, y, z)));
    const path = [points[0]];
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        // Keep vertical columns exactly vertical at their junction with a slope.
        if (a[0] !== b[0] || a[2] !== b[2]) {
            const steps = Math.min(16, Math.max(2, Math.ceil(distance(a, b))));
            for (let j = 1; j < steps; j++) {
                const p = curve.getPoint((i - 1 + j / steps) / (points.length - 1));
                path.push([p.x, p.y, p.z]);
            }
        }
        path.push(b);
    }
    return path;
}

// Build local XYZ chains, splitting at junctions. This also works for points
// stacked vertically, where a horizontal projection has no ordering at all.
function localPaths(points: GamePoint[]) {
    if (points.length < 2) return [];
    const adjacent = points.map(() => [] as number[]);
    const used = new Set([0]);
    while (used.size < points.length) {
        let best = Infinity, from = 0, to = 0;
        for (const i of used) for (let j = 0; j < points.length; j++) {
            if (used.has(j)) continue;
            const length = distance(points[i], points[j]);
            if (length < best) { best = length; from = i; to = j; }
        }
        adjacent[from].push(to);
        adjacent[to].push(from);
        used.add(to);
    }
    const paths: GamePoint[][] = [];
    const visited = new Set<number>();
    function visit(i: number) {
        visited.add(i);
        for (let next of adjacent[i]) {
            if (visited.has(next)) continue;
            const path = [points[i]];
            let previous = i;
            while (adjacent[next].length === 2) {
                visited.add(next);
                path.push(points[next]);
                const onward = adjacent[next].find((k) => k !== previous)!;
                previous = next;
                next = onward;
            }
            path.push(points[next]);
            paths.push(smoothChain(path));
            visit(next);
        }
    }
    visit(adjacent.findIndex((neighbors) => neighbors.length === 1));
    return paths;
}

export function fitButterflyScatter(points: GamePoint[], arcs: Arc[]) {
    const groups = new Map<Arc, Sample[]>();
    for (const point of points) {
        let best = 5, chosen: Arc | undefined, parameter = 0;
        for (const arc of arcs) {
            const t = arc.parameter(point);
            if (!(t >= -0.05 && t <= 1.05)) continue;
            const error = distance(point, arc.point(t));
            if (error < best) { best = error; chosen = arc; parameter = t; }
        }
        if (!chosen) continue;
        const group = groups.get(chosen) ?? [];
        group.push({ point, t: parameter });
        groups.set(chosen, group);
    }
    const paths: GamePoint[][] = [], matched = new Set<GamePoint>();
    for (const [arc, samples] of groups) {
        if (samples.length < 2) continue;
        const ts = samples.map(({ t }) => t);
        if (Math.max(...ts) - Math.min(...ts) < 0.1) continue;
        samples.forEach(({ point }) => matched.add(point));
        paths.push(fitArc(arc, samples));
    }
    const rest = points.filter((p) => !matched.has(p));
    let center: GamePoint | undefined;
    if (rest.length >= 3) {
        const mean: GamePoint = [0, 0, 0];
        for (const point of rest) for (let i = 0; i < 3; i++) mean[i] += point[i] / rest.length;
        const radii = rest.map((p) => distance(p, mean));
        const radius = Math.max(...radii);
        // A ring of satellites around a common center is a radial scatter.
        // Use a 3D radius and opposite pairs, independent of the camera plane.
        if (radius > 0 && Math.min(...radii) > radius * 0.8 && rest.every((p) => rest.some((q) =>
            Math.hypot(p[0] + q[0] - 2 * mean[0], p[1] + q[1] - 2 * mean[1], p[2] + q[2] - 2 * mean[2]) < radius * 0.15))) {
            center = mean;
        }
    }
    if (center) {
        for (const p of rest) paths.push([center, p]);
    } else paths.push(...localPaths(rest));
    return { paths, center, matched: matched.size };
}
