type Position = [number, number, number];
type Role = 'aurylene' | 'butterfly' | 'relation' | 'unlock';

interface Line {
    role: Role;
    points: Position[];
    weight: number;
    opacity: number;
    dash?: [number, number];
    flow?: boolean;
    delay: number;
    duration: number;
}

interface Node {
    role: Role;
    point: Position;
    radius: number;
    fill: number;
    weight: number;
}

type Table = {
    paths: Line[][];
    points: Record<string, { path: number; nodes: Node[] }>;
};

const tables = import.meta.glob<Table>('./data/*_*.json', { import: 'default' });

export async function loadGuide(level: string, id: string) {
    const table = await tables[`./data/${level}.json`]?.();
    const marker = table?.points[id];
    if (!marker) return null;
    return { lines: table.paths[marker.path], nodes: marker.nodes };
}

export type Guide = NonNullable<Awaited<ReturnType<typeof loadGuide>>>;

// Each segment carries its arc distance so clipping, zoom and camera motion
// cannot restart the reveal or change the direction of a moving collectible.
export function guideGeometry(guide: Guide, colors: Record<Role, number[]>) {
    const count = guide.lines.reduce((n, l) => n + l.points.length - 1, guide.nodes.length);
    const vertices = new Float32Array(count * 20);
    const origin = guide.lines[0].points[0];
    const min = origin.slice();
    const max = origin.slice();
    const local = (p: Position) => p.map((v, i) => {
        min[i] = Math.min(min[i], v);
        max[i] = Math.max(max[i], v);
        return v - origin[i];
    });
    let offset = 0;
    let duration = 0;
    let loop = false;
    for (const line of guide.lines) {
        const distances = [0];
        const points = line.points.map(local);
        for (let i = 1; i < points.length; ++i) {
            const [x, y, z] = points[i];
            const p = points[i - 1];
            distances.push(distances[i - 1] + Math.hypot(x - p[0], y - p[1], z - p[2]));
        }
        const length = distances[distances.length - 1];
        const movingDash = line.role === 'butterfly' && !!line.dash;
        const motion = line.flow ? 1 : movingDash ? 2 : 0;
        loop ||= motion !== 0;
        duration = Math.max(duration, line.delay + line.duration);
        for (let i = 1; i < points.length; i++) {
            if (distances[i] === distances[i - 1]) continue;
            vertices.set([
                ...points[i - 1], distances[i - 1], ...points[i], distances[i],
                ...colors[line.role], line.opacity,
                line.weight / 2, ...(line.dash ?? [0, 0]), length,
                line.delay, line.duration, motion, 0,
            ], offset);
            offset += 20;
        }
    }
    for (const node of guide.nodes) {
        const pos = local(node.point);
        vertices.set([
            ...pos, 0, ...pos, 0, ...colors[node.role], 1,
            node.radius + node.weight / 2, node.weight, 0, 0, 0, 0, 3, node.fill,
        ], offset);
        offset += 20;
    }
    return { origin, min, max, vertices: vertices.subarray(0, offset), duration, loop };
}
