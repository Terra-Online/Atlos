import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import * as Three from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { worldLabels } from '../src/components/worldCanvas/worldLabels.ts';
import type { Position, Region } from '../src/model/region.ts';
import * as floorMesh from '../src/scene/region/floorMesh.ts';
import * as orbitControls from '../src/scene/region/orbitControls.ts';
import * as trackerCamera from '../src/scene/tracker/trackerCamera.ts';
import * as trackerCursor from '../src/scene/tracker/trackerCursor.ts';
import * as terrainOcclusion from '../src/scene/region/terrainOcclusion.ts';
import * as trackerTerrain from '../src/scene/tracker/trackerTerrain.ts';
import * as themeBlend from '../src/scene/shared/themeBlend.ts';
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
    let deadline = Infinity;
    let draws = 0;
    let latestPitch = 0;
    let latestHeading = 0;
    let lastPacket: trackerCamera.TrackerSample | undefined;
    const draw = (now: number) => {
        const update = tracker.update(now, layout, pose);
        latestPitch = update.pitch;
        latestHeading = update.heading;
        if (update.pose) {
            pose.eye.copy(update.pose.eye);
            pose.target.copy(update.pose.target);
            pose.zoom = update.pose.zoom;
        }
        animating = update.animating;
        deadline = update.deadline;
        draws++;
        return update;
    };
    return {
        tracker, pose, layout, angles, draw,
        wake() { animating = true; },
        get pitch() { return radToDeg(latestPitch); },
        get heading() { return radToDeg(latestHeading); },
        support(clearance?: number) {
            assert(lastPacket);
            return tracker.setSupport(lastPacket, clearance === undefined ? { status: 'miss' } : { status: 'hit', clearance }, time);
        },
        get animating() { return animating; },
        get draws() { return draws; },
        packet(position: Position, level = 'level') {
            lastPacket = { level, position, sequence: ++sequence, receivedAtMs: time };
            animating = true;
            return tracker.setSample(lastPacket);
        },
        duplicate() {
            assert(lastPacket);
            return tracker.setSample({ ...lastPacket, position: [999, 999, 999] });
        },
        advance(seconds: number, sample?: (seconds: number, yaw: number, elevation: number) => void) {
            const end = time + seconds * 1000;
            while (nextFrame < end - 1e-6) {
                if (animating || nextFrame >= deadline) draw(nextFrame);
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
        const offset = run.pose.eye.clone().sub(run.pose.target);
        const elevation = run.angles().elevation;
        close(reference, 0, 0.001, 'world yaw stays fixed along both axes');
        close(elevation, 30, 1, 'straight elevation');
        close(offset.length(), 2 * span, 1e-6, 'orbit radius');
        assert(maxJitter < 2);
        run.advance(2);
        assert.equal(run.animating, false);
        assert.equal(run.pitch, 0);
        const draws = run.draws;
        run.advance(10);
        assert.equal(run.draws, draws);
        t.diagnostic(`${hz} Hz +${axis === 0 ? 'X' : 'Z'}: world yaw ${reference.toFixed(3)}°, elevation ${elevation.toFixed(3)}°, jitter ${maxJitter.toFixed(4)}°, ${duplicates} duplicates ignored, idle 0 frames`);
    }
});

test('90° turns and reversals retarget the XZ arrow without moving the camera yaw', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.packet([0, 0, 0]);
        run.advance(1);
        run.packet([0, 0, -8]);
        run.advance(1);
        run.packet([0.16, 3, -8]);
        run.advance(0.2, (_, yaw) => close(yaw, 0, 0.001, 'fixed world yaw'));
        run.draw(2200);
        close(run.heading, 90, 5, 'first 90° packet settles by 0.2s, even during ascent');
        run.packet([0.16, 1, -8]);
        run.advance(0.3);
        close(run.heading, 90, 0.05, 'vertical packet retains heading');
        assert(Math.abs(run.pitch) <= 18);
        run.packet([0, 1, -8]);
        run.advance(0.32, (_, yaw) => close(yaw, 0, 0.001, 'reversal leaves map yaw alone'));
        close(wrap(run.heading + 90), 0, 0.5, 'first reversal packet rotates arrow');
        run.advance(4.5);
        run.packet([5, 1, -9]);
        run.advance(0.5);
        close(wrap(run.heading + 90), 0, 0.05, 'long gap cannot provide a bearing');
        t.diagnostic(`${hz} Hz: stable world yaw, fast 90° and reversal arrows, vertical and gap guards`);
    }
});

test('raw support controls overhead framing, landing hold, and unmapped fallback', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(5);
        const baseline = run.pose.zoom;
        for (const y of [4, 8, 4, 0]) {
            run.packet([0, y, 0]);
            run.support(0.2);
            run.advance(0.75);
            close(run.angles().elevation, 30, 0.01, 'represented lift remains grounded');
        }
        run.packet([0, 6, 0]);
        run.support(6);
        run.advance(3.5, (_, yaw) => close(yaw, 0, 0.001, 'flight holds yaw'));
        close(run.angles().elevation, 74, 0.01, 'flight elevation');
        close(run.pose.zoom, baseline * 1.3, 0.0001, 'flight multiplier applied once');
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(1);
        close(run.angles().elevation, 74, 0.01, 'fast descent does not confirm landing');
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(0.3);
        close(run.angles().elevation, 74, 0.01, 'landing holds at first stationary packet');
        run.packet([0, 3, 0]);
        run.support(3);
        run.advance(1);
        close(run.angles().elevation, 74, 0.01, 'hop cancels landing');
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(1);
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(8);
        close(run.angles().elevation, 30, 0.02, 'stationary landing releases overhead without another packet');
        close(run.pose.zoom, baseline, 0.0001, 'landing restores baseline zoom');

        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(1);
        run.packet([0, -6, 0]);
        run.support();
        run.advance(1);
        close(run.angles().elevation, 30, 0.02, 'one unmapped vertical observation cannot launch');
        run.packet([0, -12, 0]);
        run.support();
        run.advance(3.5);
        close(run.angles().elevation, 74, 0.01, 'coherent unmapped vertical pair launches');
        t.diagnostic(`${hz} Hz: lift veto, overhead pitch and zoom, hop cancellation, stationary landing, unmapped pair`);
    }
});

test('a low, slow rise onto a ledge lands after 600 ms and a renewed launch cancels the hold', () => {
    for (const hop of [false, true]) {
        const run = replay(60);
        run.tracker.setView({ follow: true, centerOnPosition: true, returnId: 0, bindingKey: 'ledge',
            preferences: { yaw: 0, elevation: MathUtils.degToRad(60), zoomRatio: 1 } });
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(5);
        const zoom = run.pose.zoom;
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(1);
        run.packet([0, 6, 0]);
        run.support(6);
        run.advance(2);
        run.packet([0, 0, 0]);
        run.support(0);
        run.advance(1);
        run.packet([0, 0.3, 0]);
        run.support(0.1);
        if (hop) {
            run.advance(0.3);
            run.packet([0, 3.3, 0]);
            run.support(3);
            run.advance(1.5);
            close(run.angles().elevation, 74, 0.01, 'renewed upward flight cancels the ledge hold');
            close(run.pose.zoom, zoom * 1.3, 0.001, 'renewed flight retains overhead zoom');
        } else {
            run.advance(0.59);
            close(run.angles().elevation, 74, 0.01, 'landing holds the overhead pose for 600 ms');
            run.advance(0.41);
            assert(run.angles().elevation < 72, 'pitch starts returning without another packet');
            assert(run.pose.zoom < zoom * 1.3, 'zoom starts returning without another packet');
            run.advance(2.8);
            close(run.angles().elevation, 60, 0.5, 'ledge landing returns to baseline before the telemetry timeout');
            close(run.pose.zoom / zoom, 1, 0.003, 'ledge landing restores baseline zoom');
        }
    }
});

test('manual flight tilt and zoom change only the underlying preferences', () => {
    const run = replay(60);
    run.packet([0, 0, 0]);
    run.support(0);
    run.advance(1);
    run.packet([0, 4, 0]);
    run.support(4);
    run.advance(3.5);
    const baseline = run.tracker.preferences;
    run.tracker.hold();
    run.tracker.beginManual({ orbit: true, zoom: true }, run.pose);
    const orbit = new Three.Spherical().setFromVector3(run.pose.eye.clone().sub(run.pose.target));
    orbit.phi += MathUtils.degToRad(5);
    run.pose.eye.setFromSpherical(orbit).add(run.pose.target);
    run.pose.zoom *= 0.8;
    run.tracker.release(false, run.pose);
    close(radToDeg(run.tracker.preferences.elevation), 25, 0.01, 'only manual tilt reaches baseline');
    close(run.tracker.preferences.zoomRatio, baseline.zoomRatio * 0.8, 0.001, 'only manual zoom reaches baseline');
    run.packet([1000, 0, 0]);
    const before = run.pose.eye.clone();
    run.draw(4500);
    close(run.pose.eye.distanceTo(before), 0, 1e-8, 'teleport returning from free preserves first frame');
    assert(run.tracker.position!.equals(world([1000, 0, 0])));
    run.advance(8);
    close(run.angles().elevation, 25, 0.01, 'teleport clears overhead effect');
});

test('same-level teleports preserve the first camera pose and a long packet gap keeps small motion smooth', () => {
    for (const hz of rates) {
        const run = replay(hz);
        run.packet([0, 140, 0]);
        run.advance(1);
        run.packet([8, 139, 0]);
        run.advance(0.4);
        assert(run.tracker.position!.x > 0 && run.tracker.position!.x < 8);
        run.advance(3);
        assert.equal(run.tracker.position?.x, 8);
        const before = run.pose.eye.clone();
        assert.equal(run.packet([208, 139, 0]), 'reset');
        assert(run.tracker.position!.equals(world([208, 139, 0])));
        run.advance(1 / hz, () => close(run.pose.eye.distanceTo(before), 0, 1e-6, 'first teleport camera pose'));
        run.advance(5);
        assert.equal(run.packet([212, 138, 0]), 'sample');
        assert.equal(run.tracker.position?.x, 208);
        run.advance(0.4);
        assert(run.tracker.position!.x > 208 && run.tracker.position!.x < 212);
        close(run.pitch, 0, 1e-6, 'no pitch evidence after dropout');
        run.advance(5);
        assert.equal(run.packet([303, 138, 0]), 'reset', 'teleport horizon is capped after a gap');
        run.advance(1);
        assert.equal(run.packet([303, -45, 0]), 'reset');
        assert(run.tracker.position!.equals(world([303, -45, 0])));
        run.advance(1);
        assert.equal(run.packet([-120, -80, 0], 'other'), 'reset');
        assert(run.tracker.position!.equals(world([-120, -80, 0])));
    }
});

test('insets, quarter-viewport panning, pending return and reduced motion', (t) => {
    for (const hz of rates) {
        const run = replay(hz);
        run.tracker.setView({ follow: true, centerOnPosition: false, returnId: 1 });
        run.advance(1);
        assert.equal(run.animating, false, 'return waits without spinning');
        run.packet([0, 0, 0]);
        run.advance(4);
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
        assert(xRatio <= 0.251 && yRatio <= 0.251);
        run.tracker.setView({ follow: true, centerOnPosition: false, returnId: 1 });
        run.advance(0.05);
        close(anchorError(), Math.hypot((run.layout.width - run.layout.left) * xRatio,
            (run.layout.height - run.layout.bottom) * yRatio), 0.02, 'duplicate return');
        run.tracker.setView({ follow: true, centerOnPosition: false, returnId: 2 });
        run.wake();
        run.advance(0.05);
        run.advance(2);
        close(anchorError(), 0, 2, 'explicit return');
        run.layout.left = 300;
        run.layout.bottom = 260;
        run.wake();
        run.advance(1 / hz);
        assert(anchorError() > 2, 'layout retarget starts from the previous rendered pose');
        run.advance(2);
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
        close(reduced.pitch, -18, 0.01, 'reduced-motion snapped slope pitch');

        const oneShot = replay(hz);
        oneShot.tracker.setView({ follow: false, centerOnPosition: true, returnId: 2 });
        oneShot.advance(1);
        oneShot.packet([10, 0, 10]);
        oneShot.advance(5);
        assert.equal(oneShot.tracker.ownsCamera, false, 'one-shot return releases chase after committing');
        const returned = oneShot.pixel(oneShot.tracker.position!);
        close(returned.x, (oneShot.layout.width + oneShot.layout.left) / 2, 2, 'one-shot return');
        t.diagnostic(`${hz} Hz: first anchor error ${first.toFixed(5)} px, updated inset error ${inset.toFixed(5)} px, deadband ${(Math.max(xRatio, yRatio) * 100).toFixed(3)}%, reduced motion 0 flight frames`);
    }
});

test('only a positive return ID requests a one-shot camera return', () => {
    const freshTracker = () => createTrackerCamera({ world, span, heightScale: 1.6, defaultHeading: 0 });
    const view = { follow: false, centerOnPosition: true, mode: 'detached' as const, bindingKey: 'binding' };
    const layout = { ...frame, reducedMotion: true };
    const pose = { eye: new Vector3(0, 500, -800), target: new Vector3(), zoom: 1 };
    const sample: trackerCamera.TrackerSample = { level: 'level', position: [80, 0, 20], sequence: 1, receivedAtMs: 0 };

    const detached = freshTracker();
    detached.setView({ ...view, returnId: 0 });
    detached.setSample(sample);
    assert.equal(detached.update(0, layout, pose).pose, undefined);

    const returning = freshTracker();
    returning.setView({ ...view, returnId: 1 });
    returning.setSample(sample);
    assert.ok(returning.update(0, layout, pose).pose, 'a fresh tracker executes the positive return ID');
    returning.setView({ ...view, returnId: 0 });
    assert.equal(returning.update(16, layout, pose).pose, undefined, 'clearing the ID does not request another return');
});

const sceneRegion = {
    level: 'level', regionKey: 'region', subregion: 'sub', floors: [{ id: 1, number: 1, names: {} }],
    elevation: [0, 1], batches: [{
        id: 1, positions: new Float32Array([-1500, 0, -1500, 1500, 0, -1500, -1500, 0, 1500]),
        indices: new Uint16Array([0, 2, 1]),
    }], connections: [], portals: [],
} as Region;

async function sceneFixture(t: TestContext, region = sceneRegion, reducedMotion = false, landmarkGroup?: Three.Group) {
    const { window } = new JSDOM('<main data-map-ui-hidden="false"><div id="map"></div></main>');
    let dispose: (() => void) | undefined;
    const disposeScene = () => {
        dispose?.();
        dispose = undefined;
    };
    t.after(() => {
        disposeScene();
        window.close();
    });
    const host = window.document.querySelector<HTMLDivElement>('#map')!;
    let width = 1000;
    Object.defineProperties(host, { clientWidth: { get: () => width }, clientHeight: { value: 800 } });
    let fakeNow = 0;
    let nextFrame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    const flush = (maxFrames: number, afterFrame?: () => void, frameMs = 1000 / 60) => {
        let draws = 0;
        while (frames.size && draws < maxFrames) {
            fakeNow += frameMs;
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
    const matchMedia = () => ({ matches: reducedMotion, addEventListener() {}, removeEventListener() {} });
    Object.defineProperty(window, 'matchMedia', { value: matchMedia });
    setGlobal(t, 'matchMedia', matchMedia);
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
    let renderedScene: Three.Scene | undefined;
    const landmarkFade = t.mock.fn<(value: number) => void>();
    const facilityFade = t.mock.fn<(value: number) => void>();
    const bridgeColor = new Three.Color();
    const renderedBridge = new Three.Color();
    let facilityMix: number;
    let renderedFacilityMix: number | undefined;
    let activeSwitch: ReturnType<typeof import('../../../src/platform/theme').getActiveThemeSwitch> = null;
    let controls: ReturnType<typeof orbitControls.createOrbitControls>;
    class Renderer {
        domElement = window.document.createElement('canvas');
        info = { render: { calls: 1 } };
        shadowMap = {};
        renderLists = { dispose() {} };
        getPixelRatio() { return 1; }
        getContext() { return { isContextLost: () => false }; }
        setSize(w: number, h: number) {
            this.domElement.width = w;
            this.domElement.height = h;
        }
        render(scene: Three.Scene, camera: Three.OrthographicCamera) {
            scene.updateMatrixWorld();
            camera.updateMatrixWorld();
            renderedScene = scene;
            renderedCamera = camera.clone();
            renderedBridge.copy(bridgeColor);
            renderedFacilityMix = facilityMix;
        }
        dispose() {}
        forceContextLoss() {}
    }
    const noop = () => {};
    const insets = { left: 120, bottom: 130 };
    let notifyInsets = noop;
    const builtFloor = t.mock.fn(floorMesh.createFloorGeometry);
    const { createRegionGraphics, createScene }: typeof import('../src/scene/region/scene.ts') = await importModule(t,
        new URL('../src/scene/region/scene.ts', import.meta.url), {
            three: { ...Three, WebGLRenderer: Renderer },
            '@/platform/theme': { getActiveThemeSwitch: () => activeSwitch },
            '@/store/uiPrefs': { useUiPrefsStore: {
                subscribe(listener: (next: object, prev: object) => void) {
                    notifyInsets = () => listener({ sidebarWidth: insets.left }, { sidebarWidth: 0 });
                    return noop;
                },
            } },
            '@/services/map/core/canvas/canvasSpriteBatch': { CanvasSpriteBatch: {} },
            '../../model/region': { loadLandmark: async () => landmarkGroup },
            '../elements/landmarkScene': { createLandmark: () => ({
                group: landmarkGroup, hasClipping: false, fade: landmarkFade, restart: noop, dispose: noop,
                update(_time: number, playing: boolean) {
                    if (playing) landmarkGroup!.children[1].rotation.y += 0.1;
                    return playing;
                },
            }) },
            '../elements/facilityScene': { createFacilityLayer: (_links: unknown, _world: unknown, _tiers: unknown, _height: number,
                color: Three.ColorRepresentation, mix: number) => {
                bridgeColor.set(color);
                facilityMix = mix;
                return { group: new Three.Group(), focus: noop, fade: facilityFade, scaleDashes: noop,
                    setBridgeColor: (ink: Three.ColorRepresentation) => bridgeColor.set(ink),
                    setThemeMix: (nextMix: number) => { facilityMix = nextMix; }, dispose: noop };
            } },
            './floorMesh': { ...floorMesh, createFloorGeometry: builtFloor },
            '../elements/mechanismScene': { createMechanismLayer: noop },
            './terrainOcclusion': terrainOcclusion,
            '../tracker/trackerTerrain': trackerTerrain,
            '../../components/portal/portalArrow': { createPortalProjection: noop, projectPortalArrow: noop },
            './orbitControls': { ...orbitControls, createOrbitControls(...args: Parameters<typeof orbitControls.createOrbitControls>) {
                return controls = orbitControls.createOrbitControls(...args);
            } },
            '../elements/behaviorLayer': { createBehaviorLayer: () => ({
                group: new Three.Group(), resize: noop, fade: noop, set: () => false, update: () => false, dispose: noop,
            }) },
            '../tracker/trackerCamera': trackerCamera,
            '../tracker/trackerCursor': trackerCursor,
            '../shared/themeBlend': themeBlend,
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
    const packet = (x: number, y = 0) => scene.setTrackerSample({
        position: [x, y, 0], level: 'level', receivedAtMs: fakeNow, sequence: ++sequence,
    });
    const reset = (returnId: number, centerOnPosition = false) => scene.setTrackerView({ follow: true, returnId, centerOnPosition });
    return {
        scene, canvas, window, host, createScene, createRegionGraphics, builtFloor, frames, flush, landmarkFade, facilityFade,
        insets, notifyInsets, pointer, packet, reset, onFloor, disposeScene,
        renderedCamera: () => renderedCamera!,
        renderedScene: () => renderedScene!,
        renderedBridge,
        get renderedFacilityMix() { return renderedFacilityMix; },
        beginThemeSwitch(dark: boolean) {
            activeSwitch = { target: dark ? 'dark' : 'light', startMix: dark ? 0 : 1, startedAt: fakeNow,
                durationMs: 350, easing: 'linear', reversingShorteningFactor: 1, id: 1 };
            scene.setTheme(dark);
        },
        get controls() { return controls; },
        resize(nextWidth: number) {
            width = nextWidth;
            window.dispatchEvent(new window.Event('resize'));
        },
    };
}

test('only an automatic regional pose refits after a viewport change', async (t) => {
    const { scene, resize, flush } = await sceneFixture(t);
    const original = scene.snapshotLiveCamera().height;
    resize(390);
    const phone = scene.snapshotLiveCamera().height;
    assert(phone > original);
    assert.equal(scene.snapshotView()?.view.automatic, true);

    scene.zoom.zoomIn(.2);
    flush(60);
    const manual = scene.snapshotLiveCamera().height;
    resize(1000);
    assert.equal(scene.snapshotLiveCamera().height, manual);
    assert.equal(scene.snapshotView()?.view.automatic, undefined);

    scene.resetView();
    flush(60);
    close(scene.snapshotLiveCamera().height, original, 1e-8, 'reset uses the current desktop viewport');
    assert.equal(scene.snapshotView()?.view.automatic, true);
});

test('regional camera fits off-mesh portals on open, reset, and navigation, while floor focus fits terrain', async (t) => {
    const portal: Region['portals'][number] = {
        id: 'outside', position: [4200, 400, 0], floor: 1, target: 'map02_lv011',
        regionKey: 'Wuling', subregion: 'WL_11', names: {}, arrival: [0, 0, 0], bearing: [1, 0],
    };
    const region = { ...sceneRegion, scene: 'map02', level: 'map02_lv010', portals: [portal] };
    const { scene, flush, renderedCamera } = await sceneFixture(t, region);
    const assertFraming = (position: Position, direction: Three.Vector3) => {
        const camera = renderedCamera();
        assert(camera.getWorldDirection(new Vector3()).negate().distanceTo(direction) < 1e-8);
        const point = scene.world(position).project(camera);
        assert(point.toArray().every((value) => Math.abs(value) <= 1), JSON.stringify(point.toArray()));
    };
    const special = new Vector3(-.3829, .7359, 1).normalize();
    flush(60);
    assertFraming(portal.position, special);
    scene.open(portal.position);
    flush(60);
    assertFraming(portal.position, special);

    scene.focus(1);
    flush(60);
    const outside = scene.world(portal.position).project(renderedCamera());
    assert(Math.abs(outside.x) > 1 || Math.abs(outside.y) > 1);
    scene.resetView();
    flush(60);
    assertFraming(portal.position, special);

    const nextPortal: Position = [-4500, 200, 0];
    const next = { ...region, level: 'map02_lv011', portals: [{ ...portal, position: nextPortal }] };
    const navigation = scene.navigate(next, {
        level: next.level, regionKey: next.regionKey, subregion: next.subregion, arrival: nextPortal,
    }, new AbortController().signal);
    flush(90);
    assert(await navigation);
    assertFraming(nextPortal, floorMesh.cameraDirection);
});

test('the regional scene paints bridge and facility colors with the same theme mix before returning to idle', async (t) => {
    const fixture = await sceneFixture(t);
    const { frames, flush, renderedBridge, beginThemeSwitch } = fixture;
    const day = new Three.Color('#333333');
    const night = new Three.Color('#e4e4e4');
    flush(30, undefined, 16);
    assert.equal(frames.size, 0);
    assert(renderedBridge.equals(day));
    assert.equal(fixture.renderedFacilityMix, 0);
    beginThemeSwitch(true);
    assert.equal(flush(1, undefined, 175), 1);
    assert(renderedBridge.equals(new Three.Color().lerpColors(day, night, .5)));
    assert.equal(fixture.renderedFacilityMix, .5);
    assert.equal(frames.size, 1);
    assert.equal(flush(1, undefined, 175), 1);
    assert(renderedBridge.equals(night));
    assert.equal(fixture.renderedFacilityMix, 1);
    assert.equal(frames.size, 0);
});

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
    flush(360);
    assert.equal(frames.size, 0);
    close(renderedCamera().zoom, 3000 * 1.35 * 670 / 80000, 1e-6, 'large region zoom');
    assert(scene.zoom.getMaxZoom() > Math.log2(16));
    insets.left = 260;
    notifyInsets();
    assert(flush(120) > 0, 'sidebar update wakes the idle tracker');
    const anchor = scene.world([0, 0, 0]).project(renderedCamera());
    close(anchor.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'sidebar inset from committed camera');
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
    assert.equal(stopped.mock.callCount(), 2, 'two stationary contacts only hold the camera');
    pointer('pointermove', 465, 350, 2, 'touch');
    assert.equal(stopped.mock.callCount(), 3);
    pointer('pointerup', 465, 350, 2, 'touch');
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
    flush(360);
    assert.equal(frames.size, 0);
    assert.equal(flush(60), 0);
    t.diagnostic(`scene: 0 detaches from programmatic writes and ≤6 px click, 6 manual detaches, ${residual.toFixed(4)} units residual camera damping after new sample, zoom above old cap, idle 0 RAF`);
});

test('centered pan stays free while stationary and recenters after latched movement and final release', async (t) => {
    const { scene, controls, packet, reset, pointer, flush, frames, renderedCamera, insets, canvas } = await sceneFixture(t);
    const detach = t.mock.fn();
    scene.onTrackerDetach(detach);
    packet(0);
    reset(1, true);
    flush(360);

    const pan = { button: 2 };
    const centered = controls.target.clone();
    pointer('pointerdown', 450, 350, 1, 'mouse', pan);
    pointer('pointermove', 520, 405, 1, 'mouse', pan);
    pointer('pointerup', 520, 405, 1, 'mouse', pan);
    flush(120);
    const stationary = controls.target.clone();
    assert(stationary.distanceTo(centered) > 2);
    packet(0.1);
    flush(180);
    assert(controls.target.equals(stationary));
    assert.equal(frames.size, 0);

    pointer('pointerdown', 520, 405, 1, 'mouse', pan);
    pointer('pointermove', 600, 415, 1, 'mouse', pan);
    assert(scene.isGestureHeld);
    packet(12);
    flush(60);
    packet(0.1);
    flush(120);
    const heldTarget = controls.target.clone();
    const heldEye = controls.object.position.clone();
    assert(heldTarget.distanceTo(centered) > 2);
    pointer('pointercancel', 600, 415, 1, 'mouse', pan);
    assert(!scene.isGestureHeld);
    flush(1);
    close(controls.target.distanceTo(heldTarget), 0, 1e-7, 'manual-to-tracker target continuity');
    close(controls.object.position.distanceTo(heldEye), 0, 1e-7, 'manual-to-tracker eye continuity');
    flush(360);
    const player = scene.world([0.1, 0, 0]).project(renderedCamera());
    close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'recentered player');
    assert.equal(detach.mock.callCount(), 0);
    assert.equal(frames.size, 0);

    pointer('pointerdown', 450, 350, 1, 'mouse', pan);
    pointer('pointermove', 500, 390, 1, 'mouse', pan);
    pointer('pointerup', 500, 390, 1, 'mouse', pan);
    reset(1, false);
    assert.equal(detach.mock.callCount(), 1, 'turning centering off while free promotes to detached');
});

test('centered orbit and wheel preserve manual angle and zoom through a movement-triggered return', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { scene, controls, packet, reset, pointer, flush, window, canvas } = await sceneFixture(t);
    const detach = t.mock.fn();
    scene.onTrackerDetach(detach);
    packet(0);
    reset(1, true);
    flush(360);
    const startYaw = controls.getAzimuthalAngle();
    const startPolar = controls.getPolarAngle();
    pointer('pointerdown', 500, 410);
    pointer('pointermove', 565, 450);
    pointer('lostpointercapture', 565, 450);
    assert(scene.isGestureHeld, 'the physical gate includes the pinned damping tail');
    flush(120);
    assert(!scene.isGestureHeld);
    const yaw = controls.getAzimuthalAngle(), polar = controls.getPolarAngle();
    assert(Math.abs(yaw - startYaw) > 0.2 && Math.abs(polar - startPolar) > 0.1);
    const dispatchWheel = (deltaY: number) => canvas.dispatchEvent(new window.WheelEvent('wheel',
        { deltaY, clientX: 565, clientY: 450, bubbles: true, cancelable: true }));
    dispatchWheel(-40);
    assert(!scene.isGestureHeld, 'wheel at the zoom ceiling leaves tracking ownership alone');
    const beforeZoom = controls.object.zoom;
    dispatchWheel(40);
    assert(scene.isGestureHeld);
    assert(controls.object.zoom < beforeZoom);
    const zoom = controls.object.zoom;
    packet(10);
    flush(20);
    const target = controls.target.clone();
    t.mock.timers.tick(119);
    assert(scene.isGestureHeld);
    t.mock.timers.tick(1);
    assert(!scene.isGestureHeld);
    flush(1);
    close(controls.target.distanceTo(target), 0, 1e-7, 'wheel-to-tracker target continuity');
    flush(360);
    close(controls.getAzimuthalAngle(), yaw, 0.0001, 'retained manual yaw');
    close(controls.getPolarAngle(), polar, 0.0001, 'retained manual elevation');
    close(controls.object.zoom, zoom, 0.0001, 'retained manual zoom');
    assert.equal(detach.mock.callCount(), 0);
});

test('a drag started before centered tracking holds the first packet until release', async (t) => {
    const { scene, controls, packet, pointer, flush } = await sceneFixture(t);
    const view = { centerOnPosition: true, returnId: 0, bindingKey: 'binding' };
    scene.setTrackerView({ ...view, follow: false });
    flush(120);
    const pan = { button: 2 };
    pointer('pointerdown', 400, 400, 1, 'mouse', pan);
    pointer('pointermove', 480, 450, 1, 'mouse', pan);
    flush(120);
    const held = scene.snapshotView()!.view;
    const assertHeldPose = () => {
        const actual = scene.snapshotView()!.view;
        for (const field of ['eye', 'target'] as const) {
            actual[field].forEach((value, i) => close(value, held[field][i], 1e-9, 'held ' + field));
        }
        assert.deepEqual({ ...actual, eye: held.eye, target: held.target }, held);
    };
    scene.setTrackerView({ ...view, follow: true });
    assert(scene.isGestureHeld);
    packet(0);
    flush(120);
    assertHeldPose();
    pointer('pointerup', 480, 450, 1, 'mouse', pan);
    flush(1);
    assertHeldPose();
    flush(360);
    assert(!scene.isGestureHeld);
    assert(controls.target.distanceTo(scene.world(held.target)) > 1);
});

test('Region floor BVH warmup waits for arrival reveals and aborted navigation', async (t) => {
    let next = 0;
    const idle = new Set<number>();
    setGlobal(t, 'requestIdleCallback', () => {
        idle.add(++next);
        return next;
    });
    setGlobal(t, 'cancelIdleCallback', (id: number) => idle.delete(id));
    const { scene, flush } = await sceneFixture(t);
    assert.equal(idle.size, 1);
    scene.open(undefined, undefined, { reveal: true });
    assert.equal(idle.size, 0);
    flush(1, undefined, 100);
    assert.equal(idle.size, 0);
    flush(1, undefined, 101);
    assert.equal(idle.size, 1);
    const nextRegion = { ...sceneRegion, level: 'next' };
    const abort = new AbortController();
    const flight = scene.navigate(nextRegion, nextRegion, abort.signal);
    assert.equal(idle.size, 0);
    abort.abort();
    await flight;
    assert.equal(idle.size, 1);
    scene.dispose();
    assert.equal(idle.size, 0);
});

test('Region preview geometry has one owner, and its translated landing matches the adopted scene', async (t) => {
    const { scene, flush, host, createScene, builtFloor } = await sceneFixture(t);
    const destination = {
        ...sceneRegion, level: 'indie_dg007', scene: 'other-board',
        batches: sceneRegion.batches.map((batch) => ({ ...batch, positions: batch.positions.map((coordinate, i) =>
            coordinate + [2400, 300, -2700][i % 3]) })),
    };
    const arrival: Position = [2100, 300, -2900];
    const departure: Position = [20, 0, -10];
    const route = { ...destination, arrival, departure };
    const saved = { eye: [2380, 520, -2380] as Position, target: [2220, 330, -2630] as Position,
        height: 80, floor: 1, cameraFrameVersion: 1 };
    const source = scene.snapshotRememberedView()!;
    const abort = new AbortController();
    const pending = scene.navigate(destination, route, abort.signal, saved);
    const abortedPreview = builtFloor.mock.calls.at(-1)!.result!;
    const disposeAborted = t.mock.method(abortedPreview, 'dispose');
    assert.equal(scene.takePreparedRegion(destination), undefined, 'a running flight still owns its preview');
    flush(8);
    assert.equal(scene.snapshotRememberedView(), undefined, 'in-flight frames cannot be saved as the source view');
    abort.abort();
    assert.equal(await pending, undefined);
    const restored = scene.snapshotRememberedView()!;
    const { eye: sourceEye, target: sourceTarget, height: sourceHeight, ...sourceView } = source.view;
    const { eye, target, height, ...restoredView } = restored.view;
    assert.deepEqual({ ...restored, view: restoredView }, { ...source, view: sourceView });
    close(height, sourceHeight, 1e-8, 'source height after abort');
    for (let i = 0; i < 3; i++) {
        close(eye[i], sourceEye[i], 1e-8, 'source eye after abort');
        close(target[i], sourceTarget[i], 1e-8, 'source target after abort');
    }
    assert.equal(disposeAborted.mock.callCount(), 1);

    const replaced = scene.navigate(destination, route, new AbortController().signal);
    const disposeReplaced = t.mock.method(builtFloor.mock.calls.at(-1)!.result!, 'dispose');
    const completed = scene.navigate(destination, route, new AbortController().signal, saved);
    assert.equal(await replaced, undefined);
    assert.equal(disposeReplaced.mock.callCount(), 1);
    const geometry = builtFloor.mock.calls.at(-1)!.result!;
    const disposeAdopted = t.mock.method(geometry, 'dispose');
    flush(60);
    const view = await completed;
    assert(view);
    close(view.height, saved.height, 1e-8, 'saved landing height');
    for (const key of ['eye', 'target'] as const) {
        assert(view[key]!.every((value, i) => Math.abs(value - saved[key][i]) < 1e-8), `saved landing ${key}`);
    }
    assert.equal(scene.takePreparedRegion({ ...destination, level: 'different' }), undefined);
    const prepared = scene.takePreparedRegion(destination);
    assert.equal(prepared?.get(destination.batches[0].id), geometry);
    assert.equal(scene.takePreparedRegion(destination), undefined, 'ownership was already transferred');
    const builds = builtFloor.mock.callCount();
    const detail = createScene(host, destination, () => {}, () => ({ left: 0, bottom: 0 }), false, undefined, prepared);
    try {
        assert.equal(builtFloor.mock.callCount(), builds);
        detail.restore(saved);
        detail.paint();
        assert.equal(detail.snapshotRememberedView()?.view.floor, saved.floor);
        const landed = detail.snapshotLiveCamera();
        assert(Math.abs(landed.height - view.height) < 1e-8);
        for (const key of ['eye', 'target'] as const) {
            assert(landed[key].every((value, i) => Math.abs(value - view[key]![i]) < 1e-8));
        }
        scene.dispose();
        assert.equal(disposeAdopted.mock.callCount(), 0);
    } finally {
        detail.dispose();
    }
    assert.equal(disposeAdopted.mock.callCount(), 1);
});

test('reduced motion skips the crossing and restores a saved floor and height', async (t) => {
    const { scene, flush, host, createScene } = await sceneFixture(t, sceneRegion, true);
    const next = { ...sceneRegion, level: 'indie_dg007' };
    const saved = { eye: [380, 375, -380] as Position, target: [220, 30, -200] as Position,
        height: 80, floor: 1, cameraFrameVersion: 1 };
    const original = scene.snapshotRememberedView();
    assert.equal(await scene.navigate(next, next, new AbortController().signal, saved), undefined);
    assert.deepEqual(scene.snapshotRememberedView(), original);
    const detail = createScene(host, next, () => {}, () => ({ left: 0, bottom: 0 }), false);
    try {
        detail.restore(saved);
        flush(5);
        const landed = detail.snapshotRememberedView()!.view;
        assert.equal(landed.floor, saved.floor);
        close(landed.height, saved.height, 1e-8, 'saved height beyond cold-start zoom ceiling');
        for (const key of ['eye', 'target'] as const) {
            assert(landed[key].every((value, i) => Math.abs(value - saved[key][i]) < 1e-8));
        }
    } finally {
        detail.dispose();
    }
});

test('a temporary preview remains ineligible for memory until an explicit reset', async (t) => {
    const { scene, flush } = await sceneFixture(t);
    scene.deferRemembering();
    scene.focus(1, undefined, true, false);
    scene.focusPlace([200, 0, 150], true);
    flush(60);
    assert.equal(scene.snapshotView()?.view.floor, 1);
    assert.equal(scene.snapshotRememberedView(), undefined);
    scene.resetView();
    flush(60);
    assert.equal(scene.snapshotRememberedView()?.view.floor, null);
});

test('portal flights into and out of the compressed tower land at the adopted render pose', async (t) => {
    const outdoors = { ...sceneRegion, level: 'map02_lv004', scene: 'map02' };
    const tower: Region = { ...sceneRegion, level: 'indie_dg007', scene: 'indie_dg007', elevation: [0, 2200],
        batches: [0, 140, 170, 2178].map((y, i) => ({
            id: i + 1, positions: new Float32Array([-80, y, -60, 80, y, -60, -80, y, 60]),
            indices: new Uint16Array([0, 2, 1]),
        })) };
    for (const [from, to, departure, arrival] of [
        [outdoors, tower, [-1748, 223, -1194], [284, 239, -10]],
        [tower, outdoors, [284, 239, -10], [-1748, 223, -1194]],
    ] as [Region, Region, Position, Position][]) {
        await t.test(from.level, async (t) => {
            const { scene, host, flush, createScene, insets, renderedCamera, renderedScene } = await sceneFixture(t, from);
            const route = { ...to, arrival, departure };
            const initial = scene.snapshotLiveCamera();
            const abort = new AbortController();
            const pending = scene.navigate(to, route, abort.signal);
            flush(3);
            abort.abort();
            assert.equal(await pending, undefined);
            const restored = scene.snapshotLiveCamera();
            for (const key of ['eye', 'target'] as const) {
                assert(restored[key].every((value, i) => Math.abs(value - initial[key][i]) < 1e-8));
            }
            assert(Math.abs(restored.height - initial.height) < 1e-8);

            const completed = scene.navigate(to, route, new AbortController().signal);
            flush(90);
            const view = await completed;
            assert(view?.eye);
            const lastPreview = renderedCamera();
            const prepared = scene.takePreparedRegion(to)!;
            const previewGeometry = prepared.get(to.batches[0].id);
            const previewMesh = renderedScene().children.find((child): child is Three.Mesh =>
                child instanceof Three.Mesh && child.geometry === previewGeometry);
            const detail = createScene(host, to, () => {}, () => insets, false, undefined, prepared);
            try {
                detail.open(arrival, view);
                detail.paint();
                const arrived = detail.snapshotLiveCamera();
                for (const key of ['eye', 'target'] as const) {
                    assert(arrived[key].every((value, i) => Math.abs(value - view[key]![i]) < 1e-8));
                }
                assert(Math.abs(arrived.height - view.height) < 1e-8);
                const translation = scene.world(departure).sub(detail.world(arrival));
                assert(previewMesh && previewMesh.position.distanceTo(translation) < 1e-8);
                for (const point of [arrival, [0, 1220, 0], [0, 2178, 0]] as Position[]) {
                    const preview = detail.world(point).add(translation).project(lastPreview);
                    const landed = detail.project(detail.world(point));
                    assert(Math.hypot(landed.x - preview.x, landed.y - preview.y) < 1e-8);
                }
            } finally {
                detail.dispose();
            }
        });
    }
});

function importLayersCanvas(t: TestContext, sceneModule: object,
    saveLayerView: (snapshot: NonNullable<ReturnType<import('../src/scene/region/scene').MapScene['snapshotView']>>) => void,
    sidebarOpen = false):
    Promise<typeof import('../src/components/regionCanvas/LayersCanvas')> {
    const noop = () => {};
    return importModule(t,
        new URL('../src/components/regionCanvas/LayersCanvas.tsx', import.meta.url), {
            '../../scene/region/scene': sceneModule,
            '../../model/region': { localName: () => '' },
            '../../model/elevationCursor': { elevationMatchesAnchor: noop, markerMatchesHeight: noop, resolveElevationSlice: noop, syncMarkerVisibility: noop },
            '../../scene/elements/behaviorScene': { createSpatialBehaviorScene: noop },
            './annotationLayout': { createMarkerOcclusion: () => ({ clear: noop }), markerBounds: noop },
            '../portal/PortalButton': { PortalButton: noop },
            '../portal/portalArrow': { portalArrowSize: noop, separatePortalLabels: noop },
            '../../scene/region/regionComposition': { regionComposition: noop },
            '../portal/portalButton.module.scss': { default: {} }, './layersCanvas.module.scss': { default: {} },
            '@/services/map/label.module.scss': { default: {} },
            '@/component/button/button': { SquareButton: noop },
            '@/data/marker': { MARKER_TYPE_DICT: {}, getLoadedSubregionMarkers: () => [] },
            '@/data/marker/behavior': { findBehaviorForMarker: noop },
            '@/data/map': { SUBREGION_DICT: {} },
            '@/data/map/label/placeIndex': { mapRegionKeyToLocaleCode: noop },
            '../worldCanvas/worldLabels': { worldLabels },
            '@/locale': { useLocale: () => 'en-US', useTranslateGame: () => String, useTranslateUI: () => String },
            '../../scene/region/framingLayout': { readFramingHud: () => ({ occluders: [] }), readFramingLayout: () => undefined, watchFramingLayout: () => () => {} },
            '@/locale/useFontRegion': { useFontRegion: noop },
            '@/lib/i18n/ruby.js': { rubyFontText: String },
            '@/locale/RubyText': { RubyText: noop },
            '@/platform/useTheme': { useTheme: () => 'light' },
            '@/services/map/selection/activateMarker': { activateMarker: noop },
            '@/services/map/markerArt': { createMarkerArt: noop },
            '@/services/map/core/canvas/canvasMarkerPaint': { MarkerPainter: class { dispose() {} } },
            '@/services/map/core/canvas/canvasMarkerMotion': { MarkerMotionPool: class {}, Motion: class {} },
            '@/services/map/core/canvas/canvasMarkerStyle': { readMarkerStyles: noop },
            '@/services/map/navigation': { openMapPoint: noop, registerSurfacePointNavigation: () => noop },
            '@/services/map/subregionLabel': { getSubregionName: noop },
            '@/store/layer': { getLayerByTier: noop },
            '@/store/guideProgress': { useDisplayedPointProgress: () => [] },
            '@/store/marker': { useMarkerStore: (selector: (state: object) => unknown) =>
                selector({ selectedPoints: [], temporarySelectedPoints: [] }) },
            '@/store/viewState': { default: { getState: () => ({ saveLayerView }) } },
            '@/store/uiPrefs': { useUiPrefsStore: Object.assign(() => false, {
                getState: () => ({ prefsViewStateEnabled: true, sidebarOpen, sidebarWidth: 500 }),
            }), useHideCompletedMarkers: () => false, useTriggerlabelName: () => false },
        });
}

test('the canvas keeps the last manual view on pagehide after stop and on unmount after detaching', async (t) => {
    const region = { ...sceneRegion, points: {} };
    const { scene, window, pointer, flush, disposeScene } = await sceneFixture(t, region);
    const noop = () => {};
    const saveLayerView = t.mock.fn((_snapshot: NonNullable<ReturnType<typeof scene.snapshotView>>) => {});
    const { LayersCanvas } = await importLayersCanvas(t, {
        createRegionGraphics: () => ({ dispose: noop }),
        createScene: () => Object.assign(scene, { dispose: disposeScene }),
    }, saveLayerView);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'HTMLElement', window.HTMLElement);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    const host = window.document.body.appendChild(window.document.createElement('div'));
    const root = createRoot(host);
    const render = (mode: 'tracking' | 'off' | 'detached', returnId: number) => act(() => root.render(createElement(LayersCanvas, {
        compact: false, region, navigating: false, floor: null, onFloor: noop, onTravel: noop, onSceneReady: noop, onTrackerDetach: noop, retry: noop,
        trackerView: { follow: mode === 'tracking', mode, centerOnPosition: true, returnId, bindingKey: 'binding' },
        trackerSample: mode === 'tracking' ? { level: region.level, position: [0, 0, 0], sequence: returnId, receivedAtMs: performance.now() } : null,
    })));
    const pan = () => {
        const init = { button: 2 };
        pointer('pointerdown', 450, 400, 1, 'mouse', init);
        pointer('pointermove', 540, 445, 1, 'mouse', init);
        pointer('pointerup', 540, 445, 1, 'mouse', init);
        flush(120);
    };
    const saveOnPagehide = () => {
        saveLayerView.mock.resetCalls();
        window.dispatchEvent(new window.Event('pagehide'));
        assert.equal(saveLayerView.mock.callCount(), 1);
        return saveLayerView.mock.calls[0].arguments[0];
    };
    try {
        await render('off', 0);
        pan();
        const saved = saveOnPagehide();
        await render('tracking', 1);
        flush(360);
        pan();
        assert.notDeepEqual(scene.snapshotView(), saved);
        await render('off', 1);
        assert.deepEqual(saveOnPagehide(), saved);

        pan();
        const newView = saveOnPagehide();
        assert.notDeepEqual(newView, saved, 'a committed non-tracking drag updates the remembered pose');
        await render('tracking', 2);
        flush(360);
        pan();
        assert.notDeepEqual(scene.snapshotView(), newView);
        await render('detached', 2);
        saveLayerView.mock.resetCalls();
        await act(() => root.unmount());
        assert.deepEqual(saveLayerView.mock.calls.map(({ arguments: args }) => args[0]), [newView]);
    } finally {
        await act(() => root.unmount());
    }
});

test('returning from the main map reuses the regional mesh without carrying floor isolation or old gestures', async (t) => {
    const { host, window, disposeScene, createRegionGraphics, createScene, builtFloor, flush, renderedScene } = await sceneFixture(t);
    disposeScene();
    const graphics = createRegionGraphics(host);
    const canvas = graphics.renderer.domElement;
    const region = { ...sceneRegion, batches: [sceneRegion.batches[0], { ...sceneRegion.batches[0], id: 0 }] };
    const open = () => createScene(host, region, () => {}, () => ({ left: 0, bottom: 0 }), false, graphics);
    const first = open();
    first.focus(1);
    flush(80);
    const base = renderedScene().children.find((object) => object.userData.floor === 0);
    assert(base instanceof Three.Mesh);
    assert.equal(base.castShadow, false);
    const retire = t.mock.method(base.geometry, 'dispose');
    const count = builtFloor.mock.callCount();
    first.dispose(true);
    assert.equal(retire.mock.callCount(), 0);
    const next = open();
    try {
        next.paint();
        assert.equal(builtFloor.mock.callCount(), count);
        assert(renderedScene().children.includes(base));
        assert.equal(base.castShadow, true);
        assert.equal(base.material.depthWrite, true);
        canvas.setPointerCapture = canvas.releasePointerCapture = () => {};
        canvas.dispatchEvent(Object.assign(new window.MouseEvent('pointerdown', { button: 2 }), { pointerId: 2 }));
        assert.equal(first.isGestureHeld, false);
        assert.equal(next.isGestureHeld, true);
    } finally {
        next.dispose(true);
        graphics.dispose();
    }
    assert.equal(retire.mock.callCount(), 1);
    assert.equal(canvas.isConnected, false);
});

test('LayersCanvas keeps graphics across Region switches and releases them when the overview replaces it', async (t) => {
    const { window, createRegionGraphics, createScene, builtFloor } = await sceneFixture(t);
    const noop = () => {};
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    const app = window.document.body.appendChild(window.document.createElement('div'));
    app.className = 'app';
    const host = app.appendChild(window.document.createElement('div'));
    const hud = app.appendChild(window.document.createElement('div'));
    hud.dataset.layerMobileHud = '';
    hud.getBoundingClientRect = () => new window.DOMRect(0, 728, 1000, 56);
    const root = createRoot(host);
    const createGraphics = t.mock.fn(createRegionGraphics);
    const mount = t.mock.fn((...args: Parameters<typeof createScene>) => {
        Object.defineProperties(args[0], { clientWidth: { value: 1000 }, clientHeight: { value: 800 } });
        args[0].getBoundingClientRect = () => new window.DOMRect(0, 0, 1000, 800);
        return createScene(...args);
    });
    const { LayersCanvas } = await importLayersCanvas(t, {
        createRegionGraphics: createGraphics,
        createScene: mount,
    }, noop, true);
    const render = (region?: Region, compact = false) => act(() => root.render(region ? createElement(LayersCanvas, {
        compact, region, navigating: false, floor: null, onFloor: noop, onTravel: noop, onSceneReady: noop, onTrackerDetach: noop, retry: noop,
        trackerView: { follow: false, returnId: 0 }, trackerSample: null,
    }) : createElement('canvas', { 'data-world-canvas': '' })));
    try {
        const region = { ...sceneRegion, points: {}, labels: [], portals: [] };
        await render(region);
        const canvas = host.querySelector('canvas[data-map-canvas]');
        assert(canvas);
        const readInsets = mount.mock.calls[0].arguments[3];
        assert.deepEqual(readInsets(), { left: 500, bottom: 0 });
        await render(region, true);
        assert.deepEqual(readInsets(), { left: 0, bottom: 72 });
        await render(region);
        assert.deepEqual(readInsets(), { left: 500, bottom: 0 });
        assert.equal(mount.mock.callCount(), 1);
        const graphics = createGraphics.mock.calls[0].result!;
        const disposeRenderer = t.mock.method(graphics.renderer, 'dispose');
        const loseContext = t.mock.method(graphics.renderer, 'forceContextLoss');
        const disposeFloor = t.mock.method(builtFloor.mock.calls.at(-1)!.result!, 'dispose');
        const restoreSprites = t.mock.fn();
        graphics.sprites = { dispose: restoreSprites } as unknown as NonNullable<typeof graphics.sprites>;
        canvas.dispatchEvent(new window.Event('webglcontextrestored'));
        assert.equal(restoreSprites.mock.callCount(), 1);
        assert.equal(graphics.sprites, undefined);
        const disposeSprites = t.mock.fn();
        graphics.sprites = { dispose: disposeSprites } as unknown as NonNullable<typeof graphics.sprites>;

        await render({ ...region, level: 'second' });
        assert.equal(mount.mock.callCount(), 2);
        assert.equal(createGraphics.mock.callCount(), 1);
        assert.equal(host.querySelector('canvas[data-map-canvas]'), canvas);
        assert.equal(disposeFloor.mock.callCount(), 1);
        assert.equal(disposeRenderer.mock.callCount(), 0);
        assert.equal(loseContext.mock.callCount(), 0);
        assert.equal(disposeSprites.mock.callCount(), 0);
        canvas.setPointerCapture = canvas.releasePointerCapture = noop;
        canvas.dispatchEvent(Object.assign(new window.MouseEvent('pointerdown', { button: 2 }), { pointerId: 1 }));
        assert.equal(mount.mock.calls[0].result!.isGestureHeld, false, 'the retired scene has no canvas listeners');
        assert.equal(mount.mock.calls[1].result!.isGestureHeld, true);

        await render();
        assert.equal(host.querySelector('canvas[data-map-canvas]'), null);
        assert(host.querySelector('canvas[data-world-canvas]'));
        assert.equal(disposeRenderer.mock.callCount(), 1);
        assert.equal(loseContext.mock.callCount(), 1);
        assert.equal(disposeSprites.mock.callCount(), 1);
        await render(region);
        assert.equal(createGraphics.mock.callCount(), 2);
        assert.notEqual(host.querySelector('canvas[data-map-canvas]'), canvas);
    } finally {
        await act(() => root.unmount());
    }
});

test('a new binding resumes centered follow on a stationary packet with fresh orbit and zoom preferences', async (t) => {
    const { scene, controls, pointer, flush, packet, renderedCamera, insets, canvas } = await sceneFixture(t);
    const view = { follow: true, centerOnPosition: true, returnId: 0, bindingKey: 'old' };
    scene.setTrackerView(view);
    packet(0);
    flush(360);
    const normalZoom = controls.object.zoom;
    const normalYaw = controls.getAzimuthalAngle();
    scene.zoom.setZoom(scene.zoom.getZoom() - 1);
    pointer('pointerdown', 500, 350);
    pointer('pointermove', 540, 390);
    pointer('pointerup', 540, 390);
    flush(120);
    packet(10);
    flush(360);
    assert(Math.abs(controls.getPolarAngle() - Math.PI / 3) > 0.1);
    assert(controls.object.zoom < normalZoom);
    const pan = { button: 2 };
    pointer('pointerdown', 500, 350, 1, 'mouse', pan);
    pointer('pointermove', 580, 390, 1, 'mouse', pan);
    pointer('pointerup', 580, 390, 1, 'mouse', pan);
    flush(120);
    const free = scene.snapshotView()!.view;
    packet(10);
    flush(120);
    assert.deepEqual(scene.snapshotView()!.view, free);
    scene.setTrackerView({ ...view, bindingKey: 'new' });
    scene.setTrackerSample(null);
    scene.setTrackerSample({ level: 'level', position: [10, 0, 0], sequence: 1, receivedAtMs: performance.now() });
    flush(360);
    close(controls.getPolarAngle(), Math.acos(floorMesh.cameraDirection.y), 1e-4, 'default polar angle');
    close(wrap(radToDeg(controls.getAzimuthalAngle() - normalYaw)), 0, 0.01, 'default yaw');
    close(controls.object.zoom, normalZoom, 1e-4, 'default zoom');
    const player = scene.world([10, 0, 0]).project(renderedCamera());
    close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'new binding centers its first packet');
});

test('manual elevation replaces the active terrain offset while pan leaves the preference in place', () => {
    const run = replay(60);
    run.packet([0, 0, 0]);
    run.advance(4);
    run.tracker.setTerrain(0, MathUtils.degToRad(15));
    run.wake();
    run.advance(6);
    close(run.angles().elevation, 45, 0.01, 'terrain offset');

    run.tracker.hold();
    run.tracker.beginManual({}, run.pose);
    run.pose.target.x += 8;
    run.pose.eye.x += 8;
    run.tracker.release();
    run.packet([6, 0, 0]);
    assert.equal(run.draw(10000).resetTerrain, false);
    run.advance(4);
    close(run.angles().elevation, 45, 0.01, 'pan retains the terrain offset');

    run.tracker.hold();
    run.tracker.beginManual({ orbit: true }, run.pose);
    const orbit = new Three.Spherical().setFromVector3(run.pose.eye.clone().sub(run.pose.target));
    orbit.phi = MathUtils.degToRad(50);
    run.pose.eye.setFromSpherical(orbit).add(run.pose.target);
    run.tracker.release();
    run.packet([12, 0, 0]);
    assert.equal(run.draw(14000).resetTerrain, true);
    close(run.angles().elevation, 40, 0.01, 'return starts at the manual tilt');
    run.advance(4, (_time, _yaw, elevation) => close(elevation, 40, 0.01, 'terrain bias stays cleared'));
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

test('a restored scene keeps its camera when mounted with a detached locator sample', async (t) => {
    const { scene, flush, packet } = await sceneFixture(t, stackedRegion);
    scene.restore({ eye: [300, 500, -350], target: [250, 0, 100], height: 700, floor: 1 });
    const restored = scene.snapshotView();
    scene.setTrackerView({ follow: false, centerOnPosition: true, returnId: 0, mode: 'detached', bindingKey: 'binding' });
    packet(600);
    scene.paint();
    flush(120);
    assert.deepEqual(scene.snapshotView(), restored);
    assert.deepEqual(scene.snapshotRememberedView(), restored);
});

test('stopping follow during an automatic floor reset preserves the remembered floor', async (t) => {
    const { scene, flush, packet } = await sceneFixture(t, stackedRegion);
    const detached = { follow: false, centerOnPosition: true, returnId: 0 };
    scene.setTrackerView(detached);
    scene.focus(1, undefined, true);
    flush(120);
    const remembered = scene.snapshotRememberedView();
    assert.equal(remembered?.view.floor, 1);
    assert.ok(remembered.view.overview);

    // The floor effect runs before the tracker view effect on this transition.
    scene.focus(null, undefined, false);
    scene.setTrackerView({ ...detached, follow: true });
    packet(300);
    flush(1, undefined, 220);
    scene.setTrackerView(detached);
    flush(120);
    assert.equal(scene.snapshotView()?.view.floor, null);
    assert.deepEqual(scene.snapshotRememberedView(), remembered);

    scene.focus(null, undefined, true);
    flush(120);
    assert.equal(scene.snapshotRememberedView()?.view.floor, null);
    scene.focus(1, undefined, true);
    flush(120);
    assert.equal(scene.snapshotRememberedView()?.view.floor, 1);
});

for (const arrival of ['drag', 'tail'] as const) {
    test(`telemetry during a detached floor ${arrival} waits for the pinned orbit to settle`, async (t) => {
        const { scene, pointer, flush, packet, controls, renderedCamera, canvas, insets } = await sceneFixture(t, stackedRegion);
        const detached = { follow: false, centerOnPosition: true, returnId: 0, mode: 'detached' } as const;
        scene.setTrackerView(detached);
        scene.focus(1);
        packet(0);
        flush(120);
        scene.zoom.setZoom(4);
        flush(120);

        const x = 640, y = 345;
        const pivot = pointOnFloor(controls.object, x, y, scene.world([0, 0, 0]).y);
        const initial = pivot.clone().project(controls.object);
        pointer('pointerdown', x, y);
        pointer('pointermove', x + 65, y + 45);
        if (arrival === 'tail') pointer('pointerup', x + 65, y + 45);
        assert(scene.isGestureHeld);
        scene.setTrackerView({ ...detached, follow: true, mode: 'tracking' });
        packet(300);
        const checkPin = () => {
            assert.equal(scene.snapshotView()?.view.floor, 1);
            assert(pivot.clone().project(renderedCamera()).distanceTo(initial) < 1e-4);
        };
        flush(3, checkPin);
        if (arrival === 'drag') {
            pointer('pointermove', x + 85, y + 55);
            pointer('pointerup', x + 85, y + 55);
        }
        const released = controls.object.quaternion.clone();
        flush(5, checkPin);
        assert(scene.isGestureHeld);
        assert(controls.object.quaternion.angleTo(released) > 0.05, 'pinned damping continues after release');
        let settled: ReturnType<typeof scene.snapshotView>;
        scene.onGestureChange(() => {
            if (!scene.isGestureHeld) settled = scene.snapshotView();
        });
        for (let i = 0; i < 120 && scene.isGestureHeld; i++) flush(1, checkPin);
        assert(!scene.isGestureHeld);
        assert(settled);
        flush(1);
        const first = scene.snapshotView()!.view;
        close(scene.world(first.eye).distanceTo(scene.world(settled.view.eye)), 0, 1e-8, 'return starts at the settled eye');
        close(scene.world(first.target).distanceTo(scene.world(settled.view.target)), 0, 1e-8, 'return starts at the settled target');
        close(first.height, settled.view.height, 1e-8, 'return starts at the settled zoom');
        scene.focus(null, undefined, false);
        flush(360);
        const player = scene.world([300, 0, 0]).project(renderedCamera());
        close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'camera returns to the player');
        scene.setTrackerView(detached);
        assert.equal(scene.snapshotRememberedView()?.view.floor, 1);
    });
}

test('detached wheel and animated zoom finish before telemetry takes the camera', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { scene, canvas, window, flush, packet, renderedCamera, insets } = await sceneFixture(t, stackedRegion);
    const detached = { follow: false, centerOnPosition: true, returnId: 0 };
    for (const input of ['wheel', 'zoom']) {
        scene.setTrackerView(detached);
        scene.focus(1);
        packet(0);
        flush(120);
        if (input === 'wheel') {
            canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 50, bubbles: true, cancelable: true }));
        } else scene.zoom.zoomOut(0.3);
        assert(scene.isGestureHeld, `${input} registers a physical hold`);
        scene.setTrackerView({ ...detached, follow: true });
        packet(300);
        flush(6);
        assert(scene.isGestureHeld);
        assert.equal(scene.snapshotView()?.view.floor, 1);
        if (input === 'wheel') t.mock.timers.tick(120);
        flush(360);
        assert(!scene.isGestureHeld);
        const player = scene.world([300, 0, 0]).project(renderedCamera());
        close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'camera returns when zoom finishes');
    }
});

test('a spinning landmark does not stop the scene camera from turning away from a static rock', async (t) => {
    const geometry = new Three.BoxGeometry(4, 9, 4);
    const material = new Three.MeshBasicMaterial({ side: Three.DoubleSide, opacity: 0.48, depthWrite: false });
    const rock = new Three.Mesh(geometry, material);
    const rotor = new Three.Mesh(geometry, material);
    const group = new Three.Group().add(rock, rotor);
    t.after(() => { geometry.dispose(); material.dispose(); });
    const region: Region = { ...sceneRegion, landmark: {
        binary: 'fixture.bin', positions: 0, indices: 0,
        rotors: [{ positions: 0, indices: 0, pivot: [0, 0, 0], axis: [0, 1, 0], speed: 6 }],
    } };
    const { scene, flush, packet, reset, controls, renderedCamera } = await sceneFixture(t, region, false, group);
    packet(0);
    reset(1, true);
    flush(360);
    const player = scene.world([0, 0, 0]).add(new Vector3(0, 0.7, 0));
    const direction = () => renderedCamera().getWorldDirection(new Vector3()).negate();
    rock.position.copy(player).addScaledVector(direction(), 8);
    rotor.position.copy(player).add(new Vector3(0, 2000, 0));
    const seesRock = () => new Three.Ray(player, direction()).intersectsBox(new Three.Box3().setFromObject(rock));
    scene.showLandmarks(true);
    await Promise.resolve();
    const yaw = controls.getAzimuthalAngle();
    scene.playMechanisms(true);
    flush(72);
    assert(seesRock());
    close(controls.getAzimuthalAngle(), yaw, 1e-6, 'sustained obstruction waits at least 1.25 seconds');
    flush(360);
    assert(rotor.rotation.y > 40, 'the unrelated rotor advances on every frame');
    assert(Math.abs(controls.getAzimuthalAngle() - yaw) > Math.PI / 6);
    assert.equal(seesRock(), false, 'the turn exposes the player');
    scene.showLandmarks(false);
    const turnedYaw = controls.getAzimuthalAngle();
    flush(120);
    close(controls.getAzimuthalAngle(), turnedYaw, 1e-6, 'hiding the landmark leaves the clear angle in place');
});

test('a landmark entering a settled stationary sightline wakes recovery within the shared BVH budget', async (t) => {
    const geometry = new Three.BoxGeometry(4, 9, 4);
    const material = new Three.MeshBasicMaterial({ side: Three.DoubleSide });
    const landmark = new Three.Mesh(geometry, material);
    landmark.position.y = 2000;
    const rotor = landmark.clone();
    const group = new Three.Group().add(landmark, rotor);
    t.after(() => { geometry.dispose(); material.dispose(); });
    const region: Region = { ...sceneRegion, landmark: {
        binary: 'fixture.bin', positions: 0, indices: 0,
        rotors: [{ positions: 0, indices: 0, pivot: [0, 0, 0], axis: [0, 1, 0], speed: 6 }],
    } };
    const first = t.mock.method(MeshBVH.prototype, 'raycastFirst');
    const all = t.mock.method(MeshBVH.prototype, 'raycast');
    const count = () => first.mock.callCount() + all.mock.callCount();
    const { scene, flush, frames, packet, reset, controls, renderedCamera } = await sceneFixture(t, region, false, group);
    packet(0);
    reset(1, true);
    scene.showLandmarks(true);
    await Promise.resolve();
    flush(360);
    assert.equal(frames.size, 0, 'the clear incumbent has settled');
    const yaw = controls.getAzimuthalAngle();
    const before = count();
    scene.playMechanisms(true);
    flush(60);
    assert.equal(count(), before, 'motion outside the sightline spends no BVH queries');

    const player = scene.world([0, 0, 0]).add(new Vector3(0, 0.7, 0));
    const direction = () => renderedCamera().getWorldDirection(new Vector3()).negate();
    landmark.position.copy(player).addScaledVector(direction(), 8);
    const seesLandmark = () => new Three.Ray(player, direction()).intersectsBox(new Three.Box3().setFromObject(landmark));
    assert(seesLandmark());
    let previous = count();
    const queries: number[] = [];
    flush(420, () => {
        const total = count();
        queries.push(total - previous);
        assert(queries.at(-1)! <= 8);
        assert(queries.slice(-60).reduce((sum, frame) => sum + frame, 0) <= 96);
        previous = total;
    });
    assert(Math.abs(controls.getAzimuthalAngle() - yaw) > Math.PI / 6);
    assert.equal(seesLandmark(), false);
});

function enterFlight(
    { scene, flush, packet, reset, controls, renderedCamera }: Awaited<ReturnType<typeof sceneFixture>>,
    centerOnPosition = true,
) {
    packet(-100);
    reset(1, centerOnPosition);
    flush(360);
    const baseline = renderedCamera().zoom;
    const limit = controls.maxZoom;
    const grounded = controls.getPolarAngle();
    close(limit, 33.91875, 1e-9, 'manual limit in the 3000-unit region');
    close(baseline, limit, 0.0001, 'grounded zoom fills the available headroom');

    packet(-100);
    flush(1, undefined, 750);
    packet(-100, 6);
    flush(205);
    const airborne = renderedCamera().zoom;
    close(radToDeg(Math.PI / 2 - controls.getPolarAngle()), 74, 0.01, 'airborne elevation');
    close(airborne, 44.094375, 0.0001, 'airborne zoom');
    assert.equal(scene.zoom.getMaxZoom(), Math.log2(limit));
    return { airborne, baseline, grounded, limit };
}

test('a 3000-unit region has airborne zoom headroom and keeps the manual wheel and pinch limit', async (t) => {
    const fixture = await sceneFixture(t);
    const { scene, canvas, window, flush, packet, controls, pointer, renderedCamera } = fixture;
    const { baseline, grounded, limit } = enterFlight(fixture);

    packet(-100);
    flush(25);
    packet(-100);
    flush(40);
    assert(renderedCamera().zoom > baseline, 'landing eases out of the flight zoom');
    flush(600);
    close(renderedCamera().zoom, baseline, 0.0001, 'landed zoom');
    close(controls.getPolarAngle(), grounded, 0.0001, 'landed elevation');
    assert.equal(controls.maxZoom, limit);

    scene.setTrackerView({ follow: false, centerOnPosition: false, returnId: 0 });
    const zoomBeforeGesture = () => scene.zoom.setZoom(Math.log2(limit * 0.97));
    zoomBeforeGesture();
    canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -300, clientX: 500, clientY: 400,
        bubbles: true, cancelable: true }));
    close(controls.object.zoom, limit, 1e-9, 'wheel stops at the manual limit');
    zoomBeforeGesture();
    pointer('pointerdown', 450, 400, 1, 'touch');
    pointer('pointerdown', 550, 400, 2, 'touch');
    pointer('pointermove', 700, 400, 2, 'touch');
    close(controls.object.zoom, limit, 1e-9, 'pinch stops at the manual limit');
    pointer('pointerup', 700, 400, 2, 'touch');
    pointer('pointerup', 450, 400, 1, 'touch');
});

test('the first wheel zoom-out from flight ratchets the ceiling down to the manual limit', async (t) => {
    const fixture = await sceneFixture(t);
    const { canvas, controls, flush, window } = fixture;
    const { airborne, limit } = enterFlight(fixture);
    const wheel = (deltaY: number) => canvas.dispatchEvent(new window.WheelEvent('wheel',
        { deltaY, clientX: 500, clientY: 400, bubbles: true, cancelable: true }));

    wheel(40);
    const first = controls.object.zoom;
    assert(first > limit && first < airborne, 'the first wheel step stays above the manual limit');
    flush(1);
    wheel(-40);
    assert.equal(controls.object.zoom, first, 'reversing the wheel cannot reuse the previous ceiling');

    for (let i = 0; i < 20 && controls.object.zoom >= limit; i++) {
        const before = controls.object.zoom;
        wheel(40);
        assert(controls.object.zoom < before);
    }
    assert(controls.object.zoom < limit);
    assert.equal(controls.maxZoom, limit);
    wheel(-300);
    close(controls.object.zoom, limit, 1e-9, 'wheel zoom-in stops at the manual limit again');
});

test('a clamped wheel zoom-in leaves follow active through the end of flight', async (t) => {
    for (const centered of [false, true]) {
        await t.test(centered ? 'centered flight times out while stationary' : 'uncentered follow handles landing', async (t) => {
            t.mock.timers.enable({ apis: ['setTimeout'] });
            const fixture = await sceneFixture(t);
            const { scene, canvas, controls, flush, packet, renderedCamera, window } = fixture;
            const { airborne, limit } = enterFlight(fixture, centered);
            const detach = t.mock.fn();
            scene.onTrackerDetach(detach);
            canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -40, clientX: 500, clientY: 400,
                bubbles: true, cancelable: true }));
            assert.equal(controls.object.zoom, airborne);
            t.mock.timers.tick(120);
            if (centered) {
                // Advance beyond the flight timeout without moving or delivering another packet.
                scene.invalidate();
                flush(1, undefined, 1000);
            } else {
                packet(-100);
                flush(25);
                packet(-100);
            }
            flush(600);
            assert.equal(detach.mock.callCount(), 0);
            assert.equal(scene.isGestureHeld, false);
            close(renderedCamera().zoom, limit, 0.0001, 'grounded zoom');
            assert.equal(controls.maxZoom, limit, 'the effective ceiling returns to the manual ceiling');
            t.diagnostic(`zoom ${airborne.toFixed(6)} → ${renderedCamera().zoom.toFixed(6)}, ceiling ${controls.maxZoom}`);
        });
    }
});

test('a two-finger gesture takes ownership only when it can zoom or pan', async (t) => {
    for (const { name, pan, x, y, detaches } of [
        { name: 'clamped spread increase', pan: false, x: 570, y: 400, detaches: false },
        { name: 'unchanged spread', pan: false, x: 450, y: 500, detaches: false },
        { name: 'spread decrease above the manual ceiling', pan: false, x: 530, y: 400, detaches: true },
        { name: 'pan with unchanged spread', pan: true, x: 450, y: 500, detaches: true },
    ]) {
        await t.test(name, async (t) => {
            const fixture = await sceneFixture(t);
            const { scene, controls, pointer } = fixture;
            const { airborne } = enterFlight(fixture, false);
            const detach = t.mock.fn();
            scene.onTrackerDetach(detach);
            controls.enablePan = pan;
            pointer('pointerdown', 450, 400, 1, 'touch');
            pointer('pointerdown', 550, 400, 2, 'touch');
            pointer('pointermove', x, y, 2, 'touch');
            assert.equal(detach.mock.callCount(), Number(detaches));
            if (x === 530) assert(controls.object.zoom < airborne);
            else assert.equal(controls.object.zoom, airborne);
            pointer('pointerup', x, y, 2, 'touch');
            pointer('pointerup', 450, 400, 1, 'touch');
        });
    }
});

test('lifting a third finger leaves the idle pinch and airborne follow untouched', async (t) => {
    const fixture = await sceneFixture(t);
    const { scene, controls, flush, packet, pointer, renderedCamera } = fixture;
    const { airborne } = enterFlight(fixture, false);
    const target = controls.target.clone();
    const detach = t.mock.fn();
    scene.onTrackerDetach(detach);

    pointer('pointerdown', 450, 400, 1, 'touch');
    pointer('pointerdown', 550, 400, 2, 'touch');
    pointer('pointerdown', 500, 450, 3, 'touch');
    pointer('pointerup', 500, 450, 3, 'touch');
    pointer('pointermove', 530, 400, 2, 'touch');
    assert.equal(controls.object.zoom, airborne);
    assert(controls.target.equals(target));
    assert.equal(detach.mock.callCount(), 0);
    pointer('pointerup', 530, 400, 2, 'touch');
    pointer('pointerup', 450, 400, 1, 'touch');

    packet(-100);
    flush(25);
    packet(-100);
    flush(600);
    close(renderedCamera().zoom, 33.91875, 0.0001, 'landing restores grounded zoom');
    assert.equal(detach.mock.callCount(), 0);
});

test('a five-pixel move applies pinch zoom immediately and preserves single-finger click slop', async (t) => {
    const { scene, controls, flush, pointer } = await sceneFixture(t);
    scene.zoom.setZoom(1);
    flush(120);
    const camera = controls.object;
    const zoom = camera.zoom;
    const target = controls.target.clone();
    const rotation = camera.quaternion.clone();

    pointer('pointerdown', 475, 400, 1, 'touch');
    pointer('pointermove', 480, 400, 1, 'touch');
    pointer('pointerup', 480, 400, 1, 'touch');
    assert.equal(camera.zoom, zoom);
    assert(controls.target.equals(target) && camera.quaternion.equals(rotation));

    pointer('pointerdown', 475, 400, 1, 'touch');
    pointer('pointerdown', 525, 400, 2, 'touch');
    pointer('pointermove', 530, 400, 2, 'touch');
    const first = camera.zoom;
    close(first, zoom * 55 / 50, 1e-9, 'first five pixels enlarge the spread from 50 to 55');
    pointer('pointermove', 532, 400, 2, 'touch');
    close(camera.zoom, first * 57 / 55, 1e-9, 'next two pixels enlarge the spread from 55 to 57');
    pointer('pointerup', 532, 400, 2, 'touch');
    pointer('pointerup', 475, 400, 1, 'touch');
});

test('pinch input starts continuously from the airborne zoom', async (t) => {
    for (const input of [
        { name: 'zoom out', x: 530, y: 400 },
        { name: 'zoom in', x: 570, y: 400 },
        { name: 'unchanged spread', x: 450, y: 500 },
    ]) {
        await t.test(input.name, async (t) => {
            const fixture = await sceneFixture(t);
            const { controls, flush, pointer } = fixture;
            const { airborne, limit } = enterFlight(fixture);
            pointer('pointerdown', 450, 400, 1, 'touch');
            pointer('pointerdown', 550, 400, 2, 'touch');
            assert.equal(controls.object.zoom, airborne, 'starting a pinch keeps the airborne pose');
            pointer('pointermove', input.x, input.y, 2, 'touch');
            const first = controls.object.zoom;
            assert(first > limit && first <= airborne, 'the first pinch stays within the available headroom');
            if (input.name === 'zoom out') {
                assert(first < airborne);
                pointer('pointermove', 550, 400, 2, 'touch');
                assert.equal(controls.object.zoom, first, 'reversing the pinch cannot reuse the previous ceiling');
            } else {
                assert.equal(first, airborne);
            }
            flush(1);
            assert.equal(controls.object.zoom, first);
            pointer('pointerup', input.x, input.y, 2, 'touch');
            pointer('pointerup', 450, 400, 1, 'touch');
        });
    }
});

test('only the completed floor selection is remembered after leaving centered follow', async (t) => {
    const { scene, controls, pointer, flush, packet, reset } = await sceneFixture(t, stackedRegion);
    const changes = t.mock.fn();
    scene.onViewChange(changes);
    scene.setTrackerView({ follow: false, centerOnPosition: true, returnId: 0 });
    flush(120);
    const original = scene.snapshotRememberedView();
    packet(0);
    reset(1, true);
    flush(360);
    const pan = { button: 2 };
    pointer('pointerdown', 400, 400, 1, 'mouse', pan);
    pointer('pointermove', 470, 430, 1, 'mouse', pan);
    pointer('pointerup', 470, 430, 1, 'mouse', pan);
    flush(120);
    const temporary = scene.snapshotView()!.view;
    assert.notDeepEqual(temporary, original?.view);
    assert.deepEqual(scene.snapshotRememberedView(), original);

    // LayersCanvas focuses the floor before it applies the detached tracker view.
    scene.focus(1);
    scene.setTrackerView({ follow: false, centerOnPosition: true, returnId: 1 });
    assert.deepEqual(scene.snapshotRememberedView(), original);
    // Render almost at the end of the 440 ms motion so the final step is subpixel.
    flush(1, undefined, 439.99);
    assert.deepEqual(scene.snapshotRememberedView(), original);
    changes.mock.resetCalls();
    const controlChanges = t.mock.fn();
    controls.addEventListener('change', controlChanges);
    flush(1);
    const focused = scene.snapshotRememberedView();
    assert.equal(focused?.view.floor, 1);
    assert.equal(focused.view.overview, undefined, 'the captured tracker overview is ineligible');
    assert.equal(controlChanges.mock.callCount(), 0, 'the final step is smaller than the controls change tolerance');
    assert.equal(changes.mock.callCount(), 1, 'completion notifies the canvas to save the eligible view');

    scene.focus(null);
    flush(120);
    const overview = scene.snapshotView()!.view;
    assert.equal(overview.floor, null);
    close(scene.world(overview.target).distanceTo(scene.world(temporary.target)), 0, 1e-8, 'temporary overview target');
    assert.deepEqual(scene.snapshotRememberedView(), focused);
});

test('movement waits for the pinned orbit tail and restores the settled tilt for plain and modified buttons', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { scene, controls, pointer, flush, packet, reset, renderedCamera, insets, canvas } = await sceneFixture(t, stackedRegion);
    const changes = t.mock.fn();
    const zooms = t.mock.fn();
    const zoomEnds = t.mock.fn();
    scene.onViewChange(changes);
    scene.zoom.on('zoom', zooms);
    scene.zoom.on('zoomend', zoomEnds);
    packet(0);
    reset(1, true);
    flush(360);
    t.mock.timers.tick(120);
    assert.equal(changes.mock.callCount(), 0);
    assert(zooms.mock.callCount() > 0);
    assert.equal(zoomEnds.mock.callCount(), 1);
    let position = 0;
    const x = 610, y = 410;
    const buttons = [{ button: 0 }, { button: 1, shiftKey: true }, { button: 2, ctrlKey: true }, { button: 2, metaKey: true }];
    for (const [i, init] of buttons.entries()) {
        scene.setTrackerView({ follow: true, centerOnPosition: true, returnId: i + 2, bindingKey: String(i) });
        packet(position);
        flush(360);
        const before = controls.getPolarAngle();
        const camera = controls.object;
        const pivot = pointOnFloor(camera, x, y, scene.world([0, 250, 0]).y);
        const initial = pivot.clone().project(camera);
        const changeCount = changes.mock.callCount();
        pointer('pointerdown', x, y, 1, 'mouse', init);
        pointer('pointermove', x + 25, y + 40, 1, 'mouse', init);
        assert(changes.mock.callCount() > changeCount);
        assert(pivot.clone().project(camera).distanceTo(initial) < 1e-4, 'modified orbit pins its press point');
        packet(position += 10);
        pointer('pointerup', x + 25, y + 40, 1, 'mouse', init);
        const released = controls.getPolarAngle();
        flush(10, () => assert(pivot.clone().project(renderedCamera()).distanceTo(initial) < 1e-4));
        assert(released - controls.getPolarAngle() > 0.1, 'queued movement allows the damping tail to continue');
        flush(360);
        close(controls.getPolarAngle(), before - Math.PI * 2 * 40 / canvas.clientHeight, 1e-4, 'settled manual angle after return');
        const player = scene.world([position, 0, 0]).project(renderedCamera());
        close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'camera recenters after the damping tail');
    }
    const manualChanges = changes.mock.callCount();
    packet(position + 10);
    flush(360);
    assert.equal(changes.mock.callCount(), manualChanges, 'tracking writes leave viewchange listeners quiet');
});

test('reduced-motion orbit recenters on the first frame after release', async (t) => {
    const { scene, controls, pointer, flush, packet, reset, renderedCamera, insets, canvas } =
        await sceneFixture(t, stackedRegion, true);
    packet(0);
    reset(1, true);
    flush(120);
    pointer('pointerdown', 540, 400);
    pointer('pointermove', 550, 435);
    const polar = controls.getPolarAngle();
    packet(10);
    pointer('pointerup', 550, 435);
    flush(1);
    close(controls.getPolarAngle(), polar, 1e-4, 'manual tilt');
    const player = scene.world([10, 0, 0]).project(renderedCamera());
    close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'immediate recenter');
});

test('a new drag takes over the damping tail while keeping the pending movement return', async (t) => {
    const { scene, controls, pointer, flush, packet, reset, renderedCamera, insets, canvas } = await sceneFixture(t, stackedRegion);
    const changes = t.mock.fn();
    scene.onViewChange(changes);
    packet(0);
    reset(1, true);
    flush(360);
    pointer('pointerdown', 540, 400);
    pointer('pointermove', 560, 435);
    packet(10);
    pointer('pointerup', 560, 435);
    const azimuth = controls.getAzimuthalAngle(), polar = controls.getPolarAngle();
    const eye = controls.object.position.clone(), target = controls.target.clone();
    const checkAngles = () => {
        close(controls.getAzimuthalAngle(), azimuth, 1e-8, 'pan keeps the visible azimuth');
        close(controls.getPolarAngle(), polar, 1e-8, 'pan keeps the visible polar angle');
    };

    const pan = { button: 2 };
    const beforePan = changes.mock.callCount();
    pointer('pointerdown', 520, 410, 1, 'mouse', pan);
    assert.equal(changes.mock.callCount(), beforePan, 'handing off the orbit emits no view change');
    assert(controls.object.position.equals(eye) && controls.target.equals(target), 'the camera stays at the visible pose');
    pointer('pointermove', 590, 445, 1, 'mouse', pan);
    checkAngles();
    pointer('pointermove', 600, 450, 1, 'mouse', pan);
    checkAngles();
    assert(controls.target.distanceTo(target) > 1, 'the new pan translates the target');
    flush(1, checkAngles);
    assert(scene.isGestureHeld);
    const free = scene.world([10, 0, 0]).project(renderedCamera());
    assert(Math.abs(free.x * canvas.clientWidth / 2 - insets.left / 2) > 10);
    pointer('pointerup', 600, 450, 1, 'mouse', pan);
    flush(360);
    checkAngles();
    const player = scene.world([10, 0, 0]).project(renderedCamera());
    close(player.x * canvas.clientWidth / 2, insets.left / 2, 0.25, 'queued movement recenters after the new drag');
});

test('one-finger orbit after a pinch pins the remaining finger at its latest position', async (t) => {
    const { scene, controls, pointer, flush } = await sceneFixture(t, stackedRegion);
    const camera = controls.object;
    pointer('pointerdown', 500, 410, 1, 'touch');
    pointer('pointerdown', 650, 410, 2, 'touch');
    pointer('pointermove', 560, 350, 1, 'touch');
    pointer('pointermove', 740, 350, 2, 'touch');
    pointer('pointerup', 740, 350, 2, 'touch');
    flush(120);
    const pivot = pointOnFloor(camera, 560, 350, scene.world([0, 250, 0]).y);
    const initial = pivot.clone().project(camera);
    const polar = controls.getPolarAngle();
    pointer('pointermove', 565, 350, 1, 'touch');
    assert.equal(controls.getPolarAngle(), polar, 'slop starts at the post-pinch position');
    pointer('pointermove', 595, 385, 1, 'touch');
    pointer('pointerup', 595, 385, 1, 'touch');
    flush(120);
    assert(Math.abs(controls.getPolarAngle() - polar) > 0.1);
    assert(pivot.clone().project(camera).distanceTo(initial) < 1e-4);
});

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
        const azimuth = controls.getAzimuthalAngle(), polar = controls.getPolarAngle(), target = controls.target.clone();
        pointer('pointerdown', 480, 430, 1, 'mouse', init);
        flush(1);
        close(project().distanceTo(before), 0, 1e-8, 'pan start stops the previous orbit at the visible pose');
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
    close(projectWheel().distanceTo(beforeWheel), 0, 1e-4, 'a wheel ignored during drag leaves the orbit pinned');
    release();
    const azimuth = controls.getAzimuthalAngle(), polar = controls.getPolarAngle();
    wheel();
    assert(camera.zoom > zoom, 'wheel zoom remains enabled');
    flush(120);
    close(controls.getAzimuthalAngle(), azimuth, 1e-8, 'wheel does not inherit orbit azimuth');
    close(controls.getPolarAngle(), polar, 1e-8, 'wheel does not inherit orbit tilt');

    const projectTouch = beginOrbit('touch');
    const beforePinch = projectTouch();
    pointer('pointerdown', 470, 380, 2, 'touch');
    flush(1);
    close(projectTouch().distanceTo(beforePinch), 0, 1e-8, 'second finger stops the orbit before any pinch movement');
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

test('successive high support catches gliding while reduced motion keeps normal framing', () => {
    for (const reducedMotion of [false, true]) {
        const run = replay(60, { reducedMotion });
        run.packet([0, 3, 0]);
        run.support(0.2);
        run.advance(4);
        run.packet([1, 3, 0]);
        run.support(3);
        run.advance(1);
        close(run.angles().elevation, 30, 0.01, 'one high clearance without vertical dynamics is insufficient');
        run.packet([2, 3, 0]);
        run.support(3);
        run.advance(4);
        close(run.angles().elevation, reducedMotion ? 30 : 74, 0.001, 'two high clearances with prior nearby support');
        close(run.pose.zoom, trackerZoom(frame) * (reducedMotion ? 1 : 1.30), 0.0001, 'reduced-motion zoom');
        run.advance(8);
        close(run.angles().elevation, 30, 0.01, 'a telemetry gap clears stale flight framing');
        close(run.pose.zoom, trackerZoom(frame), 0.0001, 'a telemetry gap restores baseline zoom');
    }
});

test('Region reveal keeps the incoming camera and eases details and late landmarks independently', async (t) => {
    const group = new Three.Group();
    const region: Region = { ...sceneRegion, landmark: { binary: 'fixture.bin', positions: 0, indices: 0 } };
    const { scene, flush, landmarkFade, facilityFade } = await sceneFixture(t, region, false, group);
    const view = { eye: [40, 80, -90], target: [5, 0, 0], height: 140 } satisfies
        import('../../../src/store/viewState').LayerCamera;
    scene.open(undefined, view, { reveal: true });
    const camera = scene.snapshotLiveCamera();
    camera.eye.forEach((coordinate, i) => close(coordinate, view.eye[i], 1e-8, 'incoming eye'));
    assert.deepEqual(camera.target, view.target);
    close(camera.height, view.height, 1e-8, 'incoming height');
    assert.deepEqual(facilityFade.mock.calls.at(-1)?.arguments, [0, new Map()]);
    flush(1, undefined, 100);
    assert.deepEqual(facilityFade.mock.calls.at(-1)?.arguments, [.5, new Map()]);
    scene.showLandmarks(true);
    await Promise.resolve();
    assert.deepEqual(landmarkFade.mock.calls.at(-1)?.arguments, [0]);
    flush(1, undefined, 110);
    assert.deepEqual(facilityFade.mock.calls.at(-1)?.arguments, [1, new Map([['wheel', 1], ['landmark', .5]])]);
    assert.deepEqual(landmarkFade.mock.calls.at(-1)?.arguments, [.5]);
    flush(1, undefined, 110);
    assert.deepEqual(landmarkFade.mock.calls.at(-1)?.arguments, [1]);
});
