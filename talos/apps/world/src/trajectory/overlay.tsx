import { useLayoutEffect, useMemo, useRef, type PointerEvent } from 'react';
import type { Viewer } from '@endfield-noclip/viewer/host';
import { projectLines } from '../route-lines';
import type { Anchor, Motion, Vec3 } from './motion';
import './overlay.scss';

type Props = {
    viewer: Viewer;
    motion: Motion;
    anchors: readonly Anchor[];
    selected: number;
    time: number;
    onSelect: (index: number) => void;
    onMove: (index: number, position: Vec3) => void;
};

const slow = [255, 69, 58],
    cruise = [255, 210, 63],
    fast = [32, 218, 119];
const maxLines = 2048;

function speedColor(speed: number) {
    const from = speed < 10 ? slow : cruise;
    const to = speed < 10 ? cruise : fast;
    const t = speed < 10 ? speed / 10 : Math.min(1, (speed - 10) / 40);
    return from.map((v, i) => Math.round(v + (to[i] - v) * t));
}

// Bound the projection cost of frame-by-frame recordings, not the motion itself.
function trace(anchors: readonly Anchor[], motion: Motion) {
    const lines: { points: Vec3[]; color: number[] }[] = [];
    const last = anchors.length - 1;
    if (last < 1) return lines;
    const stride = Math.ceil(last / maxLines);
    const budget = Math.max(1, Math.floor(maxLines / last));
    for (let index = 0; index < last; index += stride) {
        const next = Math.min(index + stride, last);
        const { path, easing, turns } = anchors[index].segment;
        const steps = Math.min(
            budget,
            path === 'orbit'
                ? 64 * (1 + Math.abs(turns ?? 1))
                : path === 'line' && easing === 'linear'
                  ? 1
                  : 32,
        );
        const start = motion.times[index];
        const dt = (motion.times[next] - start) / steps;
        let a = anchors[index].position;
        for (let i = 1; i <= steps; i++) {
            const b =
                i === steps
                    ? anchors[next].position
                    : motion.sample(start + i * dt).position;
            const distance = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
            if (distance > 0)
                lines.push({
                    points: [a, b],
                    color: speedColor(distance / dt),
                });
            a = b;
        }
    }
    return lines;
}

function draw(
    canvas: HTMLCanvasElement,
    camera: Viewer['camera'],
    lines: ReturnType<typeof trace>,
) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = innerWidth,
        h = innerHeight,
        ratio = devicePixelRatio;
    if (
        canvas.width !== Math.round(w * ratio) ||
        canvas.height !== Math.round(h * ratio)
    ) {
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(h * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const points = projectLines(lines, camera, w, h, 1, (line) => line.color);
    ctx.lineCap = 'round';
    const stroke = (i: number) => {
        ctx.moveTo(((1 + points[i]) * w) / 2, ((1 - points[i + 1]) * h) / 2);
        ctx.lineTo(
            ((1 + points[i + 4]) * w) / 2,
            ((1 - points[i + 5]) * h) / 2,
        );
    };
    ctx.beginPath();
    ctx.strokeStyle = 'rgb(0 0 0 / 55%)';
    ctx.lineWidth = 6;
    for (let i = 0; i < points.length; i += 12) stroke(i);
    ctx.stroke();
    ctx.lineWidth = 3.5;
    for (let i = 0; i < points.length; i += 12) {
        ctx.beginPath();
        stroke(i);
        ctx.strokeStyle = `rgb(${points[i + 8]} ${points[i + 9]} ${points[i + 10]})`;
        ctx.stroke();
    }
}

function project(camera: Viewer['camera'], position: Vec3) {
    const [x, y, z] = position;
    const delta: Vec3 = [
        x - camera.position[0],
        y - camera.position[1],
        z - camera.position[2],
    ];
    const depth = camera.forward().reduce((sum, v, i) => sum + v * delta[i], 0);
    if (depth < camera.near) return null;
    const length = Math.hypot(...delta);
    const uv = camera.projectDirection(
        [delta[0] / length, delta[1] / length, delta[2] / length],
        innerWidth / innerHeight,
    );
    if (!uv || uv.some((value) => value < 0 || value > 1)) return null;
    return { x: uv[0] * innerWidth, y: uv[1] * innerHeight, depth };
}

function place(element: HTMLElement, screen: ReturnType<typeof project>) {
    element.hidden = !screen;
    if (screen) {
        element.style.left = `${screen.x}px`;
        element.style.top = `${screen.y}px`;
    }
}

export function TrajectoryOverlay({
    viewer,
    motion,
    anchors,
    selected,
    time,
    onSelect,
    onMove,
}: Props) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const handles = useRef<HTMLDivElement>(null);
    const cursor = useRef<HTMLSpanElement>(null);
    const lines = useMemo(() => trace(anchors, motion), [anchors, motion]);
    const indices = useMemo(() => {
        const result = new Set<number>();
        if (anchors[selected]) result.add(selected);
        if (anchors.length) result.add(anchors.length - 1);
        for (let i = 0; i < anchors.length; i += Math.ceil(anchors.length / 48))
            result.add(i);
        return [...result];
    }, [anchors, selected]);
    const drag = useRef<{
        id: number;
        x: number;
        y: number;
        position: Vec3;
        right: Vec3;
        up: Vec3;
        scale: number;
    } | null>(null);

    useLayoutEffect(() => {
        const update = () => {
            draw(canvas.current!, viewer.camera, lines);
            // Reserve space for the selected handle first, even on a closed loop.
            const occupied: { x: number; y: number }[] = [];
            indices.forEach((index, slot) => {
                const screen = project(viewer.camera, anchors[index].position);
                const visible =
                    screen &&
                    !occupied.some(
                        (p) =>
                            Math.hypot(p.x - screen.x, p.y - screen.y) <
                            (anchors.length > 24 ? 50 : 28),
                    );
                if (visible) occupied.push(screen);
                place(
                    handles.current!.children[slot] as HTMLElement,
                    visible ? screen : null,
                );
            });
        };
        update();
        const stop = viewer.subscribeCamera(update);
        window.addEventListener('resize', update);
        return () => {
            stop();
            window.removeEventListener('resize', update);
        };
    }, [viewer, anchors, indices, lines]);

    useLayoutEffect(() => {
        if (!anchors.length) return;
        const position = motion.sample(time).position;
        const update = () =>
            place(cursor.current!, project(viewer.camera, position));
        update();
        const stop = viewer.subscribeCamera(update);
        window.addEventListener('resize', update);
        return () => {
            stop();
            window.removeEventListener('resize', update);
        };
    }, [viewer, anchors, motion, time]);

    const begin = (event: PointerEvent<HTMLButtonElement>, index: number) => {
        if (event.button !== 0 || !event.isPrimary) return;
        const position = anchors[index].position;
        const camera = viewer.camera;
        const screen = project(camera, position);
        if (!screen) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            position,
            right: camera.right(),
            up: camera.up(),
            scale: screen.depth / camera.pixelFactor(innerHeight),
        };
    };

    const move = (event: PointerEvent<HTMLButtonElement>, index: number) => {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const dx = event.clientX - start.x,
            dy = event.clientY - start.y;
        if (event.type === 'pointermove') {
            event.currentTarget.style.transform = `translate(${dx}px,${dy}px)`;
            return;
        }
        drag.current = null;
        event.currentTarget.style.transform = '';
        if (event.type !== 'pointerup' || Math.hypot(dx, dy) < 3) return;
        // Invert the original projection on a plane through the handle, parallel to the screen.
        const axis = (i: number) =>
            start.position[i] +
            (dx * start.right[i] - dy * start.up[i]) * start.scale;
        onMove(index, [axis(0), axis(1), axis(2)]);
    };

    return (
        <div className='trajectory-overlay'>
            <canvas ref={canvas} aria-label='相机轨迹' />
            <div ref={handles}>
                {indices.map((index) => (
                    <button
                        type='button'
                        key={index}
                        title={`锚点 ${index + 1}`}
                        aria-label={`锚点 ${index + 1}`}
                        aria-pressed={index === selected}
                        onClick={() => onSelect(index)}
                        onPointerDown={(event) => begin(event, index)}
                        onPointerMove={(event) => move(event, index)}
                        onPointerUp={(event) => move(event, index)}
                        onLostPointerCapture={(event) => move(event, index)}
                    >
                        {(anchors.length <= 24 ||
                            (anchors.length < 100 &&
                                (index === selected ||
                                    index === 0 ||
                                    index === anchors.length - 1))) &&
                            index + 1}
                    </button>
                ))}
            </div>
            {anchors.length > 0 && <span ref={cursor} aria-hidden='true' />}
        </div>
    );
}
