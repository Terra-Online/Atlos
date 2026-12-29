import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { launchWebGLChromium } from './chromium.ts';
import { dialConfig } from '../scripts/release/dial-release.mjs';
import { hideTerrainFace } from '../scripts/region/terrain-overrides.mjs';
import * as THREE from 'three';
import { importModule, setGlobal } from './importModule.ts';
import { styleTokensModule } from './styleTokens.ts';

const assets = new URL('../public/dial/assets/', import.meta.url);
const catalogFile = new URL('atlos-dijiang.json', assets);
const catalogJson = existsSync(catalogFile) ? readFileSync(catalogFile, 'utf8') : '';
const catalog = catalogJson && JSON.parse(catalogJson);
const runtime = new URL('../.dial-runtime/', import.meta.url);
const entry = { level: 'base01_lv001', subregion: 'DJ_1', bounds: { min: [-80, 0, -100], max: [80, 20, 100] } };
const missingDijiang = !catalog && 'Prepare the Dijiang Diorama first';
const linesTexture = 'region02/T_building_lines.webp';

function releaseFixture(t: TestContext) {
    const directory = mkdtempSync(join(tmpdir(), 'dial-release-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const assets = join(directory, 'assets');
    const runtime = join(directory, 'runtime');
    const regionIndex = join(directory, 'index.json');
    const catalogPath = join(assets, 'atlos-dijiang.json');
    const catalog = {
        kind: 'dijiang-exterior',
        hull: { mesh: 'DijiangHull', sourceGeneration: 'test-generation' },
        binary: 'dijiang-0123456789ab.bin',
        entries: [['DijiangHull']],
        materials: { hull: { textures: { lines: { tex: 'lines' }, dots: { tex: 'dots' } } } },
        textures: { lines: { file: linesTexture }, extra: {} },
    };
    const writeCatalog = (value: unknown = catalog) => writeFileSync(catalogPath, JSON.stringify(value));
    const writeIndex = (regions: Record<string, string>) => writeFileSync(regionIndex, JSON.stringify({ version: 2, regions }));
    mkdirSync(join(assets, 'textures/region02'), { recursive: true });
    mkdirSync(runtime);
    const binary = 'region02-0123456789ab.bin';
    for (const file of ['index.json', 'materials.json', 'scene.json']) writeFileSync(join(assets, file), '{}');
    writeFileSync(join(assets, 'atlos-valley.json'), 'null');
    writeFileSync(join(assets, 'atlos-wuling.json'), JSON.stringify({ binary }));
    for (const file of [binary, catalog.binary,
        `textures/${linesTexture}`, 'textures/dots.webp', 'textures/extra.webp']) {
        writeFileSync(join(assets, file), '');
    }
    for (const file of ['interact.js', 'fxaa.js', 'loader.js', 'materials.js', 'shaders.js']) {
        writeFileSync(join(runtime, file), '');
    }
    writeFileSync(join(runtime, 'loader.js'), 'export const packedCatalogVersion = 1;');
    writeCatalog();
    writeIndex({ DJ_1: 'base01_lv001' });
    return {
        assets, runtime, regionIndex, catalog, catalogPath, writeCatalog, writeIndex,
        config: () => dialConfig({ building: true, sourceOnly: false, assetsHost: 'https://cdn.example' },
            { assets, runtime, regionIndex }),
    };
}

test('dialConfig validates the Dijiang assets required by the region index', async (t) => {
    await t.test('versions a valid Dijiang release', (t) => {
        const { config } = releaseFixture(t);
        const { ready, version, assetBase } = config();
        assert.equal(ready, true);
        assert.match(version!, /^[a-f0-9]{16}$/);
        assert.equal(assetBase, `https://cdn.example/layer/dial/${version}/assets/`);
    });

    await t.test('requires an upgraded loader instead of silently publishing the old layout', (t) => {
        const { runtime, config } = releaseFixture(t);
        writeFileSync(join(runtime, 'loader.js'), 'export function loadAssets() {}');
        assert.throws(config, /Outdated Diorama loader.*dial:prepare/);
    });

    await t.test('only includes the panel mesh for a non-VFS Wuling export', (t) => {
        const { assets, config } = releaseFixture(t);
        const binary = 'meshes-0123456789ab.bin';
        writeFileSync(join(assets, 'atlos-meshes.json'), JSON.stringify({ binary }));
        writeFileSync(join(assets, binary), 'model');
        const native = config();
        assert.ok(!native.files.includes(binary));
        writeFileSync(join(assets, binary), 'changed');
        assert.equal(config().version, native.version);
        writeFileSync(join(assets, 'atlos-wuling.json'), 'null');
        assert.ok(config().files.includes(binary));
    });

    await t.test('allows releases without Dijiang in the index', (t) => {
        const { catalogPath, regionIndex, writeIndex, config } = releaseFixture(t);
        rmSync(catalogPath);
        writeIndex({ WL_11: 'map02_lv011' });
        assert.equal(config().ready, true);
        rmSync(regionIndex);
        assert.equal(config().ready, true);
    });

    await t.test('requires Dijiang for other DJ subregions mapped to Dijiang', (t) => {
        const { writeCatalog, writeIndex, config } = releaseFixture(t);
        writeCatalog(null);
        for (const level of ['base01_lv002', 'DJ_1']) {
            writeIndex({ DJ_2: level });
            assert.equal(config().ready, false);
        }
    });

    await t.test('allows a catalog with no texture references and no textures directory', (t) => {
        const { assets, catalog, writeCatalog, config } = releaseFixture(t);
        writeCatalog({ ...catalog, materials: {}, textures: {} });
        rmSync(join(assets, 'textures'), { recursive: true });
        const { ready, version } = config();
        assert.equal(ready, true);
        assert.match(version!, /^[a-f0-9]{16}$/);
    });

    const replaceWithSymlink = (path: string) => {
        const target = path + '.bak';
        renameSync(path, target);
        symlinkSync(target, path);
    };
    const replaceWithDirectory = (path: string) => {
        rmSync(path);
        mkdirSync(path);
    };
    const cases: Record<string, (fixture: ReturnType<typeof releaseFixture>) => void> = {
        'missing catalog': ({ catalogPath }) => rmSync(catalogPath),
        'symlinked catalog': ({ catalogPath }) => replaceWithSymlink(catalogPath),
        'catalog directory': ({ catalogPath }) => replaceWithDirectory(catalogPath),
        'malformed catalog': ({ catalogPath }) => writeFileSync(catalogPath, '{'),
        'null catalog': ({ writeCatalog }) => writeCatalog(null),
        'wrong catalog kind': ({ catalog, writeCatalog }) => writeCatalog({ ...catalog, kind: 'spaceship' }),
        'stale spaceship binary': ({ assets, catalog, writeCatalog }) => {
            const binary = 'spaceship-0123456789ab.bin';
            writeFileSync(join(assets, binary), '');
            writeCatalog({ ...catalog, binary });
        },
        'missing hull mesh name': ({ catalog, writeCatalog }) =>
            writeCatalog({ ...catalog, hull: { ...catalog.hull, mesh: '' } }),
        'missing hull source generation': ({ catalog, writeCatalog }) =>
            writeCatalog({ ...catalog, hull: { mesh: catalog.hull.mesh } }),
        'missing hull mesh entry': ({ catalog, writeCatalog }) => writeCatalog({ ...catalog, entries: [['OtherMesh']] }),
        'missing Dijiang binary': ({ assets, catalog }) => rmSync(join(assets, catalog.binary)),
        'symlinked Dijiang binary': ({ assets, catalog }) => replaceWithSymlink(join(assets, catalog.binary)),
        'Dijiang binary directory': ({ assets, catalog }) => replaceWithDirectory(join(assets, catalog.binary)),
        'wrong Dijiang binary filename casing': ({ assets, catalog }) => {
            rmSync(join(assets, catalog.binary));
            writeFileSync(join(assets, catalog.binary.replace('ab.bin', 'AB.bin')), '');
        },
        'null material': ({ catalog, writeCatalog }) => writeCatalog({ ...catalog, materials: { M_building: null } }),
        'missing textures directory': ({ assets }) => rmSync(join(assets, 'textures'), { recursive: true }),
        'symlinked textures directory': ({ assets }) => {
            const directory = join(assets, 'textures');
            const target = join(assets, 'other-textures');
            renameSync(directory, target);
            symlinkSync(target, directory, 'dir');
        },
        'symlinked texture subdirectory': ({ assets }) => {
            const directory = join(assets, 'textures/region02');
            const target = join(assets, 'textures/other-region');
            renameSync(directory, target);
            symlinkSync(target, directory, 'dir');
        },
        'missing file-backed material texture': ({ assets }) => rmSync(join(assets, 'textures', linesTexture)),
        'symlinked texture file': ({ assets }) => replaceWithSymlink(join(assets, 'textures', linesTexture)),
        'missing material texture without metadata': ({ assets }) => rmSync(join(assets, 'textures/dots.webp')),
        'missing declared texture without a material reference': ({ assets }) => rmSync(join(assets, 'textures/extra.webp')),
        'texture path outside the texture directory': ({ assets, catalog, writeCatalog }) => {
            writeFileSync(join(assets, 'outside.webp'), '');
            catalog.textures.lines.file = '../outside.webp';
            writeCatalog();
        },
        'texture path traversing back into the textures directory': ({ catalog, writeCatalog }) => {
            catalog.textures.lines.file = `../textures/${linesTexture}`;
            writeCatalog();
        },
        'tab in a texture filename': ({ assets, catalog, writeCatalog }) => {
            const file = 'region02/\tT_building_lines.webp';
            writeFileSync(join(assets, 'textures', file), '');
            catalog.textures.lines.file = file;
            writeCatalog();
        },
        'trailing space in a texture filename': ({ assets, catalog, writeCatalog }) => {
            const file = linesTexture + ' ';
            writeFileSync(join(assets, 'textures', file), '');
            catalog.textures.lines.file = file;
            writeCatalog();
        },
        'wrong texture filename casing': ({ catalog, writeCatalog }) => {
            catalog.textures.lines.file = 'region02/t_building_lines.webp';
            writeCatalog();
        },
        'wrong texture subdirectory casing': ({ catalog, writeCatalog }) => {
            catalog.textures.lines.file = 'Region02/T_building_lines.webp';
            writeCatalog();
        },
    };
    for (const character of ['\\', '?', '#', '%']) {
        cases[`texture filename containing ${JSON.stringify(character)}`] = ({ assets, catalog, writeCatalog }) => {
            const file = `region02/T_building${character}_lines.webp`;
            writeFileSync(join(assets, 'textures', file), '');
            catalog.textures.lines.file = file;
            writeCatalog();
        };
    }
    for (const [name, invalidate] of Object.entries(cases)) {
        await t.test(name, (t) => {
            const fixture = releaseFixture(t);
            invalidate(fixture);
            const { ready, version } = fixture.config();
            assert.equal(ready, false);
            assert.equal(version, undefined);
        });
    }

    await t.test('rejects dot and empty texture path segments', (t) => {
        const { catalog, writeCatalog, config } = releaseFixture(t);
        for (const file of [`./${linesTexture}`, `/${linesTexture}`, `${linesTexture}/`, 'region02//T_building_lines.webp']) {
            catalog.textures.lines.file = file;
            writeCatalog();
            const { ready, version } = config();
            assert.equal(ready, false, file);
            assert.equal(version, undefined, file);
        }
    });
});

test('the prepared Dijiang catalog is compact and preserves file-backed texture settings', { skip: missingDijiang }, () => {
    assert.ok(Buffer.byteLength(catalogJson) < 30_000);
    assert.doesNotMatch(catalogJson, /"dataUrl"|data:/);
    const sampler = { filterMode: 1, wrapU: 0, wrapV: 0 };
    assert.equal(catalog.packVersion, 2);
    const hull = catalog.entries.find(([id]: [string]) => id === catalog.hull.mesh);
    assert.equal(hull[4], 1 << 6, 'only hull indices use two-byte elements');
    const metadata = Object.fromEntries(Object.entries(catalog.textures).map(([name, entry]) => {
        const { file, ...settings } = entry as { file: string };
        const bytes = readFileSync(new URL('textures/' + file, assets));
        assert.equal(file, createHash('sha256').update(bytes).digest('hex') + '.webp', name);
        return [name, settings];
    }));
    assert.deepEqual(metadata, {
        T_building_lines: { srgb: true, sampler, mipCount: 1 },
        map_bg_dot: {},
        T_watchPanel_backGround: { srgb: true, sampler, mipCount: 12 },
        ui_plus_fx_texture: { srgb: false, sampler, mipCount: 6 },
    });
});

test('Dijiang renders its mounted hull material with WebGL', { skip: missingDijiang }, async (t) => {
    const origin = 'https://dial.test';
    const threeEntry = new URL(import.meta.resolve('three'));
    const modules = new Map([
        ['/three/index.js', threeEntry],
        ['/dial/dijiang.js', new URL('../src/dial/dijiang.ts', import.meta.url)],
        ...['loader.js', 'materials.js', 'shaders.js'].map((file): [string, URL] =>
            [`/.dial-runtime/${file}`, new URL(file, runtime)]),
    ]);
    const browser = await launchWebGLChromium(t);
    if (!browser) return;
    try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
        // Serve the prepared catalog, textures and browser modules from one intercepted origin.
        await page.route(`${origin}/**`, (route) => {
            const { pathname } = new URL(route.request().url());
            if (pathname === '/') {
                return route.fulfill({ contentType: 'text/html', body:
                    '<!doctype html><script type="importmap">{"imports":{"three":"/three/index.js"}}</script>' });
            }
            if (pathname === '/styles/tokens.module.scss') return route.fulfill({
                body: styleTokensModule(), contentType: 'text/javascript',
            });
            const module = modules.get(pathname);
            if (module?.pathname.endsWith('.ts')) return route.fulfill({ body: stripTypeScriptTypes(readFileSync(module, 'utf8')), contentType: 'text/javascript' });
            if (module) return route.fulfill({ path: fileURLToPath(module), contentType: 'text/javascript' });
            if (pathname.startsWith('/three/')) {
                const dependency = new URL('.' + pathname.slice('/three'.length), threeEntry);
                return route.fulfill({ path: fileURLToPath(dependency), contentType: 'text/javascript' });
            }
            if (pathname.startsWith('/assets/')) {
                return route.fulfill({ path: fileURLToPath(new URL('.' + pathname.slice('/assets'.length), assets)) });
            }
            return route.abort();
        });
        await page.goto(origin);
        const pixels = await page.evaluate(async () => {
            const [THREE, { loadAssets, buildScene }, { createMaterials }, { mountDijiang }] = await Promise.all([
                import(`${location.origin}/three/index.js`) as Promise<typeof import('three')>,
                import(`${location.origin}/.dial-runtime/loader.js`),
                import(`${location.origin}/.dial-runtime/materials.js`),
                import(`${location.origin}/dial/dijiang.js`),
            ]);
            const consoleError = console.error;
            console.error = (...args: unknown[]) => { throw new Error(args.join(' ')); };
            const renderer = new THREE.WebGLRenderer({ alpha: true, premultipliedAlpha: true });
            try {
                const gl = renderer.getContext();
                renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
                    throw new Error([gl.getProgramInfoLog(program), gl.getShaderInfoLog(vertex),
                        gl.getShaderInfoLog(fragment)].join('\n'));
                };
                const size = 16;
                renderer.setSize(size, size);
                renderer.setClearColor(0, 0);
                const assetUrl = (file: string) => `${location.origin}/assets/${file}`;
                const signal = new AbortController().signal;
                const data = await loadAssets(assetUrl, signal, 'Dijiang');
                const { shared, createMaterial, texturesReady } = createMaterials(assetUrl, data.textures);
                const built = buildScene(data, new THREE.Scene(), createMaterial);
                const { hull } = mountDijiang(built, data.materials, createMaterial, signal);
                await texturesReady();
                shared.uResolution.value.set(size, size);

                // Sample the mounted material in isolation with controlled winding and normals.
                const scene = new THREE.Scene();
                const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 4);
                camera.position.z = 2;
                const geometry = new THREE.BufferGeometry();
                const normals = new THREE.Float32BufferAttribute(new Float32Array(9), 3);
                geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 0, 1, 0], 3));
                geometry.setAttribute('normal', normals);
                geometry.setIndex([0, 1, 2]);
                const index = geometry.getIndex()!;
                const triangle = new THREE.Mesh(geometry, hull.material as THREE.ShaderMaterial);
                scene.add(triangle);
                renderer.compile(scene, camera);
                const programs = renderer.info.programs;
                if (!programs?.length) throw new Error('No WebGL shader program compiled');
                for (const { program, vertexShader, fragmentShader } of programs) {
                    for (const shader of [vertexShader, fragmentShader]) {
                        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                            throw new Error(`Shader compilation failed\n${gl.getShaderInfoLog(shader) ?? ''}`);
                        }
                    }
                    if (!(program instanceof WebGLProgram) || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
                        const log = program instanceof WebGLProgram ? gl.getProgramInfoLog(program) : '';
                        throw new Error(`Shader link failed\n${log ?? ''}`);
                    }
                }

                const readPixel = (normal: [number, number, number], back = false, hover = 0) => {
                    for (let i = 0; i < 3; i++) normals.setXYZ(i, ...normal);
                    normals.needsUpdate = true;
                    index.setX(1, back ? 2 : 1);
                    index.setX(2, back ? 1 : 2);
                    index.needsUpdate = true;
                    triangle.material.uniforms.uHover.value = hover;
                    renderer.render(scene, camera);
                    const rgba = new Uint8Array(4);
                    gl.readPixels(size / 2, size / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
                    const error = gl.getError();
                    if (error !== gl.NO_ERROR) throw new Error(`WebGL draw or readback failed (${error})`);
                    return [...rgba];
                };

                const tilt = Math.sqrt(1 - 0.35 ** 2);
                const front = readPixel([0, 0.35, tilt]);
                const back = readPixel([0, -0.35, -tilt], true);
                const flat = readPixel([0, 0, 1]);
                const degenerate = readPixel([0, -1e-9, 0]);
                const hover = readPixel([0, 0.35, tilt], false, 1);
                // Preserve screen coverage while making the object-space face derivatives degenerate.
                geometry.scale(1e-4, 1e-4, 1e-4);
                triangle.scale.setScalar(1e4);
                const up = readPixel([0, 1, 0]);
                const bothDegenerate = readPixel([0, -1e-9, 0]);
                const HalfArray = Reflect.get(globalThis, 'Float16Array');
                if (typeof HalfArray === 'function') {
                    const halfGeometry = new THREE.BufferGeometry()
                        .setAttribute('position', new THREE.BufferAttribute(new HalfArray([-1, -1, 0, 1, -1, 0, 0, 1, 0]), 3))
                        .setAttribute('normal', new THREE.Float32BufferAttribute([0, 0.35, tilt, 0, 0.35, tilt, 0, 0.35, tilt], 3))
                        .setIndex([0, 1, 2]);
                    const halfTriangle = new THREE.Mesh(halfGeometry, triangle.material);
                    scene.remove(triangle);
                    scene.add(halfTriangle);
                    try {
                        renderer.render(scene, camera);
                        const half = new Uint8Array(4);
                        gl.readPixels(size / 2, size / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, half);
                        const error = gl.getError();
                        if (error !== gl.NO_ERROR) throw new Error(`Half-float WebGL draw failed (${error})`);
                        if (half.some((channel, i) => channel !== front[i])) throw new Error('Half-float draw changed RGBA');
                    } finally {
                        halfGeometry.dispose();
                    }
                }
                return { front, back, flat, degenerate, hover, up, bothDegenerate };
            } finally {
                console.error = consoleError;
                renderer.dispose();
            }
        });
        t.diagnostic(`RGBA8 readback ${JSON.stringify(pixels)}`);
        assert.deepEqual(errors, []);
        for (const [name, [r, g, b, alpha]] of Object.entries(pixels)) {
            assert.ok(Math.abs(alpha - (name === 'back' ? 0.12 : 0.62) * 255) <= 3, `${name} alpha ${alpha}`);
            assert.ok([r, g, b].every((channel) => Number.isFinite(channel) && channel > 0 && channel < alpha),
                `${name} premultiplied RGBA ${[r, g, b, alpha]}`);
        }
        assert.deepEqual(pixels.degenerate, pixels.flat);
        assert.deepEqual(pixels.bothDegenerate, pixels.up);
        for (let i = 0; i < 3; i++) {
            assert.ok(Math.abs(pixels.back[i] - pixels.front[i] * 0.12 / 0.62) <= 1, 'back normal faces the camera');
            assert.ok(pixels.hover[i] >= pixels.front[i] + 2, 'hover brightens the hull');
            assert.ok(pixels.hover[i] * 255 / pixels.hover[3] < 245, 'unpremultiplied hover RGB stays below white');
        }
    } finally {
        await browser.close();
    }
});

async function setup(t: TestContext, compile = () => Promise.resolve()) {
    const { buildScene } = await import(new URL('loader.js', runtime).href);
    const window = Object.assign(new EventTarget(), {
        location: { origin: 'https://layers.example' },
        matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
    });
    const canvas = Object.assign(new EventTarget(), {
        style: {}, clientWidth: 1600, clientHeight: 900, width: 1, height: 1,
        getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; },
    });
    let time = 0;
    let nextFrame: ((time: number) => void) | undefined;
    const draw = (now: number) => {
        assert.ok(nextFrame);
        const callback = nextFrame;
        nextFrame = undefined;
        time = now;
        callback(now);
    };
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', new EventTarget());
    setGlobal(t, 'ResizeObserver', class { observe() {} disconnect() {} });
    setGlobal(t, 'devicePixelRatio', 1);
    setGlobal(t, 'performance', { now: () => time });
    setGlobal(t, 'requestAnimationFrame', (request: (now: number) => void) => { nextFrame = request; return 1; });
    setGlobal(t, 'cancelAnimationFrame', () => { nextFrame = undefined; });
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', (input: string) => {
        const file = new URL(input).pathname.split('/').pop()!;
        requests.push(file);
        return Promise.resolve(new Response(new Uint8Array(readFileSync(new URL(file, assets)))));
    });
    const textureLoads = t.mock.method(THREE.TextureLoader.prototype, 'load', (
        _url: string, onLoad?: (texture: THREE.Texture) => void,
    ) => {
        const texture = new THREE.Texture();
        onLoad?.(texture);
        return texture;
    });
    let panel!: THREE.Group;
    const cameras: THREE.OrthographicCamera[] = [];
    const rendererDispose = t.mock.fn();
    const fxaaDispose = t.mock.fn();
    const { createEngine } = await importModule(t, new URL('../src/dial/engine.ts', import.meta.url), {
        three: {
            ...THREE,
            OrthographicCamera: class extends THREE.OrthographicCamera {
                constructor(...args: ConstructorParameters<typeof THREE.OrthographicCamera>) {
                    super(...args);
                    cameras.push(this);
                }
            },
            WebGLRenderer: class {
                domElement = canvas;
                setClearColor() {}
                setPixelRatio() {}
                setSize(width: number, height: number) { canvas.width = width; canvas.height = height; }
                setRenderTarget() {}
                compileAsync = compile;
                initTexture() {}
                dispose = rendererDispose;
                forceContextLoss() {}
            },
        },
        '../../.dial-runtime/fxaa.js': { RegionMapFXAA: class {
            setSize() {}
            render() {}
            dispose = fxaaDispose;
        } },
        '../../.dial-runtime/loader.js': {
            ...(await import(new URL('loader.js', runtime).href)),
            buildScene(...args: Parameters<typeof buildScene>) {
                const built = buildScene(...args);
                panel = built.panel;
                return built;
            },
        },
        './navigation.ts': { bindNavigation: () => ({
            cancel() {}, update: () => false, isSettled: () => true, isSingleOrbit: () => true,
        }) },
    });
    const { createDialRuntime } = await importModule(t, new URL('../src/dial/bridge.ts', import.meta.url), { './engine.ts': { createEngine } });
    const handle = createDialRuntime(canvas, '/dial/', 'Dijiang');
    t.after(handle.dispose);
    const overview = await handle.ready;
    return { canvas, window, draw, panel, camera: cameras[0], handle, overview, requests, textureLoads, rendererDispose, fxaaDispose };
}

function trackDisposals(t: TestContext, panel: THREE.Group) {
    const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>();
    panel.traverse((object) => {
        const mesh = object as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial | THREE.ShaderMaterial[]>;
        if (!mesh.isMesh) return;
        resources.add(mesh.geometry);
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            resources.add(material);
            for (const { value } of Object.values(material.uniforms)) if (value?.isTexture) resources.add(value);
        }
    });
    const disposals = [...resources].map((resource) => t.mock.method(resource, 'dispose'));
    return () => {
        for (const dispose of disposals) assert.equal(dispose.mock.callCount(), 1);
    };
}

test('Dijiang fits the 3D exterior and decorations, picks triangles and labels, and releases each scene resource once',
    { skip: missingDijiang }, async (t) => {
        const { canvas, window, draw, panel, camera, handle, overview, requests, textureLoads, rendererDispose, fxaaDispose } = await setup(t);
        const onEnter = t.mock.fn<(subregion: string) => void>();
        const onHover = t.mock.fn<(subregion?: string) => void>();
        type Label = { x: number; y: number; visible: boolean; subregion: string };
        let label: Label | undefined;
        let labelsInteractive = false;
        assert.deepEqual(await overview.configure([entry], {
            onEnter, onHover, onFrame: (labels: Label[]) => { label = labels[0]; },
            pickLabel: (x: number, y: number) => labelsInteractive && label && Math.hypot(label.x - x, label.y - y) < 5
                ? label.subregion : undefined,
        }), ['DJ_1']);
        await overview.complete();
        overview.setPaused(false);
        draw(1);

        assert.deepEqual(requests, ['atlos-dijiang.json', catalog.binary]);
        const textureUrls = Object.entries<{ file?: string }>(catalog.textures).map(([name, meta]) =>
            new URL('textures/' + (meta.file ?? name + '.webp'), 'https://layers.example/dial/').href);
        assert.deepEqual(new Set(textureLoads.mock.calls.map(({ arguments: [url] }) => url)), new Set(textureUrls));
        assert.equal(catalog.hull.sourceGeneration, '99099d21a8a42e4856d1facad0cbc9ac');
        assert.equal(panel.name, 'RegionMap3DPanel');
        assert.ok(panel.getObjectByName('MapBgDotPlane'));
        for (const name of ['SpaceShip', 'DijiangDeck', 'DijiangLandmarks']) assert.equal(panel.getObjectByName(name), undefined);
        const stage = panel.getObjectByName('DijiangDiorama')!;
        const hull = stage.children.find((object) => object.name === 'DijiangHull') as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
        assert.ok(hull?.isMesh);
        assert.equal(hull.userData.subregion, 'DJ_1');
        assert.equal(hull.material.name, 'DijiangHullWhiteModel');
        assert.equal(hull.material.transparent, true);
        assert.equal(hull.material.depthWrite, false);
        assert.equal(hull.material.side, THREE.DoubleSide);
        assert.equal(hull.material.forceSinglePass, true);
        assert.ok(hull.material.uniforms._MinimapBuildingTex.value.isTexture);
        const hoverAmount = hull.material.uniforms.uHover;
        assert.equal(hoverAmount.value, 0);
        assert.ok(hull.geometry.index!.array instanceof Uint16Array);
        assert.equal(hull.geometry.index!.count, 88131);
        assert.equal(hull.geometry.attributes.position.count, 14361);
        const normal = new THREE.Vector3();
        const normals = hull.geometry.attributes.normal;
        for (let i = 0; i < normals.count; i++) assert.ok(Math.abs(normal.fromBufferAttribute(normals, i).length() - 1) < 1e-6);

        const crosses: THREE.Mesh[] = [];
        panel.traverseVisible((object) => {
            if (!(object as THREE.Mesh).isMesh) return;
            const mesh = object as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial | THREE.ShaderMaterial[]>;
            const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            assert.ok(materials.every((material) => !material.defines._USE_CONTOUR));
            if (object.name.startsWith('DecoCross')) crosses.push(mesh);
        });
        assert.equal(crosses.length, 6);

        const project = (point: THREE.Vector3) => point.project(camera);
        const assertFitted = () => {
            assert.equal(label?.visible, true);
            assert.equal(label?.subregion, 'DJ_1');
            const info = project(stage.getObjectByName('SpaceshipInfo')!.getWorldPosition(new THREE.Vector3()));
            assert.ok(Math.abs((info.x + 1) * canvas.clientWidth / 2 - label!.x) < 1e-6);
            assert.ok(Math.abs((1 - info.y) * canvas.clientHeight / 2 - label!.y) < 1e-6);
            for (const mesh of [hull, ...crosses]) {
                const positions = mesh.geometry.attributes.position;
                const vertex = new THREE.Vector3();
                for (let i = 0; i < positions.count; i++) {
                    const point = project(mesh.localToWorld(vertex.fromBufferAttribute(positions, i)));
                    assert.ok(Math.abs(point.x) < .97 && Math.abs(point.y) < .97, mesh.name);
                }
            }
        };

        const desktop = overview.maxSize();
        assertFitted();
        canvas.clientWidth = 390;
        canvas.clientHeight = 844;
        window.dispatchEvent(new Event('resize'));
        draw(2);
        assert.ok(overview.maxSize() > desktop && camera.view?.enabled);
        assertFitted();
        const portrait = overview.snapshotView();
        overview.restoreView({ ...portrait, orbitPitch: 12, orbitYaw: 20 });
        draw(3);
        assert.equal(overview.snapshotView().orbitYaw, 20);
        assertFitted();
        overview.reset();
        canvas.clientWidth = 1600;
        canvas.clientHeight = 900;
        window.dispatchEvent(new Event('resize'));
        draw(4);
        assert.equal(overview.maxSize(), desktop);
        assert.ok(!camera.view?.enabled);
        assertFitted();

        const ray = new THREE.Raycaster();
        const bounds = new THREE.Box3().setFromObject(hull);
        let air: THREE.Vector2 | undefined;
        findMiss: for (const x of [.05, .95]) for (const y of [.05, .95]) {
            const point = project(new THREE.Vector3(
                THREE.MathUtils.lerp(bounds.min.x, bounds.max.x, x),
                THREE.MathUtils.lerp(bounds.min.y, bounds.max.y, y),
                (bounds.min.z + bounds.max.z) / 2,
            ));
            const candidate = new THREE.Vector2(point.x, point.y);
            ray.setFromCamera(candidate, camera);
            if (ray.ray.intersectsBox(bounds) && ray.intersectObject(hull, false).length === 0) {
                air = candidate;
                break findMiss;
            }
        }
        assert.ok(air);
        const firstTriangle = new THREE.Vector3();
        for (const i of hull.geometry.index!.array.subarray(0, 3)) {
            firstTriangle.add(new THREE.Vector3().fromBufferAttribute(hull.geometry.attributes.position, i));
        }
        const hit = project(hull.localToWorld(firstTriangle.divideScalar(3)));
        ray.setFromCamera(new THREE.Vector2(hit.x, hit.y), camera);
        assert.equal(ray.intersectObject(hull, false)[0]?.object, hull);

        const click = (clientX: number, clientY: number) => {
            const event = { pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1, clientX, clientY };
            for (const type of ['pointermove', 'pointerdown', 'pointerup']) canvas.dispatchEvent(Object.assign(new Event(type), event));
        };
        click((air.x + 1) * canvas.clientWidth / 2, (1 - air.y) * canvas.clientHeight / 2);
        assert.equal(onEnter.mock.callCount(), 0);
        click((hit.x + 1) * canvas.clientWidth / 2, (1 - hit.y) * canvas.clientHeight / 2);
        assert.deepEqual(onEnter.mock.calls.at(-1)?.arguments, ['DJ_1']);
        draw(5);
        assert.deepEqual(onHover.mock.calls.at(-1)?.arguments, ['DJ_1']);
        draw(5 + 41.75);
        assert.ok(Math.abs(hoverAmount.value - 0.15625) <= 1e-6);
        draw(5 + 167);
        assert.equal(hoverAmount.value, 1);
        canvas.dispatchEvent(new Event('pointerleave'));
        draw(191);
        assert.deepEqual(onHover.mock.calls.at(-1)?.arguments, [undefined]);
        draw(280);
        assert.ok(hoverAmount.value > 0 && hoverAmount.value < 1);
        draw(380);
        assert.equal(hoverAmount.value, 0);

        labelsInteractive = true;
        click(label!.x, label!.y);
        assert.equal(onEnter.mock.callCount(), 2);
        assert.deepEqual(onEnter.mock.calls.at(-1)?.arguments, ['DJ_1']);
        const assertDisposed = trackDisposals(t, panel);
        handle.dispose();
        handle.dispose();
        assertDisposed();
        assert.equal(rendererDispose.mock.callCount(), 1);
        assert.equal(fxaaDispose.mock.callCount(), 1);
    });

test('Aborting Dijiang while shader compilation is pending releases the mounted hull exactly once',
    { skip: missingDijiang }, async (t) => {
        const compiling = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const { handle, overview, panel, rendererDispose, fxaaDispose } = await setup(t, () => {
            compiling.resolve();
            return release.promise;
        });
        const assertDisposed = trackDisposals(t, panel);
        await overview.configure([entry], {});
        const complete = overview.complete();
        await compiling.promise;
        handle.dispose();
        release.resolve();
        await assert.rejects(complete, { name: 'AbortError' });
        handle.dispose();
        assertDisposed();
        assert.equal(rendererDispose.mock.callCount(), 1);
        assert.equal(fxaaDispose.mock.callCount(), 1);
    });

test('Working Sector hides only the four selected faces for the verified NavMesh hash', () => {
    const source = { contentHash: '23821a7611be5c0478dc4695d96fd74a' };
    const first = '2_163877767_NavMeshChunkData.asset';
    const second = '2_163877768_NavMeshChunkData.asset';
    const hidden = [first + '/14/0', first + '/14/1', first + '/19/1', second + '/15/0'];
    for (const id of hidden) {
        assert.equal(hideTerrainFace(source, 'base01_lv001', id), true);
        assert.equal(hideTerrainFace({ contentHash: 'different' }, 'base01_lv001', id), false);
        assert.equal(hideTerrainFace(source, 'base01_lv002', id), false);
    }
    const lowerStrip = [first + '/14/2', first + '/19/0',
        '163877767_NavMeshChunkData.asset/14/3', '163877767_NavMeshChunkData.asset/19/0'];
    for (const id of [...lowerStrip, first + '/15/0', second + '/15/1']) {
        assert.equal(hideTerrainFace(source, 'base01_lv001', id), false);
    }
});
