import { expect, it } from 'vitest';
import { compile, type Pose } from './motion';
import { advance, recording } from './timeline';

it('replays stationary holds, position, mouse look and zoom at the original times', () => {
    const camera: Pose = { position: [1, 2, 3], yaw: 0, pitch: 0, fovY: 1 };
    const take = recording(camera, 100);
    for (let i = 0; i <= 100; i++) take.push(100 + i * 10);
    camera.position[2] = 10;
    take.push(1120);
    camera.yaw = 0.7;
    camera.pitch = -0.6;
    camera.fovY = 0.45;
    take.push(1140);
    take.push(1600);
    const motion = compile(take.frames);
    expect(motion.duration).toBeCloseTo(1.5);
    expect(motion.sample(0.99).position[2]).toBe(3);
    expect(motion.sample(1.02).position[2]).toBeCloseTo(10);
    expect(motion.sample(1.02).yaw).toBeCloseTo(0);
    expect(motion.sample(1.25)).toEqual(camera);
});

it('preserves the playhead on rate changes, wraps long frames and stops at the endpoint', () => {
    const clock = { last: 200, time: 0, rate: 0.5, loop: true };
    advance(clock, 150, 1);
    advance(clock, 700, 1);
    expect(clock.time).toBe(0.25);
    clock.rate = 4;
    expect(advance(clock, 1300, 1)).toBe(true);
    expect(clock.time).toBeCloseTo(0.65);
    clock.loop = false;
    expect(advance(clock, 1500, 1)).toBe(false);
    expect(clock.time).toBe(1);
});
