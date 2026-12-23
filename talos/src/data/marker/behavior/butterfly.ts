export type MapPoint = [number, number];
export type GamePoint = [number, number, number];
export type BehaviorPoint = MapPoint | GamePoint;
export const isGamePoint = (value: unknown): value is GamePoint =>
    Array.isArray(value) && value.length === 3 &&
    value.every((component) => typeof component === 'number' && Number.isFinite(component));
export type StageMode = 'collinear' | 'branch' | 'multiline';
type Phase = 'group-entry' | 'group-members' | 'chest-entry';

export type ButterflyStage<P> = {
    mode: StageMode;
    orderedPoints: P[];
    center?: P;
    lineGroups?: P[][];
};

export type ButterflySegment<P> = {
    order: number;
    stageIndex: number;
    phase: Phase;
    kind: 'solid' | 'dash';
    points: P[];
};

export function butterflySegments<P extends BehaviorPoint>(
    leader: P, stages: ButterflyStage<P>[], target?: P,
): ButterflySegment<P>[] {
    const segments: ButterflySegment<P>[] = [];
    let current = leader;
    const append = (stageIndex: number, phase: Phase, kind: 'solid' | 'dash', points: P[]) => {
        const first = points[0];
        if (!first || !points.some((point) =>
            Math.hypot(point[0] - first[0], point[1] - first[1], (point[2] ?? 0) - (first[2] ?? 0)) > 0.01)) return;
        segments.push({ order: segments.length, stageIndex, phase, kind, points });
    };
    for (const [stageIndex, stage] of stages.entries()) {
        if (stage.mode === 'branch') {
            const center = stage.center;
            if (!center) continue;
            append(stageIndex, 'group-entry', 'solid', [current, center]);
            for (const point of stage.orderedPoints) append(stageIndex, 'group-members', 'dash', [center, point]);
            current = center;
            continue;
        }
        const groups = stage.mode === 'multiline' ? stage.lineGroups ?? [] : [stage.orderedPoints];
        for (const points of groups) {
            if (!points.length) continue;
            append(stageIndex, 'group-entry', 'solid', [current, points[0]]);
            for (let i = 1; i < points.length; i++) append(stageIndex, 'group-members', 'dash', [points[i - 1], points[i]]);
            current = points[points.length - 1];
        }
    }
    if (target) append(stages.length, 'chest-entry', 'solid', [current, target]);
    return segments;
}

export function segmentPositions(segments: ButterflySegment<MapPoint>[], geometry: unknown[]) {
    const last = segments[segments.length - 1];
    if (geometry.length !== segments.length &&
        !(geometry.length === segments.length - 1 && last?.phase === 'chest-entry')) return;
    const positions = new Map<MapPoint, GamePoint>();
    for (const [index, segment] of geometry.entries()) {
        const { kind, points } = segments[index];
        if (!Array.isArray(segment) || segment.length !== 3 || segment[0] !== Number(kind === 'dash') ||
            !isGamePoint(segment[1]) || !isGamePoint(segment[2])) return;
        positions.set(points[0], segment[1]);
        positions.set(points[1], segment[2]);
    }
    return (point: MapPoint): GamePoint | undefined => {
        const direct = positions.get(point);
        if (direct) return direct;
        // A duplicate planar position can have been omitted as a degenerate segment.
        for (const [[lat, lng], position] of positions) if (lat === point[0] && lng === point[1]) return position;
        return undefined;
    };
}
