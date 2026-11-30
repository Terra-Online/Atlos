import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import * as THREE from 'three';
import { importModule, setGlobal } from './importModule.ts';

const runtime = new URL('../.dial-runtime/', import.meta.url);
const assets = new URL('../public/dial/assets/', import.meta.url);
const valleyFile = new URL('atlos-valley.json', assets);
const valley = existsSync(valleyFile) ? JSON.parse(readFileSync(valleyFile, 'utf8')) : null;
const wulingFile = new URL('atlos-wuling.json', assets);
const wuling = existsSync(wulingFile) ? JSON.parse(readFileSync(wulingFile, 'utf8')) : null;
const missingRuntime = existsSync(new URL('materials.js', runtime)) ? false : 'Run dial:prepare first';
const missingValley = missingRuntime || (!valley && 'Prepare the native Region01 export first');
const missingWuling = missingRuntime || (!wuling && 'Prepare the native Region02 export first');

async function materials(t: TestContext, textures?: object) {
    t.mock.method(THREE.TextureLoader.prototype, 'load', () => new THREE.Texture());
    const { createMaterials } = await import(new URL('materials.js', runtime).href);
    return createMaterials((file: string) => file, textures).createMaterial;
}

test('Valley uses native render states and only flips UVs on ground planes', { skip: missingValley }, async (t) => {
    const createMaterial = await materials(t, valley.textures);
    const defs = JSON.parse(readFileSync(new URL('materials.json', assets), 'utf8'));
    const make = (name: string, groundPlane = false) =>
        createMaterial(name, valley.materials[name], { nativeRegion: true, groundPlane });
    for (const id of [1, 2, 3, 5, 6, 7]) {
        const level = 'lv00' + id;
        const white = make('M_Region01_buildingGround_' + level + '_white', true);
        const yellow = make('M_Region01_buildingGround_' + level + '_yellow', true);
        const bloom = make('M_Region01_buildingGlow_' + level);
        const hover = make('M_Region01_buildingGlowHover01_' + level);
        const shadow = make('M_Region01_buildingGlowHover02_' + level);
        for (const material of [white, yellow, bloom, hover, shadow]) {
            assert.ok(material.defines._USE_OUTLINE_NATIVE);
            assert.equal(material.defines._USE_OUTLINE, undefined);
            assert.equal(material.blending, THREE.CustomBlending);
            assert.deepEqual([material.blendSrc, material.blendDst, material.blendSrcAlpha, material.blendDstAlpha],
                Array(4).fill(THREE.OneFactor));
            assert.equal(material.depthWrite, false);
            assert.equal(material.depthFunc, THREE.LessEqualDepth);
            assert.equal(material.side, THREE.FrontSide);
        }
        for (const material of [white, yellow]) {
            assert.deepEqual(material.uniforms._BuildingTex_ST.value.toArray(), [-1, -1, 1, 1]);
            const texture = material.uniforms._BuildingTex.value;
            assert.equal(texture.colorSpace, id === 7 ? THREE.SRGBColorSpace : THREE.NoColorSpace);
            assert.deepEqual([texture.wrapS, texture.wrapT], Array(2).fill(THREE.RepeatWrapping));
        }
        for (const material of [bloom, hover, shadow]) {
            assert.deepEqual(material.uniforms._BuildingTex_ST.value.toArray(), [1, 1, 0, 0]);
            const texture = material.uniforms._BuildingTex.value;
            assert.equal(texture.colorSpace, material === bloom ? THREE.NoColorSpace : THREE.SRGBColorSpace);
            assert.deepEqual([texture.wrapS, texture.wrapT], Array(2).fill(THREE.ClampToEdgeWrapping));
        }
    }
    const building = make('M_building'), contour = make('M_countor'), erosion = make('M_regionMap_Erosion');
    const background = make('M_terrain_backGround');
    for (const material of [building, contour, erosion]) {
        assert.deepEqual([material.blendSrc, material.blendDst, material.blendSrcAlpha, material.blendDstAlpha],
            [THREE.OneFactor, THREE.OneMinusSrcAlphaFactor, THREE.OneFactor, THREE.OneMinusSrcAlphaFactor]);
    }
    assert.equal(building.depthWrite, false);
    assert.equal(building.depthFunc, THREE.LessEqualDepth);
    assert.equal(building.side, THREE.FrontSide);
    assert.equal(building.uniforms._Alpha.value, defs.M_building.floats._Alpha);
    assert.equal(building.uniforms._Lightness.value, defs.M_building.floats._Lightness);
    assert.equal(contour.depthWrite, true);
    assert.equal(contour.depthFunc, THREE.LessEqualDepth);
    assert.equal(contour.uniforms._ContourRamp.value.wrapS, THREE.ClampToEdgeWrapping);
    assert.equal(contour.uniforms._HeightInterval.value, 6);
    assert.equal(valley.materials.M_countor.floats._MiniMapZWrite, 1);
    for (const key of ['_Alpha', '_Lightness', '_TerrainColorIntensity', '_ContourColorIntensity']) {
        assert.equal(contour.uniforms[key].value, defs.M_countor_map02.floats[key]);
    }
    for (const key of ['_MountainFresnelColor', '_MountainFresnelColor2']) {
        assert.deepEqual(contour.uniforms[key].value.toArray(), defs.M_countor_map02.colors[key]);
    }
    assert.equal(background.uniforms._Alpha.value, defs.M_terrain_backGround.floats._Alpha);
    const valleyDot = createMaterial('M_map_bg_dot', defs.M_map_bg_dot, { nativeRegion: true });
    assert.equal(valleyDot.depthTest, false);
    assert.equal(erosion.defines._USE_POINTCLOUD, 1);
    assert.equal(erosion.depthWrite, false);
    assert.equal(erosion.depthFunc, THREE.AlwaysDepth);
    assert.equal(erosion.side, THREE.DoubleSide);
    assert.equal(erosion.uniforms._QuadRadius.value, valley.materials.M_regionMap_Erosion.floats._QuadRadius);
    assert.equal(erosion.uniforms._PointDissolveStart.value, 0);
    assert.ok(erosion.uniforms._PointDissolveEnd.value > 0);
    assert.ok(erosion.uniforms._PointCloudColor.value.x > erosion.uniforms._PointCloudColor.value.y);
});

test('Wuling keeps the legacy outline, blend and fog states', { skip: missingRuntime }, async (t) => {
    const createMaterial = await materials(t);
    const defs = JSON.parse(readFileSync(new URL('materials.json', assets), 'utf8'));
    for (const name of ['M_Region02_buildingGround_lv001', 'M_Region02_fog', 'M_terrain_backGround']) {
        const material = createMaterial(name, defs[name]);
        assert.equal(material.defines._USE_OUTLINE, 1);
        assert.equal(material.defines._USE_OUTLINE_NATIVE, undefined);
        assert.equal(material.blendDst, THREE.OneMinusSrcAlphaFactor);
        assert.equal(material.blendDstAlpha, THREE.OneMinusSrcAlphaFactor);
        if (name === 'M_Region02_fog') assert.equal(material.side, THREE.DoubleSide);
    }
    assert.equal(createMaterial('M_map_bg_dot', defs.M_map_bg_dot).depthTest, true);
    assert.equal(createMaterial('M_map_bg_dot', defs.M_map_bg_dot, { nativeRegion: false }).depthTest, true);
});

test('Wuling VFS binds the native outline, glow and effect states from each prefab', { skip: missingWuling }, async (t) => {
    const createMaterial = await materials(t, wuling.textures);
    const bundles = new Map<string, { nodes: { name: string; renderer?: { materials: string[] } }[] }>(
        wuling.scene.bundles.map((bundle: { rootName: string }) => [bundle.rootName, bundle]));
    const make = (name: string, groundPlane = false) =>
        createMaterial(name, wuling.materials[name], { nativeRegion: true, groundPlane });
    for (const id of ['map02_lv009', 'map02_lv010', 'map02_lv011', 'indie_dg016']) {
        const level = wuling.scene.levels[id];
        const building = bundles.get(level.building)!;
        const ground = bundles.get(level.ground);
        const outlineNames = [
            ...building.nodes.filter((node) => node.name.startsWith('Glow')).map((node) => node.renderer!.materials[0]),
            ...(ground?.nodes.map((node) => node.renderer!.materials[0]) ?? []),
        ];
        assert.ok(outlineNames.length >= 2);
        for (const name of outlineNames) {
            const plane = name.includes('buildingGround');
            const material = make(name, plane);
            const source = wuling.materials[name];
            const texture = wuling.textures[source.textures._BuildingTex.tex];
            const sampler = material.uniforms._BuildingTex.value;
            assert.ok(material.defines._USE_OUTLINE_NATIVE, name);
            assert.deepEqual([material.blendSrc, material.blendDst, material.blendSrcAlpha, material.blendDstAlpha],
                Array(4).fill(THREE.OneFactor));
            assert.equal(material.depthWrite, false);
            assert.equal(material.depthFunc, THREE.LessEqualDepth);
            assert.deepEqual(material.uniforms._BuildingTex_ST.value.toArray(), plane ? [-1, -1, 1, 1] : [1, 1, 0, 0]);
            assert.equal(sampler.colorSpace, texture.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace);
            assert.equal(sampler.wrapS, texture.sampler.wrapU === 1 ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping);
            const bytes = readFileSync(new URL('textures/' + texture.file, assets));
            assert.equal(texture.file, createHash('sha256').update(bytes).digest('hex') + '.webp');
        }
    }
    const treeEffect = make('M_countor_map02_vfx');
    assert.equal(treeEffect.side, THREE.DoubleSide);
    assert.equal(treeEffect.blendSrc, THREE.SrcAlphaFactor);
    assert.equal(treeEffect.blendDst, THREE.OneMinusSrcAlphaFactor);
    assert.equal(treeEffect.depthWrite, false);
    assert.equal(treeEffect.uniforms._TintColorAlpha.value, wuling.materials.M_countor_map02_vfx.floats._TintColorAlpha);
    assert.equal(treeEffect.uniforms._ExpThreshold.value, 1);
    assert.equal(treeEffect.uniforms._ExpIntensity.value, Math.fround(14.1));
    assert.equal(treeEffect.uniforms._TintColorIntensity.value, 8.5);
    assert.match(treeEffect.fragmentShader, /rgb = clamp\(rgb \+ max\(rgb - _ExpThreshold, 0\.0\) \* _ExpIntensity, 0\.0, 500\.0\)/);
    assert.match(treeEffect.fragmentShader, /vec4\(rgb, clamp\(alpha, 0\.0, 1\.0\)\)/);
    assert.equal(make('M_GreatWall').depthWrite, true);
    assert.equal(make('M_countor_map02').uniforms._HeightInterval.value, Math.fround(10.42));
});

function linearColor([r, g, b, a]: number[]) {
    return [...new THREE.Color(r, g, b).convertSRGBToLinear().toArray(), a];
}

test('Wuling VFS preserves native material values and linearizes the authored colors', { skip: missingWuling }, async (t) => {
    const createMaterial = await materials(t, wuling.textures);
    const make = (name: string) => createMaterial(name, wuling.materials[name], { nativeRegion: true, wuling: true });
    for (const [name, terrain, contour] of [
        ['M_countor_map02_miasma', 1.65, 4.01],
        ['M_countor_map02_river', 2, 0],
    ] as const) {
        const source = wuling.materials[name];
        const material = make(name);
        assert.equal(source.introScale, undefined);
        assert.equal(material.defines._WULING_ZERO_AUX, 1);
        assert.match(material.fragmentShader, /dot\(vAuxNormalWS, vAuxNormalWS\) == 0\.0 \? 0\.0/);
        for (const [prop, value] of Object.entries({
            _Alpha: .5, _Lightness: 2, _TerrainColorIntensity: terrain, _ContourColorIntensity: contour,
        })) {
            assert.equal(source.floats[prop], Math.fround(value));
            assert.equal(material.uniforms[prop].value, Math.fround(value));
        }
        for (const prop of ['_MountainFresnelColor', '_MountainFresnelColor2']) {
            const authored = source.colors[prop];
            assert.deepEqual(material.uniforms[prop].value.toArray(), linearColor(authored));
        }
    }
    assert.equal(make('M_countor_map02').defines._WULING_ZERO_AUX, undefined);

    for (const name of ['M_building', 'M_building01', 'M_river']) {
        const source = wuling.materials[name];
        const material = make(name);
        const alpha = Math.fround(name === 'M_river' ? .537 : .726);
        assert.equal(source.floats._Alpha, alpha);
        assert.equal(source.floats._Lightness, 1);
        assert.equal(source.introScale, undefined);
        assert.equal(material.uniforms._Alpha.value, alpha);
        assert.equal(material.defines._WULING_ZERO_AUX, undefined);
        for (const prop of ['_InnerColor', '_OuterColor']) {
            assert.deepEqual(material.uniforms[prop].value.toArray(), linearColor(source.colors[prop]));
        }
    }
});

test('Wuling applies neutral and intro tracks to every level slot and restores miasma hover',
    { skip: missingWuling }, async (t) => {
        const createMaterial = await materials(t, wuling.textures);
        const { buildScene, loadAssets } = await import(new URL('loader.js', runtime).href);
        const { MapPicking } = await import(new URL('interact.js', runtime).href);
        t.mock.method(globalThis, 'fetch', async (file: string) => new Response(readFileSync(new URL(file, assets))));
        const loaded = await loadAssets((file: string) => file, new AbortController().signal, 'Wuling');
        const { panel, buildings, hoverTracks } = buildScene(loaded, new THREE.Scene(), createMaterial);
        const picking = new MapPicking(new THREE.OrthographicCamera(), panel, hoverTracks);
        picking.groups = picking.buildGroups();
        const getLevelMesh = (level: string) => {
            const mesh = buildings.getObjectByName('map02_' + level + '_building(Clone)') as
                THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial[]>;
            assert.ok(mesh?.isMesh && mesh.visible);
            assert.equal(mesh.renderOrder, 6);
            assert.ok(mesh.material.length > 1);
            for (const material of mesh.material) {
                assert.equal(material.userData.itemOrder, material.name === 'M_building' ? 20 : undefined);
            }
            return mesh;
        };
        const riverMesh = getLevelMesh('lv001');
        const river = riverMesh.material.find(({ name }) => name === 'M_river');
        assert.ok(river);
        for (const { uniforms } of riverMesh.material) {
            assert.equal(uniforms._Lightness.value, 1);
            assert.equal(uniforms._Alpha.value, Math.fround(.537));
            assert.deepEqual(uniforms._InnerColor.value.toArray(), linearColor([1, 1, 1, 1]));
            const outer = Math.fround(.7509433);
            assert.deepEqual(uniforms._OuterColor.value.toArray(), linearColor([outer, outer, outer, 1]));
        }
        const mountain = panel.getObjectByName('S_regionMap_terrain') as typeof riverMesh;
        assert.equal(mountain.material[0].uniforms._Alpha.value, wuling.materials.M_countor_map02.floats._Alpha);

        const alpha = Math.fround(.726);
        const buildingsToCheck = ['lv007', 'lv008'].map((level, index) => {
            const mesh = getLevelMesh(level);
            const slot = mesh.material.findIndex(({ name }) => name === 'M_countor_map02_miasma');
            assert.equal(mesh.geometry.groups[slot].count, index === 0 ? 396 : 1026);
            for (const material of mesh.material.filter(({ uniforms }) => uniforms._Alpha)) {
                assert.equal(material.uniforms._Alpha.value, alpha);
                assert.equal(material.uniforms._Lightness.value, 1);
            }
            const uniforms = mesh.material[slot].uniforms;
            assert.equal(uniforms._ContourColorIntensity.value, Math.fround(4.01));
            assert.equal(uniforms._TerrainColorIntensity.value, Math.fround(1.65));
            return { level, mesh, uniforms };
        });
        const tree = buildingsToCheck[1].mesh.material.find(({ name }) => name === 'M_countor_map02_vfx');
        assert.ok(tree?.visible);
        assert.equal(tree.uniforms._TintColorAlpha.value, Math.fround(.96));
        for (const { level, uniforms } of buildingsToCheck) {
            picking.setHover(level);
            picking.update(.08);
            assert.ok(uniforms._Lightness.value > 1 && uniforms._Lightness.value < 1.4);
            picking.update(.2);
            assert.ok(Math.abs(uniforms._Lightness.value - 1.4) < 1e-6);
            picking.setHover(null);
            picking.update(.08);
            assert.ok(uniforms._Lightness.value > 1 && uniforms._Lightness.value < 1.4);
            picking.update(.2);
            assert.equal(uniforms._Lightness.value, 1);
            assert.equal(uniforms._Alpha.value, alpha);
            assert.ok(buildingsToCheck.every(({ mesh }) => mesh.visible) && tree.visible);
        }
    });

test('Valley scene draws background dots and crosses above the depth-writing mountain', { skip: missingValley }, async (t) => {
    const createMaterial = await materials(t, valley.textures);
    const { buildScene } = await import(new URL('loader.js', runtime).href);
    const defs = JSON.parse(readFileSync(new URL('materials.json', assets), 'utf8'));
    const stubMesh = {
        name: 'stub',
        vertices: new Float32Array(9),
        indices: new Uint32Array([0, 1, 2]),
        subMeshes: [{ indexCount: 3 }],
        mirrored: true,
    };
    const meshes = Object.fromEntries(valley.entries.map(([id]: [string]) => [id, stubMesh]));
    const root = new THREE.Scene();
    buildScene({ scene: valley.scene, materials: { ...defs, ...valley.materials }, meshes, nativeRegion: 'Valley_4' }, root, createMaterial);
    const crosses: THREE.Mesh[] = [];
    let dot: THREE.Mesh | undefined;
    let mountain: THREE.Mesh | undefined;
    root.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        if (object.name === 'MapBgDotPlane') dot = object;
        else if (object.name === 'S_regionMap_mountain') mountain = object;
        else if (/^DecoCross/.test(object.name)) crosses.push(object);
    });
    assert.ok(dot && mountain && crosses.length === 6);
    assert.equal((dot.material as THREE.ShaderMaterial).depthTest, false);
    assert.equal(dot.renderOrder, 30);
    assert.equal(mountain.renderOrder, 0);
    for (const cross of crosses) assert.equal(cross.renderOrder, 7);
});

test('Valley raycasts the building silhouette and interpolates both hover glows', { skip: missingRuntime }, async () => {
    const { MapPicking } = await import(new URL('interact.js', runtime).href);
    const scene = new THREE.Group();
    const camera = new THREE.OrthographicCamera(-5, 5, 5, -5);
    camera.position.z = 10;
    camera.updateMatrixWorld();
    const building = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
        defines: { _NATIVE_VALLEY: 1, _USE_BUILDING: 1 }, uniforms: { _Lightness: { value: 1 } },
    }));
    building.name = 'map01_lv002_building(Clone)';
    scene.add(building);
    const hover = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.ShaderMaterial({
        defines: { _NATIVE_VALLEY: 1, _USE_OUTLINE_NATIVE: 1 },
        uniforms: { _Lightness: { value: 1 }, _Alpha: { value: 0 } },
    }));
    hover.name = 'Glow01_hover';
    hover.position.z = 1;
    building.add(hover);
    const shadow = hover.clone();
    shadow.material = hover.material.clone();
    shadow.name = 'Glow01_shadow_hover';
    hover.add(shadow);

    const picking = new MapPicking(camera, scene);
    picking.groups = picking.buildGroups();
    assert.equal(picking.hover(new THREE.Vector2(.5, .5)), null);
    assert.equal(picking.hover(new THREE.Vector2(0, 0)), 'lv002');

    const values = () => [building.material.uniforms._Lightness.value,
        hover.material.uniforms._Alpha.value, shadow.material.uniforms._Alpha.value];
    picking.setHover('lv002');
    picking.update(1 / 12);
    assert.deepEqual(values(), [1.2, .5, .05]);
    picking.update(1 / 12);
    assert.deepEqual(values(), [1.4, 1, .1]);
    assert.equal(picking.isSettled(), true);
    picking.setHover(null);
    picking.update(1 / 6);
    assert.deepEqual(values(), [1, 0, 0]);
});

test('Wuling FXAA render target picks the highest common MSAA count up to 4 across RGBA16F and DEPTH_COMPONENT24',
    { skip: missingRuntime }, async (t) => {
        setGlobal(t, 'window', Object.assign(new EventTarget(), {
            matchMedia: () => ({ matches: false, addEventListener() {} }),
        }));
        setGlobal(t, 'document', Object.assign(new EventTarget(), { hidden: false }));
        setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
        setGlobal(t, 'devicePixelRatio', 1);
        setGlobal(t, 'cancelAnimationFrame', () => {});

        async function runCase(colorSamples: number[] | null, depthSamples: number[] | null) {
            let capturedRt: { texture: { type: number }; samples: number } | undefined;
            const gl = {
                RENDERBUFFER: 0x8d41,
                RGBA16F: 0x881a,
                DEPTH_COMPONENT24: 0x81a6,
                SAMPLES: 0x80a9,
                getExtension: (name: string) => (name === 'EXT_color_buffer_float' ? {} : null),
                getInternalformatParameter: (_target: number, internalformat: number) =>
                    internalformat === 0x881a ? colorSamples && new Int32Array(colorSamples)
                        : depthSamples && new Int32Array(depthSamples),
            };
            class FakeRenderer {
                capabilities = { isWebGL2: true };
                domElement = { width: 800, height: 600 };
                setClearColor() {}
                setTransparentSort() {}
                getContext() { return gl; }
                setPixelRatio() {}
                setSize() {}
                dispose() {}
                forceContextLoss() {}
            }
            const { createEngine } = await importModule(t, new URL('../dial/engine.js', import.meta.url), {
                three: { ...THREE, WebGLRenderer: FakeRenderer },
                '../.dial-runtime/fxaa.js': {
                    RegionMapFXAA: class {
                        rt = { texture: { type: THREE.UnsignedByteType }, samples: 4 };
                        constructor() { capturedRt = this.rt; }
                        setSize() {}
                        render() {}
                        dispose() {}
                    },
                },
                '../.dial-runtime/interact.js': {
                    MapParallax: class { setPointer() {} setManualOrbit() {} update() {} isSettled() { return true; } },
                    MapPicking: class { buildGroups() { return new Map(); } update() {} isSettled() { return true; } },
                },
                '../.dial-runtime/loader.js': {
                    loadAssets: async () => ({ textures: {} }),
                    buildScene: () => ({
                        panel: new THREE.Group(), vfsWuling: true, hoverTracks: [], stats: { terrainMats: [] },
                    }),
                },
                '../.dial-runtime/materials.js': {
                    createMaterials: () => ({
                        shared: {
                            uTime: { value: 0 }, uResolution: { value: new THREE.Vector2() },
                            uViewProj: { value: new THREE.Matrix4() }, uViewDir: { value: new THREE.Vector3() },
                        },
                        createMaterial: () => ({}),
                        texturesReady: async () => {},
                    }),
                },
                './navigation.js': {
                    bindNavigation: () => ({
                        cancel() {}, update() { return false; }, isSettled() { return true; }, wheelZooming: false,
                    }),
                },
            });
            const canvas = { clientWidth: 800, clientHeight: 600, width: 800, height: 600 };
            const engine = createEngine(canvas, '/dial/assets/', 'Wuling');
            try {
                await engine.ready;
                return { type: capturedRt!.texture.type, samples: capturedRt!.samples };
            } finally {
                engine.dispose();
            }
        }

        assert.deepEqual(await runCase([2], [4]), { type: THREE.HalfFloatType, samples: 0 });
        assert.deepEqual(await runCase([8, 2], [8, 4, 2]), { type: THREE.HalfFloatType, samples: 2 });
        assert.deepEqual(await runCase([4, 2], [4, 2]), { type: THREE.HalfFloatType, samples: 4 });
        assert.deepEqual(await runCase([], [4]), { type: THREE.HalfFloatType, samples: 0 });
        assert.deepEqual(await runCase([2], null), { type: THREE.HalfFloatType, samples: 0 });
    });

test('logical textures sharing a file retain independent sampling and color space', { skip: missingRuntime }, async (t) => {
    const { createMaterials } = await import(new URL('materials.js', runtime).href);
    const load = t.mock.method(THREE.TextureLoader.prototype, 'load', () => new THREE.Texture());
    const file = 'a'.repeat(64) + '.webp';
    const { createMaterial } = createMaterials((path: string) => path, {
        first: { file, srgb: true, sampler: { wrapU: 0, wrapV: 1, filterMode: 0 }, mipCount: 1 },
        second: { file, srgb: false, sampler: { wrapU: 2, wrapV: 0, filterMode: 2 }, mipCount: 5 },
    });
    const texture = (tex: string) => createMaterial(tex, {
        shader: 'MapBgDot', textures: { _MainTex: { tex, scale: [1, 1], offset: [0, 0] } },
    }).uniforms._MainTex.value as THREE.Texture;
    const a = texture('first'), b = texture('second');
    assert.notEqual(a, b);
    assert.equal(texture('first'), a);
    assert.deepEqual(load.mock.calls.map(({ arguments: [url] }) => url), ['textures/' + file, 'textures/' + file]);
    const settings = (texture: THREE.Texture) =>
        [texture.wrapS, texture.wrapT, texture.minFilter, texture.magFilter, texture.generateMipmaps, texture.colorSpace];
    assert.deepEqual(settings(a), [THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, THREE.NearestFilter,
        THREE.NearestFilter, false, THREE.SRGBColorSpace]);
    assert.deepEqual(settings(b), [THREE.MirroredRepeatWrapping, THREE.RepeatWrapping, THREE.LinearMipmapLinearFilter,
        THREE.LinearFilter, true, THREE.NoColorSpace]);
});
