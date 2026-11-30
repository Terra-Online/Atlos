import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as THREE from 'three';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { importModule, setGlobal } from './importModule.ts';
import type { WorldLabel } from '../src/worldScene.ts';
import { layoutWorldLabels, pickWorldLabel } from '../src/worldLabelLayout.ts';
import type { DialView, WorldView } from '../../../src/store/viewState.ts';

type PickLabel = (x: number, y: number) => string | undefined;

async function setupWorld(t: TestContext) {
    const { window } = new JSDOM('<div id="root"></div>');
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal(t, 'ResizeObserver', class {
        callback: (entries: Pick<ResizeObserverEntry, 'target' | 'borderBoxSize'>[]) => void;
        constructor(callback: typeof this.callback) { this.callback = callback; }
        observe(target: Element) {
            this.callback([{ target, borderBoxSize: [{ inlineSize: 80, blockSize: 40 }] }]);
        }
        disconnect() {}
    });
    const idle = t.mock.fn((callback: () => void) => window.setTimeout(callback, 0));
    setGlobal(t, 'requestIdleCallback', idle);
    setGlobal(t, 'cancelIdleCallback', (timer: number) => window.clearTimeout(timer));
    const valley = [1, 2, 3, 5, 6, 7].map((id) => ({
        regionKey: 'Valley_4', subregion: 'VL_' + id, level: 'map01_lv00' + id, terrain: {}, names: {},
    }));
    const regions = [
        { regionKey: 'Wuling', subregion: 'WL_11', level: 'map02_lv011', terrain: {}, names: {} },
        ...valley,
        { regionKey: 'Weekraid', subregion: 'ES_01', level: 'dung01_wrdg001', terrain: {}, names: {} },
    ];
    const meshCreated: string[] = [];
    const dialCreated: string[] = [];
    const dispositions: string[] = [];
    const relief = t.mock.fn(async () => new Map(regions.map(({ subregion }) => [subregion, {}])));
    const terrain = t.mock.fn(async () => ({}));
    const loadLandmark = t.mock.fn(async () => undefined);
    const addArea = t.mock.fn();
    const hoverEmitters = new Map<string, (subregion?: string) => void>();
    const labelPickers = new Map<string, PickLabel>();
    const poses = new Map<string, WorldView | DialView>();
    const restored = new Map<string, WorldView | DialView | undefined>();
    const changePose = new Map<string, (view: WorldView | DialView) => void>();
    const saveWorldView = t.mock.fn((region: string, pose: WorldView | DialView) => {
        poses.set(region + ('target' in pose ? ':mesh' : ':dial'), pose);
    });
    const scene = (host: HTMLDivElement, mode: string, regionKey: string,
        onLabels: (labels: WorldLabel[], width: number, height: number) => void,
        initial?: WorldView | DialView, onViewChange?: () => void) => {
        const key = regionKey + ':' + mode;
        let view = initial;
        restored.set(key, view);
        changePose.set(key, (next) => { view = next; onViewChange?.(); });
        const canvas = window.document.createElement('canvas');
        canvas.dataset.testMode = mode;
        host.append(canvas);
        const labels = regions.filter((region) => region.regionKey === regionKey).map(({ subregion }) => ({
            subregion, x: 400, y: 300, inDepthRange: true, visible: true, priority: 1,
        }));
        return {
            mode, refresh() { onLabels(labels, 800, 600); },
            snapshotView: () => view,
            setPaused() {}, setHover() {}, setBridgeTheme() {}, addTerrain() {}, addArea, complete() {},
            ready: Promise.resolve(new Set(regionKey === 'Valley_4' ? valley.map(({ subregion }) => subregion) : [])),
            dispose() { canvas.remove(); dispositions.push(mode + ':' + regionKey); },
        };
    };
    const styles = { default: { annotations: 'annotations', portalTarget: 'portalTarget', worldArea: 'worldArea' } };
    const portalButton = await importModule(t, new URL('../src/PortalButton.tsx', import.meta.url), {
        '@/locale/RubyText': { RubyText: ({ text }: { text: string }) => text },
        './portalArrow': { portalArrowSize: {} },
        './layers.module.scss': styles,
    });
    const { WorldCanvas }: typeof import('../src/WorldCanvas') = await importModule(t,
        new URL('../src/WorldCanvas.tsx', import.meta.url), {
            '@/component/button/button': { SquareButton: 'button' },
            '@/locale': { useLocale: () => 'en-US', useTranslateUI: () => (key: string) => key },
            '@/locale/useFontRegion': { useFontRegion: () => undefined },
            '@/lib/i18n/ruby.js': { rubyFontText: (text: string) => text },
            '@/platform/useTheme': { useTheme: () => 'light' },
            '@/store/viewState': { default: { getState: () => ({
                getWorldView: (region: string) => poses.get(region + ':mesh'),
                getDialView: (region: string) => poses.get(region + ':dial'),
                saveWorldView,
            }) } },
            './PortalButton': portalButton,
            './region': { loadLandmark, loadTerrain: terrain, localName: () => '' },
            './world': { loadWorld: async () => ({ regions }), loadWorldRelief: relief },
            './worldScene': {
                createWorldScene: (host: HTMLDivElement, _regions: unknown, mode: string, regionKey: string,
                    _enter: unknown, onLabels: Parameters<typeof scene>[3], onHover: (subregion?: string) => void,
                    initial: WorldView | undefined, onViewChange: () => void, pickLabel: PickLabel) => {
                    meshCreated.push(regionKey);
                    hoverEmitters.set(mode + ':' + regionKey, onHover);
                    labelPickers.set(mode + ':' + regionKey, pickLabel);
                    return scene(host, mode, regionKey, onLabels, initial, onViewChange);
                },
            },
            './dialScene': {
                createDialScene: (host: HTMLDivElement, _regions: unknown, regionKey: string,
                    _enter: unknown, onLabels: Parameters<typeof scene>[3], _readyTerrain: unknown,
                    onHover: (subregion?: string) => void, initial: DialView | undefined, onViewChange: () => void,
                    pickLabel: PickLabel) => {
                    dialCreated.push(regionKey);
                    hoverEmitters.set('dial:' + regionKey, onHover);
                    labelPickers.set('dial:' + regionKey, pickLabel);
                    return scene(host, 'dial', regionKey, onLabels, initial, onViewChange);
                },
            },
            './worldLabelLayout': { layoutWorldLabels, pickWorldLabel },
            './worldLabels': { worldLabels: { 'en-US': ['', '', 'Terrain', 'Diorama', 'Retry'] } },
            './layers.module.scss': styles,
        });
    const host = window.document.getElementById('root')!;
    const root = createRoot(host);
    t.after(() => {
        root.unmount();
        window.close();
    });
    const onEnter = t.mock.fn();
    const onHover = t.mock.fn();
    const props = { busy: false, onEnter, onScene() {}, onRegions() {}, onHover };
    async function select(mode: 'mesh' | 'dial', regionKey: string) {
        await act(async () => root.render(createElement(WorldCanvas, { ...props, mode, regionKey })));
        await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
        assert.equal(host.querySelector('#map')?.getAttribute('data-world-pending'), '0');
    }
    return {
        host, window, select, onEnter, onHover, hoverEmitters, labelPickers,
        meshCreated, dialCreated, dispositions, terrain, idle, relief, loadLandmark, addArea,
        restored, changePose, saveWorldView,
    };
}

test('persists each overview camera on pagehide or disposal and restores it on reentry', async (t) => {
    const { select, window, restored, changePose, saveWorldView } = await setupWorld(t);
    const mesh: WorldView = { target: [1, 2, 3], zoom: 2 };
    const dial: DialView = { center: [4, 5], size: 640, orbitPitch: 8, orbitYaw: -12 };
    await select('mesh', 'Valley_4');
    changePose.get('Valley_4:mesh')?.(mesh);
    assert.equal(saveWorldView.mock.callCount(), 0);
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(saveWorldView.mock.callCount(), 1);
    await select('dial', 'Valley_4');
    changePose.get('Valley_4:dial')?.(dial);
    await select('mesh', 'Wuling');
    assert.equal(restored.get('Wuling:mesh'), undefined);
    await select('dial', 'Valley_4');
    assert.deepEqual(restored.get('Valley_4:dial'), dial);
    await select('mesh', 'Valley_4');
    assert.deepEqual(restored.get('Valley_4:mesh'), mesh);

});

test('Global Overview only creates selected scenes and retains them within the current region', async (t) => {
    const { select, meshCreated, dialCreated, dispositions, terrain, idle, relief, loadLandmark, addArea } = await setupWorld(t);
    await select('mesh', 'Wuling');
    assert.deepEqual(meshCreated, ['Wuling']);
    assert.equal(terrain.mock.callCount(), 1);
    assert.equal(idle.mock.callCount(), 0);
    assert.deepEqual(dialCreated, []);
    assert.equal(relief.mock.callCount(), 0);

    await select('dial', 'Wuling');
    await select('mesh', 'Wuling');
    await select('dial', 'Wuling');
    await select('mesh', 'Wuling');
    assert.deepEqual(meshCreated, ['Wuling']);
    assert.deepEqual(dialCreated, ['Wuling']);
    assert.deepEqual(dispositions, []);
    assert.equal(relief.mock.callCount(), 1);

    await select('mesh', 'Valley_4');
    assert.deepEqual(meshCreated, ['Wuling', 'Valley_4']);
    assert.deepEqual(dialCreated, ['Wuling']);
    assert.equal(relief.mock.callCount(), 1);
    assert.ok(dispositions.includes('dial:Wuling'));

    await select('dial', 'Valley_4');
    assert.equal(relief.mock.callCount(), 1);
    assert.equal(loadLandmark.mock.callCount(), 1);
    assert.equal(addArea.mock.callCount(), 1);
    await select('dial', 'Weekraid');
    assert.deepEqual(meshCreated, ['Wuling', 'Valley_4']);
    assert.deepEqual(dialCreated, ['Wuling', 'Valley_4', 'Weekraid']);
    assert.ok(dispositions.includes('mesh:Valley_4'));

    await select('mesh', 'Wuling');
    assert.deepEqual(meshCreated, ['Wuling', 'Valley_4', 'Wuling']);
    assert.deepEqual(dialCreated, ['Wuling', 'Valley_4', 'Weekraid']);
});

test('overview labels are non-interactive, avoid wheel forwarding, and sync 3D hover highlight', async (t) => {
    const { host, window, select, onHover, hoverEmitters, labelPickers } = await setupWorld(t);
    await select('mesh', 'Wuling');
    await select('dial', 'Wuling');
    const map = host.querySelector('#map')!;
    const overlay = map.querySelector('.annotations')!;
    const label = overlay.querySelector<HTMLElement>('[data-world-area="WL_11"]')!;
    assert.equal(label.tagName, 'DIV');
    assert.equal(label.getAttribute('aria-hidden'), 'true');
    assert.ok(label.classList.contains('worldArea'));
    assert.equal(labelPickers.get('dial:Wuling')!(400, 300), 'WL_11', label.outerHTML);
    assert.equal(labelPickers.get('dial:Wuling')!(440, 300), undefined);
    assert.equal(labelPickers.get('mesh:Wuling')!(400, 300), undefined);

    const mesh = t.mock.fn((_event: WheelEvent) => {});
    const dial = t.mock.fn((_event: WheelEvent) => {});
    map.querySelector<HTMLCanvasElement>('[data-test-mode=mesh]')!.addEventListener('wheel', mesh);
    map.querySelector<HTMLCanvasElement>('[data-test-mode=dial]')!.addEventListener('wheel', dial);
    for (const target of [label, overlay]) {
        target.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -12, ctrlKey: true, bubbles: true, cancelable: true }));
    }
    assert.equal(mesh.mock.callCount(), 0);
    assert.equal(dial.mock.callCount(), 0);

    hoverEmitters.get('dial:Wuling')!('WL_11');
    assert.equal(label.dataset.hovered, 'true');
    assert.equal(onHover.mock.calls.at(-1)?.arguments[0], 'WL_11');

    // Inactive mode hover callbacks must not mutate the visible label or active hover state.
    hoverEmitters.get('mesh:Wuling')!(undefined);
    assert.equal(label.dataset.hovered, 'true');

    hoverEmitters.get('dial:Wuling')!(undefined);
    assert.equal(label.dataset.hovered, undefined);
    assert.equal(onHover.mock.calls.at(-1)?.arguments[0], undefined);

    hoverEmitters.get('dial:Wuling')!('WL_11');
    assert.equal(label.dataset.hovered, 'true');
    await select('mesh', 'Wuling');
    assert.equal(label.dataset.hovered, undefined);
    assert.equal(labelPickers.get('mesh:Wuling')!(400, 300), 'WL_11', label.outerHTML);
    assert.equal(labelPickers.get('dial:Wuling')!(400, 300), undefined);

    assert.equal(map.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })), false);
});

test('World terrain uses the combined vertex count for index width and offsets reflected triangles', async (t) => {
    const { window } = new JSDOM('<div id="world"></div>');
    t.after(() => window.close());
    setGlobal(t, 'window', window);
    window.matchMedia = () => Object.assign(new window.EventTarget(), { matches: true }) as unknown as MediaQueryList;
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    setGlobal(t, 'requestAnimationFrame', () => 1);
    setGlobal(t, 'cancelAnimationFrame', () => {});
    setGlobal(t, 'requestIdleCallback', () => 1);
    setGlobal(t, 'cancelIdleCallback', () => {});
    let terrain: THREE.BufferGeometry | undefined;
    const { createWorldScene }: typeof import('../src/worldScene') = await importModule(t, new URL('../src/worldScene.ts', import.meta.url), {
        three: {
            ...THREE,
            WebGLRenderer: class {
                domElement = window.document.createElement('canvas');
                dispose() {}
                forceContextLoss() {}
            },
            Mesh: class extends THREE.Mesh {
                constructor(geometry: THREE.BufferGeometry, material: THREE.Material) {
                    super(geometry, material);
                    terrain = geometry;
                }
            },
        },
        leaflet: { Evented: class {} },
        '@/platform/theme': { getActiveThemeSwitch: () => undefined },
        './world': { worldElevation: () => [0, 2] },
        './elevation': { elevationColor: (_: number, color: THREE.Color) => color },
        './floorMesh': { worldZDirection: -1 },
        './facilityScene': { createFacilityLayer: () => ({ group: new THREE.Group(), focus() {}, setThemeMix() {}, dispose() {} }) },
        './orbitControls': { createOrbitControls: () => ({ target: new THREE.Vector3(), update() {}, addEventListener() {}, dispose() {} }) },
        './themeBlend': { createThemeBlend: () => ({ dispose() {} }) },
        './layers.module.scss': { default: { bridgeDay: '#fff', bridgeNight: '#000' } },
    });
    const host = window.document.getElementById('world') as HTMLDivElement;
    const area = { scene: 'base', subregion: 'WL_11', regionKey: 'Wuling', bounds: { min: [0, 0, 0], max: [2, 2, 2] } } as
        import('../src/world').WorldRegion;
    for (const count of [65535, 65536]) {
        const scene = createWorldScene(host, [area], 'mesh', 'Wuling', () => {}, () => {}, () => {});
        try {
            scene.addTerrain('WL_11', { binary: 'fixture', batches: [
                { id: 1, positions: new Float32Array((count - 3) * 3), indices: new Uint16Array([0, 1, 2]) },
                { id: 2, positions: new Float32Array([0, 0, 0, 0, 0, 2, 2, 0, 0]), indices: new Uint16Array([0, 1, 2]) },
            ] });
            assert(terrain?.index);
            assert.equal(terrain.getAttribute('position').count, count);
            assert.ok(terrain.index.array instanceof (count === 65535 ? Uint16Array : Uint32Array));
            assert.deepEqual(Array.from(terrain.index.array), [0, 2, 1, count - 3, count - 1, count - 2]);
            assert.equal(terrain.getAttribute('position').getZ(count - 2), -1);
        } finally {
            scene.dispose();
        }
    }
});
