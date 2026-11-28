import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { dialAssets, runtimeDir } from './dial-release.mjs';

if (!process.env.LAYERS_DIAL_SOURCE) throw new Error('Missing required environment variable LAYERS_DIAL_SOURCE');
const source = resolve(process.env.LAYERS_DIAL_SOURCE);
// Refuse to generate a partially patched runtime if the source bundle changes.
function patchModule(name, source, patches) {
    for (const [before, after] of patches) {
        const index = source.indexOf(before);
        if (index < 0 || source.indexOf(before, index + before.length) >= 0)
            throw new Error(`Unexpected ${name} source near ${before.split('\n')[0]}`);
        source = source.replace(before, () => after);
    }
    return source;
}

const [interact, fxaa, loader, materials, shaders] = await Promise.all(
    ['interact', 'fxaa', 'loader', 'materials', 'shaders'].map((name) => readFile(join(source, 'js', name + '.js'), 'utf8')),
);

const interactModule = patchModule('interact.js', interact, [
    ['this.debugLog = true;', 'this.debugLog = false;'],
    ['    this.posVel = new THREE.Vector3();', `    this.posVel = new THREE.Vector3();
    this.targetPos = new THREE.Vector3();
    this.settled = true;`],
    ['    const targetPos = this.basePos.clone().add(new THREE.Vector3(-nx * this.maxOffsetX, -ny * this.maxOffsetY, 0));',
        '    const targetPos = this.targetPos.set(-nx * this.maxOffsetX, -ny * this.maxOffsetY, 0).add(this.basePos);'],
    ['    this.smoothedPos.z = this.damp1(this.smoothedPos.z, targetPos.z, dt);', `    this.smoothedPos.z = this.damp1(this.smoothedPos.z, targetPos.z, dt);
    this.settled = Math.abs(this.smoothedOrbit.x - targetOrbitX) < .001 &&
      Math.abs(this.smoothedOrbit.y - targetOrbitY) < .001 &&
      this.smoothedPos.distanceToSquared(targetPos) < .0001;
    if (this.settled) {
      this.smoothedOrbit.set(targetOrbitX, targetOrbitY);
      this.smoothedPos.copy(targetPos);
    }`],
    ['  damp1(cur, target, dt) {', `  setPointer(x, y) {
    if (x === this.n.x && y === this.n.y) return false;
    this.n.set(x, y);
    this.settled = false;
    return true;
  }
  isSettled() { return this.settled; }
  damp1(cur, target, dt) {`],
    ['    this.meshes = [];', `    this.meshList = [];
    this.levelByMesh = new Map();
    this.bounds = new Map();
    this.candidates = [];
    this.hits = [];
    this.settled = true;
    this.meshes = [];`],
    ['    // 记录每个材质原始亮度（hover 回落基准）', `    this.meshList = this.meshes.map(({ mesh }) => mesh);
    this.levelByMesh = new Map(this.meshes.map(({ mesh, lv }) => [mesh, lv]));
    for (const mesh of this.meshList) this.bounds.set(mesh, new THREE.Box3());
    this.refreshBounds();
    // 记录每个材质原始亮度（hover 回落基准）`],
    [`  hover(e, dom) {
    if (!this.groups) this.groups = this.buildGroups();
    const rect = dom.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.meshes.map(x => x.mesh), false);
    let best = null;
    if (hits.length) best = this.lvOf(hits[0].object);
    this.setHover(best);
    return best;
  }`, `  refreshBounds() {
    for (const mesh of this.meshList) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      mesh.updateWorldMatrix(true, false);
      this.bounds.get(mesh).copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
    }
  }
  hover(pointer) {
    this.raycaster.setFromCamera(pointer, this.camera);
    for (const mesh of this.meshList) {
      if (this.raycaster.ray.intersectsBox(this.bounds.get(mesh))) this.candidates.push(mesh);
    }
    const hit = this.raycaster.intersectObjects(this.candidates, false, this.hits)[0];
    this.candidates.length = this.hits.length = 0;
    return hit ? this.levelByMesh.get(hit.object) : null;
  }`],
    ['  update(dt) {\n    if (!this.groups) return;', '  update(dt) {\n    if (this.settled) return;\n    this.settled = true;'],
    ['        m.uniforms._Lightness.value = cur + (base * target - cur) * Math.min(dt * speed * 4, 1);', `        const value = cur + (base * target - cur) * Math.min(dt * speed * 4, 1);
        if (Math.abs(value - base * target) < .0001) {
          m.uniforms._Lightness.value = base * target;
        } else {
          m.uniforms._Lightness.value = value;
          this.settled = false;
        }`],
    ['  setHover(lv) { this.hovered = lv; }', `  setHover(lv) {
    if (this.hovered === lv) return;
    this.hovered = lv;
    this.settled = false;
  }
  isSettled() { return this.settled; }`],
]);

const fxaaModule = patchModule('fxaa.js', fxaa, [
    ['    this.rt.dispose();', '    this.scene.children[0].geometry.dispose();\n    this.rt.dispose();'],
]);

const meshAttributes = ['vertices', 'normals', 'uv0', 'uv1', 'uv2', 'uv3', 'indices'];
const loaderModule = patchModule('loader.js', loader, [
    ['export function buildScene(assets, threeScene, matFactory)',
        'export function buildScene(assets, threeScene, matFactory, assetUrl, nativeWuling)'],
    ["texLoader.load('assets/textures/' + name + '.png')", "texLoader.load(assetUrl('textures/' + name + '.webp'))"],
    ['function buildBundle(bundle, mount, rootNameOverride)', 'function buildBundle(bundle, mount, rootNameOverride, renderMeshes = true)'],
    ['if (src.mesh && src.renderer) {', 'if (renderMeshes && src.mesh && src.renderer) {'],
    ["buildBundle(findBundle('Region02'), mount, 'Region02(Clone)')",
        "buildBundle(findBundle('Region02'), mount, 'Region02(Clone)', nativeWuling)"],
    ["if (!b.rootName.startsWith('map02_')) continue;", "if (!nativeWuling || !b.rootName.startsWith('map02_')) continue;"],
    [`export async function loadAssets(onProgress = () => {}) {
  const j = (p) => fetch(p).then(r => { if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); });
  onProgress(5, '读取索引');
  const index = await j('assets/index.json');
  const scene = await j('assets/scene.json');
  onProgress(15, '读取材质');
  const materials = await j('assets/materials.json');
  const meshes = {};
  const keys = Object.entries(index.meshBySrc);
  let done = 0;
  await Promise.all(keys.map(async ([src, file]) => {
    meshes[src] = await j('assets/' + file);
    onProgress(15 + Math.round(45 * (++done / keys.length)), '网格 ' + meshes[src].name);
  }));
  onProgress(65, '完成');
  return { index, scene, materials, meshes };
}`, `async function loadMeshPack(keys, json, assetUrl, signal) {
  try {
    const { binary, entries } = await json('atlos-meshes.json');
    if (typeof binary !== 'string' || !/^meshes-[a-f0-9]{12}[.]bin$/.test(binary) ||
        !Array.isArray(entries) || entries.length !== keys.length ||
        entries.some((entry, i) => !Array.isArray(entry) || entry[0] !== keys[i])) {
      throw new Error('Invalid atlos-meshes.json manifest');
    }
    const response = await fetch(assetUrl(binary), { signal });
    if (!response.ok) throw new Error(binary + ' returned HTTP ' + response.status);
    const buffer = await response.arrayBuffer();
    const attributes = ${JSON.stringify(meshAttributes)};
    let offset = 0;
    const meshes = Object.fromEntries(entries.map(([src, name, counts, subMeshes]) => {
      if (!Array.isArray(counts) || counts.length !== attributes.length ||
          !counts[0] || !counts.at(-1) || !Array.isArray(subMeshes)) {
        throw new Error('Invalid mesh descriptor for ' + src);
      }
      const data = { name, subMeshes, mirrored: true };
      for (const [i, key] of attributes.entries()) {
        const count = counts[i];
        if (count === null) continue;
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid ' + key + ' count for mesh ' + src);
        if (offset + count * 4 > buffer.byteLength) throw new Error(binary + ' is truncated at mesh ' + src);
        const ArrayType = key === 'indices' ? Uint32Array : Float32Array;
        data[key] = new ArrayType(buffer, offset, count);
        offset += count * 4;
      }
      return [src, data];
    }));
    if (offset !== buffer.byteLength) throw new Error(binary + ' has trailing bytes');
    return meshes;
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error('Failed to load Wuling Diorama mesh pack: ' + error.message, { cause: error });
  }
}

export async function loadAssets(assetUrl, signal, nativeWuling) {
  const j = (p) => fetch(assetUrl(p), { signal }).then(r => {
    if (!r.ok) throw new Error(p + ' returned HTTP ' + r.status);
    return r.json();
  });
  const [index, scene, materials] = await Promise.all(
    ['index', 'scene', 'materials'].map((name) => j(name + '.json')));
  // The common panel has no asset meshes. Outside Wuling the hidden subtree only supplies transforms.
  const meshes = nativeWuling ? await loadMeshPack(Object.keys(index.meshBySrc), j, assetUrl, signal) : {};
  return { index, scene, materials, meshes };
}`],
    ["new THREE.BufferAttribute(toV3s(d.vertices), 3)", "new THREE.BufferAttribute(d.mirrored ? d.vertices : toV3s(d.vertices), 3)"],
    ['  if (d.normals) {', "  if (d.mirrored && d.normals) g.setAttribute('normal', new THREE.BufferAttribute(d.normals, 3));\n  else if (d.normals) {"],
    ['new Float32Array(uv), 2', '(d.mirrored ? uv : new Float32Array(uv)), 2'],
    [`  const idx = new Uint32Array(d.indices.length);
  for (let t = 0; t < d.indices.length; t += 3) {
    idx[t] = d.indices[t]; idx[t+1] = d.indices[t+2]; idx[t+2] = d.indices[t+1];
  }`, `  const idx = d.mirrored ? d.indices : new Uint32Array(d.indices.length);
  if (!d.mirrored) {
    for (let t = 0; t < d.indices.length; t += 3) {
      idx[t] = d.indices[t]; idx[t+1] = d.indices[t+2]; idx[t+2] = d.indices[t+1];
    }
  }`],
]);

const materialsModule = patchModule('materials.js', materials, [
    ["'./shaders.js?v=2'", "'./shaders.js'"],
    ['export const shared = {', 'export function createMaterials(assetUrl) {\nconst shared = {'],
    [`let texLoader, texCache;
export function initMaterials() {
  texCache = new Map();
  texLoader = new THREE.TextureLoader();
}`, `const texCache = new Map();
const texLoader = new THREE.TextureLoader();
const textureLoads = [];`],
    ["    const t = texLoader.load('assets/textures/' + name + '.png');", `    let t;
    textureLoads.push(new Promise((done) => {
      t = texLoader.load(assetUrl('textures/' + name + '.webp'), () => done(), undefined, () => done());
    }));`],
    ['export function createMaterial(', 'function createMaterial('],
]) + '\nreturn { shared, createMaterial, texturesReady: () => Promise.all(textureLoads) };\n}\n';

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function validateMesh(mesh, file) {
    const { vertexCount, indices, subMeshes } = mesh;
    const invalid = (detail) => new Error(`Invalid Diorama mesh ${file}: ${detail}`);
    if (typeof mesh.name !== 'string' || !isCount(vertexCount) || vertexCount === 0)
        throw invalid('invalid name or vertex count');

    const counts = meshAttributes.map((key) => {
        const values = mesh[key];
        if (values == null && key !== 'vertices' && key !== 'indices') return null;
        if (!Array.isArray(values)) throw invalid(`missing or invalid ${key} array`);
        if (key === 'indices') {
            if (!values.length || values.length % 3 !== 0) throw invalid('indices must form whole triangles');
        } else {
            const uv = key.startsWith('uv');
            // The source dump also stores four-component UV channels, which the pack preserves verbatim.
            if (values.length !== vertexCount * (uv ? 2 : 3) && !(uv && values.length === vertexCount * 4))
                throw invalid(`${key} count does not match vertexCount`);
            if (values.some((value) => !Number.isFinite(value) || !Number.isFinite(Math.fround(value))))
                throw invalid(`${key} contains an invalid float`);
        }
        return values.length;
    });

    if (!Array.isArray(subMeshes) || !subMeshes.length) throw invalid('missing subMeshes');
    let indexOffset = 0;
    let indexWidths = [2, 4]; // Unity stores byte offsets for either 16- or 32-bit indices.
    for (const [group, { firstByte, indexCount, firstVertex, vertexCount: count }] of subMeshes.entries()) {
        indexWidths = indexWidths.filter((width) => firstByte === indexOffset * width);
        if (!indexWidths.length || !isCount(indexCount) || indexCount % 3 !== 0 ||
            indexCount > indices.length - indexOffset || !isCount(firstVertex) || !isCount(count) ||
            firstVertex > vertexCount - count)
            throw invalid(`subMeshes[${group}] has an invalid offset or count`);
        const vertexEnd = firstVertex + count;
        const indexEnd = indexOffset + indexCount;
        for (; indexOffset < indexEnd; indexOffset++) {
            const index = indices[indexOffset];
            if (!isCount(index) || index < firstVertex || index >= vertexEnd)
                throw invalid(`subMeshes[${group}] has an out-of-range index at ${indexOffset}`);
        }
    }
    if (indexOffset !== indices.length) throw invalid('subMeshes do not cover all indices');
    return counts;
}

function packMesh(mesh, attributes) {
    return attributes.map((key) => {
        const values = mesh[key];
        if (!values) return null;
        if (key === 'indices') {
            const indices = new Uint32Array(values);
            for (let i = 0; i < indices.length; i += 3) {
                indices[i + 1] = values[i + 2];
                indices[i + 2] = values[i + 1];
            }
            return indices;
        }
        const floats = new Float32Array(values);
        if (key === 'vertices' || key === 'normals') {
            for (let i = 2; i < floats.length; i += 3) floats[i] = -values[i];
        }
        return floats;
    });
}

function meshBytes(arrays) {
    return Buffer.concat(arrays.filter(Boolean).map((array) => Buffer.from(array.buffer)));
}

async function prepareTextures(sourceTextures, stagedTextures) {
    const files = (await readdir(sourceTextures)).filter((file) => file.endsWith('.png'));
    if (!files.length) throw new Error(`No Diorama PNG textures in ${sourceTextures}`);
    await mkdir(stagedTextures);
    const decode = (image) => sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let bytes = 0;
    for (const file of files) {
        const png = await readFile(join(sourceTextures, file));
        // Unity texture data can carry nonzero RGB even where alpha is zero.
        const webp = await sharp(png).webp({ lossless: true, exact: true, effort: 6, quality: 100 }).toBuffer();
        const [original, converted] = await Promise.all([decode(png), decode(webp)]);
        if (original.info.width !== converted.info.width || original.info.height !== converted.info.height ||
            original.info.channels !== 4 || converted.info.channels !== 4 ||
            Buffer.compare(original.data, converted.data) !== 0)
            throw new Error(`Diorama texture ${file} does not round-trip to identical RGBA in lossless WebP`);
        await writeFile(join(stagedTextures, file.slice(0, -4) + '.webp'), webp);
        bytes += webp.length;
    }
    console.log('Verified RGBA equality for', files.length, 'Diorama WebP textures in', bytes, 'bytes');
}

const dialDirectory = resolve(dialAssets, '..');
const sourceAssets = join(source, 'assets');
await mkdir(dialDirectory, { recursive: true });
const stagedAssets = await mkdtemp(join(dialDirectory, '.assets-'));
try {
    await Promise.all(['index.json', 'scene.json', 'materials.json'].map((file) =>
        copyFile(join(sourceAssets, file), join(stagedAssets, file))));
    const readStaged = (file) => readFile(join(stagedAssets, file), 'utf8').then(JSON.parse);
    const [{ meshBySrc }, scene] = await Promise.all([readStaged('index.json'), readStaged('scene.json')]);
    if (!meshBySrc || typeof meshBySrc !== 'object' || Array.isArray(meshBySrc) || !Object.keys(meshBySrc).length)
        throw new Error('Missing Diorama mesh index');
    const panel = scene.bundles.find(({ rootName }) => rootName === 'RegionMap3DPanel');
    if (!panel) throw new Error('Missing Diorama RegionMap3DPanel');
    if (panel.nodes.some(({ mesh }) => mesh?.kind === 'asset'))
        throw new Error('Diorama RegionMap3DPanel requires asset meshes outside Wuling. Include them in the runtime pack before preparing.');
    for (const { rootName, nodes } of scene.bundles) {
        for (const { mesh } of nodes) {
            if (mesh?.kind === 'asset' && !Object.hasOwn(meshBySrc, String(mesh.sourcePathId)))
                throw new Error(`Diorama bundle ${rootName} references unindexed mesh ${mesh.sourcePathId}`);
        }
    }

    const entries = [];
    const meshes = [];
    let expectedBytes = 0;
    for (const [id, file] of Object.entries(meshBySrc)) {
        const mesh = JSON.parse(await readFile(join(sourceAssets, file), 'utf8'));
        const counts = validateMesh(mesh, file);
        const arrays = packMesh(mesh, meshAttributes);
        if (arrays.some((array, i) => (array?.length ?? null) !== counts[i]))
            throw new Error(`Packed Diorama mesh ${file} has unexpected attribute counts`);
        expectedBytes += counts.reduce((sum, count) => sum + (count ?? 0) * 4, 0);
        entries.push([id, mesh.name, counts, mesh.subMeshes]);
        meshes.push(...arrays);
    }
    const packed = meshBytes(meshes);
    if (packed.length !== expectedBytes)
        throw new Error(`Diorama mesh pack has ${packed.length} bytes, expected ${expectedBytes}`);
    const meshPack = 'meshes-' + createHash('sha256').update(packed).digest('hex').slice(0, 12) + '.bin';
    await writeFile(join(stagedAssets, meshPack), packed);
    await writeFile(join(stagedAssets, 'atlos-meshes.json'), JSON.stringify({ binary: meshPack, entries }));
    console.log('Prepared', entries.length, 'Diorama meshes in', packed.length, 'bytes');
    await prepareTextures(join(sourceAssets, 'textures'), join(stagedAssets, 'textures'));

    const valley = process.env.LAYERS_VALLEY_SOURCE ? resolve(process.env.LAYERS_VALLEY_SOURCE) : null;
    const readValley = (name) => readFile(join(valley, 'region01-' + name + '.json'), 'utf8').then(JSON.parse);
    const terrain = valley ? await readValley('terrain') : undefined;
    if (terrain) {
        const [meta, anchors] = await Promise.all([readValley('terrain-meta'), readValley('ground-anchors')]);
        const attributes = ['vertices', 'normals', 'uv0', 'uv1', 'indices'];
        const arrays = packMesh(terrain, attributes);
        const counts = arrays.map((array) => array.length);
        const bytes = meshBytes(arrays);
        const binary = 'region01-' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.bin';
        await writeFile(join(stagedAssets, binary), bytes);
        const mount = meta.panel.find(({ names }) => names.at(-1) === 'Region01').stack.slice(1);
        const mountain = meta.hierarchy.find(({ names }) => names.at(-1) === 'S_regionMap_mountain').stack;
        const ground = meta.hierarchy.find(({ names }) => names.at(-1) === 'BuildingGround').stack.at(-1).position;
        await writeFile(join(stagedAssets, 'atlos-valley.json'), JSON.stringify({
            binary, counts, mirrored: true, subMeshes: terrain.subMeshes, mount, mountain, ground, anchors,
            contour: { ...meta.contour, shader: 'MinimapTerrainRecovered' },
        }));
        console.log('Prepared native Region01 mountain', bytes.length, 'bytes');
    } else await writeFile(join(stagedAssets, 'atlos-valley.json'), 'null');
    await mkdir(runtimeDir, { recursive: true });
    await Promise.all(Object.entries({
        'interact.js': interactModule,
        'fxaa.js': fxaaModule,
        'loader.js': loaderModule,
        'materials.js': materialsModule,
        'shaders.js': shaders,
    }).map(([file, body]) => writeFile(join(runtimeDir, file), body)));
    await rm(dialAssets, { recursive: true, force: true });
    await rename(stagedAssets, dialAssets);
} finally {
    await rm(stagedAssets, { recursive: true, force: true });
}
// These were generated for the retired standalone iframe.
await Promise.all(['index.html', 'js', 'vendor'].map((name) =>
    rm(join(dialDirectory, name), { recursive: true, force: true })));
console.log('Prepared Diorama modules in', runtimeDir, 'and assets in', dialAssets);
