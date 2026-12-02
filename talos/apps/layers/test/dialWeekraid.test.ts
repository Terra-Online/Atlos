import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as THREE from 'three';
import { importModule, setGlobal } from './importModule.ts';

const entry = {
    level: 'dung01_wrdg001', subregion: 'ES_1',
    bounds: { min: [-260, -90, -260], max: [260, 80, 260] },
};
const relief = {
    positions: new Float32Array([-182, 12, -250, 182, 58, -250, 182, 0, 250, -182, -55, 250, 0, 68, 0]),
    indices: new Uint16Array([0, 4, 1, 1, 4, 2, 2, 4, 3, 3, 4, 0]),
};
const tower = {
    positions: new Float32Array([220, 20, -50, 260, 38, -50, 240, 60, 60]),
    indices: new Uint16Array([0, 2, 1]),
};

async function setup(t: TestContext) {
    const cleanup: { dispose?: () => void } = {};
    t.after(() => cleanup.dispose?.());
    const window = Object.assign(new EventTarget(), {
        location: { origin: 'https://layers.example' },
        matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
    });
    const canvas = Object.assign(new EventTarget(), {
        style: {}, clientWidth: 2560, clientHeight: 1440, width: 1, height: 1,
        getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; },
    });
    let time = 0;
    let frame: ((now: number) => void) | undefined;
    const draw = (now: number) => {
        assert.ok(frame, 'the runtime requested a frame');
        time = now;
        const callback = frame;
        frame = undefined;
        callback(time);
    };
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', new EventTarget());
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    setGlobal(t, 'devicePixelRatio', 1);
    setGlobal(t, 'performance', { now: () => time });
    setGlobal(t, 'requestAnimationFrame', (callback: (now: number) => void) => { frame = callback; return 1; });
    setGlobal(t, 'cancelAnimationFrame', () => { frame = undefined; });

    const panel = new THREE.Group(), zoom = new THREE.Group(), offCenter = new THREE.Group();
    zoom.name = 'ZoomRoot';
    zoom.rotation.x = THREE.MathUtils.degToRad(55);
    offCenter.position.set(-420, 75, 90);
    const buildings = new THREE.Group(), grounds = new THREE.Group();
    offCenter.add(buildings, grounds);
    zoom.add(offCenter);
    const dot = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.ShaderMaterial());
    dot.name = 'MapBgDotPlane';
    dot.renderOrder = 30;
    const vfx = new THREE.Group();
    panel.add(zoom, dot, vfx);
    const terrainMats: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial }[] = [];
    const stats = { byName: new Map([['ZoomRoot', [zoom]], ['MapVfx', [vfx]]]), terrainMats };
    const definitions = { M_countor_map02: {}, M_building: {}, M_DecoCross: {} };
    const createMaterial = (name: string) => new THREE.ShaderMaterial({ name, uniforms: {
        uWorldNormalMat: { value: new THREE.Matrix3() }, _Lightness: { value: 1 }, _Alpha: { value: 1 },
        _HeightInterval: { value: 1 }, _TerrainNormalSmoothness: { value: 0 },
        _InnerColor: { value: new THREE.Vector4() }, _OuterColor: { value: new THREE.Vector4() },
    } });
    const shared = {
        uTime: { value: 0 }, uResolution: { value: new THREE.Vector2() },
        uViewProj: { value: new THREE.Matrix4() }, uViewDir: { value: new THREE.Vector3() },
    };
    let camera!: THREE.OrthographicCamera;
    // Keep the real engine's frame, resize and disposal paths. Stub the WebGL driver and the asset loader.
    const { createEngine } = await importModule(t, new URL('../src/dial/engine.ts', import.meta.url), {
        three: { ...THREE, WebGLRenderer: class {
            domElement = canvas;
            setClearColor() {}
            setPixelRatio() {}
            setSize(width: number, height: number) { canvas.width = width; canvas.height = height; }
            setRenderTarget() {}
            compileAsync() { return Promise.resolve(); }
            initTexture() {}
            dispose() {}
            forceContextLoss() {}
        } },
        '../../.dial-runtime/fxaa.js': { RegionMapFXAA: class {
            setSize() {}
            render() {}
            dispose() {}
        } },
        '../../.dial-runtime/interact.js': {
            MapParallax: class {
                setPointer() { return false; }
                setManualOrbit() {}
                update() {}
                isSettled() { return true; }
            },
            MapPicking: class {
                constructor(view: THREE.OrthographicCamera) { camera = view; }
                buildGroups() {}
                hover() {}
                setHover() {}
                update() {}
                isSettled() { return true; }
            },
        },
        '../../.dial-runtime/loader.js': {
            loadAssets: () => ({ materials: definitions }), buildScene: () => ({ panel, buildings, grounds, stats }),
        },
        '../../.dial-runtime/materials.js': {
            createMaterials: () => ({ shared, createMaterial, texturesReady: () => Promise.resolve() }),
        },
        './navigation.ts': { bindNavigation: () => ({ cancel() {}, update() { return false; }, isSettled() { return true; }, isSingleOrbit() { return true; } }) },
    });
    const { createDialRuntime } = await importModule(t, new URL('../src/dial/bridge.ts', import.meta.url), { './engine.ts': { createEngine } });
    const runtime = createDialRuntime(canvas, '/dial/', 'Weekraid_1');
    cleanup.dispose = runtime.dispose;
    const overview = await runtime.ready;
    const hovered = t.mock.fn();
    const entered = t.mock.fn();
    let label: { x: number; y: number; visible: boolean } | undefined;
    assert.deepEqual(await overview.configure([entry], {
        onEnter: entered, onHover: hovered, onFrame: (labels: Array<NonNullable<typeof label>>) => { label = labels[0]; },
    }), []);
    await overview.addArea('ES_1', relief, { base: tower, rotors: [] });
    await overview.complete();
    overview.setPaused(false);
    draw(1);
    const root = zoom.getObjectByName('WeekraidDiorama')!;
    function mesh(name: string) {
        const result = root.getObjectByName(name);
        assert.ok(result instanceof THREE.Mesh && result.material instanceof THREE.ShaderMaterial);
        return result as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    }
    function resize(width: number, height: number, now: number) {
        canvas.clientWidth = width;
        canvas.clientHeight = height;
        window.dispatchEvent(new Event('resize'));
        draw(now);
    }
    function aim(mesh: THREE.Mesh, now: number) {
        const position = mesh.geometry.getAttribute('position');
        const point = new THREE.Vector3();
        for (let i = 0; i < 3; i++) point.add(new THREE.Vector3().fromBufferAttribute(position, i));
        point.multiplyScalar(1 / 3).applyMatrix4(mesh.matrixWorld).project(camera);
        const properties = { pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
            clientX: (point.x + 1) * canvas.clientWidth / 2, clientY: (1 - point.y) * canvas.clientHeight / 2 };
        canvas.dispatchEvent(Object.assign(new Event('pointermove'), properties));
        draw(now);
        for (const name of ['pointerdown', 'pointerup']) canvas.dispatchEvent(Object.assign(new Event(name), properties));
    }
    return { runtime, overview, root, zoom, dot, vfx, terrainMats, mesh, camera, label: () => label, resize, draw, aim, entered, hovered };
}

test('Weekraid renders the sampled terrain, double outline, bloom, crosses and both selectable meshes', async (t) => {
    const { root, zoom, dot, vfx, terrainMats, mesh, aim, entered, hovered } = await setup(t);
    assert.equal(root.parent, zoom);
    assert.deepEqual(root.getWorldPosition(new THREE.Vector3()).toArray(), [140, 303.5, -130]);
    assert.deepEqual(root.scale.toArray(), [15, 15, 15]);
    assert.equal(vfx.visible, false);
    assert.equal(dot.renderOrder, 30);
    assert.equal(dot.material.depthTest, false);
    const contour = mesh('WeekraidContourTerrain');
    assert.equal(contour.renderOrder, 0);
    assert.equal(contour.material.depthWrite, false);
    const geometry = contour.geometry;
    geometry.computeBoundingBox();
    const size = geometry.boundingBox!.getSize(new THREE.Vector3());
    assert.deepEqual([size.x, size.z], [300, 300]);
    assert.ok(size.y > 18);
    const center = (geometry.getAttribute('position').count - 1) / 2;
    const normal = new THREE.Vector3().fromBufferAttribute(geometry.getAttribute('normal'), center);
    assert.ok(Math.abs(normal.length() - 1) < 1e-5);
    assert.equal(geometry.getAttribute('uv').getX(center), normal.x);
    assert.equal(geometry.getAttribute('uv').getY(center), normal.y);
    assert.equal(geometry.getAttribute('uv1').getX(center), -normal.z);

    const outline = mesh('WeekraidOutlines'), bloom = mesh('WeekraidBaseGlow');
    assert.equal(outline.renderOrder, 6);
    assert.equal(bloom.renderOrder, 5);
    const mask: THREE.DataTexture = outline.material.uniforms.mask.value;
    assert.ok(mask.isDataTexture);
    assert.equal(bloom.material.uniforms.mask.value, mask);
    const { width, height, data } = mask.image;
    assert.deepEqual([width, height], [512, 512]);
    assert.ok(data.some((v, i) => i % 4 === 0 && v > 240), 'white edge');
    assert.ok(data.some((v, i) => i % 4 === 1 && v > 240 && data[i - 1] === 0), 'gold band beyond the white edge');
    assert.ok(data.some((v, i) => i % 4 === 2 && v > 10 && v < 180 && !data[i - 1] && !data[i - 2]), 'bloom outside both edges');
    assert.deepEqual(root.children.filter(({ name }) => /^DecoCross/.test(name)).map(({ name, renderOrder }) => [name, renderOrder]),
        [1, 2, 3, 4, 5, 6].map((i) => [`DecoCross0${i}`, 7]));

    const platform = mesh('WeekraidPlatform'), landmark = mesh('WeekraidLandmark');
    assert.equal(platform.geometry.index!.count, relief.indices.length);
    assert.equal(landmark.geometry.index!.count, tower.indices.length);
    assert.deepEqual(terrainMats.map(({ mesh }) => mesh), [contour, platform, landmark]);
    for (const { mesh, mat } of terrainMats) {
        const expected = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
        assert.ok(expected.elements.every((value, i) => Math.abs(mat.uniforms.uWorldNormalMat.value.elements[i] - value) < 1e-9));
    }
    aim(platform, 10);
    aim(landmark, 20);
    assert.deepEqual(entered.mock.calls.map(({ arguments: args }) => args), [['ES_1'], ['ES_1']]);
    assert.deepEqual(hovered.mock.calls.map(({ arguments: args }) => args), [['ES_1']]);
});

test('Weekraid fits desktop and portrait, animates hover and disposes each shared resource once', async (t) => {
    const { runtime, overview, root, mesh, camera, label, resize, draw } = await setup(t);
    assert.equal(overview.maxSize(), 750);
    assert.equal(camera.top, 750);
    assert.ok(label()?.visible && label()!.x === 1280);
    resize(440, 720, 5);
    assert.ok(camera.top > 750);
    assert.equal(camera.top, overview.maxSize());
    assert.ok(label()?.visible && label()!.x === 220 && label()!.y > 0);
    assert.ok(camera.view?.enabled);
    for (const cross of root.children.filter(({ name }) => /^DecoCross/.test(name))) {
        const point = cross.getWorldPosition(new THREE.Vector3()).project(camera);
        assert.ok(Math.abs(point.x) < .73 && point.y > -.20 && point.y < .8);
    }
    resize(2560, 1440, 6);
    assert.equal(camera.top, 750);
    assert.equal(camera.view?.enabled, false);

    const hover = mesh('WeekraidHoverGlow'), platform = mesh('WeekraidPlatform');
    const values = () => [hover.material.uniforms._Alpha.value, platform.material.uniforms._Lightness.value];
    assert.deepEqual(values(), [0, 1]);
    overview.setHover('ES_1');
    draw(47.75);
    assert.deepEqual(values(), [.85 * .15625, 1 + .4 * .15625]);
    draw(173);
    assert.deepEqual(values(), [.85, 1.4]);
    overview.setHover(undefined);
    draw(340);
    assert.deepEqual(values(), [0, 1]);

    const disposals = new Map<THREE.BufferGeometry | THREE.Material | THREE.Texture, number>();
    root.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const resources = [object.geometry, object.material, object.material.uniforms?.mask?.value];
        for (const resource of resources) {
            if (!resource || disposals.has(resource)) continue;
            disposals.set(resource, 0);
            resource.addEventListener('dispose', () => disposals.set(resource, disposals.get(resource)! + 1));
        }
    });
    assert.ok(disposals.has(hover.material.uniforms.mask.value));
    runtime.dispose();
    runtime.dispose();
    assert.ok([...disposals.values()].every((count) => count === 1));
});
