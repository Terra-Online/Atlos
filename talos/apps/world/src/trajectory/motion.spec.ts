import { expect, it } from 'vitest';
import { anchor, compile, type Vec3 } from './motion';

const point = (position: Vec3, duration = 1) =>
    anchor({ position, yaw: 0, pitch: 0, fovY: 1 }, duration);

it('takes independent frame samples, seeks nonuniform times and crosses the yaw seam the short way', () => {
    const camera = {
        position: [0, 1, 2] as Vec3,
        yaw: Math.PI - 0.1,
        pitch: 0,
        fovY: 1,
    };
    const first = anchor(camera, 0.02);
    camera.position[0] = 2;
    camera.yaw = -Math.PI + 0.1;
    camera.fovY = 0.5;
    const motion = compile([first, anchor(camera, 0.125), point([4, 1, 2])]);
    expect(motion.duration).toBeCloseTo(0.145);
    expect(motion.sample(2).position).toEqual([4, 1, 2]);
    expect(motion.sample(0.02)).toEqual(camera);
    expect(motion.sample(0.01)).toMatchObject({
        position: [1, 1, 2],
        fovY: 0.75,
    });
    expect(motion.sample(0.01).yaw).toBeCloseTo(Math.PI);
    expect(motion.sample(-1).position).toEqual([0, 1, 2]);
});

it('joins adjacent spline segments at a common velocity despite unequal timing', () => {
    const a = point([0, 0, 0]);
    const b = point([2, 1, 0], 3);
    a.segment.path = b.segment.path = 'curve';
    const { sample } = compile([a, b, point([2, 2, 2])]);
    const step = 1e-5;
    expect(sample(1).position).toEqual(b.position);
    const left = sample(1 - step).position;
    const right = sample(1 + step).position;
    for (const [i, value] of b.position.entries()) {
        expect((value - left[i]) / step).toBeCloseTo(
            (right[i] - value) / step,
            3,
        );
    }
    expect((right[2] - left[2]) / (2 * step)).toBeGreaterThan(0);
});

it('applies temporal easing to the quadratic path and lens together', () => {
    const a = point([0, 0, 0]);
    const b = point([4, 0, 0]);
    a.segment = {
        duration: 2,
        path: 'bezier',
        control: [2, 4, 0],
        easing: 'in',
    };
    b.fovY = 0.6;
    expect(compile([a, b]).sample(1)).toMatchObject({
        position: [1, 1.5, 0],
        fovY: 0.9,
    });
});

it('orbits even for duplicate anchors and supports negative and zero turns', () => {
    const a = point([0, 0, 2]);
    a.segment.path = 'orbit';
    expect(compile([a, a]).sample(0.5).position[2]).not.toBeCloseTo(2);
    a.segment.center = [0, 0, 0];
    a.segment.turns = -1;
    expect(compile([a, a]).sample(0.25).position[0]).toBeCloseTo(-2);
    a.segment.turns = 0;
    const { sample } = compile([a, point([2, 0, 0])]);
    expect(sample(0.5).position[0]).toBeCloseTo(Math.SQRT2);
    expect(sample(0.5).position[2]).toBeCloseTo(Math.SQRT2);
});

it('keeps the center framed while climbing and smoothly joins free camera segments', () => {
    const a = point([0, 0, 2]);
    a.segment = {
        duration: 1,
        path: 'orbit',
        center: [0, 0, 0],
        lookAt: true,
        easing: 'smooth',
    };
    const b = point([0, 6, 4]);
    const { sample } = compile([point([1, 0, 0]), a, b, point([2, 0, 0])]);
    const mid = sample(1.5);
    expect(mid.position[1]).toBe(3);
    expect(mid.position[2]).toBeCloseTo(-3);
    expect(mid.yaw).toBeCloseTo(0);
    expect(mid.pitch).toBeCloseTo(-Math.PI / 4);
    for (const time of [1, 2]) {
        for (const offset of [-1e-6, 0, 1e-6]) {
            expect(Math.cos(sample(time + offset).yaw)).toBeCloseTo(-1);
            expect(sample(time + offset).pitch).toBeCloseTo(sample(time).pitch);
        }
    }
});
