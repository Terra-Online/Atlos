import { describe, expect, it, vi } from 'vitest';
import { MarkerMotionPool } from './canvasMarkerMotion';
import { MarkerPainter } from './canvasMarkerPaint';

type Point = [number, number];
type Arc = [number, number, number, number, number];

function recordProgress(progress: number, shape: 'circle' | 'diamond', noFrame = true) {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.lineCap = 'butt';
    let points: Point[] = [], arc: Arc | undefined, dash: number[] = [];
    const strokes: { points: Point[]; arc?: Arc; dash: number[]; cap: CanvasLineCap; width: number }[] = [];
    ctx.beginPath = () => { points = []; arc = undefined; };
    ctx.moveTo = ctx.lineTo = (x, y) => { points.push([x, y]); };
    ctx.arc = (x, y, radius, from, to) => { arc = [x, y, radius, from, to]; };
    ctx.setLineDash = (values: number[]) => { dash = values; };
    const closePath = vi.fn();
    ctx.closePath = closePath;
    ctx.stroke = () => { strokes.push({ points, arc, dash, cap: ctx.lineCap, width: ctx.lineWidth }); };

    const painter = new MarkerPainter(1, () => {});
    const pool = new MarkerMotionPool();
    painter.paint(ctx, {
        image: '', subImage: '', noFrame, tier: '',
        progress, progressShape: shape === 'diamond' ? 'diamond' : undefined,
    }, pool.transition(pool.initial, 0, 0, noFrame, true), 0);
    painter.dispose();
    return { strokes, closePath };
}

for (const shape of ['circle', 'diamond'] as const) {
    describe(`${shape} cluster progress`, () => {
        it('draws neither the track nor the progress at zero', () => {
            expect(recordProgress(0, shape).strokes).toHaveLength(0);
        });

        it('fills only the collected fraction of the same track', () => {
            const { strokes } = recordProgress(0.375, shape);
            expect(strokes).toHaveLength(2);
            const [track, fill] = strokes;
            expect(track.dash).toEqual([]);
            expect(fill.dash[0] / fill.dash[1]).toBeCloseTo(0.375);
            const scale = shape === 'diamond' ? 50 / 84 : 1;
            expect(track.width * scale).toBeCloseTo(2.3);
            expect(fill.width * scale).toBeCloseTo(2.3);
            expect(fill.points).toEqual(track.points);
            expect(fill.arc).toEqual(track.arc);
        });

        it('keeps a bottom opening in the track and fill at 100%, including the round caps', () => {
            const { strokes, closePath } = recordProgress(1, shape);
            expect(strokes).toHaveLength(2);
            expect(closePath).not.toHaveBeenCalled();
            for (const { arc, points, cap, dash, width } of strokes) {
                expect(cap).toBe('round');
                expect(dash).toEqual([]);
                let left: Point, right: Point, scale: number;
                if (arc) {
                    const [, , radius, from, to] = arc;
                    left = [radius * Math.cos(from), radius * Math.sin(from)];
                    right = [radius * Math.cos(to), radius * Math.sin(to)];
                    scale = 1;
                    expect(left[1]).toBeGreaterThan(0);
                } else {
                    left = points[0]; right = points[points.length - 1];
                    scale = 50 / 84;
                    expect(left[1]).toBeGreaterThan(42);
                }
                expect(left[1]).toBeCloseTo(right[1]);
                expect((right[0] - left[0] - width) * scale).toBeGreaterThan(8);
            }
        });
    });
}

it('keeps the white marker frame separate from the open progress track', () => {
    const { strokes: [bare] } = recordProgress(0, 'circle', false);
    const { strokes: [frame, track, fill] } = recordProgress(1, 'circle', false);
    expect(frame.arc).toEqual(bare.arc);
    expect(frame.width).toBeCloseTo(2.1);
    expect(track.width).toBeCloseTo(frame.width + 0.2);
    expect(fill.width).toBe(track.width);
    expect(frame.arc![4] - frame.arc![3]).toBeCloseTo(2 * Math.PI);
    expect(track.arc![4] - track.arc![3]).toBeLessThan(1.5 * Math.PI);
    const gap = fill.arc![2] - fill.width / 2 - (frame.arc![2] + frame.width / 2);
    expect(gap).toBeCloseTo(1.8);
    expect(fill.arc).toEqual(track.arc);
});

it('reuses the same shadowed frame across positive progress values', () => {
    const painter = new MarkerPainter(1, () => {});
    const pool = new MarkerMotionPool();
    const motion = pool.transition(pool.initial, 0, 0, false, true);
    const art = { image: '', subImage: '', noFrame: false, tier: '', count: '8', progress: 0 };
    const empty = painter.pulseLayers(art, motion, 0).underlay;
    const partial = painter.pulseLayers({ ...art, progress: 0.375 }, motion, 0).underlay;
    expect(empty).toBeDefined();
    expect(partial).toBeDefined();
    expect(partial).not.toBe(empty);
    expect(painter.pulseLayers({ ...art, progress: 1 }, motion, 0).underlay).toBe(partial);
    painter.dispose();
});
