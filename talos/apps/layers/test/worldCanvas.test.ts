import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { importModule, setGlobal } from './importModule.ts';

test('Global Overview only creates selected scenes and retains them within the current region', async (t) => {
    const { window } = new JSDOM('<div id="root"></div>');
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    const idle = t.mock.fn((callback: () => void) => window.setTimeout(callback, 0));
    setGlobal(t, 'requestIdleCallback', idle);
    setGlobal(t, 'cancelIdleCallback', (timer: number) => window.clearTimeout(timer));
    const regions = [
        { regionKey: 'Wuling', subregion: 'WL_11', level: 'map02_lv011', terrain: {}, names: {} },
        { regionKey: 'Valley_4', subregion: 'VL_01', level: 'map01_lv001', terrain: {}, names: {} },
        { regionKey: 'Weekraid', subregion: 'ES_01', level: 'dung01_wrdg001', terrain: {}, names: {} },
    ];
    const meshCreated: string[] = [];
    const dialCreated: string[] = [];
    const dispositions: string[] = [];
    const relief = t.mock.fn(async () => new Map(regions.map(({ subregion }) => [subregion, {}])));
    const terrain = t.mock.fn(async () => ({}));
    const scene = (mode: string, regionKey: string) => ({
        mode, refresh() {}, setPaused() {}, setHover() {}, setBridgeTheme() {}, addTerrain() {}, addArea() {}, complete() {},
        ready: Promise.resolve(new Set()),
        dispose() { dispositions.push(mode + ':' + regionKey); },
    });
    const { WorldCanvas }: typeof import('../src/WorldCanvas') = await importModule(t,
        new URL('../src/WorldCanvas.tsx', import.meta.url), {
            '@/component/button/button': { SquareButton: 'button' },
            '@/locale': { useLocale: () => 'en-US', useTranslateUI: () => (key: string) => key },
            '@/locale/useFontRegion': { useFontRegion: () => undefined },
            '@/lib/i18n/ruby.js': { rubyFontText: (text: string) => text },
            '@/platform/useTheme': { useTheme: () => 'light' },
            './PortalButton': { PortalButton: () => null },
            './region': { loadLandmark: async () => undefined, loadTerrain: terrain, localName: () => '' },
            './world': { loadWorld: async () => ({ regions }), loadWorldRelief: relief },
            './worldScene': {
                createWorldScene: (_host: unknown, _regions: unknown, mode: string, regionKey: string) => {
                    meshCreated.push(regionKey);
                    return scene(mode, regionKey);
                },
            },
            './dialScene': {
                createDialScene: (_host: unknown, _regions: unknown, regionKey: string) => {
                    dialCreated.push(regionKey);
                    return scene('dial', regionKey);
                },
            },
            './worldLabelLayout': { layoutWorldLabels: () => [] },
            './worldLabels': { worldLabels: { 'en-US': ['', '', 'Terrain', 'Diorama', 'Retry'] } },
            './layers.module.scss': { default: {} },
        });
    const host = window.document.getElementById('root')!;
    const root = createRoot(host);
    t.after(() => {
        root.unmount();
        window.close();
    });
    const props = { busy: false, onEnter() {}, onScene() {}, onRegions() {}, onHover() {} };
    async function select(mode: 'mesh' | 'dial', regionKey: string) {
        await act(async () => root.render(createElement(WorldCanvas, { ...props, mode, regionKey })));
        await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
        assert.equal(host.querySelector('#map')?.getAttribute('data-world-pending'), '0');
    }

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
    await select('dial', 'Weekraid');
    assert.deepEqual(meshCreated, ['Wuling', 'Valley_4']);
    assert.deepEqual(dialCreated, ['Wuling', 'Valley_4', 'Weekraid']);
    assert.ok(dispositions.includes('mesh:Valley_4'));

    await select('mesh', 'Wuling');
    assert.deepEqual(meshCreated, ['Wuling', 'Valley_4', 'Wuling']);
    assert.deepEqual(dialCreated, ['Wuling', 'Valley_4', 'Weekraid']);
});
