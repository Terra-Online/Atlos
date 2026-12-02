import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VisibilityFade } from '../src/scene/shared/visibilityFade.ts';

test('restores initial filters immediately and reverses an active fade from its displayed opacity', (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const fade = new VisibilityFade();
    fade.setHidden(new Set(['rope']), false);
    assert.equal(fade.opacity.get('rope'), 0);
    assert.equal(fade.animating, false);

    fade.setHidden(new Set(), false);
    now = 50;
    fade.update(now, false);
    assert.equal(fade.opacity.get('rope'), .5);
    fade.setHidden(new Set(['rope', 'lift']), false);
    fade.update(now, false);
    assert.equal(fade.opacity.get('rope'), .5);
    fade.update(now + 50, false);
    assert.equal(fade.opacity.get('rope'), .25);
    assert.equal(fade.opacity.get('lift'), .5);
    fade.update(now + 51, true);
    assert.equal(fade.opacity.get('rope'), 0);
    assert.equal(fade.opacity.get('lift'), 0);
    assert.equal(fade.animating, false);
});
