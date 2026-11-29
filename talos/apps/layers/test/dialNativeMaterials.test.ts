import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import * as THREE from 'three';

const runtime = new URL('../.dial-runtime/', import.meta.url);
const assets = new URL('../public/dial/assets/', import.meta.url);
const valleyFile = new URL('atlos-valley.json', assets);
const valley = existsSync(valleyFile) ? JSON.parse(readFileSync(valleyFile, 'utf8')) : null;
const missingRuntime = existsSync(new URL('materials.js', runtime)) ? false : 'Run dial:prepare first';
const missingValley = missingRuntime || (!valley && 'Prepare the native Region01 export first');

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
