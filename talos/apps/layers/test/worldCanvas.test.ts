import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as THREE from 'three';
import { acceleratedRaycast, estimateMemoryInBytes, MeshBVH } from 'three-mesh-bvh';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { worldLabels } from '../src/components/worldCanvas/worldLabels.ts';
import { importModule, setGlobal } from './importModule.ts';
import * as mechanismPath from '../src/scene/elements/mechanismPath.ts';
import * as elevation from '../src/model/elevation.ts';
import * as floorMesh from '../src/scene/region/floorMesh.ts';
import * as orbitControls from '../src/scene/region/orbitControls.ts';
import * as terrainOcclusion from '../src/scene/region/terrainOcclusion.ts';
import * as trackerCamera from '../src/scene/tracker/trackerCamera.ts';
import * as trackerCursor from '../src/scene/tracker/trackerCursor.ts';
import * as trackerTerrain from '../src/scene/tracker/trackerTerrain.ts';
import type { Position, Region } from '../src/model/region';
import type { FramingLayout } from '../src/scene/region/regionFraming.ts';
import * as worldTrigger from '../src/scene/world/worldTrigger.ts';
import type { WorldLabel } from '../src/scene/world/worldScene.ts';
import { layoutWorldLabels, pickWorldLabel } from '../src/components/worldCanvas/worldLabelLayout.ts';
import type { DialView, WorldView } from '../../../src/store/viewState.ts';

type PickLabel = (x: number, y: number) => string | undefined;

function importFramingLayout(t: TestContext): Promise<typeof import('../src/scene/region/framingLayout')> {
    return importModule(t, new URL('../src/scene/region/framingLayout.ts', import.meta.url), {
        '@/lib/i18n/ruby.js': { rubyParts: () => [] },
        './regionComposition': { defaultCameraDirection: floorMesh.defaultCameraDirection },
        '../../components/portal/portalArrow': { portalArrowSize: {}, projectPortalArrow: () => {} },
        '../../components/portal/portalButton.module.scss': { default: {} },
        '@/component/shared/siteShell/headBar/headbar.module.scss': { default: { glassMaterial: 'headbar' } },
    });
}

test('only reserves the suspended point detail for a destination that retains the open card', async (t) => {
    const { window } = new JSDOM(`<main data-map-ui-hidden="false">
        <div id="scene"></div>
        <div id="overlay"><div data-map-point-detail="floating" data-layer-destination-detail="123"
            data-state="open" aria-hidden="true" inert style="visibility: hidden"></div></div>
    </main>`);
    t.after(() => window.close());
    setGlobal(t, 'getComputedStyle', window.getComputedStyle);
    const { readFramingHud } = await importFramingLayout(t);
    const host = window.document.getElementById('scene')!;
    Object.defineProperties(host, { clientWidth: { value: 667 }, clientHeight: { value: 375 } });
    host.getBoundingClientRect = () => new window.DOMRect(0, 0, 667, 375);
    const detail = window.document.querySelector<HTMLElement>('[data-map-point-detail]')!;
    detail.getBoundingClientRect = () => new window.DOMRect(243, 13, 408, 287);
    const destination = { points: { '123': { position: [0, 0, 0] as Position, floor: 0 } } };
    assert.deepEqual(readFramingHud(host).occluders, []);
    assert.deepEqual(readFramingHud(host, { points: {} }).occluders, []);
    assert.deepEqual(readFramingHud(host, destination).occluders, [{ left: 236, right: 658, top: 6, bottom: 307 }]);
    detail.dataset.state = 'closed';
    assert.deepEqual(readFramingHud(host, destination).occluders, []);
    detail.dataset.state = 'open';
    detail.parentElement!.setAttribute('aria-hidden', 'true');
    assert.deepEqual(readFramingHud(host, destination).occluders, []);
});

test('sidebar-driven overlay changes leave regional framing alone while measured HUD still refits', async (t) => {
    const { window } = new JSDOM(`<main data-map-ui-hidden="false">
        <div id="scene"></div>
        <aside></aside>
        <div id="overlay"><div id="switches"></div><div data-layer-fit></div></div>
    </main>`);
    const { document } = window;
    t.after(() => window.close());
    const fonts = new window.EventTarget();
    Object.defineProperty(document, 'fonts', { value: fonts });
    setGlobal(t, 'getComputedStyle', window.getComputedStyle);
    setGlobal(t, 'MutationObserver', window.MutationObserver);
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    let timer: (() => void) | undefined;
    t.mock.method(window, 'setTimeout', (callback: () => void) => { timer = callback; return 1; });
    t.mock.method(window, 'clearTimeout', () => { timer = undefined; });
    const settleLayout = async () => {
        await Promise.resolve();
        const callback = timer;
        timer = undefined;
        callback?.();
    };
    const { readFramingHud, watchFramingLayout } = await importFramingLayout(t);
    const host = document.getElementById('scene')!;
    const sidebar = document.querySelector('aside')!;
    const overlay = document.getElementById('overlay')!;
    const switches = document.getElementById('switches')!;
    const legend = document.querySelector<HTMLElement>('[data-layer-fit]')!;
    Object.defineProperties(host, { clientWidth: { value: 1169 }, clientHeight: { value: 731 } });
    host.getBoundingClientRect = () => new window.DOMRect(0, 0, 1169, 731);
    legend.getBoundingClientRect = () => new window.DOMRect(817, 548, 336, 167);
    sidebar.getBoundingClientRect = () => new window.DOMRect(0, 0, 560, 731);
    switches.getBoundingClientRect = () => new window.DOMRect(576, 190, 50, 469);
    const refit = t.mock.fn(() => readFramingHud(host));
    const stop = watchFramingLayout(host, refit);
    t.after(stop);
    await settleLayout();
    const initial = refit.mock.calls[0].result;
    assert.deepEqual(initial, { width: 1169, height: 731, occluders: [{ left: 810, top: 541, right: 1160, bottom: 722 }] });

    sidebar.classList.add('open');
    overlay.classList.add('sidebar-open');
    overlay.style.setProperty('--sidebar-width', '560px');
    for (const element of [sidebar, overlay, switches]) {
        element.dispatchEvent(new window.Event('transitionend', { bubbles: true }));
    }
    await settleLayout();
    assert.equal(refit.mock.callCount(), 1);

    fonts.dispatchEvent(new window.Event('loadingdone'));
    await settleLayout();
    assert.deepEqual(refit.mock.calls[1].result, initial);

    legend.getBoundingClientRect = () => new window.DOMRect(737, 548, 336, 167);
    legend.dispatchEvent(new window.Event('transitionend', { bubbles: true }));
    await settleLayout();
    assert.deepEqual(refit.mock.calls[2].result?.occluders, [{ left: 730, top: 541, right: 1080, bottom: 722 }]);
});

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
            subregion, x: 400, y: 300, inDepthRange: true, visible: true, priority: 1, opacity: 1,
        }));
        return {
            mode, refresh() { onLabels(labels, 800, 600); },
            snapshotView: () => view,
            setPaused() {}, setHover() {}, setBridgeTheme() {}, readyTerrain: () => undefined, addTerrain() {}, addArea, complete() {},
            ready: Promise.resolve(new Set(regionKey === 'Valley_4' ? valley.map(({ subregion }) => subregion) : [])),
            dispose() { canvas.remove(); dispositions.push(mode + ':' + regionKey); },
        };
    };
    const styles = { default: { annotations: 'annotations', portalTarget: 'portalTarget', worldArea: 'worldArea' } };
    const portalButton = await importModule(t, new URL('../src/components/portal/PortalButton.tsx', import.meta.url), {
        '@/locale/RubyText': { RubyText: ({ text }: { text: string }) => text },
        './portalArrow': { portalArrowSize: {} },
        './portalButton.module.scss': styles,
    });
    const { WorldCanvas }: typeof import('../src/components/worldCanvas/WorldCanvas') = await importModule(t,
        new URL('../src/components/worldCanvas/WorldCanvas.tsx', import.meta.url), {
            '@/component/button/button': { SquareButton: 'button' },
            '@/locale': { useLocale: () => 'en-US', useTranslateGame: () => String, useTranslateUI: () => (key: string) => key },
            '@/locale/useFontRegion': { useFontRegion: () => undefined },
            '@/lib/i18n/ruby.js': { rubyFontText: (text: string) => text },
            '@/platform/useTheme': { useTheme: () => 'light' },
            '@/store/viewState': { default: { getState: () => ({
                getWorldView: (region: string) => poses.get(region + ':mesh'),
                getDialView: (region: string) => poses.get(region + ':dial'),
                saveWorldView,
            }) } },
            '../portal/PortalButton': portalButton,
            '@/services/map/subregionLabel': { getSubregionName: String },
            '../../scene/region/framingLayout': { readFramingLayout: () => ({}) },
            '../../model/region': { loadLandmark, loadTerrain: terrain, localName: () => '' },
            '../../model/world': { getCachedWorldManifest: () => undefined, loadWorld: async () => ({ regions }), loadWorldRelief: relief },
            '../../scene/world/worldScene': {
                createWorldScene: (host: HTMLDivElement, _regions: unknown, mode: string, regionKey: string,
                    _enter: unknown, onLabels: Parameters<typeof scene>[3], onHover: (subregion?: string) => void,
                    initial: WorldView | undefined, onViewChange: () => void, pickLabel: PickLabel) => {
                    meshCreated.push(regionKey);
                    hoverEmitters.set(mode + ':' + regionKey, onHover);
                    labelPickers.set(mode + ':' + regionKey, pickLabel);
                    return scene(host, mode, regionKey, onLabels, initial, onViewChange);
                },
            },
            '../../dial/dialScene': {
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
            './worldLabels': { worldLabels },
            '../regionCanvas/layersCanvas.module.scss': styles, './worldCanvas.module.scss': styles,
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
    async function select(mode: 'mesh' | 'dial', regionKey: string, error?: string) {
        await act(async () => root.render(createElement(WorldCanvas, { ...props, mode, regionKey, error })));
        await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
        assert.equal(host.querySelector('#map')?.getAttribute('data-world-pending'), '0');
    }
    return {
        host, window, select, onEnter, onHover, hoverEmitters, labelPickers,
        meshCreated, dialCreated, dispositions, terrain, idle, relief, loadLandmark, addArea,
        restored, changePose, saveWorldView,
    };
}

test('shows localized feedback instead of the browser fetch exception', async (t) => {
    const { host, select } = await setupWorld(t);
    await select('mesh', 'Valley_4', 'Failed to fetch');
    assert.equal(host.querySelector('[role="alert"]')?.textContent, 'Couldn’t load the map preview.');
});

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

async function createTerrainFixture(t: TestContext, reduced = false, native = false) {
    const fixture: { dispose?: () => void } = {};
    t.after(() => fixture.dispose?.());
    let now = 0;
    const frames = new Map<number, FrameRequestCallback>();
    let next = 0;
    let rendered: { eye: number[]; zoom: number; opacities: number[]; camera: THREE.OrthographicCamera } | undefined;
    const shading: ReturnType<typeof floorMesh.createWorldTerrainMaterial>[] = [];
    setGlobal(t, 'performance', { now: () => now });
    const { window } = new JSDOM('<div id="world"></div>');
    t.after(() => window.close());
    setGlobal(t, 'window', window);
    window.matchMedia = () => Object.assign(new window.EventTarget(), { matches: reduced }) as unknown as MediaQueryList;
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    setGlobal(t, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.set(++next, callback);
        return next;
    });
    setGlobal(t, 'cancelAnimationFrame', (id: number) => frames.delete(id));
    const advance = (milliseconds: number) => {
        now += milliseconds;
        const queued = [...frames.values()];
        frames.clear();
        queued.forEach((callback) => callback(now));
    };
    const idle = new Map<number, () => void>();
    setGlobal(t, 'requestIdleCallback', (callback: () => void) => {
        idle.set(++next, callback);
        return next;
    });
    setGlobal(t, 'cancelIdleCallback', (id: number) => idle.delete(id));
    let shadowUpdates = 0;
    let trigger: ReturnType<typeof worldTrigger.createWorldTrigger>;
    const rawRaycast = t.mock.fn(acceleratedRaycast);
    let terrain: THREE.BufferGeometry | undefined;
    const { createWorldScene }: typeof import('../src/scene/world/worldScene') = await importModule(t, new URL('../src/scene/world/worldScene.ts', import.meta.url), {
        three: {
            ...THREE,
            WebGLRenderer: class {
                domElement = window.document.createElement('canvas');
                shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false };
                info = { render: { triangles: 2 } };
                setPixelRatio() {}
                setSize() {}
                render(_: THREE.Scene, camera: THREE.OrthographicCamera) {
                    if (this.shadowMap.needsUpdate) shadowUpdates++;
                    rendered = { eye: camera.position.toArray(), zoom: camera.zoom,
                        opacities: shading.map(({ uniforms }) => uniforms.fadeOpacity.value), camera: camera.clone() };
                    this.shadowMap.needsUpdate = false;
                }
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
        'three-mesh-bvh': { acceleratedRaycast: rawRaycast, estimateMemoryInBytes, MeshBVH },
        '@/platform/theme': { getActiveThemeSwitch: () => undefined },
        '../../model/world': { worldElevation: () => [0, 2] },
        '../../model/elevation': elevation,
        '../region/floorMesh': { ...floorMesh, createWorldTerrainMaterial(origin: number) {
            const handle = floorMesh.createWorldTerrainMaterial(origin);
            shading.push(handle);
            return handle;
        } },
        './worldTrigger': {
            createWorldTrigger: (...args: Parameters<typeof worldTrigger.createWorldTrigger>) =>
                trigger = worldTrigger.createWorldTrigger(...args),
        },
        '../elements/mechanismPath': mechanismPath,
        '../elements/facilityScene': { createFacilityLayer: () => ({ group: new THREE.Group(), focus() {}, fade() {}, scaleDashes() {}, setBridgeColor() {}, setThemeMix() {}, dispose() {} }) },
        '../region/orbitControls': { ...orbitControls, createOrbitControls: native ? orbitControls.createOrbitControls : () => ({ target: new THREE.Vector3(), enabled: true, clearDamping() {}, update() {}, addEventListener() {}, dispose() {} }) },
        '../shared/themeBlend': { createThemeBlend: () => ({ update: () => 0, dispose() {} }) },
    });
    const host = window.document.getElementById('world') as HTMLDivElement;
    Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    return { fixture, createWorldScene, host, window, advance, shading, idle, rawRaycast, trigger: () => trigger,
        shadowUpdates: () => shadowUpdates, terrain: () => terrain, rendered: () => rendered! };
}

test('Terrain restores shadows on the next active frame or after resuming a paused scene', async (t) => {
    const { fixture, createWorldScene, host, window, advance, shadowUpdates } = await createTerrainFixture(t);
    const area = { scene: 'base', subregion: 'WL_11', regionKey: 'Wuling', bounds: { min: [0, 0, 0], max: [80, 20, 80] } } as
        import('../src/model/world').WorldRegion;
    const world = createWorldScene(host, [area], 'mesh', 'Wuling', () => {}, () => {}, () => {});
    fixture.dispose = world.dispose;
    const canvas = host.querySelector('canvas')!;
    const restore = () => canvas.dispatchEvent(new window.Event('webglcontextrestored'));
    advance(0);
    assert.equal(shadowUpdates(), 0);
    restore();
    advance(0);
    assert.equal(shadowUpdates(), 1);
    world.setPaused(true);
    restore();
    advance(0);
    assert.equal(shadowUpdates(), 1);
    world.setPaused(false);
    advance(0);
    assert.equal(shadowUpdates(), 2);
    const removeListener = t.mock.method(canvas, 'removeEventListener');
    fixture.dispose = undefined;
    world.dispose();
    assert(removeListener.mock.calls.some(({ arguments: [event] }) => event === 'webglcontextrestored'));
});

test('Terrain batches shadows and defers raw BVHs, then picks via the trigger until raw geometry is warm', async (t) => {
    const { fixture, createWorldScene, host, window, advance, idle, rawRaycast, trigger,
        shadowUpdates, terrain, shading, rendered } = await createTerrainFixture(t, false, true);
    const regions = [0, 1, 2].map((i) => ({
        scene: 'base', subregion: 'area' + i, regionKey: 'Wuling',
        bounds: { min: [100 * i, 0, 0], max: [100 * i + 80, 0, 80] },
    })) as import('../src/model/world').WorldRegion[];
    const hovered = t.mock.fn();
    const world = createWorldScene(host, regions, 'mesh', 'Wuling', () => {}, () => {}, hovered);
    fixture.dispose = world.dispose;
    const add = (i: number) => {
        const x = 100 * i;
        world.addTerrain('area' + i, { binary: 'test' + i, batches: [{ id: 0, positions: new Float32Array([
            x, 0, 0, x + 80, 0, 0, x, 0, 80, x + 80, 0, 80,
        ]), indices: new Uint16Array([0, 1, 2, 1, 3, 2]) }] });
        return terrain()!;
    };
    const first = add(0);
    const disposeGeometry = t.mock.method(first, 'dispose');
    const disposeMaterial = t.mock.method(shading[0].material, 'dispose');
    advance(0);
    assert.equal(shadowUpdates(), 1);
    trigger().flush();
    const canvas = host.querySelector('canvas')!;
    canvas.getBoundingClientRect = () => new window.DOMRect(0, 0, 800, 600);
    const point = floorMesh.projectLayerPoint([40, 0, 40], new THREE.Vector3(140, 0, 40)).project(rendered().camera);
    const move = () => canvas.dispatchEvent(new window.MouseEvent('pointermove', {
        clientX: (point.x + 1) * 400, clientY: (1 - point.y) * 300,
    }));
    move();
    advance(0);
    assert.equal(hovered.mock.calls.at(-1)?.arguments[0], 'area0');
    assert.equal(rawRaycast.mock.callCount(), 0);

    const controller = new AbortController();
    const arrived = world.enter('area1', controller.signal);
    const second = add(1);
    advance(45);
    const third = add(2);
    world.complete();
    advance(45);
    assert.equal(shadowUpdates(), 1);
    assert.equal(idle.size, 0);
    assert.equal(trigger().has('area1'), false);
    assert.equal(first.boundsTree, undefined);
    controller.abort();
    assert.deepEqual(await arrived, { status: 'aborted' });
    const [id, warm] = [...idle][0];
    idle.delete(id);
    warm();
    assert(second.boundsTree, 'the active destination jumps to the front of the warm queue');
    assert.equal(first.boundsTree, undefined);
    assert.equal(third.boundsTree, undefined);
    advance(0);
    assert.equal(shadowUpdates(), 2);
    const [nextId, nextWarm] = [...idle][0];
    idle.delete(nextId);
    nextWarm();
    assert(first.boundsTree);
    const fallback = t.mock.method(trigger(), 'pick');
    move();
    advance(0);
    assert.equal(rawRaycast.mock.callCount(), 1);
    assert.equal(fallback.mock.callCount(), 0);
    fixture.dispose = undefined;
    world.dispose();
    assert.equal(idle.size, 0);
    assert.equal(disposeGeometry.mock.callCount(), 1);
    assert.equal(disposeMaterial.mock.callCount(), 1);
});

test('a quick overview return reuses only CPU terrain and restores colors, then drops data on pagehide', async (t) => {
    const { createWorldScene, host, window, terrain, idle } = await createTerrainFixture(t);
    setGlobal(t, 'document', window.document);
    Object.defineProperty(window.document, 'hidden', { value: false });
    const area = { scene: 'base', subregion: 'WL_11', regionKey: 'Wuling', terrain: { binary: 'mesh' },
        bounds: { min: [0, 0, 0], max: [80, 20, 80] }, elevation: [0, 20] } as import('../src/model/world').WorldRegion;
    const mount = (region = area) => createWorldScene(host, [region], 'mesh', 'Wuling', () => {}, () => {}, () => {});
    const source = { binary: 'mesh', batches: [{ id: 0, positions: new Float32Array([0, 1, 0, 80, 1, 0, 0, 1, 80]),
        indices: new Uint16Array([0, 1, 2]) }] };
    const first = mount();
    first.addTerrain(area.subregion, source);
    const original = terrain()!;
    const disposed = t.mock.method(original, 'dispose');
    const colors = () => Array.from(terrain()!.getAttribute('color').array);
    const normalized = colors();
    const [id, warm] = [...idle][0];
    idle.delete(id);
    warm();
    const tree = original.boundsTree;
    assert(tree);
    first.setNormalizedElevation(false);
    assert.notDeepEqual(colors(), normalized);
    first.dispose();
    assert.equal(host.querySelector('canvas'), null);

    const next = mount();
    const cached = next.readyTerrain(area.subregion);
    assert.equal(cached?.batches, source.batches);
    next.addTerrain(area.subregion, cached!);
    assert.equal(terrain()?.boundsTree, tree);
    assert.equal(idle.size, 0);
    first.dispose();
    assert.equal(disposed.mock.callCount(), 1, 'an old owner cannot release the new renderer’s buffers');
    assert.deepEqual(colors(), normalized);
    next.dispose();
    window.dispatchEvent(new window.Event('pagehide'));
    const fresh = mount();
    assert.equal(fresh.readyTerrain(area.subregion), undefined);
    fresh.addTerrain(area.subregion, source);
    fresh.dispose();
    const replacement = mount({ ...area, elevation: [0, 100] });
    assert.equal(replacement.readyTerrain(area.subregion), undefined, 'a new catalog must have its own placement and elevation');
    replacement.dispose();
});

test('World terrain uses the combined vertex count for index width and offsets reflected triangles', async (t) => {
    const { createWorldScene, host, terrain: readTerrain } = await createTerrainFixture(t);
    const area = { scene: 'base', subregion: 'WL_11', regionKey: 'Wuling', bounds: { min: [0, 0, 0], max: [2, 2, 2] } } as
        import('../src/model/world').WorldRegion;
    for (const count of [65535, 65536]) {
        const scene = createWorldScene(host, [area], 'mesh', 'Wuling', () => {}, () => {}, () => {});
        try {
            scene.addTerrain('WL_11', { binary: 'fixture', batches: [
                { id: 1, positions: new Float32Array((count - 3) * 3), indices: new Uint16Array([0, 1, 2]) },
                { id: 2, positions: new Float32Array([0, 0, 0, 0, 0, 2, 2, 0, 0]), indices: new Uint16Array([0, 1, 2]) },
            ] });
            const terrain = readTerrain();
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

for (const reduced of [false, true]) {
    test(`Terrain hover and camera handoffs respect reduced motion=${reduced}`, async (t) => {
        const { fixture, createWorldScene, host, window, advance, shading, rendered } = await createTerrainFixture(t, reduced);
        const regions = [0, 1].map((i) => ({
            scene: 'base', subregion: 'area' + i, regionKey: 'Wuling',
            bounds: { min: [i * 100, 0, 0], max: [80 + i * 100, 20, 80] },
        })) as import('../src/model/world').WorldRegion[];
        let pickLabel: string | undefined = 'area0';
        let labelOpacity = 1;
        const scene = createWorldScene(host, regions, 'mesh', 'Wuling', () => {}, (labels) => {
            labelOpacity = labels[1].opacity;
        }, () => {}, undefined, undefined, () => pickLabel);
        fixture.dispose = scene.dispose;
        for (const { subregion, bounds: { min: [x] } } of regions) scene.addTerrain(subregion, {
            binary: subregion,
            batches: [{ id: 0, positions: new Float32Array([x, 0, 0, x + 80, 0, 0, x, 0, 80]),
                indices: new Uint16Array([0, 1, 2]) }],
        });
        const canvas = host.querySelector('canvas')!;
        canvas.getBoundingClientRect = () => new window.DOMRect(0, 0, 800, 600);
        canvas.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 400, clientY: 300 }));
        advance(0);
        advance(90);
        assert.equal(shading[0].uniforms.hover.value, reduced ? 1 : .5);
        assert.equal(shading[1].uniforms.dim.value, reduced ? 1 : .5);
        assert.equal(labelOpacity, reduced ? .6 : .8);
        advance(90);
        assert.equal(shading[0].uniforms.hover.value, 1);
        pickLabel = undefined;
        canvas.dispatchEvent(new window.Event('pointerleave'));
        const overview = scene.snapshotView()!;
        const targetCamera = { eye: [60, 90, -30], target: [40, 12, 40], height: 55 } as const;
        const view = { eye: [...targetCamera.eye], target: [...targetCamera.target], height: targetCamera.height } satisfies
            import('../../../src/store/viewState').LayerCamera;
        const controller = new AbortController();
        if (!reduced) {
            const pending = scene.enter('area0', controller.signal, { targetCamera: view });
            advance(210);
            assert.equal(shading[1].uniforms.fadeOpacity.value, .5);
            controller.abort();
            assert.deepEqual(await pending, { status: 'aborted' });
            assert.equal(shading[1].uniforms.fadeOpacity.value, 1);
        }
        const entered = scene.enter('area0', new AbortController().signal, { targetCamera: view });
        advance(420);
        const arrival = await entered;
        assert.equal(arrival.status, 'finished');
        if (arrival.status !== 'finished') return;
        assert(Math.abs(arrival.view.height - view.height) < 1e-8);
        for (const key of ['eye', 'target'] as const) {
            assert(arrival.view[key].every((value, i) => Math.abs(value - view[key][i]) < 1e-8));
        }
        assert.equal(shading[1].uniforms.fadeOpacity.value, 0);
        const enteredFrame = rendered();
        scene.leaveFrom('area0', view, overview);
        if (reduced) assert.equal(rendered().zoom, overview.zoom, 'reduced motion paints the overview synchronously');
        if (!reduced) {
            const seed = rendered();
            for (const [i, value] of seed.eye.entries()) assert(Math.abs(value - enteredFrame.eye[i]) < 1e-9);
            assert.equal(seed.zoom, enteredFrame.zoom);
            assert.equal(seed.opacities[1], 0);
            advance(230);
            assert.equal(shading[1].uniforms.fadeOpacity.value, .5);
        }
        advance(460);
        assert.equal(shading[1].uniforms.fadeOpacity.value, 1);
        const returned = scene.snapshotView()!;
        assert(Math.abs(returned.zoom - overview.zoom) < 1e-9);
        assert(returned.eye!.every((value, i) => Math.abs(value - overview.eye![i]) < 1e-9));
    });
}

async function mountRegion(t: TestContext, host: HTMLDivElement, region: Region, layout?: () => FramingLayout) {
    const { ownerDocument } = host;
    setGlobal(t, 'matchMedia', ownerDocument.defaultView!.matchMedia);
    setGlobal(t, 'devicePixelRatio', 1);
    setGlobal(t, 'getComputedStyle', ownerDocument.defaultView!.getComputedStyle);
    const noop = () => {};
    const { createScene }: typeof import('../src/scene/region/scene') = await importModule(t, new URL('../src/scene/region/scene.ts', import.meta.url), {
        three: { ...THREE, WebGLRenderer: class {
            domElement = ownerDocument.createElement('canvas');
            shadowMap = {};
            info = { render: { calls: 1 } };
            getPixelRatio() { return 1; }
            getContext() { return { isContextLost: () => false }; }
            setSize() {}
            render(_: THREE.Scene, camera: THREE.Camera) { camera.updateMatrixWorld(); }
            dispose() {}
            forceContextLoss() {}
        } },
        '@/platform/theme': { getActiveThemeSwitch: () => undefined },
        '@/store/uiPrefs': { useUiPrefsStore: { subscribe: () => noop } },
        '@/services/map/core/canvas/canvasSpriteBatch': { CanvasSpriteBatch: {} },
        '../../model/region': { loadLandmark: noop },
        '../elements/landmarkScene': { createLandmark: noop },
        '../elements/facilityScene': { createFacilityLayer: () => ({ group: new THREE.Group(), focus: noop,
            fade: noop, scaleDashes: noop, setThemeMix: noop, dispose: noop }) },
        './floorMesh': floorMesh,
        '../elements/mechanismScene': { createMechanismLayer: noop },
        './terrainOcclusion': terrainOcclusion,
        '../tracker/trackerTerrain': trackerTerrain,
        '../../components/portal/portalArrow': { createPortalProjection: noop, projectPortalArrow: noop },
        './orbitControls': orbitControls,
        '../elements/behaviorLayer': { createBehaviorLayer: () => ({ group: new THREE.Group(), resize: noop, fade: noop,
            set: () => false, update: () => false, dispose: noop }) },
        '../tracker/trackerCamera': trackerCamera,
        '../tracker/trackerCursor': trackerCursor,
        '../shared/themeBlend': { createThemeBlend: () => ({ update: () => 0, dispose: noop }) },
    });
    return createScene(host, region, noop, () => ({ left: 0, bottom: 0 }), false, undefined, undefined, layout);
}

test('native orbit controls preserve Wuling-scale projections in both directions', async (t) => {
    const { fixture, createWorldScene, host, window, advance, rendered } = await createTerrainFixture(t, false, true);
    const bounds = { min: [-2600, -200, -1800], max: [2600, 560, 1800] } satisfies
        import('../src/model/world').WorldRegion['bounds'];
    const region = { scene: 'map02', subregion: 'WL_1', regionKey: 'Wuling', bounds } as import('../src/model/world').WorldRegion;
    let clicked: string | undefined;
    const world = createWorldScene(host, [region], 'mesh', 'Wuling', (subregion) => { clicked = subregion; }, () => {},
        () => {}, undefined, undefined, () => 'WL_1');
    fixture.dispose = world.dispose;
    world.paint();
    const overview = world.snapshotView()!;
    assert.equal(world.zoom.getMaxZoom(), Math.log2(14));
    const target = [240, 70, -310] as const;
    const heading = new THREE.Vector3().setFromSphericalCoords(320, .12, 1.7);
    const source = (point: THREE.Vector3) => floorMesh.unprojectLayerPoint(point, new THREE.Vector3());
    const authored = { target: [...target], eye: source(floorMesh.projectLayerPoint([...target], new THREE.Vector3()).add(heading)),
        height: 50 } satisfies import('../../../src/store/viewState').LayerCamera;
    const controller = new AbortController();
    const entered = world.enter('WL_1', controller.signal, { targetCamera: authored });
    advance(210);
    const terrainCanvas = host.querySelector('canvas')!;
    terrainCanvas.getBoundingClientRect = () => new window.DOMRect(0, 0, 800, 600);
    for (const type of ['pointerdown', 'pointerup']) {
        const event = new window.MouseEvent(type, { button: 0, clientX: 400, clientY: 300 });
        terrainCanvas.dispatchEvent(Object.assign(event, { pointerId: 3, pointerType: 'mouse' }));
    }
    assert.equal(clicked, 'WL_1', 'area pointer events reach the controller during a flight');
    advance(210);
    const arrival = await entered;
    assert.equal(arrival.status, 'finished');
    if (arrival.status !== 'finished') return;
    assert(Math.abs(arrival.view.height - 50) < 1e-8, 'serialized height matches the actual intended framing');
    assert(rendered().zoom > 14);
    const terrainEnd = rendered().camera;

    const regionHost = window.document.createElement('div');
    Object.defineProperties(regionHost, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    const detail = await mountRegion(t, regionHost, {
        ...region, level: 'map02_lv001', floors: [{ number: 1, id: 0, names: {} }],
        elevation: [bounds.min[1], bounds.max[1]], connections: [], portals: [],
        batches: [{ id: 0, positions: new Float32Array([...bounds.min, ...bounds.max, 2600, 100, -1800]),
            indices: new Uint16Array([0, 1, 2]) }],
    } as Region);
    fixture.dispose = () => { detail.dispose(); world.dispose(); };
    detail.open(undefined, arrival.view, { reveal: true });
    detail.paint();
    const points: Position[] = [[240, 70, -310], [260, 76, -325], [236, 63, -300]];
    const boardOrigin = new THREE.Vector3(0, bounds.min[1], 0);
    const assertContinuity = (camera: THREE.Camera) => {
        for (const point of points) {
            const a = floorMesh.projectLayerPoint(point, boardOrigin).project(camera);
            const b = detail.project(detail.world(point));
            assert(Math.abs(a.x - b.x) < 1e-8 && Math.abs(a.y - b.y) < 1e-8, JSON.stringify({ a, b }));
        }
    };
    assertContinuity(terrainEnd);
    const leaving = world.leaveFrom('WL_1', detail.snapshotLiveCamera(), overview);
    assertContinuity(rendered().camera);
    advance(460);
    assert.equal(await leaving, 'finished');
    const interrupted = world.enter('WL_1', controller.signal, { targetCamera: authored });
    advance(100);
    controller.abort();
    assert.deepEqual(await interrupted, { status: 'aborted' });
    world.paint();
    assert.equal(rendered().zoom, overview.zoom);
    assert.equal(world.zoom.dragging.enabled(), true);
});

test('Mesh Overview entry uses the level direction and includes off-mesh portals', async (t) => {
    const { fixture, createWorldScene, host, rendered } = await createTerrainFixture(t, true, true);
    const region = {
        scene: 'map02', regionKey: 'Wuling', subregion: 'WL_10', level: 'map02_lv010',
        bounds: { min: [-200, 0, -200], max: [200, 60, 200] }, portals: [[725, 125, -330], [-600, 0, 500]],
    } as import('../src/model/world').WorldRegion;
    const world = createWorldScene(host, [region], 'mesh', 'Wuling', () => {}, () => {}, () => {});
    fixture.dispose = world.dispose;
    const entry = await world.enter(region.subregion, new AbortController().signal);
    assert.equal(entry.status, 'finished');
    const { camera } = rendered();
    const direction = new THREE.Vector3(-.3829, .7359, 1).normalize();
    assert(camera.getWorldDirection(new THREE.Vector3()).negate().distanceTo(direction) < 1e-8);
    for (const portal of region.portals!) {
        const point = floorMesh.projectLayerPoint(portal, new THREE.Vector3()).project(camera);
        assert(point.toArray().every((value) => Math.abs(value) <= 1), JSON.stringify(point.toArray()));
    }
});

for (const reduced of [false, true]) {
    test(`automatic Mesh handoff matches regional composition with reducedMotion=${reduced}`, async (t) => {
        const { fixture, createWorldScene, host, window, advance, rendered } = await createTerrainFixture(t, reduced, true);
        const bounds = { min: [-200, 0, -200], max: [200, 60, 200] };
        const area = { scene: 'map02', regionKey: 'Wuling', subregion: 'WL_1', level: 'map02_lv001', bounds } as
            import('../src/model/world').WorldRegion;
        const region = {
            ...area, floors: [{ number: 1, id: 0, names: {} }], elevation: [0, 60], connections: [], portals: [],
            batches: [{ id: 0, positions: new Float32Array([...bounds.min, ...bounds.max, 200, 30, -200]),
                indices: new Uint16Array([0, 1, 2]) }],
        } as Region;
        // Change policy during a normal flight. Reduced motion already uses the current desktop layout.
        let compact = false;
        const layout = () => ({ width: 800, height: 600, compact, portals: new Map(),
            occluders: [{ top: 160, bottom: 480, left: 0, right: 260 }] });
        const world = createWorldScene(host, [area], 'mesh', 'Wuling', () => {}, () => {}, () => {},
            undefined, undefined, undefined, (loaded) => {
                assert.equal(loaded, region);
                return layout();
            });
        fixture.dispose = world.dispose;
        const arrival: Position = [140, 30, -130];
        const pending = world.enter(area.subregion, new AbortController().signal, { region, arrival });
        if (!reduced) {
            advance(210);
            compact = true;
            advance(210);
        }
        const entered = await pending;
        assert.equal(entered.status, 'finished');
        assert.equal(entered.view.automatic, true);
        const end = rendered().camera;
        const regionHost = window.document.createElement('div');
        Object.defineProperties(regionHost, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
        const detail = await mountRegion(t, regionHost, region, layout);
        fixture.dispose = () => { detail.dispose(); world.dispose(); };
        detail.open(arrival, entered.view, { reveal: true });
        const point: Position = [100, 30, -100];
        const projected = floorMesh.projectLayerPoint(point, new THREE.Vector3()).project(end);
        const first = detail.project(detail.world(point));
        assert(Math.hypot(first.x - projected.x, first.y - projected.y) < 1e-8);
        detail.refitDefault();
        const refitted = detail.project(detail.world(point));
        assert(Math.hypot(first.x - refitted.x, first.y - refitted.y) < 1e-8);
        assert(Math.abs(detail.snapshotLiveCamera().height - entered.view.height) < 1e-8);
    });
}

test('the legacy Zenith pose refits its selected floor and stores the compressed camera frame', async (t) => {
    const { fixture, host } = await createTerrainFixture(t, true, true);
    const region = {
        level: 'indie_dg007', regionKey: 'Wuling', subregion: 'WL_4', scene: 'indie_dg007', elevation: [0, 2170],
        floors: [0, 1].map((id) => ({ number: id, id, names: {} })),
        connections: [], portals: [],
        batches: [0, 2170].map((y, id) => ({ id, positions: new Float32Array([0, y, 0, 200, y, 200, 200, y, -200]),
            indices: new Uint16Array([0, 1, 2]) })),
    } as Region;
    const detail = await mountRegion(t, host, region);
    fixture.dispose = detail.dispose;
    const initial = detail.snapshotLiveCamera();
    const legacy = { eye: [2000, 1900, 2000], target: [80, 1030, 10], height: 5000, floor: 1, cameraFrameVersion: 0,
        overview: { eye: [2100, 1900, 2100], target: [85, 1030, 15], height: 5200 } } as
        import('../../../src/store/viewState').LayerView;
    detail.restore(legacy);
    const migrated = detail.snapshotRememberedView()!;
    assert.equal(migrated.level, region.level);
    assert.equal(migrated.view.floor, 1);
    assert.equal(migrated.view.cameraFrameVersion, 1);
    assert(Math.abs(migrated.view.target[1] - 2170) < 1);
    assert(migrated.view.height < initial.height);
    assert.deepEqual(migrated.view.overview, initial);

    const current = { ...migrated.view, height: 90 };
    detail.restore(current);
    assert(Math.abs(detail.snapshotLiveCamera().height - current.height) < 1e-8);
    detail.restore({ ...legacy, floor: null });
    assert.equal(detail.snapshotRememberedView()?.view.automatic, true);
    assert.deepEqual(detail.snapshotLiveCamera(), initial);
});

test('legacy Terrain zoom preserves the old unscaled orthographic framing', async (t) => {
    const { fixture, createWorldScene, host, rendered } = await createTerrainFixture(t, true, true);
    const box = { min: [-100, 0, -200], max: [100, 360, 200] };
    const region = { scene: 'base', subregion: 'WL_1', regionKey: 'Wuling', bounds: box } as import('../src/model/world').WorldRegion;
    const world = createWorldScene(host, [region], 'mesh', 'Wuling', () => {}, () => {}, () => {},
        { target: [0, 120, 0], zoom: 2 });
    fixture.dispose = world.dispose;
    world.paint();
    const { camera } = rendered();
    assert(Math.abs((camera.top - camera.bottom) / camera.zoom - Math.hypot(200, 360, 400) / 2) < 1e-8);
    const snapshot = world.snapshotView()!;
    assert.deepEqual(snapshot.target, [0, 192, 0]);
    assert.equal(snapshot.version, 2);
});

test('a pointer released outside during a Terrain flight cannot block later area taps', async (t) => {
    const { fixture, createWorldScene, host, window } = await createTerrainFixture(t);
    const region = { scene: 'base', subregion: 'WL_1', regionKey: 'Wuling',
        bounds: { min: [0, 0, 0], max: [100, 10, 100] } } as import('../src/model/world').WorldRegion;
    const selected: string[] = [];
    const world = createWorldScene(host, [region], 'mesh', 'Wuling', (area) => selected.push(area), () => {}, () => {},
        undefined, undefined, () => 'WL_1');
    fixture.dispose = world.dispose;
    const canvas = host.querySelector('canvas')!;
    canvas.getBoundingClientRect = () => new window.DOMRect(0, 0, 800, 600);
    const pointer = (target: EventTarget, type: string, pointerId: number) => target.dispatchEvent(Object.assign(
        new window.MouseEvent(type, { bubbles: true, button: 0, clientX: 400, clientY: 300 }), { pointerId, pointerType: 'touch' }));
    const tap = (id: number) => { pointer(canvas, 'pointerdown', id); pointer(canvas, 'pointerup', id); };
    const departure = new AbortController();
    const entered = world.enter('WL_1', departure.signal);
    assert.equal(world.zoom.dragging.enabled(), false);
    pointer(canvas, 'pointerdown', 1);
    pointer(window.document.body, 'pointerup', 1);
    departure.abort();
    assert.deepEqual(await entered, { status: 'aborted' });
    tap(2);
    assert.deepEqual(selected, ['WL_1']);

    const second = new AbortController();
    const entering = world.enter('WL_1', second.signal);
    pointer(canvas, 'pointerdown', 3);
    pointer(window.document.body, 'pointercancel', 3);
    tap(4);
    assert.deepEqual(selected, ['WL_1', 'WL_1'], 'window cancellation clears the pointer even before an abort');
    pointer(canvas, 'pointerdown', 5);
    world.setPaused(true);
    assert.deepEqual(await entering, { status: 'aborted' });
    world.setPaused(false);
    tap(6);
    assert.deepEqual(selected, ['WL_1', 'WL_1', 'WL_1']);
});
