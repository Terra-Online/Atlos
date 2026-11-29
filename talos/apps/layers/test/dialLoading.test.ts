import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { DoubleSide, Group, Matrix3, Mesh, OrthographicCamera, PlaneGeometry, ShaderMaterial, Vector2, Vector3 } from 'three';
import { importModule, setGlobal } from './importModule.ts';

const loaderUrl = new URL('../.dial-runtime/loader.js', import.meta.url);
const missingRuntime = existsSync(loaderUrl) ? false : 'Run dial:prepare to generate the licensed runtime modules';
const binary = 'region01-000000000000.bin';
const panelFiles = ['index.json', 'scene.json', 'materials.json'];
const catalog = {
    binary, entries: [['1', 'mesh', [9, null, null, null, null, null, 3], [{ indexCount: 3 }]]],
    scene: { bundles: [] }, materials: {}, textures: {},
};
const regions = [1, 2, 3, 5, 6, 7].map((id) => ({
    level: 'map01_lv00' + id, subregion: 'VL_' + id,
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
}));

async function setup(t: TestContext, response: Response) {
    const { loadAssets } = await import(loaderUrl.href);
    const panel = Promise.withResolvers<void>();
    const meshBytes = Promise.withResolvers<Response>();
    const lifetime = new AbortController();
    const requests: { file: string; signal: AbortSignal }[] = [];
    setGlobal(t, 'window', Object.assign(new EventTarget(), { location: { origin: 'https://layers.example' } }));
    t.mock.method(globalThis, 'fetch', (input: string, { signal }: { signal: AbortSignal }) => {
        const file = new URL(input).pathname.split('/').pop()!;
        requests.push({ file, signal });
        if (panelFiles.includes(file)) return panel.promise.then(() => Response.json({}));
        if (file === 'atlos-valley.json') return Promise.resolve(response);
        assert.equal(file, binary);
        return meshBytes.promise;
    });
    const mount = t.mock.fn((assets) => {
        const panel = new Group(), model = new Group(), buildings = new Group(), grounds = new Group();
        panel.add(model);
        model.add(buildings, grounds);
        if (assets.nativeRegion) {
            for (const { level } of regions) {
                for (const [group, suffix] of [[grounds, 'ground'], [buildings, 'building']] as const) {
                    const mesh = new Mesh(new PlaneGeometry());
                    mesh.name = level + '_' + suffix + '(Clone)';
                    mesh.position.x = -455 + Number(level.at(-1)) - 1;
                    group.add(mesh);
                }
            }
        }
        return {
            built: { panel, buildings, grounds, nativeRegion: assets.nativeRegion, stats: { terrainMats: [
                { mat: { defines: { _USE_BUILDING: 1 } } },
                { mat: { defines: { _USE_CONTOUR: 1 } } },
            ] } },
            materials: { M_GreatWall: {}, M_countor_map02: {} },
            createMaterial: () => ({ dispose() {} }),
        };
    });
    const fits: Array<(aspect: number) => void> = [];
    const state = { size: 750, maxSize: 750, center: new Vector2(140, 303.5) };
    const { createDialRuntime } = await importModule(t, new URL('../dial/bridge.js', import.meta.url), {
        './engine.js': {
            createEngine(_canvas: unknown, assetUrl: (file: string) => string, regionKey: string) {
                const { signal } = lifetime;
                return {
                    ready: loadAssets(assetUrl, signal, regionKey).then(mount),
                    signal, state,
                    bindLimit() {}, bindFrame() {}, requestRender() {},
                    bindViewportFit: (fit: (aspect: number) => void) => fits.push(fit),
                    dispose: () => lifetime.abort(),
                };
            },
        },
    });
    return { createDialRuntime, panel, meshBytes, requests, mount, state, fits, signal: lifetime.signal };
}

test('Valley starts the native pack alongside panel requests and configures all six native areas once loaded', { skip: missingRuntime }, async (t) => {
    const { createDialRuntime, panel, meshBytes, requests, mount, signal, state, fits } = await setup(t, Response.json(catalog));
    const runtime = createDialRuntime(new EventTarget(), '/dial/', 'Valley_4');
    await setImmediate();
    assert.deepEqual(requests.map(({ file }) => file), [...panelFiles, 'atlos-valley.json', binary]);
    assert.ok(requests.every((request) => request.signal === signal));
    assert.equal(mount.mock.callCount(), 0);

    panel.resolve();
    meshBytes.resolve(new Response(new ArrayBuffer(48)));
    const overview = await runtime.ready;
    const expected = regions.map(({ subregion }) => subregion);
    assert.deepEqual(await overview.configure(regions, {}), expected);
    assert.deepEqual(await overview.configure(regions, {}), expected);
    assert.equal(requests.length, 5);
    assert.equal(mount.mock.callCount(), 1);
    fits[0](16 / 9);
    assert.equal(state.size, 750);
    fits[0](0.5);
    assert.ok(state.size >= 1190 && state.size < 1200);
    fits[0](16 / 9);
    assert.equal(state.size, 750);
    runtime.dispose();
    assert.equal(signal.aborted, true);
});

test('disposing while the Valley pack is pending prevents mounting', { skip: missingRuntime }, async (t) => {
    const { createDialRuntime, panel, meshBytes, signal, mount } = await setup(t, Response.json(catalog));
    const runtime = createDialRuntime(new EventTarget(), '/dial/', 'Valley_4');
    await setImmediate();
    runtime.dispose();
    panel.resolve();
    meshBytes.resolve(new Response(new ArrayBuffer(48)));
    await assert.rejects(runtime.ready, { name: 'AbortError' });
    assert.equal(signal.aborted, true);
    assert.equal(mount.mock.callCount(), 0);
});

test('an early Valley catalog failure rejects readiness even while panel requests are pending', { skip: missingRuntime }, async (t) => {
    const { createDialRuntime, panel } = await setup(t, new Response(null, { status: 503 }));
    const runtime = createDialRuntime(new EventTarget(), '/dial/', 'Valley_4');
    await assert.rejects(runtime.ready, /atlos-valley.json returned HTTP 503/);
    runtime.dispose();
    panel.resolve();
});

test('a null Valley catalog falls back to relief, and other regions only fetch common assets', { skip: missingRuntime }, async (t) => {
    const { createDialRuntime, panel, requests } = await setup(t, Response.json(null));
    const valley = createDialRuntime(new EventTarget(), '/dial/', 'Valley_4');
    panel.resolve();
    assert.deepEqual(await (await valley.ready).configure(regions, {}), []);
    assert.deepEqual(requests.map(({ file }) => file), [...panelFiles, 'atlos-valley.json']);

    requests.length = 0;
    const other = createDialRuntime(new EventTarget(), '/dial/', 'Weekraid');
    assert.deepEqual(await (await other.ready).configure([], {}), []);
    assert.deepEqual(requests.map(({ file }) => file), panelFiles);
    other.dispose();
});

test('Diorama picks a passive label before the terrain and keeps mesh hover outside the label', { skip: missingRuntime }, async (t) => {
    const lifetime = new AbortController();
    const panel = new Group(), modelRoot = new Group(), buildings = new Group(), grounds = new Group();
    panel.position.set(140, 303.5, -130);
    modelRoot.position.set(-40, 20, 10);
    modelRoot.scale.setScalar(15);
    panel.add(modelRoot);
    modelRoot.add(buildings, grounds);
    panel.updateMatrixWorld(true);
    const nativeGround = new Mesh(new PlaneGeometry());
    nativeGround.name = 'map02_lv001_ground(Clone)';
    const nativeBuilding = new Mesh(new PlaneGeometry());
    nativeBuilding.name = 'map02_lv001_building(Clone)';
    grounds.add(nativeGround);
    buildings.add(nativeBuilding);

    const makeMat = () => new ShaderMaterial({
        side: DoubleSide,
        uniforms: {
            uWorldNormalMat: { value: new Matrix3() }, _Lightness: { value: 1 }, _Alpha: { value: 1 },
            _HeightInterval: { value: 1 }, _TerrainNormalSmoothness: { value: 0 },
        },
    });
    const buildingTemplate = makeMat();
    buildingTemplate.defines._USE_BUILDING = 1;
    const contourTemplate = makeMat();
    contourTemplate.defines._USE_CONTOUR = 1;

    const camera = new OrthographicCamera(-1000, 1000, 1000, -1000, 1, 20000);
    camera.position.set(140, 303.5, 10000);
    camera.lookAt(140, 303.5, -130);
    camera.updateMatrixWorld(true);
    const canvas = Object.assign(new EventTarget(), {
        style: { cursor: '' }, clientWidth: 1000, clientHeight: 1000,
        getBoundingClientRect() { return { left: 65, top: 40, width: 800, height: 800 }; },
    });
    const state = { size: 750, maxSize: 750, center: new Vector2(140, 303.5), drag: false, rotate: false, orbitPitch: 0, orbitYaw: 0 };
    const { createDialRuntime } = await importModule(t, new URL('../dial/bridge.js', import.meta.url), {
        './engine.js': {
            createEngine: () => ({
                ready: Promise.resolve({
                    built: { panel, buildings, grounds, nativeRegion: 'Wuling', stats: { terrainMats: [
                        { mat: buildingTemplate }, { mat: contourTemplate },
                    ] } },
                    picking: { hover: () => null, setHover() {} },
                    parallax: { setManualOrbit() {} },
                    materials: {}, createMaterial: makeMat, shared: {},
                }),
                signal: lifetime.signal, camera, state, viewport: { width: 1000, height: 1000 },
                navigation: { cancel() {}, isSingleOrbit: () => true }, resize() {},
                bindLimit() {}, bindFrame() {}, bindViewportFit() {}, requestRender() {},
                queueHover: (fn: () => void) => fn(), refreshNormalMats() {}, setParallax() {}, lockParallax() {},
                setPaused() {}, warmRender: () => Promise.resolve(), dispose: () => lifetime.abort(),
            }),
        },
    });

    setGlobal(t, 'window', Object.assign(new EventTarget(), { location: { origin: 'https://layers.example' } }));
    const runtime = createDialRuntime(canvas, '/dial/', 'Wuling');
    t.after(runtime.dispose);
    const overview = await runtime.ready;
    const hovered = t.mock.fn<(subregion?: string) => void>();
    const entered = t.mock.fn<(subregion: string) => void>();
    const nativeEntry = { level: 'map02_lv001', subregion: 'WL_1', bounds: { min: [0, 0, 0], max: [10, 10, 10] } };
    const oldDam = { level: 'map02_lv011', subregion: 'WL_11', bounds: { min: [-2000, 100, -2000], max: [-1300, 430, -1400] } };
    let label: { x: number; y: number } | undefined;
    const pickLabel = (x: number, y: number) => label && Math.abs(x - label.x) < 5 && Math.abs(y - label.y) < 5
        ? 'WL_1' : undefined;
    assert.deepEqual(await overview.configure([nativeEntry, oldDam], { onHover: hovered, onEnter: entered, pickLabel }), ['WL_1']);

    await overview.addArea('WL_11', {
        positions: new Float32Array([-2000, 200, -2000, -1300, 200, -2000, -1650, 300, -1400]),
        indices: new Uint16Array([0, 1, 2]),
    });
    const extra = panel.children.find((child) => child !== modelRoot && child.children.some((mesh) => mesh.userData.subregion === 'WL_11'))!;
    assert.ok(extra);
    assert.ok(modelRoot.matrixWorld.elements.every((value, i) => Math.abs(extra.matrixWorld.elements[i] - value) < 1e-9));

    const platform = extra.children.find((mesh) => mesh instanceof Mesh && mesh.userData.subregion === 'WL_11' && mesh.renderOrder === 19) as Mesh<PlaneGeometry, ShaderMaterial>;
    const pos = platform.geometry.getAttribute('position');
    const center = new Vector3();
    for (let i = 0; i < 3; i++) center.add(new Vector3().fromBufferAttribute(pos, i));
    center.multiplyScalar(1 / 3).applyMatrix4(platform.matrixWorld).project(camera);
    const pointer = {
        pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
        clientX: 65 + (center.x + 1) * 400, clientY: 40 + (1 - center.y) * 400,
    };
    canvas.dispatchEvent(Object.assign(new Event('pointermove'), pointer));
    assert.deepEqual(hovered.mock.calls.map(({ arguments: args }) => args), [['WL_11']]);
    assert.equal(platform.material.uniforms._Lightness.value, 1.4);

    canvas.dispatchEvent(Object.assign(new Event('pointerdown'), pointer));
    canvas.dispatchEvent(Object.assign(new Event('pointerup'), pointer));
    assert.deepEqual(entered.mock.calls.map(({ arguments: args }) => args), [['WL_11']]);

    label = { x: (center.x + 1) * 500, y: (1 - center.y) * 500 };
    const dispatch = (type: string, fields = pointer) => canvas.dispatchEvent(Object.assign(new Event(type), fields));
    dispatch('pointermove');
    assert.deepEqual(hovered.mock.calls.at(-1)?.arguments, ['WL_1']);
    assert.equal(canvas.style.cursor, 'pointer');
    assert.equal(platform.material.uniforms._Lightness.value, 1);

    dispatch('wheel');
    dispatch('pointerdown', { ...pointer, button: 2 });
    dispatch('pointerup', { ...pointer, button: 2 });
    dispatch('pointerdown');
    dispatch('pointermove', { ...pointer, clientX: pointer.clientX + 20 });
    dispatch('pointerup');
    assert.equal(entered.mock.callCount(), 1);

    dispatch('pointerdown');
    dispatch('pointerup');
    assert.deepEqual(entered.mock.calls.at(-1)?.arguments, ['WL_1']);
    label = { x: 500, y: 500 };
    dispatch('pointermove', { ...pointer, clientX: 465, clientY: 440 });
    assert.equal(canvas.style.cursor, 'pointer');
    dispatch('pointerleave');
    assert.deepEqual(hovered.mock.calls.at(-1)?.arguments, [undefined]);
});
