import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Anchor, Connection, Mechanism, Region } from '../src/model/region.ts';
import * as regionModule from '../src/model/region.ts';
import * as elevation from '../src/model/elevation.ts';
import * as canvasMarkerMotion from '../../../src/services/map/core/canvas/canvasMarkerMotion.ts';
import { legendLabels } from '../src/components/legend/legendLabels.ts';
import { worldLabels } from '../src/components/worldCanvas/worldLabels.ts';
import { importModule, setGlobal } from './importModule.ts';

const batch = (id: number, ...heights: number[]): Region['batches'][number] =>
    ({ id, positions: Float32Array.from(heights.flatMap((y, i) => [i, y, 0])), indices: new Uint16Array() });
const region: Region = {
    version: 2, subregion: 'WL_11', regionKey: 'Wuling', level: 'fixture', scene: 'fixture', binary: 'fixture.bin',
    elevation: [0, 200],
    batches: [batch(0, 0, 10, 40, 80, 120, 180, 200), batch(21, 19, 20, 21),
        batch(22, 80), batch(23, 20), batch(27, 70, 80, 90), batch(32, 50, 51)],
    floors: [
        { id: 21, number: -1, names: { 'en-US': 'Undercroft' } },
        { id: 22, number: -1, names: { 'en-US': 'Far Annex' } },
        { id: 23, number: 1, names: { 'en-US': 'Gallery' } },
        { id: 27, number: 2, names: { 'en-US': 'Lookout' } },
        { id: 32, number: 0, names: { 'en-US': 'Ground' } },
    ],
    points: {}, labels: [], portals: [], connections: [],
};

async function loadHelpers(t: TestContext) {
    return await importModule(t, new URL('../src/model/elevationCursor.ts', import.meta.url), {
        '@/store/layer': { getLayerByTier: (tier: number) => (tier < 0 ? 'B' : 'L') + Math.abs(tier) },
        '@/services/map/core/canvas/canvasMarkerMotion': canvasMarkerMotion,
    }) as typeof import('../src/model/elevationCursor.ts');
}

void test('groups distinct nonzero tiers by weighted batch median and clamps preset positions', async (t) => {
    const { computeElevationPresets } = await loadHelpers(t);
    assert.deepEqual(computeElevationPresets(region), [
        {
            tier: -1, label: 'B1', elevation: 20, position: 0.1, floorIds: [21, 22],
            names: [{ 'en-US': 'Undercroft' }, { 'en-US': 'Far Annex' }],
        },
        { tier: 1, label: 'L1', elevation: 20, position: 0.1, floorIds: [23], names: [{ 'en-US': 'Gallery' }] },
        { tier: 2, label: 'L2', elevation: 80, position: 0.4, floorIds: [27], names: [{ 'en-US': 'Lookout' }] },
    ]);
    assert.deepEqual(computeElevationPresets({ ...region, floors: [] }), []);
    const clamped = computeElevationPresets({ ...region, elevation: [23, 75] });
    assert.deepEqual(clamped.map(({ elevation, position }) => [elevation, position]), [[23, 0], [23, 0], [75, 1]]);
});

void test('adaptive bands select entire chunks by percentile overlap, keeping tall terrain separate', async (t) => {
    const { resolveElevationSlice } = await loadHelpers(t);
    for (const [span, halfBand] of [[40, 8], [100, 8], [140, 8.4], [270, 16.2], [310, 18.6], [2200, 30]]) {
        const result = resolveElevationSlice({ ...region, elevation: [0, span] }, span);
        assert(Math.abs(result.halfBand - halfBand) < 1e-9);
    }
    assert.deepEqual(resolveElevationSlice(region, 20), {
        elevation: 20, halfBand: 12, min: 8, max: 32, activeBatchIds: new Set([21, 23]), sliceBase: true,
    });
    const compact = { ...region, floors: [], batches: [batch(0, 15, 16, 18, 20, 25)] };
    assert.deepEqual(resolveElevationSlice(compact, -2), {
        elevation: 0, halfBand: 12, min: -12, max: 12, activeBatchIds: new Set(), sliceBase: false,
    });
    assert.deepEqual(resolveElevationSlice(compact, 26).activeBatchIds, new Set([0]));
    // Outdoor 100 m terrain (like VL_1) still slices continuously even when p90 - p10 sits under 40 m.
    const outdoor = { ...region, elevation: [70, 170] as [number, number], batches: [batch(0, 66, 91, 107, 127, 165)] };
    assert.deepEqual(resolveElevationSlice(outdoor, 131), {
        elevation: 131, halfBand: 8, min: 123, max: 139, activeBatchIds: new Set(), sliceBase: true,
    });
    // The upper end of batch 27 overlaps while its median is outside; the outlier on batch 33 is ignored.
    const withOutlier = { ...region, batches: [...region.batches, batch(33, ...Array<number>(20).fill(0), 90), batch(34)] };
    assert.deepEqual(resolveElevationSlice(withOutlier, 97).activeBatchIds, new Set([27]));
    assert.deepEqual(resolveElevationSlice({ ...region, batches: [] }, 100).activeBatchIds, new Set());
});

test('slices the tower base even when its outlying deck falls outside the central percentiles', async (t) => {
    const { resolveElevationSlice, computeElevationPresets } = await loadHelpers(t);
    const tower: Region = { ...region, level: 'indie_dg007', elevation: [0, 2200],
        floors: [{ id: 23, number: 1, names: {} }, { id: 27, number: 4, names: {} }],
        batches: [batch(0, 152.456, ...Array.from({ length: 20 }, (_, i) => 246 + 1.8 * i), 2200.216),
            batch(23, -1, 0, 1), batch(27, 2177.656)] };
    for (const y of [152, 270, 1000, 2200]) {
        const slice = resolveElevationSlice(tower, y);
        assert.equal(slice.sliceBase, true);
        assert.deepEqual([slice.elevation, slice.min, slice.max], [y, y - 30, y + 30]);
    }
    assert.equal(resolveElevationSlice({ ...tower, level: 'map02_lv004' }, 270).sliceBase, false);
    assert.deepEqual(computeElevationPresets(tower).map(({ elevation }) => elevation), [0, Math.fround(2177.656)]);
});

void test('matches authored floor membership, outdoor anchor height, paths and launcher arcs', async (t) => {
    const { resolveElevationSlice, elevationMatchesAnchor, elevationMatchesConnection, elevationMatchesMechanism } =
        await loadHelpers(t);
    const slice = resolveElevationSlice(region, 20);
    const anchor = (floor: number, y: number): Anchor => ({ floor, position: [0, y, 0] });
    assert.equal(elevationMatchesAnchor(anchor(21, 90), slice), true);
    assert.equal(elevationMatchesAnchor(anchor(22, 20), slice), false);
    assert.equal(elevationMatchesAnchor(anchor(0, 8), slice), true);
    assert.equal(elevationMatchesAnchor(anchor(0, 32), slice), true);
    assert.equal(elevationMatchesAnchor(anchor(0, 7.99), slice), false);

    const bridge: Connection = { id: 'b', kind: 'bridge', floors: [0], positions: [[0, 0, 0], [1, 40, 1]] };
    assert.equal(elevationMatchesConnection(bridge, slice), true);
    assert.equal(elevationMatchesConnection({ ...bridge, positions: [[0, 33, 0]] }, slice), false);
    assert.equal(elevationMatchesConnection({ ...bridge, floors: [21], positions: [[0, 90, 0]] }, slice), true);
    assert.equal(elevationMatchesConnection({ ...bridge, positions: [] }, slice), false);
    assert.equal(elevationMatchesConnection({
        ...bridge, kind: 'launch', positions: [[0, 0, 0], [1, 0, 1]], apex: 20,
    }, slice), true);
    assert.equal(elevationMatchesConnection({
        ...bridge, kind: 'jumpMachine', positions: [[0, 7, 0], [1, 7, 1]],
    }, slice), true);

    const rock: Mechanism = {
        id: 'r', kind: 'rock', path: bridge.positions, floors: [0], rate: 1, mode: 'loop', vertices: [], indices: [],
    };
    assert.equal(elevationMatchesMechanism(rock, slice), true);
    assert.equal(elevationMatchesMechanism({ ...rock, path: [[0, 7, 0]] }, slice), false);
    assert.equal(elevationMatchesMechanism({ ...rock, path: [], floors: [21] }, slice), true);
    const wheel: Mechanism = {
        id: 'w', kind: 'wheel', floors: [0], center: [0, 38, 0], axis: [0, 0, 1], radius: 14, halfWidth: 1, period: 1, sign: 1,
    };
    assert.equal(elevationMatchesMechanism(wheel, slice), true);
    assert.equal(elevationMatchesMechanism({ ...wheel, axis: [0, 1, 0] }, slice), false);
});

void test('marker height visibility fades smoothly with standard timing and snaps on reduced motion', async (t) => {
    const { resolveElevationSlice, markerMatchesHeight, syncMarkerVisibility, markerFadeDuration } = await loadHelpers(t);
    assert.equal(markerFadeDuration, 200);
    const slice = resolveElevationSlice(region, 20);
    const point = { id: 'p-floor', floor: 21, tier: -1, position: [0, 90, 0] as [number, number, number] };
    const offSlice = { id: 'p-outdoor', floor: 0, tier: 0, position: [0, 60, 0] as [number, number, number] };

    assert.equal(markerMatchesHeight(point, null, slice, 'p-floor'), true);
    assert.equal(markerMatchesHeight(offSlice, null, slice, 'p-outdoor'), false);
    assert.equal(markerMatchesHeight(point, 1, null, 'p-floor'), true);
    assert.equal(markerMatchesHeight(point, 1, null), false);
    assert.equal(markerMatchesHeight(point, null, null), true);

    const motion = new canvasMarkerMotion.Motion(0);
    syncMarkerVisibility(motion, true, 1000, false);
    assert.equal(motion.value(1000), 0);
    assert.equal(motion.active(1100), true);
    const mid = motion.value(1100);
    assert(mid > 0 && mid < 1);
    assert.equal(motion.value(1200), 1);
    assert.equal(motion.active(1200), false);

    // Reverse mid-fade cleanly without snapping back to 0 or 1.
    motion.jump(0);
    syncMarkerVisibility(motion, true, 2000, false);
    const beforeReverse = motion.value(2080);
    assert(beforeReverse > 0 && beforeReverse < 1);
    syncMarkerVisibility(motion, false, 2080, false);
    assert(Math.abs(motion.value(2080) - beforeReverse) < 1e-9);
    assert(motion.value(2180) < beforeReverse && motion.value(2180) > 0);
    assert.equal(motion.value(2280), 0);
    assert.equal(motion.active(2280), false);

    syncMarkerVisibility(motion, true, 3000, true);
    assert.equal(motion.value(3000), 1);
    assert.equal(motion.active(3000), false);
});

async function mountLegend(t: TestContext, data = region,
    facilityStyle: Partial<typeof import('../src/model/facilityStyle.ts').facilityStyle> = {}) {
    const { window } = new JSDOM('<div id="root"></div>');
    const fixture: { root?: ReturnType<typeof createRoot> } = {};
    t.after(() => { act(() => fixture.root?.unmount()); window.close(); });
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    const helpers = await loadHelpers(t);
    const segmentedControl = await importModule(t, new URL('../../../src/component/segmentedControl/SegmentedControl.tsx', import.meta.url), {
        './segmentedControl.module.scss': { default: {} },
    });
    const { LayerLegend } = await importModule(t, new URL('../src/components/legend/LayerLegend.tsx', import.meta.url), {
        '@/component/segmentedControl/SegmentedControl': segmentedControl,
        '@/locale': { useLocale: () => 'en-US', useTranslateGame: () => (key: string) => key },
        '@/locale/useFontRegion': { useFontRegion: () => undefined },
        '@/locale/RubyText': { RubyText: () => null },
        '@/lib/i18n/ruby.js': { rubyFontText: (value: string) => value },
        '../../model/region': regionModule, '../../model/world': { worldElevation: () => region.elevation }, '../../model/elevation': elevation,
        '../../model/elevationCursor': helpers, '../../model/facilityStyle': { facilityStyle }, './legendLabels': { legendLabels },
        '../worldCanvas/worldLabels': { worldLabels }, './layerLegend.module.scss': { default: {} },
    }) as typeof import('../src/components/legend/LayerLegend.tsx');
    const mounted = fixture.root = createRoot(window.document.getElementById('root')!);
    const changed = t.mock.fn<(value: number | null) => void>();
    const selected = t.mock.fn<(tier: number | null) => void>();
    const noop = () => {};
    function Fixture({ mode }: { mode: 'region' | 'mesh' | 'dial' }) {
        const [floor, setFloor] = useState<number | null>(null);
        const [value, setValue] = useState<number | null>(null);
        return createElement(LayerLegend, {
            region: data, floor, mode, compact: false, hidden: new Set(), playingMechanisms: false, showLandmarks: false,
            onPlayMechanisms: noop, onShowLandmarks: noop, onMode: noop, onToggleFacility: noop,
            overview: { busy: false, regions: [], normalized: false, onNormalize: noop },
            elevationCursor: {
                value,
                onChange(next) { changed(next); setFloor(null); setValue(next); },
                onSelectFloor(next) { selected(next); setValue(null); setFloor(next); },
            },
        });
    }
    const render = (mode: 'region' | 'mesh' | 'dial') => act(() => mounted.render(createElement(Fixture, { mode })));
    render('region');
    const doc = window.document;
    const track = doc.querySelector<HTMLElement>('[role=slider]')!;
    track.getBoundingClientRect = () => new (window.DOMRect as typeof DOMRect)(10, 0, 200, 14);
    const capture = t.mock.fn<(pointerId: number) => void>();
    track.parentElement!.setPointerCapture = capture;
    const free = () => doc.querySelector<HTMLButtonElement>('[data-elevation-cursor]');
    const pointer = (type: string, target: Element, x: number, y = 0) => act(() => {
        const event = new window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true });
        Object.assign(event, { pointerId: 4, pointerType: 'touch' });
        target.dispatchEvent(event);
    });
    const key = (key: string) => act(() => {
        track.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    return { changed, selected, render, doc, track, free, pointer, capture, key };
}

void test('legend uses CSS theme colors for rope and Lift platforms and inline colors for other facilities', async (t) => {
    const palette = { ropeColor: '#fffc51', ropeDayColor: '#3427bc', waterLiftColor: '#ffe524', waterLiftDayColor: '#bd1d20',
        liftColor: '#eaba28', jumpColor: '#775025' };
    const { facilityStyle } = await importModule(t, new URL('../src/model/facilityStyle.ts', import.meta.url), {
        '../styles/tokens.module.scss': { default: palette },
    }) as typeof import('../src/model/facilityStyle.ts');
    const kinds = ['rope', 'waterLift', 'lift', 'jumpMachine'] as const;
    const connections = kinds.map((kind): Connection => ({ id: kind, kind, floors: [0], positions: [[0, 0, 0], [1, 1, 0]] }));
    const { doc } = await mountLegend(t, { ...region, connections }, facilityStyle);
    for (const [kind, color] of [
        ['rope', ''], ['waterLift', ''], ['lift', palette.liftColor], ['jumpMachine', palette.jumpColor],
    ] as const) {
        const item = doc.querySelector<HTMLElement>(`li[data-kind="${kind}"]`);
        assert(item, kind);
        assert.equal(item.style.getPropertyValue('--facility-color'), color, kind);
        assert.equal(item.querySelector('i')?.dataset.shape, facilityStyle[kind].shape, kind);
    }
});

void test('distinct overlapping presets remain independently clickable and the active preset toggles off', async (t) => {
    const { selected, doc } = await mountLegend(t);
    const basement = doc.querySelector<HTMLButtonElement>('[title^="B1"]')!;
    const first = doc.querySelector<HTMLButtonElement>('[title^="L1"]')!;
    const second = doc.querySelector<HTMLButtonElement>('[title^="L2"]')!;
    assert.equal(basement.title, 'B1 · Undercroft / Far Annex');
    assert.equal(basement.textContent, '');
    assert.equal(basement.querySelector('span'), null);
    assert.ok(basement.querySelector('polygon'));
    assert.notEqual(basement.style.left, first.style.left);
    assert.ok(Number(basement.style.zIndex) < Number(first.style.zIndex));
    assert.ok(Number(first.style.zIndex) < Number(second.style.zIndex));
    act(() => basement.click());
    assert.equal(basement.getAttribute('aria-pressed'), 'true');
    act(() => basement.click());
    assert.equal(basement.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(selected.mock.calls.map(({ arguments: [tier] }) => tier), [-1, null]);
});

void test('track capture summons and moves the free cursor, drags scrub, and a click within five pixels dismisses', async (t) => {
    const { doc, track, free, pointer, capture, changed } = await mountLegend(t);
    const first = doc.querySelector<HTMLButtonElement>('[title^="L1"]')!;
    const second = doc.querySelector<HTMLButtonElement>('[title^="L2"]')!;
    pointer('pointerdown', track, 60.5);
    pointer('pointerup', track, 60.5);
    assert.equal(track.getAttribute('aria-valuenow'), '50.5');
    assert.equal(doc.querySelector('output')?.textContent, '51 m');
    assert.equal(free()?.textContent, '');
    assert.equal(free()?.querySelector('span'), null);
    assert.ok(free()?.querySelector('polygon'));
    assert.equal(free()?.querySelector('svg')?.getAttribute('viewBox'), '0 0 10 17');
    assert.equal(first.querySelector('svg')?.getAttribute('viewBox'), '0 0 10 15');
    assert.ok(Number(first.style.zIndex) < Number(free()!.style.zIndex));
    assert.ok(Number(free()!.style.zIndex) < Number(second.style.zIndex));
    pointer('pointerdown', track, 110);
    pointer('pointermove', track.parentElement!, 120);
    pointer('pointerup', track.parentElement!, 120);
    assert.equal(track.getAttribute('aria-valuenow'), '110');
    assert.ok(Number(free()!.style.zIndex) > Number(second.style.zIndex));

    pointer('pointerdown', free()!, 120);
    pointer('pointermove', track.parentElement!, 124);
    assert.equal(track.getAttribute('aria-valuenow'), '110');
    pointer('pointermove', track.parentElement!, 150);
    pointer('pointermove', track.parentElement!, 160);
    pointer('pointerup', track.parentElement!, 161);
    assert.equal(track.getAttribute('aria-valuenow'), '151');
    assert.ok(free());

    pointer('pointerdown', free()!, 161);
    pointer('pointerup', track.parentElement!, 164, 4);
    assert.equal(free(), null);
    assert.equal(doc.querySelector('output'), null);
    assert.deepEqual(changed.mock.calls.map(({ arguments: [value] }) => value),
        [50.5, 100, 110, 140, 150, 151, null]);
    assert.deepEqual(capture.mock.calls.map(({ arguments: [id] }) => id), [4, 4, 4, 4]);
});

void test('the elevation keyboard control scrubs and clears in region mode, and is absent in both overviews', async (t) => {
    const { doc, track, free, key, render } = await mountLegend(t);
    const basement = doc.querySelector<HTMLButtonElement>('[title^="B1"]')!;
    const second = doc.querySelector<HTMLButtonElement>('[title^="L2"]')!;
    key('End');
    assert.equal(track.getAttribute('aria-valuenow'), '200');
    assert.ok(Number(free()!.style.zIndex) > Number(second.style.zIndex));
    key('ArrowLeft');
    assert.equal(track.getAttribute('aria-valuenow'), '198');
    key('Home');
    assert.ok(Number(free()!.style.zIndex) < Number(basement.style.zIndex));
    key('ArrowRight');
    assert.equal(track.getAttribute('aria-valuenow'), '2');
    assert.ok(Number(free()!.style.zIndex) < Number(basement.style.zIndex));
    key('Escape');
    assert.equal(free(), null);
    key('Enter');
    assert.equal(track.getAttribute('aria-valuenow'), '100');
    for (const mode of ['mesh', 'dial'] as const) {
        render(mode);
        assert.equal(doc.querySelector('[role=slider]'), null);
        assert.equal(doc.querySelector('[title^="L1"]'), null);
        assert.equal(free(), null);
    }
});

void test('expanded control strip clamps edges, preserves click-to-glide on jitter, and scrubs only after the drag threshold', async (t) => {
    const { track, free, pointer } = await mountLegend(t);
    const control = track.parentElement!;

    // Clicking and dragging directly on the upper control lane (outside track and presets) works and clamps edges.
    pointer('pointerdown', control, 110);
    assert.equal(track.getAttribute('aria-valuenow'), '100');
    assert.equal(control.getAttribute('data-scrubbing'), null);
    pointer('pointermove', control, 113);
    assert.equal(control.getAttribute('data-scrubbing'), null);
    pointer('pointerup', control, 113);
    assert.equal(track.getAttribute('aria-valuenow'), '100');
    assert.equal(control.getAttribute('data-scrubbing'), null);

    pointer('pointerdown', control, 2);
    assert.equal(track.getAttribute('aria-valuenow'), '0');
    pointer('pointermove', control, 225);
    assert.equal(control.getAttribute('data-scrubbing'), 'true');
    assert.equal(track.getAttribute('aria-valuenow'), '200');
    pointer('pointerup', control, 225);
    assert.equal(control.getAttribute('data-scrubbing'), null);

    pointer('pointerdown', free()!, 210);
    assert.equal(control.getAttribute('data-scrubbing'), null);
    pointer('pointermove', control, 205);
    assert.equal(control.getAttribute('data-scrubbing'), null);
    assert.equal(track.getAttribute('aria-valuenow'), '200');
    pointer('pointermove', control, 160);
    assert.equal(control.getAttribute('data-scrubbing'), 'true');
    assert.equal(track.getAttribute('aria-valuenow'), '150');
    pointer('pointerup', control, 160);
    assert.equal(control.getAttribute('data-scrubbing'), null);

    pointer('pointerdown', free()!, 160);
    assert.equal(control.getAttribute('data-scrubbing'), null);
    pointer('pointerup', control, 161);
    assert.equal(control.getAttribute('data-scrubbing'), null);
    assert.equal(free(), null);
});
