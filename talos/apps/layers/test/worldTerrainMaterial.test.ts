import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MeshStandardMaterial, NoBlending, ShaderLib, UniformsUtils, type WebGLRenderer } from 'three';
import { createFadingFloorMaterial, createFloorSliceMaterials, createWorldTerrainMaterial } from '../src/scene/region/floorMesh.ts';
import { launchWebGLChromium } from './chromium.ts';
import { styleTokensModule } from './styleTokens.ts';
import ts from 'typescript';

function compile(material: MeshStandardMaterial) {
    const shader = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader,
        uniforms: UniformsUtils.clone(ShaderLib.standard.uniforms) };
    material.onBeforeCompile(shader as Parameters<MeshStandardMaterial['onBeforeCompile']>[0], {} as WebGLRenderer);
    return shader;
}

test('Terrain applies slope and dimming before lighting and keeps its depth-writing Bayer shader', () => {
    const terrain = createWorldTerrainMaterial(0);
    const { material } = terrain;
    const { fragmentShader, uniforms } = compile(material);
    const normal = fragmentShader.indexOf('#include <normal_fragment_maps>');
    const relief = fragmentShader.indexOf('vec3 reliefNormal');
    const lighting = fragmentShader.indexOf('#include <lights_physical_fragment>');
    assert(normal >= 0 && normal < relief && relief < lighting);
    assert(fragmentShader.slice(relief, lighting).includes('1.0 - 0.28 * dim'));
    assert.match(fragmentShader, /if \(fadeOpacity < 0\.999\)/);
    assert.match(fragmentShader, /int rank = 4 \* bayer2/);
    const version = material.version;
    terrain.setOpacity(.5);
    assert.equal(uniforms.fadeOpacity.value, .5);
    assert.equal(material.version, version);
    assert.equal(material.depthWrite, true);
    assert.equal(material.transparent, false);
    assert.equal(material.blending, NoBlending);
    material.dispose();
});

test('outgoing solid and slice floors share depth-writing dither and preserve translucent muted floors', () => {
    const solid = createFadingFloorMaterial(0);
    const slice = createFloorSliceMaterials(0);
    for (const [material, setOpacity] of [[solid.material, solid.setOpacity], [slice.opaque, slice.setOpacity]] as const) {
        const shader = compile(material);
        const version = material.version;
        assert.match(shader.fragmentShader, /int rank = 4 \* bayer2/);
        assert.equal(shader.uniforms.fadeOpacity.value, 1);
        setOpacity(.5);
        assert.equal(shader.uniforms.fadeOpacity.value, .5);
        assert.equal(material.version, version);
        assert.equal(material.transparent, false);
        assert.equal(material.depthWrite, true);
        assert.equal(material.blending, NoBlending);
    }
    assert.notEqual(solid.material.customProgramCacheKey(), slice.opaque.customProgramCacheKey());
    assert.match(compile(slice.opaque).fragmentShader, /if \(vElevation < floorSliceBand\.x \|\| vElevation > floorSliceBand\.y\) discard;/);
    assert.doesNotMatch(compile(slice.muted).fragmentShader, /fadeOpacity/);
    assert.equal(slice.muted.transparent, true);
    assert.equal(slice.muted.depthWrite, false);
    solid.material.dispose();
    slice.dispose();
});

test('Terrain renders slope relief, sibling dimming and a depth-writing Bayer fade in WebGL', async (t) => {
    const origin = 'https://terrain.test';
    const threeEntry = new URL(import.meta.resolve('three'));
    const browser = await launchWebGLChromium(t);
    if (!browser) return;
    try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
        await page.route(origin + '/**', (route) => {
            const { pathname } = new URL(route.request().url());
            if (pathname === '/') return route.fulfill({ contentType: 'text/html', body:
                '<!doctype html><script type="importmap">{"imports":{"three":"/three/index.js"}}</script>' });
            if (pathname === '/styles/tokens.module.scss') return route.fulfill({
                body: styleTokensModule(), contentType: 'text/javascript',
            });
            if (['/scene/region/floorMesh.ts', '/model/elevation.ts', '/scene/region/layerCameraFrame.ts', '/scene/region/regionComposition.ts'].includes(pathname)) {
                const source = readFileSync(new URL('../src' + pathname, import.meta.url), 'utf8');
                const { outputText } = ts.transpileModule(source, {
                    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
                });
                return route.fulfill({ body: outputText, contentType: 'text/javascript' });
            }
            if (pathname.startsWith('/three/')) {
                const script = pathname === '/three/index.js' ? threeEntry : new URL('.' + pathname.slice('/three'.length), threeEntry);
                return route.fulfill({ path: fileURLToPath(script), contentType: 'text/javascript' });
            }
            return route.abort();
        });
        await page.goto(origin);
        const result = await page.evaluate(async () => {
            const THREE = await import(location.origin + '/three/index.js') as typeof import('three');
            const { createFloorMaterial, createFadingFloorMaterial, createFloorSliceMaterials, createWorldTerrainMaterial, heightScale } =
                await import(location.origin + '/scene/region/floorMesh.ts') as typeof import('../src/scene/region/floorMesh');
            const renderer = new THREE.WebGLRenderer();
            renderer.setSize(64, 64);
            const target = new THREE.WebGLRenderTarget(64, 64);
            renderer.setRenderTarget(target);
            renderer.setClearColor(0, 0);
            const scene = new THREE.Scene();
            scene.add(new THREE.AmbientLight(0xffffff, 2));
            const camera = new THREE.OrthographicCamera(-5, 5, 5, -5, 1, 100);
            camera.position.set(0, 30, 0);
            camera.up.set(0, 0, -1);
            camera.lookAt(0, 0, 0);
            const plane = (angle: number) => {
                const geometry = new THREE.PlaneGeometry(25, 25).rotateX(angle);
                const colors = new Float32Array(geometry.getAttribute('position').count * 3).fill(.55);
                geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
                return geometry;
            };
            const flat = plane(-Math.PI / 2), slope = plane(-Math.PI / 6);
            const terrain = createWorldTerrainMaterial(6 / heightScale);
            const preview = createFadingFloorMaterial(6 / heightScale, 0);
            const originShift = 100;
            const nextFloor = createFadingFloorMaterial(6 / heightScale + originShift, 0);
            const nextGeometry = slope.clone().translate(0, -originShift * heightScale, 0);
            const wrongOrigin = createFadingFloorMaterial(6 / heightScale);
            const floor = createFloorMaterial(6 / heightScale);
            const solid = createFadingFloorMaterial(6 / heightScale);
            const slice = createFloorSliceMaterials(6 / heightScale);
            slice.band.set(2, 4);
            const front = flat.clone();
            const rear = flat.clone().translate(0, -2, 0);
            const colorPlane = (geometry: typeof flat, channel: number) => {
                const colors = geometry.getAttribute('color');
                for (let i = 0; i < colors.count; i++) colors.setXYZ(i, channel === 0 ? .55 : 0, 0, channel === 2 ? .55 : 0);
            };
            colorPlane(front, 0);
            colorPlane(rear, 2);
            const rearMesh = new THREE.Mesh(rear, solid.material);
            rearMesh.renderOrder = 2;
            const mesh = new THREE.Mesh(flat, terrain.material);
            scene.add(mesh);
            const readBytes = () => {
                renderer.render(scene, camera);
                const bytes = new Uint8Array(4 * 4 * 4);
                renderer.readRenderTargetPixels(target, 30, 30, 4, 4, bytes);
                return bytes;
            };
            const read = () => {
                const bytes = readBytes();
                const red = Array.from({ length: 16 }, (_, i) => bytes[i * 4]);
                return { lit: red.filter((value) => value > 0).length, mean: red.reduce((sum, value) => sum + value, 0) / 16 };
            };
            const readContours = () => {
                renderer.render(scene, camera);
                const bytes = new Uint8Array(32 * 32 * 4);
                renderer.readRenderTargetPixels(target, 16, 16, 32, 32, bytes);
                return bytes;
            };
            try {
                const up = read();
                mesh.geometry = slope;
                const tilt = read();
                mesh.geometry = flat;
                terrain.uniforms.dim.value = 1;
                const dim = read();
                terrain.uniforms.dim.value = 0;
                const version = terrain.material.version;
                terrain.setOpacity(.5);
                const half = read();
                mesh.material = preview.material;
                preview.setOpacity(1);
                const filledPreview = read();
                const programs = renderer.info.programs!.slice();
                mesh.geometry = nextGeometry;
                mesh.position.y = originShift * heightScale;
                mesh.material = nextFloor.material;
                const hiddenNext = read();
                const reusedPrograms = renderer.info.programs!.length === programs.length &&
                    renderer.info.programs!.every((program) => programs.includes(program));
                nextFloor.setOpacity(1);
                const translatedPreview = readContours();
                mesh.material = wrongOrigin.material;
                const wrongPreview = readContours();
                mesh.position.y = 0;
                camera.position.y -= originShift * heightScale;
                mesh.material = nextFloor.material;
                const destinationLocal = readContours();
                camera.position.y += originShift * heightScale;
                const pixelDifference = (a: Uint8Array, b: Uint8Array) =>
                    a.filter((channel, i) => i % 4 === 0 && Math.abs(channel - b[i]) > 1).length;
                const translatedDiff = pixelDifference(translatedPreview, destinationLocal);
                const wrongOriginDiff = pixelDifference(translatedPreview, wrongPreview);
                mesh.geometry = flat;
                mesh.material = floor;
                const regionFloor = read();
                mesh.geometry = front;
                mesh.renderOrder = 1;
                scene.add(rearMesh);
                const depthCheck = (material: typeof floor) => {
                    // Draw the blue rear face second. It must fail the depth test
                    // at each pixel already covered by the red front face.
                    mesh.material = rearMesh.material = material;
                    const bytes = readBytes();
                    return {
                        frontPixels: bytes.filter((value, i) => i % 4 === 0 && value > 0).length,
                        rearPixels: bytes.filter((value, i) => i % 4 === 2 && value > 0).length,
                    };
                };
                solid.setOpacity(.5);
                slice.setOpacity(.5);
                const solidFade = depthCheck(solid.material);
                const sliceFade = depthCheck(slice.opaque);
                slice.band.set(2, 3);
                const clippedFront = depthCheck(slice.opaque);
                return { up, tilt, dim, half, depthWrite: terrain.material.depthWrite, transparent: terrain.material.transparent,
                    version, fadeVersion: terrain.material.version, filledPreview, regionFloor,
                    previewWritesDepth: preview.material.depthWrite, previewTransparent: preview.material.transparent,
                    solidFade, sliceFade, clippedFront, hiddenNext, translatedDiff, wrongOriginDiff, reusedPrograms };
            } finally {
                flat.dispose();
                slope.dispose();
                terrain.material.dispose();
                preview.material.dispose();
                nextFloor.material.dispose();
                wrongOrigin.material.dispose();
                nextGeometry.dispose();
                floor.dispose();
                front.dispose();
                rear.dispose();
                solid.material.dispose();
                slice.dispose();
                target.dispose();
                renderer.dispose();
            }
        });
        t.diagnostic(JSON.stringify(result));
        assert.deepEqual(errors, []);
        assert.equal(result.up.lit, 16);
        assert.equal(result.tilt.lit, 16);
        assert(result.tilt.mean < result.up.mean - 2, 'slope relief darkens under identical ambient light');
        assert(result.dim.mean < result.up.mean - 8, 'sibling dimming reaches the lit diffuse calculation');
        assert.equal(result.half.lit, 8);
        assert.equal(result.depthWrite, true);
        assert.equal(result.transparent, false);
        assert.equal(result.version, result.fadeVersion);
        assert.deepEqual(result.filledPreview, result.regionFloor);
        assert.equal(result.reusedPrograms, true);
        assert.equal(result.hiddenNext.lit, 0, 'the new material has its own fade uniform');
        assert.equal(result.translatedDiff, 0, 'the translated slope matches its destination-local contours');
        assert(result.wrongOriginDiff > 32, 'the incorrect origin shifts visible elevation contours');
        assert.equal(result.previewWritesDepth, true);
        assert.equal(result.previewTransparent, false);
        assert.deepEqual(result.solidFade, { frontPixels: 8, rearPixels: 0 });
        assert.deepEqual(result.sliceFade, { frontPixels: 8, rearPixels: 0 });
        assert.deepEqual(result.clippedFront, { frontPixels: 0, rearPixels: 8 });
    } finally {
        await browser.close();
    }
});
