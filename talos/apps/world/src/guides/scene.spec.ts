import { describe, expect, it } from 'vitest';
import { guideGeometry, loadGuide } from './scene';

const colors = {
    aurylene: [1, 1, 0],
    butterfly: [1, 0, 0],
    relation: [1, 1, 1],
    unlock: [0, 1, 0],
};

describe('World point guides', () => {
    it('retains vertical motion and restricts an indoor track to its actual level', async () => {
        const vertical = await loadGuide('map02_lv003', '23300000340');
        if (!vertical) throw new Error('Missing vertical track');
        const { vertices, loop } = guideGeometry(vertical, colors);
        // Up and down share a map coordinate, but both moves have nonzero arc length.
        expect(vertices.length).toBe(40);
        expect(vertices[5]).toBeCloseTo(-0.633);
        expect(vertices[27]).toBeCloseTo(1.266);
        expect(loop).toBe(true);
        expect(await loadGuide('map02_lv004', '26200000201')).toBeNull();
        expect((await loadGuide('indie_dg007', '26200000201'))?.lines[0].role).toBe('aurylene');
    });

    it('shares the authored flight in both directions and highlights the other endpoint', async () => {
        const leader = await loadGuide('map02_lv002', '22800530117');
        const chest = await loadGuide('map02_lv002', '22800530118');
        if (!leader || !chest) throw new Error('Missing butterfly pair');
        expect(chest.lines).toBe(leader.lines);
        expect(leader.lines.some(line => line.role === 'butterfly' && line.points.length > 2)).toBe(true);
        expect(leader.lines.some(line => line.role === 'relation')).toBe(false);
        const end = leader.nodes.find(n => n.role === 'relation');
        const start = chest.nodes.find(n => n.role === 'relation');
        expect(end?.point).toEqual([-1326.24, 289.132, -43.16]);
        expect(start?.point).toEqual([-1335.54, 285.11, -24.365]);
    });

    it('connects each key at its original height in a single simultaneous reveal', async () => {
        const guide = await loadGuide('map01_lv001', '2100420431');
        if (!guide) throw new Error('Missing chest keys');
        expect(guide.nodes.map(n => n.point[1]).sort((a, b) => a - b)).toEqual([117.667, 120.754, 121.027]);
        expect(guide.lines.map(line => line.points.at(-1))).toEqual(guide.nodes.map(n => n.point));
        expect(guide.lines.every(line => line.delay === 0 && line.role === 'unlock')).toBe(true);
        expect(guideGeometry(guide, colors).loop).toBe(false);
    });
});
