import { behaviorGeometry, type BehaviorOverlay, type GamePoint, type MapPoint } from '@/data/marker/behavior';
import type { Connection } from '../../model/region';
import { jumpArc } from './jumpArc';
import { fitButterflyScatter } from './butterflyScatter';
import { appendButterflyFlight, appendButterflyScatter, emptyBehaviorScene, renderRecord, type BehaviorCircle, type BehaviorLine } from '@/services/map/behaviorScene';

export type Route = Pick<BehaviorLine, 'colorRole' | 'weight' | 'opacity' | 'dash' | 'flow' | 'delay' | 'duration'> & {
    points: GamePoint[];
};
export type Node = Pick<BehaviorCircle, 'colorRole' | 'radius' | 'fillOpacity' | 'weight'> & { point: GamePoint };
export type SpatialScene = { lines: Route[]; circles: Node[]; timelineDuration: number };

export function createSpatialBehaviorScene(records: BehaviorOverlay[], selectedId: string, level: string,
    markerPosition: (id: string) => GamePoint | undefined, connections: Connection[] = []): SpatialScene {
    const scene: SpatialScene = { lines: [], circles: [], timelineDuration: 0 };
    const chestByLeader = new Map(records.flatMap((record) =>
        record.kind === 'relation' ? [[record.anchorId, record.targetId] as const] : []));
    const geometryByRecord = new Map(records.map((record) => [record, behaviorGeometry(record, level)]));
    const nativeLeaders = new Set(records.flatMap((record) => {
        const geometry = geometryByRecord.get(record);
        return geometry?.kind === 'butterfly-path' && geometry.authored ? [record.anchorId] : [];
    }));
    for (const record of records) {
        const planar = emptyBehaviorScene();
        planar.timelineDuration = scene.timelineDuration;
        const geometry = geometryByRecord.get(record);
        if (record.kind === 'butterfly-path' && geometry?.kind === 'butterfly-path' && geometry.authored) {
            const { flight, stages } = geometry.authored;
            const arcs = connections.map(jumpArc).filter((arc) => arc !== undefined);
            const planned = emptyBehaviorScene<GamePoint>();
            planned.timelineDuration = scene.timelineDuration;
            let allOnLaunchers = true;
            for (const stage of stages) {
                const points = stage.orderedPoints;
                const { paths, center, matched } = fitButterflyScatter(points, arcs);
                allOnLaunchers &&= matched === points.length;
                appendButterflyScatter(planned, points, paths, center);
            }
            if (!allOnLaunchers) {
                // The leader flies independently of its scatter slots. Never
                // detour its spline to a group and then back to the same sample.
                const leader = emptyBehaviorScene<GamePoint>();
                leader.timelineDuration = scene.timelineDuration;
                appendButterflyFlight(leader, flight);
                planned.lines.unshift(...leader.lines);
                planned.timelineDuration = Math.max(planned.timelineDuration, leader.timelineDuration);
            }
            scene.lines.push(...planned.lines);
            scene.circles.push(...planned.circles);
            scene.timelineDuration = planned.timelineDuration;
            continue;
        }
        if (record.kind === 'trajectory' && geometry?.kind === 'trajectory') {
            renderRecord(planar, record, selectedId);
            const line = planar.lines[0];
            // Spatial trajectories already contain samples of the authored cubic spline.
            if (line) scene.lines.push({ ...line, points: geometry.points });
        } else {
            let positionAt: (point: MapPoint) => GamePoint | undefined;
            if (record.kind === 'butterfly-path' && geometry?.kind === 'butterfly-path') {
                const chest = chestByLeader.get(record.anchorId);
                const target = chest ? markerPosition(chest) : undefined;
                positionAt = (point) => geometry.positionAt(point) ?? (point === record.targetPos ? target : undefined);
                // A missing endpoint must not consume time in the visible XYZ timeline.
                const segments = record.segments.filter(({ points }) => points.every((point) => positionAt(point)));
                renderRecord(planar, { ...record, segments }, selectedId);
            } else if (record.kind === 'relation') {
                const anchor = markerPosition(record.anchorId);
                const target = markerPosition(record.targetId);
                if (!anchor || !target) continue;
                positionAt = (point) => point === record.anchorPos ? anchor : target;
                renderRecord(planar, record, selectedId);
                // The native flight already joins the guide and chest. Keep
                // the relation endpoint, without a straight shortcut across it.
                if (nativeLeaders.has(record.anchorId)) {
                    planar.lines.length = 0;
                    planar.timelineDuration = scene.timelineDuration;
                }
            } else continue;
            for (const line of planar.lines) {
                const points = line.points.map(positionAt);
                if (points.every((point) => point !== undefined)) {
                    scene.lines.push({ ...line, points });
                }
            }
            for (const circle of planar.circles) {
                const point = positionAt(circle.point);
                if (point) scene.circles.push({ ...circle, point });
            }
        }
        scene.timelineDuration = planar.timelineDuration;
    }
    return scene;
}
