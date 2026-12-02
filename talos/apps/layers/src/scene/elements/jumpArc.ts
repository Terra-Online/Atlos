import type { Connection, Position } from '../../model/region';

// The launcher's vertical parabola in game coordinates. Both the facility
// renderer and its butterfly scatter use this before applying height scaling.
export function jumpArc(link: Connection) {
    if ((link.kind !== 'jumpMachine' && link.kind !== 'launch') || link.positions.length !== 2) return;
    const [a, b] = link.positions;
    const apex = link.apex ?? Math.max(a[1], b[1]) + 3;
    const bend = (Math.sqrt(Math.max(0, apex - a[1])) + Math.sqrt(Math.max(0, apex - b[1]))) ** 2;
    const dx = b[0] - a[0], dz = b[2] - a[2];
    const span = dx * dx + dz * dz;
    return {
        parameter(p: Position) {
            return span ? ((p[0] - a[0]) * dx + (p[2] - a[2]) * dz) / span : NaN;
        },
        point(t: number): Position {
            return [a[0] + dx * t, a[1] + (b[1] - a[1]) * t + bend * t * (1 - t), a[2] + dz * t];
        },
    };
}
