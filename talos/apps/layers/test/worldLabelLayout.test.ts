import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutWorldLabels, pickWorldLabel } from '../src/components/worldCanvas/worldLabelLayout.ts';

const label = (subregion: string, x: number, priority: number) =>
    ({ subregion, x, y: 100, priority, opacity: 1, inDepthRange: true, visible: true });
const measured = { width: 60, height: 24 };

test('keeps a visible label through a small overlap and waits for clearance after occlusion', () => {
    const front = label('front', 130, 2);
    let occluded = false;
    const move = (x: number) => {
        const measurements = new Map([['front', measured], ['back', { ...measured, occluded }]]);
        const [, back] = layoutWorldLabels([front, label('back', x, 1)], measurements, 400, 200);
        assert.equal(back.onScreen, true);
        assert.equal(back.label.x, x);
        occluded = !back.fits;
        return back.fits;
    };

    assert.equal(move(188.5), true);
    assert.equal(move(187.5), false);
    assert.equal(move(188.5), false);
    assert.equal(move(195.5), false);
    assert.equal(move(196), true);
});

test('places higher priority on top and ignores fading labels in collision checks', () => {
    const labels = [label('back', 168, 1), label('side', 206, 1), label('hovered', 130, 100)];
    const measurements = new Map(labels.map(({ subregion }) => [subregion, measured]));
    const [hovered, back, side] = layoutWorldLabels(labels, measurements, 400, 200);

    assert.equal(hovered.label.subregion, 'hovered');
    assert.equal(hovered.fits, true);
    assert.equal(back.label.subregion, 'back');
    assert.equal(back.fits, false);
    assert.equal(side.label.subregion, 'side');
    assert.equal(side.fits, true);
    assert(hovered.zIndex > side.zIndex && side.zIndex > back.zIndex);
});

test('keeps clipped labels positioned and hard-hides unavailable projections', () => {
    const labels = [label('clipped', 25, 5), { ...label('margin', 165, 4), visible: false },
        label('offscreen', -35, 3), { ...label('behind', 160, 2), inDepthRange: false, visible: false },
        label('unmeasured', 210, 1)];
    const measurements = new Map(labels.map(({ subregion }) => [subregion,
        subregion === 'unmeasured' ? { ...measured, width: 0 } : measured]));
    const layout = layoutWorldLabels(labels, measurements, 400, 200);

    assert.deepEqual(layout.map(({ onScreen, fits }) => [onScreen, fits]),
        [[true, false], [true, false], [false, false], [false, false], [false, false]]);
});

test('picks the frontmost fitted label and ignores cropped or fading labels', () => {
    const labels = [label('back', 188.5, 3), label('front', 130, 4), label('fading', 175, 2),
        label('clipped', 32, 1), { ...label('hidden', 280, 1), visible: false }];
    const measurements = new Map(labels.map(({ subregion }) => [subregion, { ...measured, occluded: false }]));
    const placements = layoutWorldLabels(labels, measurements, 400, 200);

    assert.equal(pickWorldLabel(placements, 159, 100), 'front');
    assert.equal(pickWorldLabel(placements, 160, 100), 'back');
    assert.equal(pickWorldLabel(placements, 100, 88), 'front');
    assert.equal(pickWorldLabel(placements, 130, 112), undefined);
    for (const x of [32, 280, 350]) assert.equal(pickWorldLabel(placements, x, 100), undefined);
    // After the back label is clipped, the overlapping but still fading label cannot be picked.
    labels[0].visible = false;
    const clipped = layoutWorldLabels(labels, measurements, 400, 200);
    assert.equal(pickWorldLabel(clipped, 175, 100), undefined);
});
