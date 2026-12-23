import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { bindNavigation } from '../src/dial/navigation.ts';

function setup(t: TestContext, reducedMotion = false, limit = (_: { center: { x: number; y: number } }) => {}) {
    const { window } = new JSDOM('<canvas></canvas><aside></aside>');
    const canvas = window.document.querySelector('canvas')!;
    const outside = window.document.querySelector('aside')!;
    const lifetime = new window.AbortController();
    window.matchMedia = () => ({ matches: reducedMotion }) as MediaQueryList;
    t.after(() => { lifetime.abort(); window.close(); });
    const captures = new Set<number>();
    Object.assign(canvas, {
        getBoundingClientRect: () => new window.DOMRect(0, 0, 800, 600),
        setPointerCapture: (id: number) => captures.add(id),
        hasPointerCapture: (id: number) => captures.has(id),
        releasePointerCapture: (id: number) => captures.delete(id),
    });
    const state = {
        center: { x: 0, y: 0 }, size: 300, minSize: 150, maxSize: 450,
        orbitPitch: 0, orbitYaw: 0, rotate: false, drag: false,
    };
    const controls = bindNavigation(canvas, state, {
        listen: (target: EventTarget, type: string, callback: EventListener, options?: AddEventListenerOptions) =>
            target.addEventListener(type, callback, { ...options, signal: lifetime.signal }),
        limit,
        requestRender: () => {},
        neutralizeParallax: () => {},
    });
    const dispatch = (type: string, fields: object, target: EventTarget = canvas) => {
        const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), fields);
        target.dispatchEvent(event);
        return event.defaultPrevented;
    };
    const pointer = (type: string, fields: object = {}, target?: EventTarget) =>
        dispatch('pointer' + type, { pointerType: 'mouse', pointerId: 1, button: 0, clientX: 400, clientY: 300, ...fields }, target);
    const wheel = (deltaY: number, clientX = 500, clientY = 240) =>
        dispatch('wheel', { deltaY, deltaMode: 0, clientX, clientY });
    const worldAt = (x: number, y: number) =>
        [state.center.x + (x - 400) * state.size / 300, state.center.y - (y - 300) * state.size / 300];
    return { state, controls, dispatch, pointer, wheel, worldAt, outside, window, captures, dispose: () => lifetime.abort() };
}

function near(actual: number[], expected: number[]) {
    assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < 1e-8),
        `expected ${JSON.stringify(actual)} to equal ${JSON.stringify(expected)}`);
}

test('wheel zoom uses the visible cursor anchor throughout damping and honors the pan limit', (t) => {
    const { controls, state, wheel, worldAt } = setup(t);
    const firstAnchor = worldAt(500, 240);
    assert.equal(wheel(-100), true);
    controls.update(1 / 60);
    assert.ok(state.size < 300);
    near(worldAt(500, 240), firstAnchor);

    const nextAnchor = worldAt(250, 420);
    const before = state.size;
    wheel(200, 250, 420);
    for (let i = 0; i < 60 && !controls.isSettled(); i++) {
        controls.update(1 / 60);
        near(worldAt(250, 420), nextAnchor);
    }
    assert.equal(controls.isSettled(), true);
    assert.ok(state.size > before);

    const limited = setup(t, false, ({ center }) => { center.x = Math.min(center.x, 5); });
    const anchor = limited.worldAt(500, 240);
    limited.wheel(-100);
    limited.controls.update(1 / 600);
    near(limited.worldAt(500, 240), anchor);
    limited.controls.update(1);
    assert.equal(limited.state.center.x, 5);
});

test('primary input rotates and middle, right and modified primary input pan', (t) => {
    for (const input of [{}, { button: 1 }, { shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { button: 2 }]) {
        const { state, controls, dispatch, pointer } = setup(t, true);
        const orbit = !Object.keys(input).length;
        const mouse = { button: input.button ?? 0 };
        assert.equal(dispatch('mousedown', mouse), mouse.button !== 0);
        assert.equal(dispatch('auxclick', mouse), mouse.button !== 0);
        assert.equal(pointer('down', input), true);
        assert.equal(controls.isSingleOrbit(1), orbit);
        pointer('move', { clientX: 440, clientY: 330 });
        pointer('up');
        controls.update(1 / 60);
        assert.equal(controls.isSettled(), true);
        near([state.orbitYaw, state.orbitPitch], orbit ? [14, 7.5] : [0, 0]);
        near([state.center.x, state.center.y], orbit ? [0, 0] : [-40, 30]);
    }
});

test('right-drag suppresses the context menu across canvas edges and cleans up the guard', async (t) => {
    const { state, dispatch, pointer, outside, window, captures, dispose } = setup(t, true);
    const right = { button: 2 };
    assert(dispatch('contextmenu', right));
    assert(!dispatch('contextmenu', right, outside));
    assert(pointer('down', right));
    assert(captures.has(1));
    assert(dispatch('contextmenu', right, outside), 'during a right-drag');
    pointer('up', right, outside);
    assert.equal(state.drag, false);
    assert(dispatch('contextmenu', right, window.document), 'after off-canvas release');
    assert(!dispatch('contextmenu', right, outside), 'the release menu consumes the guard');

    pointer('down', right);
    pointer('cancel', right);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert(!dispatch('contextmenu', right, outside), 'the guard expires if no menu follows cancellation');

    pointer('down', right);
    window.dispatchEvent(new window.Event('blur'));
    assert.equal(state.drag, false);
    assert(!captures.has(1));
    assert(dispatch('contextmenu', right, outside), 'immediately after blur');
    pointer('down', right);
    dispose();
    assert(!dispatch('contextmenu', right, outside));
    assert(!dispatch('contextmenu', right));
});

test('touch pinch keeps the old midpoint anchored at the new midpoint and returns to single-finger orbit', (t) => {
    const { state, controls, pointer, worldAt } = setup(t, true);
    const first = { pointerType: 'touch', pointerId: 1, clientX: 500, clientY: 240 };
    const second = { ...first, pointerId: 2, clientX: 600 };
    pointer('down', first);
    pointer('down', second);
    assert.equal(controls.isSingleOrbit(1), false);
    const anchor = worldAt(550, 240);
    pointer('move', { ...second, clientX: 650, clientY: 270 });
    controls.update(1 / 60);
    assert.ok(state.size < 300);
    near(worldAt(575, 255), anchor);
    pointer('cancel', second);
    pointer('move', { ...first, clientX: 495, clientY: 235 });
    controls.update(1 / 60);
    near([state.orbitYaw, state.orbitPitch], [-1.75, -1.25]);
});

test('damping makes equal progress over equal time and eventually stops updating', (t) => {
    const coarse = setup(t), fine = setup(t);
    for (const { pointer } of [coarse, fine]) {
        pointer('down');
        pointer('move', { clientX: 450, clientY: 350 });
        pointer('up');
    }
    for (let i = 0; i < 3; i++) coarse.controls.update(1 / 30);
    for (let i = 0; i < 12; i++) fine.controls.update(1 / 120);
    near([coarse.state.orbitYaw, coarse.state.orbitPitch], [fine.state.orbitYaw, fine.state.orbitPitch]);
    assert.ok(coarse.state.orbitYaw > 0 && coarse.state.orbitYaw < 17.5);
    for (let i = 0; i < 60 && !coarse.controls.isSettled(); i++) coarse.controls.update(1 / 60);
    assert.equal(coarse.controls.isSettled(), true);
    near([coarse.state.orbitYaw, coarse.state.orbitPitch], [17.5, 12.5]);
    assert.equal(coarse.controls.update(1 / 60), false);
});
