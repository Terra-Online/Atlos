import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createThemeBlend } from '../src/scene/shared/themeBlend.ts';

const switchTo = (target: 'light' | 'dark', id: number, startedAt: number) =>
    ({ target, id, startedAt, startMix: target === 'dark' ? 0 : 1, durationMs: 200,
        reversingShorteningFactor: 1, easing: 'ease-in' });

test('paints the mounted endpoint and samples the shared timing through exact settlement', (t) => {
    const dispose = t.mock.fn();
    const timing = t.mock.fn((duration: number, _easing: string) => ({
        sample: (elapsed: number) => (elapsed / duration) ** 2, dispose,
    }));
    const blend = createThemeBlend(timing);
    assert.equal(blend.update(false, null, 50, false), 0);
    assert.equal(blend.animating, false);
    assert.equal(timing.mock.callCount(), 0);
    const night = switchTo('dark', 2, 50);
    assert.equal(blend.update(false, night, 49, false), 0);
    assert.equal(blend.animating, false);
    assert.equal(blend.update(true, night, 50, false), 0);
    assert.equal(blend.animating, true);
    assert.deepEqual(timing.mock.calls[0].arguments, [200, 'ease-in']);
    assert.equal(blend.update(true, night, 150, false), .25);
    assert.equal(blend.update(true, night, 250, false), 1);
    assert.equal(blend.animating, false);
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(blend.update(true, null, 500, false), 1);
    assert.equal(timing.mock.callCount(), 1);
});

test('uses the shared reversal mix and deadline when a parked scene resumes', () => {
    const blend = createThemeBlend();
    const parkedBeforeSwitch = createThemeBlend();
    const night = switchTo('dark', 1, 100);
    assert.equal(blend.update(true, night, 150, false), .25);
    const day = { ...switchTo('light', 2, 200), startMix: .5, durationMs: 100, reversingShorteningFactor: .5 };
    assert.equal(blend.update(false, day, 200, false), .5);
    for (const scene of [blend, parkedBeforeSwitch]) {
        assert.equal(scene.update(false, day, 250, false), .25);
        assert.equal(scene.animating, true);
        assert.ok(scene.update(false, day, 299, false) > 0);
        assert.equal(scene.update(false, day, 300, false), 0);
        assert.equal(scene.animating, false);
    }
});

test('settles immediately when motion is reduced and releases timing on disposal', (t) => {
    const dispose = t.mock.fn();
    const blend = createThemeBlend((duration) => ({ sample: (elapsed) => elapsed / duration, dispose }));
    const day = switchTo('light', 1, 0);
    assert.equal(blend.update(false, day, 50, false), .75);
    assert.equal(blend.update(false, day, 100, true), 0);
    assert.equal(blend.animating, false);
    assert.equal(blend.update(false, day, 150, false), 0);
    const night = switchTo('dark', 2, 200);
    assert.equal(blend.update(true, night, 250, false), .25);
    blend.dispose();
    assert.equal(blend.animating, false);
    assert.equal(dispose.mock.callCount(), 2);
});
