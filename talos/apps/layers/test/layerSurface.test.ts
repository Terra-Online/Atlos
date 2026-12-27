import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { importModule, setGlobal } from './importModule.ts';
import { indexedLayerDestination, connectionKinds, visibleConnections, type Destination, type Floor } from '../src/model/region.ts';
import { locatorMovement, requestLocatorReturnCurrent, useLocatorStore, type LocatorPosition } from '../../../src/store/locator.ts';
import type { LocatorTarget } from '../src/components/surface/locatorTarget';
import type { OverviewScene, WorldCanvas } from '../src/components/worldCanvas/WorldCanvas';
import type { MapScene } from '../src/scene/region/scene';
import type { LayerCamera, LayerSnapshot } from '../../../src/store/viewState';
import { legendLabels } from '../src/components/legend/legendLabels.ts';
import { worldLabels } from '../src/components/worldCanvas/worldLabels.ts';
import type { SharedPointTarget } from '../../../src/services/map/navigation';
import type { MapScope } from '../../../src/services/routing/mapView';
import { getEFTrackerBindingKey, LOCATOR_CONFIG_KEY, subscribeEFTrackerConf, type EFTrackerConf } from '../../../src/services/endfield/config.ts';
import type { Raster } from '../../../src/services/heatmap/client';
import { getHeatmapScene } from '../../../src/services/heatmap/scenes.ts';

async function mountSurface(t: TestContext, { position, saved, locatorSync = true, layerMode, scope, pointLevel,
    realInputs = false, coldManifest = false, memoryEnabled = true, heatmapRaster, cached = false }: {
    position?: LocatorPosition;
    saved?: LayerSnapshot;
    locatorSync?: boolean;
    layerMode?: 'mesh';
    scope?: MapScope;
    pointLevel?: string;
    realInputs?: boolean;
    coldManifest?: boolean;
    memoryEnabled?: boolean;
    heatmapRaster?: Raster;
    cached?: boolean;
} = {}) {
    const { window } = new JSDOM('<div id="root"></div>');
    const locator = useLocatorStore.getState();
    let root: ReturnType<typeof createRoot> | undefined;
    let legendRoot: ReturnType<typeof createRoot> | undefined;
    const legendHost = window.document.createElement('div');
    window.document.body.append(legendHost);
    t.after(async () => {
        await act(async () => { legendRoot?.unmount(); root?.unmount(); });
        useLocatorStore.setState(locator, true);
        window.close();
    });
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'CustomEvent', window.CustomEvent);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    let config: EFTrackerConf = { enabled: true, locatorSync, centerOnPosition: true, baseUrl: 'skport', roleId: 'fixture', serverId: 1 };
    const index = { VL_5: 'map01_lv005', WL_2: 'map02_lv002', WL_4: 'map02_lv004', WL_11: 'map02_lv011', WL_12: 'map02_lv012' };
    const loadRegionLandmark = t.mock.fn(async (_target: Destination, _signal: AbortSignal) => undefined);
    type LoadedRegion = Destination & { floors: Floor[]; points: Record<string, never> };
    const makeRegion = (target: Destination) =>
        ({ ...target, floors: [1, 2].map((id) => ({ id, number: id, names: {} })),
            points: target.level === pointLevel
                ? { [scope?.pointId ?? 'shared']: { floor: 1, position: [0, 0, 0] } } as LoadedRegion['points'] : {},
            connections: [], elevation: [0, 100], binary: target.level + '.bin', batches: [] });
    const loadRegion = t.mock.fn(async (target: Destination, _signal: AbortSignal): Promise<LoadedRegion> => makeRegion(target));
    const resolveLocatorTarget = t.mock.fn(async ({ levelId }: { levelId: string }): Promise<LocatorTarget> => {
        if (levelId.startsWith('base01')) return { kind: 'planar', scope: { regionKey: 'Dijiang', subregionKey: null } };
        if (levelId === 'indie_dg005') return {
            kind: 'layers', exact: true, destination: { regionKey: 'Wuling', subregion: 'WL_2', level: levelId },
        };
        const item = Object.entries(index).find(([, level]) => level === levelId);
        return item ? { kind: 'layers', exact: true, destination: { regionKey: 'Wuling', subregion: item[0], level: item[1] } }
            : { kind: 'unresolved' };
    });
    const sameDestination = (a?: Destination, b?: Destination) =>
        a && b && a.level === b.level && a.subregion === b.subregion && a.regionKey === b.regionKey;
    const snapshots = new Map(saved ? [[saved.level, saved]] : []);
    const saveLayerView = t.mock.fn((snapshot: LayerSnapshot) => {
        if (!memoryEnabled) return;
        snapshots.delete(snapshot.level);
        snapshots.set(snapshot.level, snapshot);
    });
    const getLayerView = t.mock.fn((subregion: string) => memoryEnabled
        ? [...snapshots.values()].reverse().find((snapshot) => snapshot.subregionKey === subregion) : undefined);
    const getLayerLevelView = t.mock.fn((level: string) => memoryEnabled ? snapshots.get(level) : undefined);
    const getRegionLayerView = (region: string) => memoryEnabled
        ? [...snapshots.values()].reverse().find((snapshot) => snapshot.regionKey === region) : undefined;
    const writeMapHistory = t.mock.fn<typeof import('../../../src/services/routing/mapView').writeMapHistory>();
    let manifestCached = !coldManifest;
    let finishManifest: (() => void) | undefined;
    const loadWorld = t.mock.fn((signal: AbortSignal) => new Promise((resolve) => {
        finishManifest = () => {
            if (!signal.aborted) manifestCached = true;
            resolve({});
        };
    }));
    const segmentedControl = realInputs ? await importModule(t,
        new URL('../../../src/component/segmentedControl/SegmentedControl.tsx', import.meta.url), {
            './segmentedControl.module.scss': { default: {} },
        }) : {};
    const legendModule = realInputs ? await importModule(t, new URL('../src/components/legend/LayerLegend.tsx', import.meta.url), {
        '@/component/segmentedControl/SegmentedControl': segmentedControl,
        '@/locale': { useLocale: () => 'en-US', useTranslateGame: () => (key: string) => key },
        '@/locale/useFontRegion': { useFontRegion: () => undefined },
        '@/locale/RubyText': { RubyText: ({ text }: { text: string }) => text },
        '@/lib/i18n/ruby.js': { rubyFontText: (text: string) => text },
        '@/store/uiPrefs': { useMobileDrawerSnapIndex: () => 0 },
        '../../model/region': { connectionKinds, localName: () => '', visibleConnections },
        '../../model/world': { worldElevation: () => [0, 100] },
        '../../model/elevation': { elevationGradient: () => '' },
        '../../model/elevationCursor': { computeElevationPresets: () => [],
            elevationMatchesConnection: () => true, elevationMatchesMechanism: () => true, resolveElevationSlice: () => null },
        '../../model/facilityStyle': { facilityStyle: {} },
        './legendLabels': { legendLabels },
        '../worldCanvas/worldLabels': { worldLabels },
        './layerLegend.module.scss': { default: {} },
    }) : { LayerLegend: () => null };
    let navigatePoint: (target: SharedPointTarget) => void;
    const navigateToPlanarPoint = t.mock.fn();
    const findLayerPointLevel = t.mock.fn<typeof import('../src/model/region').findLayerPointLevel>(async () => pointLevel);
    const LayerSurface: typeof import('../src/components/surface/LayerSurface') = await importModule(t,
        new URL('../src/components/surface/LayerSurface.tsx', import.meta.url), {
            '@/locale': { preloadMapFonts: async () => {} },
            '@/data/marker': { findMarkerById: async () => null,
                getLoadedSubregionMarkers: () => cached ? [{ id: 'cached' }] : [],
                loadSubregionMarkers: async () => pointLevel ? [{ id: scope?.pointId ?? 'shared' }] : [] },
            '@/services/map/navigation': { navigateToPlanarPoint,
                registerSurfacePointNavigation(handler: typeof navigatePoint) { navigatePoint = handler; return () => {}; } },
            '@/data/map': { REGION_DICT: { Valley_4: { subregions: ['VL_5'] }, Wuling: { subregions: ['WL_2', 'WL_4', 'WL_11', 'WL_12'] } } },
            '@/store/layer': { resolveLayerMode: () => 'region' },
            '@/store/region': { default: { setState() {} } },
            '@/store/marker': { useMarkerStore: { setState() {} } },
            '@/store/auth': { useAuthStore: Object.assign(() => 0, { getState: () => ({ sessionOwnerVersion: 0 }) }) },
            '@/store/uiPrefs': { useUiPrefsStore: { getState: () => ({ prefsViewStateEnabled: memoryEnabled }) } },
            '@/store/locator': { useLocatorStore, LOCATOR_RETURN_CURRENT_EVENT: 'locator:return-current' },
            '@/store/viewState': { default: { getState: () => ({
                getLayerView, getLayerLevelView, getRegionLayerView, getWorldView: () => undefined, saveLayerView,
            }) } },
            '@/services/endfield': { readEFTrackerConf: () => config, getEFTrackerBindingKey, subscribeEFTrackerConf },
            '@/services/heatmap/scenes': { getHeatmapScene },
            '@/services/routing/mapView': { hasLayerPreview: () => true, writeMapHistory },
            './locatorTarget': {
                resolveLocatorTarget, sameDestination, sharedOutdoorScene: (_map: string, level: string) => level === 'map02',
                resolveOutdoorLocatorTarget: (location: Pick<LocatorPosition, 'levelId' | 'subregionKey'>) =>
                    location.levelId === 'map02' && location.subregionKey === 'WL_12'
                        ? { kind: 'layers', exact: false, destination: { regionKey: 'Wuling', subregion: 'WL_12', level: index.WL_12 } }
                        : undefined,
                resolvePlanarLocatorTarget: () => undefined,
                confirmsOutdoorArrival: (prior: LocatorPosition | null, to: Destination, sequence: number) =>
                    prior?.levelId === 'map02' && prior.subregionKey === to.subregion && prior.sequence + 1 === sequence,
            },
            '../../model/region': {
                indexedLayerDestination, loadRegionLandmark, findLayerPointLevel,
                peekRegionIndex: () => cached ? index : undefined,
                peekRegion: (target: Destination) => cached && target.level === index.WL_11 ? makeRegion(target) : undefined,
                loadRegionIndex: async () => index,
                loadManifest: async (target: Destination) => ({ ...target, floors: [], connections: [], elevation: [0, 100] }),
                loadRegion,
            },
            '../regionCanvas/LayersCanvas': { LayersCanvas: (props: typeof canvas) => { canvas = props; return null; } },
            '../controls/MapControls': { MapControls: () => null },
            '../legend/LayerLegend': legendModule,
            '../../model/world': { getCachedWorldManifest: () => manifestCached ? {} : undefined, loadWorld },
            '../worldCanvas/WorldCanvas': { WorldCanvas: (props: typeof world) => {
                world = props;
                return realInputs ? createElement('canvas', { 'data-test-world': '', onPointerUp: () => props.onEnter('Wuling', 'WL_12') }) : null;
            } },
            './layerSurface.module.scss': { default: {} },
        });
    const surface = root = createRoot(window.document.getElementById('root')!);
    let canvas: Parameters<typeof import('../src/components/regionCanvas/LayersCanvas').LayersCanvas>[0];
    let world: Parameters<typeof WorldCanvas>[0];
    let chrome: typeof import('../src/components/surface/LayerSurface').LayerChrome | undefined;
    const legend = () => chrome!.legend as ReactElement<{
        onShowLandmarks(visible: boolean): void;
        onMode(mode: 'mesh' | 'dial' | 'region'): void;
        region: Destination;
    }>;
    const onSelectView = t.mock.fn();
    const onSyncRegionScope = t.mock.fn();
    let held = false;
    const listeners = new Set<() => void>();
    const scene = {
        level: 'map02_lv011',
        get isGestureHeld() { return held; },
        onGestureChange(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
        navigate: t.mock.fn<MapScene['navigate']>(async () => undefined),
        snapshotLiveCamera: t.mock.fn<() => LayerCamera>(() => ({ eye: [20, 20, 20], target: [0, 0, 0], height: 20 })),
        snapshotView: t.mock.fn<() => LayerSnapshot | undefined>(),
        snapshotRememberedView: t.mock.fn<() => LayerSnapshot | undefined>(),
        setHeatmap: t.mock.fn<MapScene['setHeatmap']>(),
        playMechanisms() {}, showLandmarks() {}, setHiddenFacilities() {},
    };
    const gesture = async (next: boolean) => {
        await act(async () => {
            if (next && !held) canvas.onSceneReady(scene as unknown as MapScene);
            held = next;
            listeners.forEach((listener) => listener());
        });
    };
    if (position) {
        locator.setViewMode('tracking');
        locator.setLastPosition(position);
    }
    await act(async () => surface.render(createElement(LayerSurface.default, {
        entryScope: scope ?? { regionKey: 'Wuling', subregionKey: 'WL_11', layerMode }, compact: false, onSelectView, onSyncRegionScope,
        heatmapRaster, onChromeChange(next) { chrome = next; },
    })));
    const physical = async (type: 'pointerdown' | 'pointerup' | 'pointercancel') => {
        const event = Object.assign(new window.Event(type, { bubbles: true }), { pointerId: 42 });
        await act(async () => {
            window.document.querySelector('#root > div')!.dispatchEvent(event);
        });
    };
    const renderModeControl = async () => {
        legendRoot ??= createRoot(legendHost);
        await act(() => legendRoot!.render(legend()));
        const control = legendHost.querySelector('[role=radiogroup]');
        assert(control);
        return control;
    };
    const clickMode = async (mode: 'region' | 'mesh' | 'dial') => {
        const control = await renderModeControl();
        const button = control.querySelector<HTMLInputElement>(`[data-world-mode=${mode}]`);
        assert(button);
        await act(async () => { button.click(); });
    };
    const pressArea = async () => {
        const canvas = window.document.querySelector('[data-test-world]')!;
        await act(async () => {
            canvas.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
            canvas.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }));
        });
    };
    return { clickMode, renderModeControl, pressArea, loadWorld, finishManifest: () => finishManifest?.(), loadRegionLandmark, loadRegion, resolveLocatorTarget, legend, chrome: () => chrome!, canvas: () => canvas,
        onSelectView, onSyncRegionScope, world: () => world, gesture, physical, scene, getLayerLevelView, saveLayerView,
        writeMapHistory, navigatePoint: (target: SharedPointTarget) => navigatePoint(target), navigateToPlanarPoint, findLayerPointLevel,
        updateBindingVersion: (bindingVersion: number) => {
            config = { ...config, bindingVersion };
            window.dispatchEvent(new window.StorageEvent('storage', { key: LOCATOR_CONFIG_KEY }));
        } };
}

test('a warm regional entry commits the exact cached destination and a cold switch still loads the new level', async (t) => {
    const { canvas, chrome, loadRegion, writeMapHistory } = await mountSurface(t, { cached: true });
    assert.equal(canvas().region?.level, 'map02_lv011');
    assert.equal(loadRegion.mock.callCount(), 0);
    assert.equal(writeMapHistory.mock.calls[0].arguments[1].subregionKey, 'WL_11');
    const controls = chrome().controls(false) as ReactElement<{ onSelectRegion(region: string, subregion: string): void }>;
    await act(async () => controls.props.onSelectRegion('Wuling', 'WL_12'));
    assert.equal(loadRegion.mock.callCount(), 1);
    assert.equal(canvas().region?.level, 'map02_lv012');
});

test('switching regions with landmarks hidden skips the destination prefetch', async (t) => {
    const { loadRegionLandmark, legend, chrome } = await mountSurface(t);
    const initial = loadRegionLandmark.mock.calls[0].arguments;
    assert.equal(initial[0].subregion, 'WL_11');
    assert.equal(initial[1].aborted, false);
    await act(async () => legend().props.onShowLandmarks(false));
    assert.equal(initial[1].aborted, true);

    const controls = chrome().controls(false) as ReactElement<{ onSelectRegion(region: string, subregion: string): void }>;
    await act(async () => controls.props.onSelectRegion('Wuling', 'WL_12'));
    assert.equal(legend().props.region.subregion, 'WL_12');
    assert.equal(loadRegionLandmark.mock.callCount(), 1);

    await act(async () => legend().props.onShowLandmarks(true));
    assert.equal(loadRegionLandmark.mock.callCount(), 2);
    assert.equal(loadRegionLandmark.mock.calls[1].arguments[0].subregion, 'WL_12');
});

test('publishes the active heatmap floor and clears the old raster when the floor changes', async (t) => {
    const base = getHeatmapScene('map02_lv011', 0)!;
    const heatmapRaster: Raster = { scene: base, bounds: [-1936, -1936, -1934, -1934],
        width: 1, height: 1, pixels: Uint8Array.of(255, 128, 32, 195) };
    const { canvas, chrome, scene } = await mountSurface(t, { heatmapRaster });
    assert.equal(chrome().heatmapScene, undefined);
    await act(() => canvas().onSceneReady(scene as unknown as MapScene));
    assert.equal(chrome().heatmapScene, base);
    assert.deepEqual(scene.setHeatmap.mock.calls.map((call) => call.arguments), [[heatmapRaster]]);

    await act(() => canvas().onFloor(1));
    assert.equal(chrome().heatmapScene?.id, 'map02_lv011.f1');
    assert.deepEqual(scene.setHeatmap.mock.calls.map((call) => call.arguments), [[heatmapRaster], [undefined]]);
});

test('an obsolete locator load cannot publish a region and a missing exact level has no default fallback', async (t) => {
    const { loadRegion, canvas } = await mountSurface(t);
    let complete: (region: Destination & { floors: []; points: Record<string, never> }) => void = () => {};
    loadRegion.mock.mockImplementationOnce((target, _signal) => new Promise((resolve) => {
        complete = resolve;
        assert.equal(target.level, 'map02_lv012');
    }));
    const locator = useLocatorStore.getState();
    const position = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv012', sequence: 1, receivedAtMs: 100,
    };
    await act(() => {
        locator.setViewMode('tracking');
        locator.setLastPosition(position);
    });
    const [requested, signal] = loadRegion.mock.calls[1].arguments;
    await act(() => locator.setLastPosition({ ...position, levelId: 'unknown', sequence: 2 }));
    assert.equal(signal.aborted, true);
    await act(() => complete({ ...requested, floors: [], points: {} }));
    assert.equal(canvas().region?.level, 'map02_lv011');

    loadRegion.mock.mockImplementationOnce(async () => {
        throw new Error('Layer map data returned HTTP 404 · indie_dg005.json');
    });
    await act(() => locator.setLastPosition({ ...position, levelId: 'indie_dg005', sequence: 3 }));
    assert.match(canvas().error ?? '', /HTTP 404/);
    assert.deepEqual(loadRegion.mock.calls.map(({ arguments: [target] }) => target.level),
        ['map02_lv011', 'map02_lv012', 'indie_dg005']);
});

test('locator returns from overview, loads each exact target once, and hands a planar return off once', async (t) => {
    const { loadRegion, resolveLocatorTarget, legend, chrome, canvas, onSelectView } = await mountSurface(t);
    const position: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv011', sequence: 1, receivedAtMs: 100,
    };
    const locator = useLocatorStore.getState();
    await act(async () => {
        locator.setViewMode('tracking');
        locator.setLastPosition(position);
    });
    assert.equal(canvas().trackerSample?.sequence, 1);
    await act(async () => legend().props.onMode('dial'));
    assert.equal(useLocatorStore.getState().viewMode, 'detached');
    assert.equal(chrome().overview, true);
    await act(async () => requestLocatorReturnCurrent());
    assert.equal(chrome().overview, false);
    assert.equal(canvas().trackerView.returnId, 1);
    assert.equal(loadRegion.mock.callCount(), 1);
    // LocatorButton sets tracking after synchronously dispatching the return event.
    const next = { ...position, levelId: 'map02_lv012', sequence: 2 };
    await act(async () => {
        locator.setViewMode('tracking');
        locator.setLastPosition(next);
    });
    assert.deepEqual(loadRegion.mock.calls.map(({ arguments: [target] }) => target.level), ['map02_lv011', 'map02_lv012']);
    assert.equal(canvas().trackerSample?.sequence, 2);
    assert.equal(canvas().trackerView.returnId, 0, 'automatic travel does not replay the completed return');
    const resolutions = resolveLocatorTarget.mock.callCount();
    await act(async () => locator.setLastPosition({ ...next, gameX: 42, sequence: 3 }));
    assert.equal(loadRegion.mock.callCount(), 2);
    assert.equal(resolveLocatorTarget.mock.callCount(), resolutions);
    assert.deepEqual(canvas().trackerSample?.position, [42, 2, 3]);
    assert.equal(canvas().floor, null);

    const planar = { ...next, mapId: 'base01', levelId: 'base01_lv001', sequence: 4 };
    await act(async () => locator.setLastPosition(planar));
    await act(async () => locator.setLastPosition({ ...planar, sequence: 5 }));
    const scope = { regionKey: 'Dijiang', subregionKey: null };
    assert.deepEqual(onSelectView.mock.calls.map(({ arguments: args }) => args), [['map', scope, true]]);
    assert.deepEqual(useLocatorStore.getState().pendingPlanarFocus, { ...scope, lat: planar.lat, lng: planar.lng });
});

test('the Dijiang locator reaches the bridge teleporter in deck coordinates', async (t) => {
    const { canvas, resolveLocatorTarget } = await mountSurface(t);
    const destination = { regionKey: 'Dijiang', subregion: 'DJ_1', level: 'base01_lv001' };
    resolveLocatorTarget.mock.mockImplementation(async () => ({ kind: 'layers', exact: true, destination }));

    const locator = useLocatorStore.getState();
    await act(() => {
        locator.setViewMode('tracking');
        locator.setLastPosition({
            lat: -528.2047, lng: 340.2204, gameX: -50, gameY: 2.41, gameZ: 0,
            mapId: 'base01', levelId: destination.level, sequence: 1, receivedAtMs: 100,
        });
    });

    const sample = canvas().trackerSample;
    assert(sample);
    assert.equal(sample.level, destination.level);
    const [x, y, z] = sample.position;
    // Point 9800000001 in the deck's point catalog.
    assert(Math.hypot(x, z + 50) < 0.001);
    assert.equal(y, 2.41);
});

test('a completed locator return leaves the restored overview camera and floor intact', async (t) => {
    const saved: LayerSnapshot = {
        regionKey: 'Wuling', subregionKey: 'WL_11', level: 'map02_lv011',
        view: { eye: [1, 3, 5], target: [1, 0, 0], height: 300, floor: 1 },
    };
    const { canvas, chrome, legend } = await mountSurface(t, { saved });
    const locator = useLocatorStore.getState();
    await act(() => {
        locator.setViewMode('detached');
        locator.setLastPosition({
            lat: -500, lng: 680, gameX: 30, gameY: 2, gameZ: 3,
            mapId: 'map02', levelId: saved.level, sequence: 1, receivedAtMs: 100,
        });
    });
    assert.equal(canvas().floor, 1);
    await act(() => requestLocatorReturnCurrent());
    assert.equal(canvas().trackerView.returnId, 1);
    assert.equal(canvas().trackerView.follow, false);
    assert.equal(canvas().floor, null);
    assert.equal(canvas().floorExplicit, false);

    await act(() => legend().props.onMode('dial'));
    await act(() => legend().props.onMode('region'));
    assert.equal(canvas().trackerView.returnId, 0);
    assert.equal(canvas().trackerSample?.sequence, 1);
    assert.deepEqual(canvas().remembered, saved.view);
    assert.equal(canvas().floor, 1);
    assert.equal(canvas().floorExplicit, true);

    await act(() => legend().props.onMode('dial'));
    assert.equal(chrome().overview, true);
    await act(() => requestLocatorReturnCurrent());
    assert.equal(chrome().overview, false);
    assert.equal(canvas().trackerView.returnId, 2);
    assert.equal(canvas().floor, null);
    assert.equal(canvas().floorExplicit, false);

    const controls = chrome().controls(false) as ReactElement<{ onFloor(floor: number | null): void }>;
    await act(() => controls.props.onFloor(2));
    assert.equal(canvas().trackerView.returnId, 0);
    assert.equal(canvas().floor, 2);
    assert.equal(canvas().floorExplicit, true);
});

for (const source of ['scene', 'store'] as const) {
    test(`overview round trip from centered follow restores the ${source} camera and floor`, async (t) => {
        const saved: LayerSnapshot = {
            regionKey: 'Wuling', subregionKey: 'WL_11', level: 'map02_lv011',
            view: { eye: [1, 3, 5], target: [1, 0, 0], height: 300, floor: 1 },
        };
        const position: LocatorPosition = {
            lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
            mapId: 'map02', levelId: saved.level, sequence: 1, receivedAtMs: 100,
        };
        const sceneSnapshot: LayerSnapshot = { ...saved, view: { ...saved.view, target: [10, 0, 0], floor: 2 } };
        const { canvas, chrome, legend, scene, getLayerLevelView } =
            await mountSurface(t, { saved, position: source === 'store' ? position : undefined });
        scene.snapshotRememberedView.mock.mockImplementation(() => source === 'scene' ? sceneSnapshot : undefined);
        await act(() => {
            canvas().onSceneReady(scene as unknown as MapScene);
            if (source === 'scene') {
                const locator = useLocatorStore.getState();
                locator.setViewMode('tracking');
                locator.setLastPosition(position);
            }
        });
        assert.equal(canvas().trackerView.follow, true);
        assert.equal(canvas().trackerView.centerOnPosition, true);
        assert.equal(canvas().floor, null);
        assert.equal(canvas().floorExplicit, false);
        getLayerLevelView.mock.resetCalls();

        await act(() => legend().props.onMode(source === 'scene' ? 'dial' : 'mesh'));
        assert.equal(chrome().overview, true);
        assert.equal(scene.snapshotRememberedView.mock.callCount(), 1);
        assert.equal(getLayerLevelView.mock.callCount(), 0);
        await act(() => {
            canvas().onSceneReady(undefined);
            legend().props.onMode('region');
        });

        const expected = source === 'scene' ? sceneSnapshot.view : saved.view;
        assert.equal(chrome().overview, false);
        assert.equal(canvas().trackerView.follow, false);
        assert.deepEqual(canvas().remembered, expected);
        assert.deepEqual(getLayerLevelView.mock.calls.map(({ arguments: args }) => args), [[saved.level]]);
        assert.equal(canvas().floor, expected.floor);
        assert.equal(canvas().floorExplicit, true);
    });
}

test('compatible target resolution keeps only the last verified cursor sample', async (t) => {
    const { canvas, resolveLocatorTarget } = await mountSurface(t);
    const tracker = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv011', sequence: 1, receivedAtMs: 100,
    };
    await act(() => {
        tracker.setViewMode('tracking');
        tracker.setLastPosition(packet);
    });
    let complete!: (target: LocatorTarget) => void;
    resolveLocatorTarget.mock.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await act(() => tracker.setLastPosition({ ...packet, gameX: 30, sequence: 2, subregionKey: 'WL_11' }));
    assert.deepEqual(canvas().trackerSample?.position, [1, 2, 3]);
    assert.equal(canvas().trackerSample?.sequence, 1);
    await act(() => complete({ kind: 'layers', exact: true,
        destination: { regionKey: 'Wuling', subregion: 'WL_11', level: packet.levelId } }));
    assert.deepEqual(canvas().trackerSample?.position, [30, 2, 3]);
    await act(() => tracker.setLastPosition(null));
    assert.equal(canvas().trackerSample, null);
});

test('accepts versioned locator samples and clears a prior version on a storage update', async (t) => {
    const { canvas, updateBindingVersion } = await mountSurface(t);
    const tracker = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv011', sequence: 1, receivedAtMs: 100,
    };
    await act(() => {
        updateBindingVersion(1);
        tracker.resetForBindingSwitch(JSON.stringify([0, 'skport', 'fixture', 1, 1]));
        tracker.setLastPosition(packet, 'tracking');
    });
    assert.deepEqual(canvas().trackerSample?.position, [1, 2, 3]);
    await act(() => updateBindingVersion(2));
    assert.equal(canvas().trackerSample, null);
    await act(() => {
        tracker.resetForBindingSwitch(JSON.stringify([0, 'skport', 'fixture', 1, 2]));
        tracker.setLastPosition({ ...packet, sequence: 2, gameX: 9 });
    });
    assert.deepEqual(canvas().trackerSample?.position, [9, 2, 3]);
});

test('held centered gesture defers automatic travel and uses the latest locator target on release', async (t) => {
    const { canvas, gesture, scene, onSelectView, loadRegion } = await mountSurface(t);
    const tracker = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv011', sequence: 1, receivedAtMs: 100,
    };
    await act(() => {
        tracker.setViewMode('tracking');
        tracker.setLastPosition(packet);
    });
    await gesture(true);
    await act(() => tracker.setLastPosition({ ...packet, levelId: 'map02_lv012', sequence: 2 }));
    assert.equal(loadRegion.mock.callCount(), 1);
    assert.equal(canvas().trackerSample, null);
    await act(() => tracker.setLastPosition({ ...packet, mapId: 'base01', levelId: 'base01_lv001', sequence: 3 }));
    assert.equal(onSelectView.mock.callCount(), 0);
    await gesture(false);
    assert.equal(onSelectView.mock.callCount(), 1);
    assert.equal(scene.navigate.mock.callCount(), 0);
    assert.equal(scene.snapshotView.mock.callCount(), 0);
});

test('a loaded locator arrival waits for release and crosses scene origins without saving the free pose', async (t) => {
    const { loadRegion, canvas, gesture, scene } = await mountSurface(t);
    const tracker = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv012', sequence: 1, receivedAtMs: 100,
    };
    let complete!: (region: Destination & { floors: []; points: Record<string, never> }) => void;
    loadRegion.mock.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await act(() => {
        tracker.setViewMode('tracking');
        tracker.setLastPosition(packet);
    });
    await gesture(true);
    const [destination] = loadRegion.mock.calls[1].arguments;
    await act(async () => { complete({ ...destination, floors: [], points: {} }); });
    assert.equal(scene.navigate.mock.callCount(), 0);
    assert.equal(canvas().region?.level, 'map02_lv011');
    await gesture(false);
    assert.equal(scene.navigate.mock.callCount(), 1);
    assert.equal(scene.snapshotView.mock.callCount(), 0);
    assert.equal(scene.snapshotRememberedView.mock.callCount(), 0);
    assert.equal(canvas().region?.level, 'map02_lv012');
});

test('manual cross-level departure after detaching saves only the last eligible view', async (t) => {
    const { canvas, chrome, gesture, scene, saveLayerView } = await mountSurface(t);
    const tracker = useLocatorStore.getState();
    await act(() => tracker.setViewMode('tracking'));
    await gesture(true);
    await gesture(false);
    const saved: LayerSnapshot = {
        regionKey: 'Wuling', subregionKey: 'WL_11', level: 'map02_lv011',
        view: { eye: [1, 3, 5], target: [1, 0, 0], height: 300, floor: null },
    };
    scene.snapshotRememberedView.mock.mockImplementation(() => saved);
    scene.snapshotView.mock.mockImplementation(() => ({ ...saved, view: { ...saved.view, target: [50, 0, 0] } }));
    await act(() => canvas().onTrackerDetach());
    assert.equal(useLocatorStore.getState().viewMode, 'detached');
    const controls = chrome().controls(false) as ReactElement<{ onSelectRegion(region: string, subregion: string): void }>;
    await act(async () => controls.props.onSelectRegion('Wuling', 'WL_12'));
    assert.equal(scene.navigate.mock.callCount(), 1);
    assert.deepEqual(saveLayerView.mock.calls.map(({ arguments: args }) => args[0]), [saved]);
    assert.equal(scene.snapshotView.mock.callCount(), 0);
});

const exterior: LayerSnapshot = {
    regionKey: 'Wuling', subregionKey: 'WL_2', level: 'map02_lv002',
    view: { eye: [20, 35, 50], target: [10, 0, 0], height: 250, floor: 2 },
};
const interior: LayerSnapshot = {
    ...exterior, level: 'indie_dg005', view: { ...exterior.view, height: 45, floor: 1 },
};
const destinationFor = ({ regionKey, subregionKey, level }: LayerSnapshot): Destination => ({
    regionKey, subregion: subregionKey, level,
});

for (const memoryEnabled of [true, false]) {
    test(`an immediate portal and Region Switch round trip honors memory=${memoryEnabled} by level`, async (t) => {
        const { canvas, chrome, scene, loadRegion } = await mountSurface(t, {
            saved: interior, memoryEnabled, scope: { regionKey: 'Wuling', subregionKey: null },
        });
        // Start from the named outdoor area even when the interior was most recently visited.
        const select = () => (chrome().controls(false) as ReactElement<{
            onSelectRegion(region: string, subregion: string): void;
        }>).props.onSelectRegion('Wuling', 'WL_2');
        await act(() => select());
        assert.equal(canvas().region?.level, exterior.level);
        scene.level = exterior.level;
        scene.snapshotRememberedView.mock.mockImplementation(() => exterior);
        await act(() => canvas().onSceneReady(scene as unknown as MapScene));
        const outside = canvas().region;
        const loads = loadRegion.mock.callCount();
        await act(() => select());
        assert.equal(loadRegion.mock.callCount(), loads);
        assert.equal(canvas().region, outside);

        // The departure snapshot is taken synchronously before flight, without waiting for a save timer.
        await act(async () => canvas().onTravel({ ...destinationFor(interior), arrival: [4, 5, 6] }));
        assert.equal(scene.navigate.mock.calls[0].arguments[3], memoryEnabled ? interior.view : undefined);
        assert.deepEqual(canvas().remembered, memoryEnabled ? interior.view : undefined);
        scene.level = interior.level;
        scene.snapshotRememberedView.mock.mockImplementation(() => interior);

        await act(async () => select());
        assert.equal(scene.navigate.mock.calls[1].arguments[3], memoryEnabled ? exterior.view : undefined);
        assert.deepEqual(canvas().remembered, memoryEnabled ? exterior.view : undefined);
        assert.equal(canvas().floor, memoryEnabled ? exterior.view.floor : null);
    });
}

test('an explicit shared point keeps its resolved level and skips the saved camera', async (t) => {
    const { canvas } = await mountSurface(t, {
        saved: interior, pointLevel: exterior.level,
        scope: { regionKey: exterior.regionKey, subregionKey: exterior.subregionKey, pointId: 'shared' },
    });
    assert.equal(canvas().region?.level, exterior.level);
    assert.equal(canvas().pointId, 'shared');
    assert.equal(canvas().remembered, undefined);
});

test('a notification in an overview opens its exact interior scene with the requested comment', async (t) => {
    const { navigatePoint, canvas, navigateToPlanarPoint } = await mountSurface(t, { layerMode: 'mesh', pointLevel: interior.level });
    const target: SharedPointTarget = { regionKey: 'Wuling', subregionKey: 'WL_2', pointId: 'shared', content: { kind: 'comment', id: 'reply' } };
    await act(async () => navigatePoint(target));
    assert.equal(canvas().region?.level, interior.level);
    assert.equal(canvas().navigation, target);
    assert.equal(navigateToPlanarPoint.mock.callCount(), 0);
});

test('only the latest point without 3D coverage opens the planar map', async (t) => {
    const { navigatePoint, findLayerPointLevel, navigateToPlanarPoint, onSelectView } = await mountSurface(t);
    const old = Promise.withResolvers<string | undefined>();
    findLayerPointLevel.mock.mockImplementationOnce(() => old.promise);
    const target: SharedPointTarget = { regionKey: 'Valley_4', subregionKey: 'VL_5', pointId: 'latest', content: { kind: 'image', id: 'photo' } };
    await act(async () => navigatePoint({ ...target, pointId: 'old' }));
    await act(async () => navigatePoint(target));
    await act(async () => old.resolve(undefined));
    assert.deepEqual(onSelectView.mock.calls.map(({ arguments: args }) => args),
        [['map', { regionKey: target.regionKey, subregionKey: target.subregionKey, pointId: target.pointId }]]);
    assert.deepEqual(navigateToPlanarPoint.mock.calls.map(({ arguments: args }) => args), [[target]]);
});

test('an automatic snapshot remembers the visited level and recomputes default framing', async (t) => {
    const { canvas } = await mountSurface(t, {
        saved: { ...interior, view: { ...interior.view, floor: null, automatic: true } },
        scope: { regionKey: 'Wuling', subregionKey: null },
    });
    assert.equal(canvas().region?.level, interior.level);
    assert.equal(canvas().remembered, undefined);
});

test('a Mesh mode return keeps the exact interior level without flying the indexed exterior', async (t) => {
    const { canvas, world, legend, scene } = await mountSurface(t, {
        saved: interior, scope: { regionKey: 'Wuling', subregionKey: 'WL_2' },
    });
    scene.level = interior.level;
    const enter = t.mock.fn();
    await act(() => canvas().onSceneReady(scene as unknown as MapScene));
    await act(() => legend().props.onMode('mesh'));
    await act(() => {
        canvas().onSceneReady(undefined);
        world().onScene({
            mode: 'mesh', setHiddenFacilities() {}, setNormalizedElevation() {}, readyTerrain: () => undefined, enter,
        } as unknown as OverviewScene);
    });
    await act(() => legend().props.onMode('region'));
    assert.equal(enter.mock.callCount(), 0);
    assert.equal(canvas().region?.level, interior.level);
    assert.deepEqual(canvas().remembered, interior.view);
});

for (const [saved, indexedLevel, memoryEnabled, areaClick] of [
    [interior, exterior.level, true, false],
    [{ ...interior, subregionKey: 'WL_4', level: 'indie_dg007',
        view: { ...interior.view, cameraFrameVersion: 0 } }, 'map02_lv004', true, false],
    [interior, exterior.level, false, false],
    [interior, exterior.level, true, true],
] as const) {
    test(`Mesh reload resolves ${saved.level} with memory=${memoryEnabled} and areaClick=${areaClick}`, async (t) => {
        const { canvas, world, legend } = await mountSurface(t, {
            saved, memoryEnabled, scope: { regionKey: saved.regionKey, subregionKey: saved.subregionKey, layerMode: 'mesh' },
        });
        const enter = t.mock.fn(async () => ({ status: 'finished', view: { ...exterior.view, automatic: true } }));
        await act(() => world().onScene({
            mode: 'mesh', setHiddenFacilities() {}, setNormalizedElevation() {}, readyTerrain: () => undefined,
            addTerrain() {}, snapshotView: () => undefined, enter,
        } as unknown as OverviewScene));
        if (areaClick) await act(() => world().onEnter(saved.regionKey, saved.subregionKey));
        else await act(() => legend().props.onMode('region'));
        const restoresInterior = memoryEnabled && !areaClick;
        assert.equal(canvas().region?.level, restoresInterior ? saved.level : indexedLevel);
        assert.equal(canvas().floor, restoresInterior ? saved.view.floor : null);
        assert.equal(enter.mock.callCount(), restoresInterior ? 0 : 1);
    });
}

for (const temporary of ['point', 'locator']) {
    test(`a ${temporary} camera seeds the Mesh exit but the Region return uses an automatic fit`, async (t) => {
        const scope = { regionKey: exterior.regionKey, subregionKey: exterior.subregionKey };
        const { canvas, world, legend, scene, saveLayerView } = await mountSurface(t, temporary === 'point' ? {
            scope: { ...scope, pointId: 'shared' }, pointLevel: exterior.level,
        } : {
            layerMode: 'mesh',
            position: { lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
                mapId: 'map02', levelId: exterior.level, sequence: 1, receivedAtMs: 100 },
        });
        assert.equal(temporary === 'point' ? canvas().pointId : canvas().locator, temporary === 'point' ? 'shared' : true);
        assert.equal(canvas().region?.level, exterior.level);
        scene.level = exterior.level;
        await act(() => canvas().onSceneReady(scene as unknown as MapScene));
        await act(() => legend().props.onMode('mesh'));
        assert.deepEqual(world().returning?.camera, scene.snapshotLiveCamera());
        assert.equal(saveLayerView.mock.callCount(), 0);
        const automatic = { ...exterior.view, automatic: true };
        const enter = t.mock.fn<Extract<OverviewScene, { mode: 'mesh' }>['enter']>(async () =>
            ({ status: 'finished', view: automatic }));
        const addTerrain = t.mock.fn();
        await act(() => {
            canvas().onSceneReady(undefined);
            world().onScene({
                mode: 'mesh', setHiddenFacilities() {}, setNormalizedElevation() {}, readyTerrain: () => undefined,
                addTerrain, snapshotView: () => undefined, enter,
            } as unknown as OverviewScene);
        });
        await act(() => legend().props.onMode('region'));
        const options = enter.mock.calls[0].arguments[2];
        assert.equal(options?.targetCamera, undefined);
        assert.equal(options?.region, addTerrain.mock.calls[0].arguments[1]);
        assert.equal(options?.region, canvas().region);
        assert.equal(options?.arrival, canvas().arrival);
        assert.equal(canvas().view, automatic);
        assert.equal(canvas().remembered, undefined);
    });
}

test('Mesh entry targets and restores the saved camera of the selected level', async (t) => {
    const { canvas, world } = await mountSurface(t, { saved: exterior, layerMode: 'mesh' });
    const enter = t.mock.fn(async (_subregion: string, _signal: AbortSignal, _options: { targetCamera?: LayerCamera }) => ({
        status: 'finished', view: { ...exterior.view, height: 500 },
    }));
    await act(() => world().onScene({
        mode: 'mesh', setHiddenFacilities() {}, setNormalizedElevation() {}, readyTerrain: () => undefined,
        addTerrain() {}, snapshotView: () => undefined, enter,
    } as unknown as OverviewScene));
    await act(async () => world().onEnter(exterior.regionKey, exterior.subregionKey));
    assert.deepEqual(enter.mock.calls[0].arguments[2].targetCamera, exterior.view);
    assert.deepEqual(canvas().remembered, exterior.view, 'flight coordinates cannot overwrite the stored camera');
    assert.equal(canvas().floor, exterior.view.floor);
    assert.equal(canvas().reveal, true);
});

test('center-only navigation confirms batched stationary outdoor packets in order', async (t) => {
    const { loadRegion, canvas } = await mountSurface(t, { locatorSync: false });
    const store = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3, mapId: 'map02', levelId: 'map02',
        subregionKey: 'WL_12', sequence: 1, receivedAtMs: 100,
    };
    await act(() => {
        store.setViewMode('tracking');
        store.setLastPosition(packet);
    });
    await act(() => store.setLastPosition({ ...packet }));
    assert.equal(canvas().region?.level, 'map02_lv011');
    assert.equal(loadRegion.mock.callCount(), 1);
    assert.equal(useLocatorStore.getState().confirmation?.sequence, 1);
    await act(() => {
        store.setLastPosition({ ...packet, sequence: 2 });
        store.setLastPosition({ ...packet, sequence: 3 });
    });
    assert.equal(canvas().region?.level, 'map02_lv012');
    assert.equal(canvas().trackerSample?.sequence, 3);
    assert.equal(canvas().trackerView.returnId, 0);
    assert.equal(useLocatorStore.getState().confirmation, null);
});

test('a batched outdoor reversal invalidates the pending load and the next confirmation starts a fresh load', async (t) => {
    const { loadRegion, canvas } = await mountSurface(t, { locatorSync: false });
    const store = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3, mapId: 'map02', levelId: 'map02',
        subregionKey: 'WL_12', sequence: 1, receivedAtMs: 100,
    };
    let complete!: (region: Destination & { floors: []; points: Record<string, never> }) => void;
    loadRegion.mock.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await act(() => {
        store.setLastPosition(packet, 'tracking');
        store.setLastPosition({ ...packet, sequence: 2 });
    });
    assert.equal(loadRegion.mock.callCount(), 2);
    const [destination, signal] = loadRegion.mock.calls[1].arguments;
    await act(() => {
        store.setLastPosition({ ...packet, subregionKey: 'WL_2', lat: -600, sequence: 3 });
        store.setLastPosition({ ...packet, sequence: 4 });
    });
    await act(() => complete({ ...destination, floors: [], points: {} }));
    assert.equal(signal.aborted, true);
    assert.equal(loadRegion.mock.callCount(), 2);
    assert.equal(canvas().region?.level, 'map02_lv011');
    await act(() => store.setLastPosition({ ...packet, sequence: 5 }));
    assert.equal(loadRegion.mock.callCount(), 3);
    assert.equal(canvas().region?.level, 'map02_lv012');
    assert.equal(canvas().trackerSample?.sequence, 5);
});

test('a transition finishing in the reversal batch cannot publish an unconfirmed outdoor arrival', async (t) => {
    const store = useLocatorStore.getState();
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3, mapId: 'map02', levelId: 'map02',
        subregionKey: 'WL_12', sequence: 1, receivedAtMs: 100,
    };
    const departure = { ...packet, subregionKey: 'WL_2', lat: -600, sequence: 3 };
    const reversal = { ...packet, sequence: 4 };
    let finish!: () => void;
    // Publish the reversal and finish the transition before React's store subscribers are notified.
    t.after(useLocatorStore.subscribe(({ lastPosition }) => {
        if (lastPosition === departure) store.setLastPosition(reversal);
        else if (lastPosition === reversal) finish();
    }));
    const { loadRegion, canvas, gesture, scene, writeMapHistory } = await mountSurface(t, { locatorSync: false });
    await gesture(true);
    await gesture(false);
    scene.navigate.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(undefined); }));
    await act(() => {
        store.setLastPosition(packet, 'tracking');
        store.setLastPosition({ ...packet, sequence: 2 });
    });
    assert.equal(scene.navigate.mock.callCount(), 1);
    const [, signal] = loadRegion.mock.calls[1].arguments;
    const historyCount = writeMapHistory.mock.callCount();
    await act(async () => {
        store.setLastPosition(departure);
        await Promise.resolve();
        assert.equal(writeMapHistory.mock.callCount(), historyCount);
    });
    assert.equal(writeMapHistory.mock.callCount(), historyCount);
    assert.equal(canvas().region?.level, 'map02_lv011');
    assert.equal(signal.aborted, true);
    assert.equal(loadRegion.mock.callCount(), 2);
    assert.equal(useLocatorStore.getState().confirmation?.sequence, 4);

    await act(() => store.setLastPosition({ ...packet, sequence: 5 }));
    assert.equal(loadRegion.mock.callCount(), 3);
    assert.equal(scene.navigate.mock.callCount(), 2);
    assert.equal(canvas().region?.level, 'map02_lv012');
    assert.equal(canvas().trackerSample?.sequence, 5);
});

test('tracking resets the detached floor and elevation only after the physical gesture and scene tail', async (t) => {
    const packet: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv011', sequence: 1, receivedAtMs: 100,
    };
    const { canvas, chrome, gesture, physical } = await mountSurface(t, { position: packet });
    const store = useLocatorStore.getState();
    const controls = chrome().controls(false) as ReactElement<{ onFloor(floor: number): void }>;
    await act(() => controls.props.onFloor(1));
    assert.equal(useLocatorStore.getState().viewMode, 'detached');
    await physical('pointerdown');
    await gesture(true);
    const moved = { ...packet, gameX: 5, sequence: 2 };
    assert(locatorMovement(useLocatorStore.getState().detachAnchor!, moved));
    await act(() => store.setLastPosition(moved, 'tracking'));
    assert.equal(canvas().floor, 1);
    assert.equal(canvas().floorExplicit, true);
    await physical('pointerup');
    assert.equal(canvas().floor, 1, 'the scene still reports its pinned orbit tail');
    await gesture(false);
    assert.equal(canvas().floor, null);
    assert.equal(canvas().floorExplicit, false);

    await act(() => canvas().onElevation!(25));
    assert.equal(useLocatorStore.getState().viewMode, 'detached');
    await gesture(true);
    await act(() => store.setLastPosition({ ...moved, gameX: 9, sequence: 3 }, 'tracking'));
    assert.equal(canvas().elevation, 25);
    await gesture(false);
    assert.equal(canvas().elevation, null);
    assert.equal(canvas().floorExplicit, false);
});

test('a physical overview gesture holds planar handoff even without a regional camera', async (t) => {
    const { physical, onSelectView } = await mountSurface(t, { locatorSync: false, layerMode: 'mesh' });
    const store = useLocatorStore.getState();
    await physical('pointerdown');
    await act(() => {
        store.setViewMode('tracking');
        store.setLastPosition({
            lat: -81, lng: 25, gameX: 5, gameY: 0, gameZ: 7, mapId: 'base01', levelId: 'base01_lv002',
            sequence: 1, receivedAtMs: 100,
        });
    });
    assert.equal(onSelectView.mock.callCount(), 0);
    await physical('pointercancel');
    assert.equal(onSelectView.mock.callCount(), 1);
    assert.equal(useLocatorStore.getState().pendingPlanarFocus?.regionKey, 'Dijiang');
});

test('locator navigation rechecks the physical gate after the transition animation', async (t) => {
    const { canvas, gesture, physical, scene } = await mountSurface(t, { locatorSync: false });
    const store = useLocatorStore.getState();
    await gesture(true);
    await gesture(false);
    let finish!: () => void;
    scene.navigate.mock.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(undefined); }));
    await act(() => {
        store.setViewMode('tracking');
        store.setLastPosition({
            lat: -81, lng: 25, gameX: 5, gameY: 0, gameZ: 7, mapId: 'map02', levelId: 'map02_lv012',
            sequence: 1, receivedAtMs: 100,
        });
    });
    assert.equal(scene.navigate.mock.callCount(), 1);
    await physical('pointerdown');
    await act(() => finish());
    assert.equal(canvas().region?.level, 'map02_lv011');
    await physical('pointerup');
    assert.equal(canvas().region?.level, 'map02_lv012');
});

test('Terrain entry and segmented toggles abort and share one live camera handoff', async (t) => {
    const { canvas, world, clickMode, pressArea, scene } = await mountSurface(t, { realInputs: true });
    const saved: LayerSnapshot = { ...exterior, subregionKey: 'WL_11', level: 'map02_lv011' };
    scene.snapshotRememberedView.mock.mockImplementation(() => saved);
    await act(() => canvas().onSceneReady(scene as unknown as MapScene));
    await clickMode('mesh');
    const seed = world().returning!;
    assert.deepEqual(seed.camera, scene.snapshotLiveCamera());
    assert.equal(seed.terrain, canvas().region);
    const entries: { subregion: string; signal: AbortSignal; camera?: LayerCamera;
        finish: (result: { status: 'finished'; view: LayerCamera } | { status: 'aborted' }) => void }[] = [];
    const seeded: string[] = [];
    const overview = {
        mode: 'mesh', setHiddenFacilities() {}, setNormalizedElevation() {}, readyTerrain: () => undefined, snapshotView: () => undefined,
        addTerrain(subregion: string, data: { binary: string }, level: string) {
            assert.equal(data.binary, level + '.bin');
            seeded.push(subregion);
        },
        enter(subregion: string, signal: AbortSignal, options: { targetCamera?: LayerCamera }) {
            assert.equal(seeded.at(-1), subregion, 'the selected area is mounted before the exit flight');
            return new Promise((finish: typeof entries[number]['finish']) => {
                entries.push({ subregion, signal, camera: options.targetCamera, finish });
                signal.addEventListener('abort', () => finish({ status: 'aborted' }), { once: true });
            });
        },
    } as unknown as OverviewScene;
    await act(async () => {
        // Simulate the outgoing Region canvas being unmounted before overview picking starts.
        canvas().onSceneReady(undefined);
        world().onScene(overview);
    });
    await pressArea();
    assert.equal(seed.signal.aborted, true);
    assert.equal(entries[0].subregion, 'WL_12');
    await clickMode('region');
    assert.equal(entries[0].signal.aborted, true);
    assert.equal(entries[1].subregion, 'WL_11');
    assert.deepEqual(entries[1].camera, saved.view);
    await clickMode('mesh');
    assert.equal(entries[1].signal.aborted, true, 'the checked Terrain radio cancels flight');
    await pressArea();
    await act(async () => { entries[2].finish({ status: 'finished', view: seed.camera }); });
    assert.equal(canvas().region?.subregion, 'WL_12');
    assert.deepEqual(canvas().view, seed.camera);
    assert.equal(canvas().reveal, true);
});

test('the switch shows the requested region while geometry loads and a later click wins', async (t) => {
    const { loadRegion, canvas, chrome } = await mountSurface(t);
    const controls = () => (chrome().controls(false) as ReactElement<
        Parameters<typeof import('../src/components/controls/MapControls').MapControls>[0]>).props;
    let finish!: () => void;
    loadRegion.mock.mockImplementationOnce((target) => new Promise((resolve) => {
        finish = () => resolve({ ...target, floors: [], points: {} });
    }));
    await act(() => controls().onSelectRegion('Valley_4', 'VL_5'));
    assert.equal(controls().currentRegionKey, 'Valley_4');
    assert.equal(controls().subregion, 'VL_5');
    assert.equal(canvas().region?.subregion, 'WL_11');
    await act(() => controls().onSelectRegion('Wuling', 'WL_12'));
    await act(() => finish());
    assert.equal(controls().subregion, 'WL_12');
    assert.equal(canvas().region?.subregion, 'WL_12');
});

test('switching top-level regions syncs scope after the Region flight and pushes one history entry', async (t) => {
    const { canvas, chrome, onSyncRegionScope, onSelectView, scene, writeMapHistory } = await mountSurface(t);
    await act(() => canvas().onSceneReady(scene as unknown as MapScene));
    const controls = chrome().controls(false) as ReactElement<{ onSelectRegion(region: string, subregion: string): void }>;
    await act(async () => controls.props.onSelectRegion('Valley_4', 'VL_5'));
    assert.equal(scene.navigate.mock.callCount(), 1);
    assert.equal(onSelectView.mock.callCount(), 0);
    assert.deepEqual(onSyncRegionScope.mock.calls[0].arguments[0], {
        regionKey: 'Valley_4', subregionKey: 'VL_5', layerMode: 'region', pointId: undefined,
    });
    assert.equal(canvas().region?.subregion, 'VL_5');
    assert.deepEqual(writeMapHistory.mock.calls.at(-1)?.arguments, ['layers', {
        regionKey: 'Valley_4', subregionKey: 'VL_5', layerMode: 'region', pointId: undefined,
    }, false]);
});

test('checked Region cancels a cold manifest request and a later swap captures the latest camera', async (t) => {
    const { canvas, clickMode, renderModeControl, finishManifest, loadWorld, scene, world } =
        await mountSurface(t, { realInputs: true, coldManifest: true });
    await act(() => canvas().onSceneReady(scene as unknown as MapScene));
    await clickMode('mesh');
    const signal = loadWorld.mock.calls[0].arguments[0];
    assert.equal(signal.aborted, false);
    const control = await renderModeControl();
    assert.equal(control.getAttribute('aria-busy'), 'true');
    assert.equal(control.getAttribute('data-pending-mode'), 'mesh');
    assert.equal(control.querySelector('input:checked')?.getAttribute('data-world-mode'), 'region');
    assert.equal(scene.snapshotLiveCamera.mock.callCount(), 0, 'no stale camera is captured before the manifest is ready');
    await clickMode('region');
    assert.equal(signal.aborted, true);
    await renderModeControl();
    assert.equal(control.getAttribute('aria-busy'), 'false');
    assert.equal(control.hasAttribute('data-pending-mode'), false);
    await act(async () => { finishManifest(); });
    assert.equal(world(), undefined);
    await clickMode('mesh');
    const live: LayerCamera = { eye: [200, 50, -90], target: [110, 0, 20], height: 50 };
    scene.snapshotLiveCamera.mock.mockImplementation(() => live);
    await act(async () => { finishManifest(); });
    assert.deepEqual(world().returning?.camera, live);
});
