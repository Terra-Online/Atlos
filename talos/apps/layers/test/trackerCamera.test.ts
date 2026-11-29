import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import * as Three from 'three';
import type { Position, Region } from '../src/region.ts';
import * as floorMesh from '../src/floorMesh.ts';
import * as orbitControls from '../src/orbitControls.ts';
import * as trackerCamera from '../src/trackerCamera.ts';
import * as trackerCursor from '../src/trackerCursor.ts';
import { importModule, setGlobal } from './importModule.ts';

const { MathUtils, OrthographicCamera, Vector3 } = Three;
const { createTrackerCamera, trackerZoom } = trackerCamera;
const { radToDeg } = MathUtils;
const world = ([x, y, z]: Position) => new Vector3(x, 1.6 * y, -z);
const span = 1400;
const frame = {
    width: 1000, height: 800, left: 240, bottom: 120, frameHeight: span * 1.35,
    minZoom: 0.3, maxZoom: 50, reducedMotion: false,
};
const wrap = (degrees: number) => ((degrees + 540) % 360) - 180;
const close = (actual: number, expected: number, tolerance: number, label: string) =>
    assert(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected} ± ${tolerance}`);
const rates = [30, 60, 120];

function replay(hz: number, changes: Partial<typeof frame> = {}) {
    const layout = { ...frame, ...changes };
    const tracker = createTrackerCamera({ world, span, heightScale: 1.6, defaultHeading: 0 });
    tracker.setView({ follow: true, centerOnPosition: true, returnId: 1 });
    const pose = { eye: new Vector3(0, 500, -800), target: new Vector3(), zoom: 1 };
    const camera = new OrthographicCamera();
    const angles = () => {
        const offset = pose.eye.clone().sub(pose.target);
        return {
            yaw: radToDeg(Math.atan2(-offset.x, -offset.z)),
            elevation: radToDeg(Math.atan2(offset.y, Math.hypot(offset.x, offset.z))),
        };
    };
    let time = 0;
    let nextFrame = 0;
    let sequence = 0;
    let animating = true;
    let draws = 0;
    let latestPitch = 0;
    let lastPacket: trackerCamera.TrackerSample | undefined;
    const draw = (now: number) => {
        const update = tracker.update(now, layout, pose);
        latestPitch = update.pitch;
        if (update.pose) {
            pose.eye.copy(update.pose.eye);
            pose.target.copy(update.pose.target);
            pose.zoom = update.pose.zoom;
        }
        animating = update.animating;
        draws++;
        return update;
    };
    return {
        tracker, pose, layout, angles, draw,
        get pitch() { return radToDeg(latestPitch); },
        get animating() { return animating; },
        get draws() { return draws; },
        packet(position: Position, level = 'level') {
            lastPacket = { level, position, sequence: ++sequence, receivedAtMs: time };
            animating = true;
            return tracker.setSample(lastPacket, pose);
        },
        duplicate() {
            assert(lastPacket);
            return tracker.setSample({ ...lastPacket, position: [999, 999, 999] }, pose);
        },
        advance(seconds: number, sample?: (seconds: number, yaw: number, elevation: number) => void) {
            const end = time + seconds * 1000;
            while (nextFrame < end - 1e-6) {
                if (animating) draw(nextFrame);
                const measured = angles();
                sample?.((nextFrame - time) / 1000, measured.yaw, measured.elevation);
                nextFrame += 1000 / hz;
            }
            time = end;
        },
        pixel(position: Vector3) {
            camera.top = layout.frameHeight / 2;
            camera.bottom = -camera.top;
            camera.right = camera.top * layout.width / layout.height;
            camera.left = -camera.right;
            camera.position.copy(pose.eye);
            camera.zoom = pose.zoom;
            camera.lookAt(pose.target);
            camera.updateMatrixWorld();
            camera.updateProjectionMatrix();
            const point = position.clone().project(camera);
            return { x: (point.x + 1) * layout.width / 2, y: (1 - point.y) * layout.height / 2 };
        },
    };
}

function fixedRandom(seed: number) {
    return () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };
}

test('straight X/Z walking, seeded 0.7–1.4 s packet intervals, duplicates, jitter and idle', (t) => {
    for (const hz of rates) for (const axis of [0, 2]) {
        const run = replay(hz);
        const random = fixedRandom(1517);
        const position: Position = [0, 0, 0];
        let elapsed = 0;
        let maxJitter = 0;
        let duplicates = 0;
        assert.equal(run.packet([...position]), 'reset');
        while (elapsed < 10) {
            const remaining = 10 - elapsed;
            const seconds = remaining <= 1.4 ? remaining : Math.min(remaining - 0.7, 0.7 + 0.7 * random());
            run.advance(seconds);
            elapsed += seconds;
            position[axis] = 8 * elapsed;
            assert.equal(run.packet([...position]), 'sample');
            assert.equal(run.duplicate(), false);
            duplicates++;
        }
        run.advance(2);
        const reference = run.angles().yaw;
        for (let i = 0; i < 8; i++) {
            const angle = 2 * Math.PI * random();
            run.packet([position[0] + 0.25 * Math.cos(angle), 0, position[2] + 0.25 * Math.sin(angle)]);
            run.advance(1, (_, yaw) => { maxJitter = Math.max(maxJitter, Math.abs(wrap(yaw - reference))); });
        }
        const expected = axis === 0 ? new Vector3(1, 0, 0) : new Vector3(0, 0, -1);
        const offset = run.pose.eye.clone().sub(run.pose.target);
        const trailingDot = offset.clone().setY(0).normalize().dot(expected);
        const elevation = run.angles().elevation;
        assert(trailingDot < -0.995);
        close(elevation, 30, 1, 'straight elevation');
        close(offset.length(), 2 * span, 1e-6, 'orbit radius');
        assert(maxJitter < 2);
        assert.equal(run.animating, false);
        assert.equal(run.pitch, 0);
        const draws = run.draws;
        run.advance(10);
        assert.equal(run.draws, draws);
        t.diagnostic(`${hz} Hz +${axis === 0 ? 'X' : 'Z'}: dot ${trailingDot.toFixed(6)}, elevation ${elevation.toFixed(3)}°, jitter ${maxJitter.toFixed(4)}°, ${duplicates} duplicates ignored, idle 0 frames`);
    }
});

test('90° turn and confirmed U-turn use the committed camera pose', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.packet([0, 0, 0]);
        for (let i = 1; i <= 4; i++) {
            run.advance(1);
            run.packet([0, 0, -8 * i]);
        }
        run.advance(1);
        run.packet([8, 0, -32]);
        let settle = Infinity;
        let peak = 0;
        let overshoot = 0;
        let last = run.angles().yaw;
        const turn = (time: number, yaw: number) => {
            const angle = wrap(yaw);
            if (Math.abs(angle - 90) <= 5) settle = Math.min(settle, time);
            peak = Math.max(peak, Math.abs(wrap(yaw - last)) * hz);
            overshoot = Math.max(overshoot, angle - 90);
            last = yaw;
        };
        for (let i = 2; i <= 4; i++) {
            run.advance(1, (s, yaw) => turn(i - 2 + s, yaw));
            run.packet([8 * i, 0, -32]);
        }
        run.advance(1);
        assert(settle <= 2.2, `90° settle ${settle}`);
        assert(peak <= 75 + 1e-6, `90° rate ${peak}`);
        assert(overshoot < 3, `90° overshoot ${overshoot}`);

        const straight = run.angles().yaw;
        let backstep = 0;
        run.packet([24, 0, -32]);
        run.advance(1, (_, yaw) => { backstep = Math.max(backstep, Math.abs(wrap(yaw - straight))); });
        assert(backstep < 5);
        assert.equal(run.tracker.position?.x, 24);
        run.packet([32, 0, -32]); // One backstep followed by a normal moving packet.
        run.advance(1);

        let direction = 0;
        let flips = 0;
        let reversalSettle = Infinity;
        let reversalRate = 0;
        last = run.angles().yaw;
        for (let i = 1; i <= 4; i++) {
            // Change the side of the exact 180° seam while reversing.
            run.packet([32 - 8 * i, 0, -32 + (i % 2 ? 0.04 : -0.04)]);
            run.advance(1, (s, yaw) => {
                const step = wrap(yaw - last);
                reversalRate = Math.max(reversalRate, Math.abs(step) * hz);
                if (Math.abs(step) > 1e-6) {
                    if (direction && direction !== Math.sign(step)) flips++;
                    direction = Math.sign(step);
                }
                last = yaw;
                if (Math.abs(wrap(yaw + 90)) <= 5) reversalSettle = Math.min(reversalSettle, i - 1 + s);
            });
        }
        assert(reversalSettle <= 3.5 + 1e-6, `U-turn settle ${reversalSettle}`);
        assert.equal(flips, 0);
        assert(reversalRate <= 75 + 1e-6);
        t.diagnostic(`${hz} Hz: 90° settle ${settle.toFixed(3)} s, ${peak.toFixed(3)}°/s, overshoot ${overshoot.toFixed(3)}°; backstep ${backstep.toFixed(3)}°; U-turn ${reversalSettle.toFixed(3)} s, ${reversalRate.toFixed(3)}°/s, ${flips} sign flips`);
    }
});

test('cliff drop, landing, lifts, jump pad and sloped zipline', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.packet([0, 30, 0]);
        run.advance(1);
        run.packet([0, 30, -10]);
        run.advance(2);
        close(run.pitch, 0, 1e-6, 'flat pitch before drop');
        const initialYaw = run.angles().yaw;
        let drift = 0;
        let teleports = 0;
        let minDropPitch = Infinity;
        const packet = (position: Position) => { teleports += Number(run.packet(position) === 'reset'); };
        for (let i = 1; i <= 3; i++) {
            packet([0.25 * (i % 2 ? 1 : -1), 30 - i * 10, -10]);
            run.advance(1, (_, yaw) => {
                drift = Math.max(drift, Math.abs(wrap(yaw - initialYaw)));
                minDropPitch = Math.min(minDropPitch, run.pitch);
            });
        }
        const drop = run.angles().elevation;
        assert(drift < 2);
        assert(drop >= 39 && drop <= 43, `drop elevation ${drop}`);
        assert(minDropPitch < -25 && minDropPitch >= -68.1, `drop pitch ${minDropPitch}`);
        packet([0, 0, -10]);
        assert(run.tracker.land(0.5));
        let recovery = Infinity;
        run.advance(2, (time, _, pitch) => { if (Math.abs(pitch - 30) <= 1) recovery = Math.min(recovery, time); });
        assert(recovery <= 2);
        close(run.angles().elevation, 30, 1, 'recovered elevation');
        close(run.pitch, 0, 1, 'recovered cursor pitch');

        let liftDrift = 0;
        let peakLiftPitch = -Infinity;
        for (const altitude of [8, 16, 8, 0, 0, 0]) {
            packet([0.19, altitude, -10]);
            run.advance(1, (_, yaw) => {
                liftDrift = Math.max(liftDrift, Math.abs(wrap(yaw - initialYaw)));
                peakLiftPitch = Math.max(peakLiftPitch, run.pitch);
            });
        }
        assert(liftDrift < 2);
        assert(peakLiftPitch > 20, `lift pitch ${peakLiftPitch}`);
        for (const [z, y] of [[-14, 12], [-19, 17], [-24, 12], [-34, 0], [-39, 0], [-44, 0]]) {
            packet([0, y, z]);
            run.advance(1);
        }
        let ziplinePitch = 0;
        for (let i = 1; i <= 5; i++) {
            packet([0, -4 * i, -44 - 12 * i]);
            run.advance(1, (_, _yaw, pitch) => { ziplinePitch = Math.max(ziplinePitch, pitch); });
        }
        close(ziplinePitch, 30, 1, 'zipline elevation');
        close(run.pitch, radToDeg(Math.atan2(-4 * 1.6, 12)), 3, 'zipline pitch');
        assert.equal(teleports, 0);
        t.diagnostic(`${hz} Hz: drop ${drop.toFixed(3)}°, yaw drift ${drift.toFixed(3)}°, recovery ${recovery.toFixed(3)} s; lift yaw drift ${liftDrift.toFixed(3)}°, zipline peak ${ziplinePitch.toFixed(3)}°, ${teleports} false teleports`);
    }
});

test('teleport, vertical discontinuity, five-second dropout, and level change snap before fall estimation', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.packet([0, 140, 0]);
        run.advance(1);
        run.packet([8, 139, 0]);
        run.advance(0.4);
        assert(run.tracker.position!.x > 0 && run.tracker.position!.x < 8);
        run.advance(0.6);
        assert.equal(run.tracker.position?.x, 8);
        const cases: [Position, number, string][] = [
            [[208, 139, 0], 1, 'level'], [[213, -45, 0], 1, 'level'],
            [[217, -46, 0], 5, 'level'], [[-120, -80, 0], 1, 'other'],
        ];
        let intermediate = 0;
        for (const [position, delay, level] of cases) {
            const held = run.tracker.position!.clone();
            run.advance(delay);
            assert(run.tracker.position!.equals(held), 'no extrapolation between packets');
            assert.equal(run.packet(position, level), 'reset');
            const wanted = world(position);
            assert(run.tracker.position!.equals(wanted));
            run.advance(0.35, () => { if (!run.tracker.position!.equals(wanted)) intermediate++; });
            close(run.angles().elevation, 30, 0.1, 'reset elevation');
            close(run.pitch, 0, 1e-6, 'reset cursor pitch');
        }
        assert.equal(intermediate, 0);
        t.diagnostic(`${hz} Hz: 4 discontinuities snapped, ${intermediate} intermediate frames, no dropout extrapolation`);
    }
});

test('insets, quarter-viewport panning, pending return and reduced motion', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.tracker.setView({ follow: true, centerOnPosition: false, returnId: 1 });
        run.advance(1);
        assert.equal(run.animating, false, 'return waits without spinning');
        run.packet([0, 0, 0]);
        run.advance(2);
        const anchorError = () => {
            const point = run.pixel(run.tracker.position!);
            return Math.hypot(point.x - (run.layout.width + run.layout.left) / 2, point.y - (run.layout.height - run.layout.bottom) / 2);
        };
        const first = anchorError();
        close(first, 0, 2, 'first anchor');
        close(run.pose.zoom, trackerZoom(frame), 1e-8, '100-unit usable short edge');
        run.packet([12, 0, 0]);
        run.advance(1);
        assert(anchorError() > 10, 'a small horizontal move stayed off center inside the deadband');
        run.packet([58, 0, 0]);
        run.advance(4);
        const pixel = run.pixel(run.tracker.position!);
        const xRatio = Math.abs(pixel.x - (run.layout.width + run.layout.left) / 2) / (run.layout.width - run.layout.left);
        const yRatio = Math.abs(pixel.y - (run.layout.height - run.layout.bottom) / 2) / (run.layout.height - run.layout.bottom);
        assert(xRatio <= 0.25001 && yRatio <= 0.25001);
        run.tracker.setView({ follow: true, centerOnPosition: false, returnId: 1 });
        run.draw(8000);
        close(anchorError(), Math.hypot((run.layout.width - run.layout.left) * xRatio,
            (run.layout.height - run.layout.bottom) * yRatio), 0.02, 'duplicate return');
        run.tracker.setView({ follow: true, centerOnPosition: false, returnId: 2 });
        run.draw(8000);
        run.advance(2);
        close(anchorError(), 0, 2, 'explicit return');
        run.layout.left = 300;
        run.layout.bottom = 260;
        run.draw(10000);
        const inset = anchorError();
        close(inset, 0, 2, 'updated layout');

        const reduced = replay(hz, { reducedMotion: true });
        reduced.packet([10, 2, 4]);
        const immediate = reduced.draw(0);
        assert.equal(immediate.animating, false);
        assert(immediate.pose && immediate.position?.equals(world([10, 2, 4])));
        reduced.advance(1);
        reduced.packet([18, -6, 4]);
        assert.equal(reduced.draw(1000).animating, false);
        assert(reduced.tracker.position!.equals(world([18, -6, 4])));
        close(reduced.angles().elevation, 30, 0.001, 'no reduced-motion pitch sweep');
        close(reduced.pitch, radToDeg(Math.atan2(-8 * 1.6, 8)), 0.01, 'reduced-motion snapped slope pitch');

        const oneShot = replay(hz);
        oneShot.tracker.setView({ follow: false, centerOnPosition: true, returnId: 1 });
        oneShot.advance(1);
        oneShot.packet([10, 0, 10]);
        oneShot.advance(1);
        assert.equal(oneShot.tracker.ownsCamera, false, 'one-shot return releases chase after committing');
        const returned = oneShot.pixel(oneShot.tracker.position!);
        close(returned.x, (oneShot.layout.width + oneShot.layout.left) / 2, 2, 'one-shot return');
        t.diagnostic(`${hz} Hz: first anchor error ${first.toFixed(5)} px, updated inset error ${inset.toFixed(5)} px, deadband ${(Math.max(xRatio, yRatio) * 100).toFixed(3)}%, reduced motion 0 flight frames`);
    }
});

const sceneRegion = {
    level: 'level', regionKey: 'region', subregion: 'sub', floors: [{ id: 1, number: 1, names: {} }],
    elevation: [0, 1], batches: [{
        id: 1, positions: new Float32Array([-1500, 0, -1500, 1500, 0, -1500, -1500, 0, 1500]),
        indices: new Uint16Array([0, 2, 1]),
    }], connections: [],
} as Region;

async function sceneFixture(t: TestContext, region = sceneRegion) {
    const { window } = new JSDOM('<main data-map-ui-hidden="false"><div id="map"></div></main>');
    let dispose: (() => void) | undefined;
    t.after(() => {
        dispose?.();
        window.close();
    });
    const host = window.document.querySelector<HTMLDivElement>('#map')!;
    let width = 1000;
    Object.defineProperties(host, { clientWidth: { get: () => width }, clientHeight: { value: 800 } });
    let fakeNow = 0;
    let nextFrame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    const flush = (maxFrames: number, afterFrame?: () => void) => {
        let draws = 0;
        while (frames.size && draws < maxFrames) {
            fakeNow += 1000 / 60;
            const ready = [...frames.values()];
            frames.clear();
            for (const draw of ready) draw(fakeNow);
            afterFrame?.();
            draws++;
        }
        return draws;
    };
    setGlobal(t, 'window', window);
    setGlobal(t, 'performance', { now: () => fakeNow });
    setGlobal(t, 'matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    setGlobal(t, 'devicePixelRatio', 1);
    setGlobal(t, 'getComputedStyle', window.getComputedStyle);
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    setGlobal(t, 'MutationObserver', window.MutationObserver);
    setGlobal(t, 'requestAnimationFrame', (draw: FrameRequestCallback) => {
        frames.set(++nextFrame, draw);
        return nextFrame;
    });
    setGlobal(t, 'cancelAnimationFrame', (id: number) => { frames.delete(id); });
    let renderedCamera: Three.OrthographicCamera | undefined;
    let controls: ReturnType<typeof orbitControls.createOrbitControls>;
    class Renderer {
        domElement = window.document.createElement('canvas');
        info = { render: { calls: 1 } };
        shadowMap = {};
        getPixelRatio() { return 1; }
        setSize(w: number, h: number) {
            this.domElement.width = w;
            this.domElement.height = h;
        }
        render(scene: Three.Scene, camera: Three.OrthographicCamera) {
            scene.updateMatrixWorld();
            camera.updateMatrixWorld();
            renderedCamera = camera.clone();
        }
        dispose() {}
        forceContextLoss() {}
    }
    const noop = () => {};
    const insets = { left: 120, bottom: 130 };
    let notifyInsets = noop;
    const { createScene }: typeof import('../src/scene.ts') = await importModule(t,
        new URL('../src/scene.ts', import.meta.url), {
            three: { ...Three, WebGLRenderer: Renderer },
            leaflet: { Evented: class extends EventEmitter { fire(name: string) { this.emit(name); } } },
            '@/store/uiPrefs': { useUiPrefsStore: {
                subscribe(listener: (next: object, prev: object) => void) {
                    notifyInsets = () => listener({ sidebarWidth: insets.left }, { sidebarWidth: 0 });
                    return noop;
                },
            } },
            '@/services/map/core/canvas/canvasSpriteBatch': { CanvasSpriteBatch: {} },
            './region': { loadLandmark: noop },
            './landmarkScene': { createLandmark: noop },
            './facilityScene': { createFacilityLayer: () => ({
                group: new Three.Group(), focus: noop, scaleDashes: noop, dispose: noop,
            }) },
            './floorMesh': floorMesh,
            './mechanismScene': { createMechanismLayer: noop },
            './terrainOcclusion': { anchorClearance: 1.6, createTerrainOcclusion: () => ({
                warm: () => noop, update: noop, hides: () => false,
            }) },
            './portalArrow': { createPortalProjection: noop, projectPortalArrow: noop },
            './orbitControls': { ...orbitControls, createOrbitControls(...args: Parameters<typeof orbitControls.createOrbitControls>) {
                return controls = orbitControls.createOrbitControls(...args);
            } },
            './behaviorLayer': { createBehaviorLayer: () => ({
                group: new Three.Group(), resize: noop, update: () => false, dispose: noop,
            }) },
            './trackerCamera': trackerCamera,
            './trackerCursor': trackerCursor,
            './layers.module.scss': { default: {} },
        });
    const onFloor = t.mock.fn();
    const scene = createScene(host, region, onFloor, () => insets);
    dispose = scene.dispose;
    const canvas = host.querySelector('canvas')!;
    Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { value: 800 } });
    canvas.setPointerCapture = canvas.releasePointerCapture = noop;
    canvas.getBoundingClientRect = () => new window.DOMRect(0, 0, width, 800);
    const pointer = (type: string, x: number, y: number, pointerId = 1, pointerType = 'mouse',
        init?: MouseEventInit, target: EventTarget = canvas) => {
        const event = new window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true, ...init });
        Object.assign(event, { pointerId, pointerType });
        target.dispatchEvent(event);
        return event;
    };
    let sequence = 0;
    const packet = (x: number) => scene.setTrackerSample({
        position: [x, 0, 0], level: 'level', receivedAtMs: fakeNow, sequence: ++sequence,
    });
    const reset = (returnId: number) => scene.setTrackerView({ follow: true, returnId, centerOnPosition: true });
    return {
        scene, canvas, window, frames, flush, insets, notifyInsets, pointer, packet, reset, onFloor,
        renderedCamera: () => renderedCamera!,
        get controls() { return controls; },
        resize(nextWidth: number) {
            width = nextWidth;
            window.dispatchEvent(new window.Event('resize'));
        },
    };
}

test('scene input detaches only from manual gesture and stops chase before notification', async (t) => {
    const { scene, canvas, window, frames, flush, insets, notifyInsets, pointer, packet, reset, renderedCamera, resize } =
        await sceneFixture(t);
    const stopped = t.mock.fn();
    const release = scene.onTrackerDetach(() => {
        stopped();
        // Even a synchronous render from a listener cannot advance the cancelled chase.
        scene.paint();
    });
    packet(0);
    reset(1);
    flush(200);
    assert.equal(frames.size, 0);
    close(renderedCamera().zoom, 3000 * 1.35 * 670 / 80000, 1e-6, 'large region zoom');
    assert(scene.zoom.getMaxZoom() > Math.log2(16));
    insets.left = 260;
    notifyInsets();
    assert(flush(30) > 0, 'sidebar update wakes the idle tracker');
    const anchor = scene.world([0, 0, 0]).project(renderedCamera());
    close(anchor.x * canvas.clientWidth / 2, insets.left / 2, 0.001, 'sidebar inset from committed camera');
    const saved = scene.snapshotView()!.view;
    scene.restore(saved);
    scene.open();
    resize(900);
    flush(120);
    assert.equal(stopped.mock.callCount(), 0);

    const beforeClick = renderedCamera().position.clone();
    pointer('pointerdown', 400, 400);
    pointer('pointermove', 406, 400);
    pointer('pointerup', 406, 400);
    flush(15);
    assert.equal(stopped.mock.callCount(), 0);
    close(renderedCamera().position.distanceTo(beforeClick), 0, 1e-6, 'subthreshold camera movement');

    reset(2);
    flush(3);
    pointer('pointerdown', 400, 400);
    pointer('pointermove', 407, 400);
    assert.equal(stopped.mock.callCount(), 1);
    pointer('pointerup', 407, 400);
    flush(120);
    const afterDrag = renderedCamera().position.clone();
    packet(12);
    reset(2);
    flush(200);
    const residual = renderedCamera().position.distanceTo(afterDrag);
    close(residual, 0, 0.01, 'only residual OrbitControls damping after drag');

    reset(3);
    flush(3);
    canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -5, bubbles: true, cancelable: true }));
    assert.equal(stopped.mock.callCount(), 2);
    reset(4);
    flush(3);
    pointer('pointerdown', 300, 350, 1, 'touch');
    pointer('pointerdown', 480, 350, 2, 'touch');
    assert.equal(stopped.mock.callCount(), 3);
    pointer('pointerup', 480, 350, 2, 'touch');
    pointer('pointerup', 300, 350, 1, 'touch');

    reset(5);
    flush(3);
    scene.zoom.setZoom(scene.zoom.getZoom() - 0.1);
    reset(6);
    flush(3);
    scene.zoom.zoomIn(0.1);
    reset(7);
    flush(120);
    scene.zoom.zoomOut(0.1);
    assert.equal(stopped.mock.callCount(), 6);
    release();
    reset(8);
    flush(3);
    scene.zoom.zoomOut(0.1);
    assert.equal(stopped.mock.callCount(), 6);
    flush(200);
    assert.equal(frames.size, 0);
    assert.equal(flush(60), 0);
    t.diagnostic(`scene: 0 detaches from programmatic writes and ≤6 px click, 6 manual detaches, ${residual.toFixed(4)} units residual camera damping after new sample, zoom above old cap, idle 0 RAF`);
});

const stackedRegion = {
    ...sceneRegion,
    elevation: [0, 250],
    floors: [1, 2].map((id) => ({ id, number: id, names: {} })),
    batches: [0, 250].map((y, i) => ({
        id: i + 1, positions: new Float32Array([-1500, y, -1500, 1500, y, -1500, -1500, y, 1500, 1500, y, 1500]),
        indices: new Uint16Array([0, 2, 1, 1, 2, 3]),
    })),
} as Region;

function pointOnFloor(camera: Three.OrthographicCamera, x: number, y: number, height: number) {
    const ray = new Three.Raycaster();
    ray.setFromCamera(new Three.Vector2(2 * x / 1000 - 1, 1 - 2 * y / 800), camera);
    return ray.ray.intersectPlane(new Three.Plane(new Vector3(0, 1, 0), -height), new Vector3())!;
}

test('zoomed rotation pins the focused floor during drag, change events and the full damping tail', async (t) => {
    const { scene, controls, pointer, flush, renderedCamera } = await sceneFixture(t, stackedRegion);
    scene.focus(1);
    flush(100);
    scene.zoom.setZoom(4);
    flush(100);
    const camera = controls.object;
    const radius = camera.position.distanceTo(controls.target);
    const eye = camera.position.clone();
    const target = controls.target.clone();
    const polar = controls.getPolarAngle(), azimuth = controls.getAzimuthalAngle();
    const x = 640, y = 345;
    const pivot = pointOnFloor(camera, x, y, scene.world([0, 0, 0]).y);
    const muted = pointOnFloor(camera, x, y, scene.world([0, 250, 0]).y);
    const initial = pivot.clone().project(camera);
    const mutedInitial = muted.clone().project(camera);
    let maxError = 0;
    const checkPin = (view: Three.OrthographicCamera) => {
        maxError = Math.max(maxError, pivot.clone().project(view).distanceTo(initial));
        assert(maxError < 1e-4, `pinned point drifted ${maxError} NDC`);
        close(camera.position.distanceTo(controls.target), radius, 1e-8, 'orbit radius');
    };
    let changes = 0;
    const stop = scene.onViewChange(() => { checkPin(camera); changes++; });
    const projections: number[] = [];
    const stopRender = scene.afterRender((_time, state) => {
        checkPin(renderedCamera());
        projections.push(state.projection);
    }, () => undefined);
    pointer('pointerdown', x, y);
    assert(camera.position.equals(eye) && controls.target.equals(target));
    pointer('pointermove', x + 65, y + 45);
    flush(3);
    pointer('pointermove', x + 125, y + 76);
    assert(Math.abs(controls.getPolarAngle() - polar) > 0.05);
    assert(Math.abs(controls.getAzimuthalAngle() - azimuth) > 0.05);
    assert(muted.clone().project(camera).distanceTo(mutedInitial) > 0.05, 'muted floor should move around the focused hit');
    pointer('pointerup', x + 125, y + 76);
    const released = camera.quaternion.clone();
    const tail = flush(120);
    assert(camera.quaternion.angleTo(released) > 0.05, 'inertia continued after release');
    assert(tail > 1 && tail < 120);
    assert(changes > 3);
    assert(projections.at(-1)! > projections[0], 'annotations saw corrected camera poses');
    assert.equal(flush(60), 0, 'idle RAF');
    const settled = camera.position.clone();
    scene.paint();
    close(camera.position.distanceTo(settled), 0, 1e-8, 'unrelated render after damping');
    assert.equal(flush(60), 0);
    stopRender();
    stop();
    t.diagnostic(`maximum NDC error ${maxError.toExponential(3)} at 16×, ${tail} damping frames, 0 idle RAFs`);
});

test('a void press pins the clamped edge through a single-finger orbit', async (t) => {
    const { scene, controls, pointer, flush } = await sceneFixture(t, stackedRegion);
    scene.open(undefined, { target: [1800, 0, 0], height: 3000 * 1.35 / 8 });
    flush(100);
    const camera = controls.object;
    const x = 660, y = 370;
    const voidPoint = pointOnFloor(camera, x, y, controls.target.y);
    assert(voidPoint.x > 1500 && Math.abs(voidPoint.z) < 1500);
    const edge = voidPoint.clone().setX(1500);
    const expected = edge.clone().project(camera);
    const blank = voidPoint.clone().project(camera);
    const eye = camera.position.clone(), target = controls.target.clone();
    const checkEdge = () => close(edge.clone().project(camera).distanceTo(expected), 0, 1e-4, 'clamped edge NDC');
    pointer('pointerdown', x, y, 1, 'touch');
    assert(camera.position.equals(eye) && controls.target.equals(target));
    pointer('pointermove', x + 90, y + 45, 1, 'touch');
    checkEdge();
    pointer('pointerup', x + 90, y + 45, 1, 'touch');
    flush(120, checkEdge);
    assert(voidPoint.clone().project(camera).distanceTo(blank) > 0.05, 'unclamped plane hit should move');
    assert.equal(flush(60), 0);
});

test('six-pixel click picks a floor with zero manual camera movement', async (t) => {
    const { scene, controls, pointer, flush, onFloor } = await sceneFixture(t, stackedRegion);
    scene.zoom.setZoom(4);
    flush(100);
    const camera = controls.object;
    const eye = camera.position.clone(), target = controls.target.clone(), rotation = camera.quaternion.clone();
    pointer('pointerdown', 640, 345);
    pointer('pointermove', 646, 345);
    pointer('pointerup', 646, 345);
    assert.equal(flush(60), 0);
    assert(camera.position.equals(eye) && controls.target.equals(target) && camera.quaternion.equals(rotation));
    assert.equal(onFloor.mock.callCount(), 1);
});

test('right-drag respects click slop, detaches the tracker and suppresses the release menu', async (t) => {
    const { scene, canvas, controls, window, pointer, flush, packet, reset, onFloor } = await sceneFixture(t, stackedRegion);
    const outside = window.document.querySelector('main')!;
    const detach = t.mock.fn();
    const marker = window.document.createElement('button');
    const clickMarker = t.mock.fn();
    marker.addEventListener('click', clickMarker);
    scene.onTrackerDetach(detach);
    packet(0);
    reset(1);
    flush(200);

    const right = { button: 2 };
    const mouse = (type: string, target: EventTarget = canvas) =>
        !target.dispatchEvent(new window.MouseEvent(type, { ...right, bubbles: true, cancelable: true }));
    assert(mouse('mousedown'));
    assert(mouse('auxclick'));
    controls.enabled = false;
    assert(mouse('contextmenu'), 'canvas suppresses its menu with controls disabled');
    controls.enabled = true;

    const target = controls.target.clone();
    const rotation = controls.object.quaternion.clone();
    assert(pointer('pointerdown', 400, 400, 1, 'mouse', right).defaultPrevented);
    pointer('pointermove', 406, 400, 1, 'mouse', right);
    assert.equal(detach.mock.callCount(), 0);
    assert(controls.target.equals(target));
    pointer('pointerup', 406, 400, 1, 'mouse', right);
    assert.equal(onFloor.mock.callCount(), 0);

    scene.afterRender(() => {}, () => marker);
    pointer('pointerdown', 400, 400, 1, 'mouse', right);
    pointer('pointermove', 421, 405, 1, 'mouse', right);
    assert.equal(detach.mock.callCount(), 1);
    assert(controls.target.distanceTo(target) > 0);
    const sawPrevented = t.mock.fn((event: Event) => assert(event.defaultPrevented));
    outside.addEventListener('contextmenu', sawPrevented, { once: true });
    pointer('pointerup', 421, 405, 1, 'mouse', right, outside);
    assert(mouse('contextmenu', outside));
    assert.equal(sawPrevented.mock.callCount(), 1);
    assert(!mouse('contextmenu', outside));
    mouse('click');
    assert.equal(clickMarker.mock.callCount(), 0);
    assert.equal(onFloor.mock.callCount(), 0);
    flush(120);
    close(controls.object.quaternion.angleTo(rotation), 0, 1e-6, 'right pan keeps camera orientation');
});

test('pan, wheel, pinch and scripted camera changes clear the previous rotation pivot', async (t) => {
    const { scene, controls, window, canvas, pointer, flush, packet, reset } = await sceneFixture(t, stackedRegion);
    scene.zoom.setZoom(3);
    flush(100);
    const base = scene.snapshotView()!.view;
    const camera = controls.object;
    const x = 650, y = 330;
    const beginOrbit = (pointerType = 'mouse') => {
        scene.restore(base);
        flush(100);
        const point = pointOnFloor(camera, x, y, scene.world([0, 250, 0]).y);
        pointer('pointerdown', x, y, 1, pointerType);
        pointer('pointermove', x + 80, y + 55, 1, pointerType);
        return () => point.clone().project(camera);
    };
    const release = (pointerType = 'mouse') => pointer('pointerup', x + 80, y + 55, 1, pointerType);
    const wheel = () => canvas.dispatchEvent(new window.WheelEvent('wheel', {
        clientX: x, clientY: y, deltaY: -100, bubbles: true, cancelable: true,
    }));

    for (const init of [{ button: 1 }, { button: 2 }, { shiftKey: true }, { ctrlKey: true }, { metaKey: true }]) {
        const project = beginOrbit();
        release();
        const before = project();
        pointer('pointerdown', 480, 430, 1, 'mouse', init);
        flush(1);
        assert(project().distanceTo(before) > 0.01, 'pan start clears the damping pivot');
        flush(120);
        const azimuth = controls.getAzimuthalAngle(), polar = controls.getPolarAngle(), target = controls.target.clone();
        pointer('pointermove', 535, 460, 1, 'mouse', init);
        pointer('pointerup', 535, 460, 1, 'mouse', init);
        flush(120);
        assert(controls.target.distanceTo(target) > 1, 'pan translates the target');
        close(controls.getAzimuthalAngle(), azimuth, 0.001, 'pan azimuth');
        close(controls.getPolarAngle(), polar, 0.001, 'pan polar angle');
    }

    const projectWheel = beginOrbit();
    const beforeWheel = projectWheel();
    const zoom = camera.zoom;
    wheel();
    assert.equal(camera.zoom, zoom);
    flush(1);
    assert(projectWheel().distanceTo(beforeWheel) > 0.01, 'wheel clears the pivot even during a held drag');
    release();
    flush(120);
    wheel();
    assert(camera.zoom > zoom, 'wheel zoom remains enabled');

    const projectTouch = beginOrbit('touch');
    const beforePinch = projectTouch();
    pointer('pointerdown', 470, 380, 2, 'touch');
    flush(1);
    assert(projectTouch().distanceTo(beforePinch) > 0.01, 'second finger clears the pivot before any pinch movement');
    pointer('pointerup', 470, 380, 2, 'touch');
    release('touch');

    for (const apply of [() => scene.restore(base), () => scene.focus(1), () => scene.zoom.setZoom(4)]) {
        const project = beginOrbit();
        apply();
        flush(120);
        const before = project();
        pointer('pointermove', x + 155, y + 15);
        assert(project().distanceTo(before) > 0.01, 'the ongoing drag cannot reuse a scripted view’s cleared pivot');
        pointer('pointerup', x + 155, y + 15);
        flush(120);
    }

    const projectTracker = beginOrbit();
    packet(0);
    reset(1);
    const beforeTrackerDetach = projectTracker();
    // Take ownership and interrupt it with the next drag event before a tracker frame can apply a view.
    pointer('pointermove', x + 155, y + 15);
    assert(projectTracker().distanceTo(beforeTrackerDetach) > 0.01, 'tracker ownership clears the pivot synchronously');
    pointer('pointerup', x + 155, y + 15);
    flush(120);
    assert.equal(flush(60), 0);
});
