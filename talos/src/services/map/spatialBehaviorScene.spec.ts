import { describe, expect, it } from 'vitest';
import type { Connection } from '../../../apps/layers/src/model/region';
import { behaviorGeometry, findBehaviorForMarker, type GamePoint } from '@/data/marker/behavior';
import { createSpatialBehaviorScene, type Route } from '../../../apps/layers/src/scene/elements/behaviorScene';

const subregion = 'WL_2';
const level = 'map02_lv002';

describe('spatial marker behavior', () => {
    it('draws the authored elevated spline and parallel branch links for the butterfly and its chest', async () => {
        const leader = '22800530117', chest = '22800530118';
        const positions: Record<string, GamePoint> = {
            [leader]: [-1335.54, 285.11, -24.365],
            [chest]: [-1326.24, 289.132, -43.16],
        };
        const scenes: Route[][] = [];
        for (const id of [leader, chest]) {
            const records = await findBehaviorForMarker(subregion, id);
            const spatial = createSpatialBehaviorScene(records, id, level, (key) => positions[key]);
            const solid = spatial.lines.filter(({ colorRole, dash }) => colorRole === 'butterfly' && !dash);
            const branch = spatial.lines.filter(({ colorRole, dash }) => colorRole === 'butterfly' && dash);
            // The old straight connection only reached 289.132. This higher
            // knot is part of the authored guide spline, not a scatter point.
            expect(solid.flatMap(({ points }) => points)).toContainEqual([-1322.48, 289.85, -32.81]);
            expect(branch).toHaveLength(4);
            expect(new Set(branch.map(({ delay }) => delay)).size).toBe(1);
            expect(spatial.circles.filter(({ fillOpacity }) => fillOpacity === 0)).toHaveLength(4);
            expect(spatial.circles.find(({ colorRole }) => colorRole === 'relation')?.point)
                .toEqual(positions[id === leader ? chest : leader]);
            scenes.push(spatial.lines);
        }
        expect(scenes[0]).toEqual(scenes[1]);
    });

    it('preserves stacked authored scatter points and connects adjacent heights in XYZ', async () => {
        const id = '37900090437';
        const records = await findBehaviorForMarker('WL_10', id);
        const spatial = createSpatialBehaviorScene(records, id, 'map02_lv010', () => undefined);
        const sameColumn = ([x, , z]: GamePoint) => x === 1035.96 && z === 1034.0601;
        const stack = spatial.circles.filter(({ point, fillOpacity }) => fillOpacity === 0 && sameColumn(point))
            .map(({ point }) => point[1]).sort((a, b) => a - b);
        expect(stack).toEqual([302.5, 307.5, 312.5, 320.747, 327.887, 333.187, 338.607, 341.897]);
        expect(spatial.lines.some(({ dash, points }) => Boolean(dash) &&
            points.filter(sameColumn).length === stack.length)).toBe(true);

        const butterfly = records.find(({ kind }) => kind === 'butterfly-path');
        expect(butterfly).toBeDefined();
        if (!butterfly) throw new Error('Expected the butterfly sidecar');
        const geometry = behaviorGeometry(butterfly, 'map02_lv010');
        if (geometry?.kind !== 'butterfly-path' || !geometry.authored) throw new Error('Missing native flight');
        // The connections may split the authored spline around a scatter
        // group, but no original spline sample may be lost in the process.
        const drawn = new Set(spatial.lines.filter(({ dash }) => !dash).flatMap(({ points }) => points.map(String)));
        for (const point of geometry.authored.flight) expect(drawn.has(String(point))).toBe(true);
    });

    it('fits the 61 Wuling City scatter slots to seven separate launcher arcs, including multiple arcs in one stage', async () => {
        const pads: [GamePoint, GamePoint, number][] = [
            [[-1498.2,320.6,-636.02], [-1523.619,322.49,-637.05], 334.6],
            [[-1523.548,322.457,-662.04], [-1523.698,322.457,-686.041], 336.457],
            [[-1523.66,322.457,-686.02], [-1507.1,322.501,-705.052], 336.457],
            [[-1507.017,322.501,-705.002], [-1487.304,325.224,-715.75], 336.501],
            [[-1487.27,324.95,-715.9], [-1464.594,321.121,-706.482], 338.95],
            [[-1464.57,320.59,-706.445], [-1476.926,321.471,-684.633], 334.59],
            [[-1474.216,320.57,-655.93], [-1474.452,320.443,-630.697], 334.57],
        ];
        const connections: Connection[] = pads.map(([a,b,apex], i) => ({
            id: String(i), kind: 'jumpMachine', positions: [a,b], floors: [], apex,
        }));
        const id = '22800580294';
        const records = await findBehaviorForMarker('WL_2', id);
        const scene = createSpatialBehaviorScene(records, id, level, () => undefined, connections);
        expect(scene.lines).toHaveLength(7);
        expect(scene.circles).toHaveLength(61);
        const vertices = new Set(scene.lines.flatMap(({ points }) => points.map(String)));
        for (const circle of scene.circles) expect(vertices.has(String(circle.point))).toBe(true);
        for (const line of scene.lines) {
            expect(line.dash).toBeDefined();
            expect(line.points.length).toBeGreaterThan(20);
            expect(line.duration).toBeGreaterThan(0);
        }
    });

    it('keeps the sampled native spline and looping highlight for a moving Aurylene', async () => {
        const id = '22800580043';
        const records = await findBehaviorForMarker(subregion, id);
        const spatial = createSpatialBehaviorScene(records, id, level, () => undefined);
        expect(spatial.lines).toHaveLength(1);
        const [line] = spatial.lines;
        expect(line.flow).toBe(true);
        expect(line.points.length).toBeGreaterThan(100);
        expect(line.points[line.points.length - 1]).toEqual(line.points[0]);
        expect(createSpatialBehaviorScene(records, id, 'map02_lv003', () => undefined).lines).toEqual([]);
    });
});
