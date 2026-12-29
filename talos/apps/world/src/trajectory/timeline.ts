import type { Viewer } from '@endfield/noclip-viewer/host';
import {
    anchor,
    type Anchor,
    type Motion,
    type Pose,
    type Vec3,
} from './motion';

function same(a: Pose, b: Pose) {
    return (
        a.yaw === b.yaw &&
        a.pitch === b.pitch &&
        a.fovY === b.fovY &&
        a.position.every((v, i) => v === b.position[i])
    );
}

// Keep both ends of a hold. Dropping every duplicate would smear the first
// movement after a pause over the entire pause.
export function recording(camera: Pose, start: number) {
    const frames = [anchor(camera)];
    let last = start;
    let held = false;
    function push(time: number) {
        if (time <= last) return;
        const previous = frames[frames.length - 1];
        const duration = (time - last) / 1000;
        const stationary = same(previous, camera);
        if (
            held &&
            stationary &&
            frames[frames.length - 2].segment.duration + duration <= 3600
        ) {
            frames[frames.length - 2].segment.duration += duration;
        } else {
            previous.segment.duration = duration;
            frames.push(anchor(camera));
        }
        last = time;
        held = stationary;
    }
    return { frames, push };
}

export type Transport = {
    time: number;
    rate: number;
    loop: boolean;
    last: number;
};

export function advance(clock: Transport, now: number, duration: number) {
    const elapsed = Math.max(0, now - clock.last) / 1000;
    clock.last = Math.max(now, clock.last);
    clock.time += elapsed * clock.rate;
    const wrapped = clock.time >= duration && clock.loop;
    clock.time = wrapped
        ? clock.time % duration
        : Math.min(clock.time, duration);
    return wrapped;
}

// Frame the curve as well as its knots, including full orbits with coincident endpoints.
export function overview(
    viewer: Viewer,
    anchors: Anchor[],
    motion: Motion,
    panelRoot: HTMLElement,
) {
    const low = [...anchors[0].position],
        high = [...low];
    function include(position: Vec3) {
        position.forEach((value, i) => {
            low[i] = Math.min(low[i], value);
            high[i] = Math.max(high[i], value);
        });
    }
    anchors.forEach(({ position, segment }, index) => {
        include(position);
        if (segment.path === 'line' || index === anchors.length - 1) return;
        for (let i = 1; i < 31; i++)
            include(
                motion.sample(motion.times[index] + (segment.duration * i) / 31)
                    .position,
            );
    });
    const radius = Math.max(
        4,
        Math.hypot(...high.map((v, i) => v - low[i])) / 2,
    );
    const fovY = Math.PI / 3;
    // On narrow screens the dock occupies the lower portion of the viewport.
    const covered = Number(
        getComputedStyle(panelRoot).getPropertyValue('--timeline-dock'),
    );
    const tilt = Math.atan(covered * Math.tan(fovY / 2));
    const width = covered
        ? innerWidth
        : Math.max(1, innerWidth - 2 * panelRoot.clientWidth);
    const halfAngle = Math.min(
        fovY / 2 - tilt,
        Math.atan((Math.tan(fovY / 2) * width) / innerHeight),
    );
    const distance = (radius * 1.25) / Math.sin(halfAngle);
    const pitch = -Math.PI / 3;
    viewer.cutCamera({
        position: [
            (low[0] + high[0]) / 2,
            (low[1] + high[1]) / 2 - distance * Math.sin(pitch),
            (low[2] + high[2]) / 2 - distance * Math.cos(pitch),
        ],
        yaw: 0,
        pitch: pitch - tilt,
        fovY,
    });
}
