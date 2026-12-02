import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import * as Three from 'three';
import type { ElevationSlice } from '../src/model/elevationCursor.ts';
import type { Region } from '../src/model/region.ts';
import * as floorMesh from '../src/scene/region/floorMesh.ts';
import * as orbitControls from '../src/scene/region/orbitControls.ts';
import * as terrainOcclusion from '../src/scene/region/terrainOcclusion.ts';
import * as trackerCamera from '../src/scene/tracker/trackerCamera.ts';
import * as trackerCursor from '../src/scene/tracker/trackerCursor.ts';
import * as trackerTerrain from '../src/scene/tracker/trackerTerrain.ts';
import * as themeBlend from '../src/scene/shared/themeBlend.ts';
import { importModule, setGlobal } from './importModule.ts';

function batch(id: number, x: number, heights: number[]): Region['batches'][number] {
    return {
        id,
        positions: Float32Array.from(heights.flatMap((y) =>
            [x - 12, y, -12, x - 12, y, 12, x + 12, y, -12, x + 12, y, 12])),
        indices: Uint16Array.from(heights.flatMap((_, i) => [0, 1, 2, 2, 1, 3].map((index) => index + i * 4))),
    };
}

const region: Region = {
    version: 2, subregion: 'WL_11', regionKey: 'Wuling', level: 'fixture', scene: 'fixture', binary: 'fixture.bin',
    elevation: [0, 200], batches: [batch(0, 0, [20, 120]), batch(31, -65, [35]), batch(35, 65, [140])],
    floors: [{ id: 31, number: -1, names: {} }, { id: 35, number: 1, names: {} }],
    points: {}, labels: [], portals: [], connections: [],
};
const elevationSlice = (elevation: number, ids: number[], sliceBase = true): ElevationSlice =>
    ({ elevation, halfBand: 12, min: elevation - 12, max: elevation + 12, activeBatchIds: new Set(ids), sliceBase });

async function mountScene(t: TestContext, data = region, landmarkGroup?: Three.Group, reducedMotion = true) {
    const { window } = new JSDOM('<div id="map"></div>');
    const fixture: { dispose?: () => void } = {};
    t.after(() => { fixture.dispose?.(); window.close(); });
    const host = window.document.querySelector<HTMLDivElement>('#map')!;
    Object.defineProperties(host, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } });
    setGlobal(t, 'window', window);
    setGlobal(t, 'matchMedia', () => ({ matches: reducedMotion, addEventListener() {}, removeEventListener() {} }));
    setGlobal(t, 'devicePixelRatio', 1);
    setGlobal(t, 'getComputedStyle', window.getComputedStyle);
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    setGlobal(t, 'requestAnimationFrame', () => 1);
    setGlobal(t, 'cancelAnimationFrame', () => {});

    let renderedScene: Three.Scene;
    let renderedCamera: Three.OrthographicCamera;
    class Renderer {
        domElement = window.document.createElement('canvas');
        info = { render: { calls: 1 } };
        shadowMap = { needsUpdate: false };
        getPixelRatio() { return 1; }
        setSize(w: number, h: number) { this.domElement.width = w; this.domElement.height = h; }
        render(scene: Three.Scene, camera: Three.OrthographicCamera) {
            scene.updateMatrixWorld();
            camera.updateMatrixWorld();
            renderedScene = scene;
            renderedCamera = camera;
            this.shadowMap.needsUpdate = false;
        }
        dispose() {}
        forceContextLoss() {}
    }

    const noop = () => {};
    const landmarkFade = t.mock.fn<(opacity: number) => void>();
    const facilities = t.mock.fn<(floor: number | null, slice: ElevationSlice | null) => void>();
    const occluders = t.mock.fn<(geometry: Three.BufferGeometry[]) => void>();
    let opaqueGeometries: Three.BufferGeometry[] = [];
    let floorQueries!: terrainOcclusion.FloorQueries;
    const { createScene } = await importModule(t, new URL('../src/scene/region/scene.ts', import.meta.url), {
        three: { ...Three, WebGLRenderer: Renderer },
        '@/platform/theme': { getActiveThemeSwitch: () => null },
        '@/store/uiPrefs': { useUiPrefsStore: { subscribe: () => noop } },
        '@/services/map/core/canvas/canvasSpriteBatch': { CanvasSpriteBatch: {} },
        '../../model/region': { loadLandmark: async () => landmarkGroup },
        '../elements/landmarkScene': { createLandmark: () => ({ group: landmarkGroup, hasClipping: true, fade: landmarkFade, update: noop, dispose: noop }) },
        '../elements/facilityScene': { createFacilityLayer: () => ({
            group: new Three.Group(), focus: facilities, fade: noop, scaleDashes: noop, setBridgeColor: noop, setThemeMix: noop, dispose: noop,
        }) },
        './floorMesh': floorMesh,
        '../elements/mechanismScene': { createMechanismLayer: noop },
        './terrainOcclusion': {
            ...terrainOcclusion,
            createFloorQueries(floors: readonly Three.Mesh[]) {
                const queries = floorQueries = terrainOcclusion.createFloorQueries(floors);
                const { sync } = queries;
                queries.sync = (...args) => {
                    sync(...args);
                    const [preview = [], slice] = args;
                    // The sliced base is covered separately by the hidesBelow assertions.
                    opaqueGeometries = [...floors, ...preview]
                        .filter((mesh) => mesh !== slice?.mesh && mesh.visible &&
                            [mesh.material].flat().some((material) => material.visible && material.depthWrite))
                        .map(({ geometry }) => geometry);
                };
                return queries;
            },
            createTerrainOcclusion(camera: Three.OrthographicCamera, floors: terrainOcclusion.FloorQueries) {
                const terrain = terrainOcclusion.createTerrainOcclusion(camera, floors);
                return {
                    ...terrain,
                    update() {
                        occluders(opaqueGeometries);
                        terrain.update();
                    },
                };
            },
        },
        '../../components/portal/portalArrow': { createPortalProjection: noop, projectPortalArrow: noop },
        './orbitControls': orbitControls,
        '../elements/behaviorLayer': { createBehaviorLayer: () => ({
            group: new Three.Group(), resize: noop, fade: noop, update: () => false, dispose: noop,
        }) },
        '../tracker/trackerCamera': trackerCamera,
        '../tracker/trackerCursor': trackerCursor,
        '../tracker/trackerTerrain': trackerTerrain,
        '../shared/themeBlend': themeBlend,
        '../../styles/tokens.module.scss': { default: { bridgeDay: '#333333', bridgeNight: '#e4e4e4' } },
    }) as typeof import('../src/scene/region/scene.ts');
    const onFloor = t.mock.fn<(tier: number) => void>();
    const map = createScene(host, data, onFloor, () => ({ left: 0, bottom: 0 }));
    const canvas = host.querySelector<HTMLCanvasElement>('canvas')!;
    canvas.getBoundingClientRect = () => new (window.DOMRect as typeof DOMRect)(0, 0, 1000, 800);
    canvas.setPointerCapture = canvas.releasePointerCapture = noop;
    window.dispatchEvent(new window.Event('resize'));
    const clickTerrain = (point: [number, number, number]) => {
        const ndc = map.project(map.world(point));
        for (const type of ['pointerdown', 'pointerup']) {
            const event = new window.MouseEvent(type, {
                clientX: (ndc.x + 1) * 500, clientY: (1 - ndc.y) * 400, button: 0, bubbles: true,
            });
            Object.assign(event, { pointerId: 1, pointerType: 'mouse' });
            canvas.dispatchEvent(event);
        }
    };
    let disposed = false;
    const dispose = () => {
        if (!disposed) map.dispose();
        disposed = true;
    };
    fixture.dispose = dispose;
    map.paint();
    const meshes = () => renderedScene.children.filter((child): child is Three.Mesh<Three.BufferGeometry, Three.MeshStandardMaterial> =>
        child instanceof Three.Mesh);
    const hidesBelowPoint = (surface: [number, number, number]) => {
        const hit = map.world(surface).addScaledVector(renderedCamera.getWorldDirection(new Three.Vector3()), 4);
        const point = map.project(hit);
        return map.markerPixelOccluded((point.x + 1) * 500, (1 - point.y) * 400, point.z);
    };
    const hidesBelow = (elevation: number) => hidesBelowPoint([0, elevation, 0]);
    return { map, meshes, occluders, facilities, landmarkFade, hidesBelow, hidesBelowPoint, dispose, clickTerrain, onFloor, floorQueries };
}

void test('tall terrain slices opaque, muted, and shadow passes on one geometry and restores occlusion when cleared', async (t) => {
    const { map, meshes, hidesBelow, hidesBelowPoint, occluders, facilities, dispose, clickTerrain, onFloor } = await mountScene(t);
    const [base, lower, upper] = meshes();
    const original = base.material;
    assert.equal(hidesBelow(20), true);
    assert.equal(hidesBelow(120), true);

    const lowSlice = elevationSlice(20, [31]);
    map.setElevationSlice(lowSlice);
    map.paint();
    const overlay = meshes()[3];
    assert.equal(overlay.geometry, base.geometry);
    assert.equal(overlay.visible, true);
    assert.equal(overlay.material.opacity, 0.13);
    assert.equal(overlay.material.depthWrite, false);
    assert.equal(overlay.castShadow || overlay.receiveShadow, false);
    assert.equal(base.material.depthWrite && base.castShadow && base.receiveShadow, true);
    assert.equal(lower.material, original);
    assert.equal(upper.material.depthWrite || upper.castShadow || upper.receiveShadow, false);
    assert.equal(upper.material.opacity, 0.13);
    assert.deepEqual(occluders.mock.calls.at(-1)?.arguments[0], [lower.geometry]);
    assert.deepEqual(facilities.mock.calls.at(-1)?.arguments, [null, lowSlice]);
    assert.equal(hidesBelow(20), true);
    assert.equal(hidesBelow(120), false);
    assert.equal(hidesBelowPoint([-65, 35, 0]), true);
    assert.equal(hidesBelowPoint([65, 140, 0]), false);
    clickTerrain([65, 140, 0]);
    clickTerrain([-65, 35, 0]);
    assert.deepEqual(onFloor.mock.calls.map(({ arguments: [tier] }) => tier), [-1]);

    const shadow = base.customDepthMaterial!;
    const compile = (material: Three.Material, library: 'depth' | 'standard') => {
        const { vertexShader, fragmentShader } = Three.ShaderLib[library];
        const shader = { vertexShader, fragmentShader, uniforms: {} as Record<string, Three.IUniform> };
        material.onBeforeCompile(shader, {} as Three.WebGLRenderer);
        return shader;
    };
    const opaque = compile(base.material, 'standard');
    const muted = compile(overlay.material, 'standard');
    const depth = compile(shadow, 'depth');
    assert.match(opaque.fragmentShader, /if \(vElevation < floorSliceBand.x \|\| vElevation > floorSliceBand.y\) discard/);
    assert.match(muted.fragmentShader, /if \(!\(vElevation < floorSliceBand.x \|\| vElevation > floorSliceBand.y\)\) discard/);
    assert.match(depth.fragmentShader, /if \(vElevation < floorSliceBand.x \|\| vElevation > floorSliceBand.y\) discard/);
    const band = opaque.uniforms.floorSliceBand.value as Three.Vector2;
    assert.equal(muted.uniforms.floorSliceBand.value, band);
    assert.equal(depth.uniforms.floorSliceBand.value, band);

    map.setElevationSlice(elevationSlice(120, [35]));
    map.paint();
    assert.deepEqual(band.toArray(), [108, 132]);
    assert.equal(lower.material.depthWrite, false);
    assert.equal(upper.material, original);
    assert.equal(hidesBelow(120), true);
    assert.equal(hidesBelow(20), false);
    assert.equal(hidesBelowPoint([65, 140, 0]), true);
    assert.equal(hidesBelowPoint([-65, 35, 0]), false);
    assert.equal(meshes()[3], overlay);

    const slicedMaterials = [base.material, overlay.material, shadow];
    map.setElevationSlice(null);
    map.paint();
    assert.equal(base.customDepthMaterial, undefined);
    assert.equal(overlay.visible, false);
    assert.equal(meshes().slice(0, 3).every((mesh) => mesh.material === original && mesh.castShadow && mesh.receiveShadow), true);
    assert.deepEqual(occluders.mock.calls.at(-1)?.arguments[0], [base.geometry, lower.geometry, upper.geometry]);
    assert.equal(hidesBelow(20), true);
    assert.equal(hidesBelow(120), true);
    assert.equal(hidesBelowPoint([-65, 35, 0]), true);
    assert.equal(hidesBelowPoint([65, 140, 0]), true);
    assert.deepEqual(facilities.mock.calls.at(-1)?.arguments, [null, null]);

    const geometryDisposed = t.mock.fn();
    base.geometry.addEventListener('dispose', geometryDisposed);
    const materialDisposals = slicedMaterials.map((material) => {
        const listener = t.mock.fn();
        material.addEventListener('dispose', listener);
        return listener;
    });
    dispose();
    assert.equal(geometryDisposed.mock.callCount(), 1);
    assert.equal(overlay.parent, null);
    assert.deepEqual(materialDisposals.map((listener) => listener.mock.callCount()), [1, 1, 1]);
});

void test('compressed base slices use real elevations for shaders and matching projected bounds for picks', async (t) => {
    const tower: Region = { ...region, level: 'indie_dg007', elevation: [0, 2200],
        batches: [batch(0, 0, [152, 270, 2200])] };
    const { map, meshes, hidesBelow, floorQueries } = await mountScene(t, tower);
    const [base] = meshes();
    const positions = base.geometry.getAttribute('position');
    const elevations = base.geometry.getAttribute('gameElevation');
    const firstRim = 12;
    assert.equal(elevations.getX(0), 152);
    assert.equal(elevations.getX(8), 2200);
    assert.equal(positions.getY(firstRim) - positions.getY(firstRim + 2), 1.25);
    assert(Math.abs(elevations.getX(firstRim + 2) - (152 - 1.25 / 1.6)) < 1e-4);
    for (const selected of [152, 270, 1000, 2200]) {
        map.setElevationSlice(elevationSlice(selected, []));
        map.paint();
        for (const y of [152, 270, 2200]) {
            assert.equal(hidesBelow(y), selected === y);
            const ray = terrainOcclusion.supportRay(map.world([0, y + 1, 0]));
            const hit = floorQueries.first(ray, 0, 3, 'annotation');
            assert.equal(Boolean(hit), selected === y);
        }
    }
    const [, overlay] = meshes();
    for (const material of [base.material, overlay.material, base.customDepthMaterial!]) {
        const library = material === base.customDepthMaterial ? 'depth' : 'standard';
        const shader = { ...Three.ShaderLib[library], uniforms: {} as Record<string, Three.IUniform> };
        material.onBeforeCompile(shader, {} as Three.WebGLRenderer);
        assert.match(shader.vertexShader, /attribute float gameElevation;/);
        assert.match(shader.vertexShader, /vElevation = gameElevation;/);
        assert.deepEqual(shader.uniforms.floorSliceBand.value.toArray(), [2188, 2212]);
        assert.match(material.customProgramCacheKey(), /game-elevation$/);
    }
});

void test('compact terrain is a whole chunk and clearing a slice reinstates the selected floor', async (t) => {
    const data = { ...region, batches: [batch(0, 0, [20]), ...region.batches.slice(1)] };
    const { map, meshes, occluders, hidesBelowPoint } = await mountScene(t, data);
    const [base, lower, upper] = meshes();
    map.focus(-1);
    map.setElevationSlice(elevationSlice(20, [0], false));
    map.paint();
    assert.equal(meshes().length, 3);
    assert.equal(base.material.depthWrite, true);
    assert.equal(lower.material.depthWrite || upper.material.depthWrite, false);
    assert.deepEqual(occluders.mock.calls.at(-1)?.arguments[0], [base.geometry]);
    assert.equal(hidesBelowPoint([0, 20, 0]), true);
    assert.equal(hidesBelowPoint([-65, 35, 0]), false);
    assert.equal(hidesBelowPoint([65, 140, 0]), false);

    map.setElevationSlice(null);
    map.paint();
    assert.equal(base.material.depthWrite || upper.material.depthWrite, false);
    assert.equal(lower.material.depthWrite, true);
    assert.deepEqual(occluders.mock.calls.at(-1)?.arguments[0], [lower.geometry]);
    assert.equal(hidesBelowPoint([-65, 35, 0]), true);
    assert.equal(hidesBelowPoint([0, 20, 0]), false);
    assert.equal(hidesBelowPoint([65, 140, 0]), false);
});

void test('landmark visibility updates camera sight while an elevation slice keeps independent floor queries', async (t) => {
    const landmark = new Three.Mesh(new Three.BoxGeometry(6, 6, 6),
        new Three.MeshBasicMaterial({ side: Three.DoubleSide, opacity: 0.48, depthWrite: false }));
    landmark.position.set(25, 0, 0);
    const group = new Three.Group().add(landmark);
    t.after(() => { landmark.geometry.dispose(); landmark.material.dispose(); });
    const data: Region = { ...region, landmark: { binary: 'fixture-landmarks.bin', positions: 0, indices: 0 } };
    const { map, floorQueries, hidesBelow, landmarkFade } = await mountScene(t, data, group);
    map.setElevationSlice(elevationSlice(20, [31]));
    map.showLandmarks(true);
    await Promise.resolve();
    map.paint();
    assert.equal(landmarkFade.mock.calls.at(-1)?.arguments[0], 1, 'reduced motion attaches fully visible');
    const ray = new Three.Ray(new Three.Vector3(25, 0, 10), new Three.Vector3(0, 0, -1));
    assert.equal(floorQueries.sight(ray, 0, 20).next().value?.object, landmark);
    assert.equal(floorQueries.first(ray, 0, 20, 'annotation'), undefined);
    assert.equal(hidesBelow(20), true);
    const revision = floorQueries.sightVisibilityRevision;
    map.showLandmarks(false);
    assert(floorQueries.sightVisibilityRevision > revision);
    assert.equal(floorQueries.sight(ray, 0, 20).next().value, undefined);
    assert.equal(hidesBelow(20), true);
});

void test('a loaded landmark fades from its current opacity when the toggle reverses', async (t) => {
    const group = new Three.Group();
    const data: Region = { ...region, landmark: { binary: 'fixture-landmarks.bin', positions: 0, indices: 0 } };
    const { map, landmarkFade } = await mountScene(t, data, group, false);
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const opacityAt = (time: number) => {
        now = time;
        map.paint();
        return landmarkFade.mock.calls.at(-1)?.arguments[0];
    };

    map.showLandmarks(true);
    await Promise.resolve();
    assert.equal(opacityAt(110), .5);
    assert.equal(opacityAt(220), 1);
    map.showLandmarks(false);
    assert.equal(opacityAt(270), .5);
    map.showLandmarks(true);
    assert.equal(opacityAt(320), .75);
    assert.equal(opacityAt(370), 1);
    map.showLandmarks(false);
    assert.equal(opacityAt(470), 0);
    assert.equal(group.visible, false);
});
