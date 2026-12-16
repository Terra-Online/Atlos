import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { stringifyDialJson } from './dial-json.mjs';
import { dialAssets, runtimeDir } from '../release/dial-release.mjs';
import { float32ToHalfBits, halfBitsToFloat32Bits } from './half-float.mjs';
import { optionalLayersPath, requireLayersPath } from '../config/local-sources.mjs';

const source = requireLayersPath('dialSource');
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
    ['  constructor(camera, panel, layers) {', `  constructor(camera, panel, hoverTracks) {
    this.authoredHover = new Map(hoverTracks?.map(track => [track.path, track]));`],
    ['// mesh → lv 归属：沿父链找 map02_lvXXX_building 组节点。',
        '// Find the level on the building bundle root, including nested building meshes.'],
    ['/^map02_(lv\\d+)_building/', '/^map0[12]_(lv\\d+|indie_dg\\d+)_building/'],
    ['    this.meshes = [];', `    this.meshList = [];
    this.levelByMesh = new Map();
    this.bounds = new Map();
    this.candidates = [];
    this.hits = [];
    this.settled = true;
    this.nativeTracks = new Map();
    this.transitions = new Map();
    this.meshes = [];`],
    ['    this.panel.traverse(o => {', '    this.panel.traverseVisible(o => {'],
    [`    // 记录每个材质原始亮度（hover 回落基准）
    for (const { mesh } of this.meshes) {
      for (const mt of (Array.isArray(mesh.material) ? mesh.material : [mesh.material])) {
        if (mt.uniforms && mt.uniforms._Lightness && !this.baseLightness.has(mt)) {
          this.baseLightness.set(mt, mt.uniforms._Lightness.value);
        }
      }
    }
    // lv → 材质集合（供 update 提亮）
    const groups = new Map();
    for (const { mesh, lv } of this.meshes) {
      const g = groups.get(lv) || new Set();
      for (const mt of (Array.isArray(mesh.material) ? mesh.material : [mesh.material])) {
        if (mt.uniforms && mt.uniforms._Lightness) g.add(mt);
      }
      groups.set(lv, g);
    }
    return groups;`, `    const groups = new Map();
    for (const { mesh, lv } of this.meshes) {
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      // Transparent outline quads can be much larger than the building silhouette.
      if (!materials.every((mat) => mat.defines?._USE_OUTLINE || mat.defines?._USE_OUTLINE_NATIVE)) {
        this.meshList.push(mesh);
        this.levelByMesh.set(mesh, lv);
      }
      const relativePath = [];
      for (let object = mesh; object && !/^map0[12]_(lv\\d+|indie_dg\\d+)_building/.test(object.name); object = object.parent) {
        relativePath.unshift(object.name);
      }
      const authored = this.authoredHover.get(relativePath.join('/'));
      for (const mat of materials) {
        if (this.authoredHover.size) {
          const uniform = authored && mat.uniforms?.[authored.property];
          if (uniform) {
            const [start, end] = authored.keys;
            const base = authored.property === '_Lightness' ? uniform.value : start.value;
            const active = authored.property === '_Lightness' ? base * end.value / start.value : end.value;
            uniform.value = base;
            if (!this.nativeTracks.has(lv)) this.nativeTracks.set(lv, new Map());
            this.nativeTracks.get(lv).set(uniform, { uniform, base, active, duration: end.time });
          }
          continue;
        }
        const lightness = mat.uniforms?._Lightness;
        if (!lightness) continue;
        if (mat.defines._NATIVE_VALLEY) {
          const hover = /^Glow\\d+(_shadow)?_hover$/.exec(mesh.name);
          const track = hover ? { uniform: mat.uniforms._Alpha, active: hover[1] ? .1 : 1 }
            : mat.defines._USE_BUILDING ? { uniform: lightness, active: lightness.value * 1.4 } : null;
          if (!track) continue;
          if (!this.nativeTracks.has(lv)) this.nativeTracks.set(lv, new Map());
          this.nativeTracks.get(lv).set(track.uniform, { ...track, base: track.uniform.value });
        } else {
          if (!groups.has(lv)) groups.set(lv, new Set());
          groups.get(lv).add(mat);
          this.baseLightness.set(mat, lightness.value);
        }
      }
    }
    for (const mesh of this.meshList) this.bounds.set(mesh, new THREE.Box3());
    this.refreshBounds();
    return groups;`],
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
    ['    const speed = 1 / 0.167;', `    // The authored hover clip has two keys with zero tangents.
    for (const [uniform, transition] of this.transitions) {
      transition.time += dt;
      const t = Math.min(transition.time / transition.duration, 1);
      uniform.value = THREE.MathUtils.lerp(transition.from, transition.to, t * t * (3 - 2 * t));
      if (t === 1) this.transitions.delete(uniform);
      else this.settled = false;
    }
    const speed = 1 / 0.167;`],
    ['        m.uniforms._Lightness.value = cur + (base * target - cur) * Math.min(dt * speed * 4, 1);', `        const value = cur + (base * target - cur) * Math.min(dt * speed * 4, 1);
        if (Math.abs(value - base * target) < .0001) {
          m.uniforms._Lightness.value = base * target;
        } else {
          m.uniforms._Lightness.value = value;
          this.settled = false;
        }`],
    ['  setHover(lv) { this.hovered = lv; }', `  setHover(lv) {
    if (this.hovered === lv) return;
    for (const [level, entering] of [[this.hovered, false], [lv, true]]) {
      for (const { uniform, base, active, duration = 1 / 6 } of this.nativeTracks.get(level)?.values() ?? []) {
        this.transitions.set(uniform, { from: uniform.value, to: entering ? active : base, time: 0, duration });
      }
    }
    this.hovered = lv;
    this.settled = false;
  }
  isSettled() { return this.settled; }`],
]);

const fxaaModule = patchModule('fxaa.js', fxaa, [
    ['    this.rt.dispose();', '    this.scene.children[0].geometry.dispose();\n    this.rt.dispose();'],
]);

const meshAttributes = ['vertices', 'normals', 'uv0', 'uv1', 'uv2', 'uv3', 'indices'];
const extendedMeshAttributes = [...meshAttributes, 'uv4', 'uv5', 'uv6', 'uv7'];
const loaderModule = patchModule('loader.js', loader, [
    ['export function buildScene(assets, threeScene, matFactory) {',
        `export function buildScene(assets, threeScene, matFactory) {
  const nativeValley = assets.nativeRegion === 'Valley_4';
  const nativeVfs = nativeValley || assets.vfsWuling || Boolean(assets.hull);
  const regionName = nativeValley ? 'Region01' : 'Region02';
  const levelPrefix = nativeValley ? 'map01_' : 'map02_';`],
    [`  const texLoader = new THREE.TextureLoader();
  const texCache = new Map();
  // Watch 专属贴图拦截：背景模式（chat 用）不加载 Watch 面板那 ~0.75MB 贴图，
  // 返回 null 让材质走白纹理 fallback。文件保留在盘上（未来恢复 Watch 模式仍可用）。
  // 注意 T_watchPanel_backGround 虽名带 watch，但它是 M_terrain_backGround 的底板贴图（全图暗背景）——必需，不拦。
  const WATCH_ONLY_TEX = /^(bg_overview_01|compat_watch_stencil_noise|watch_ring1|watch_ring2|watch_deco_ring)$/;
  function loadTex(name) {
    if (!name) return null;
    if (WATCH_ONLY_TEX.test(name)) return null;
    if (!texCache.has(name)) {
      texCache.set(name, texLoader.load('assets/textures/' + name + '.png'));
    }
    return texCache.get(name);
  }
`, ''],
    ['function buildBundle(bundle, mount, rootNameOverride)', 'function buildBundle(bundle, mount, rootNameOverride, renderMeshes = true)'],
    ['const remap = groundMatRemap(bundle);', 'const remap = !nativeVfs && groundMatRemap(bundle);'],
    ['if (src.mesh && src.renderer) {',
        "if (renderMeshes && src.mesh && src.renderer && !(nativeVfs && name === 'Equipring')) {"],
    ['{ loadTex, rendererName: name }', `{
              nativeRegion: nativeVfs,
              wuling: Boolean(assets.vfsWuling),
              groundPlane: nativeVfs && meshSrc.kind === 'plane' && meshSrc.sourcePathId === '10209' &&
                /^map0[12]_lv\\d+_ground$/.test(bundle.rootName),
            }`],
    ["matFactory('M_fallback', null, { loadTex })", "matFactory('M_fallback', null)"],
    ["matFactory('M_map_bg_dot', assets.materials['M_map_bg_dot'], { loadTex })",
        "matFactory('M_map_bg_dot', assets.materials.M_map_bg_dot, { nativeRegion: nativeVfs })"],
    ['          const mesh = new THREE.Mesh(geo, mats);', `          if (assets.vfsWuling && mats.some(mat => mat.name === 'M_countor_map02_miasma' || mat.name === 'M_river')) {
            // The building slots use Unity queue 3001. The other slots use 3000.
            for (const mat of mats) {
              if (mat.name === 'M_building') mat.userData.itemOrder = 20;
            }
          }
          const mesh = new THREE.Mesh(geo, mats);`],
    ["          const ORDER_BY_MAT = [", `          const ORDER_BY_MAT = nativeVfs ? [
            [/^M_terrain_backGround$/, -1],
            [/^M_countor_map02_(river|miasma)|^M_river/, 6],
            [/^M_countor(?:_map02)?$/, 0],
            [/^M_regionMap_Erosion$/, 4],
            [/^M_(Region0[12]_)?buildingGlow(?:_|$)/, 5],
            [/^M_(Region0[12]_)?buildingGround/, 6],
            [/^M_DecoCross$/, 7],
            [/^M_building$|^M_GreatWall/, 20],
            [/^M_Region02_fog/, 25],
            [/^M_(Region0[12]_)?buildingGlowHover/, 21],
          ] : [`],
    [`  const mount = findByPath(panel, 'RegionRoot/ZoomRoot/MoveRoot/Region02');
  if (!mount) throw new Error('Panel 缺少 Region02 挂载点');
  const region02 = buildBundle(findBundle('Region02'), mount, 'Region02(Clone)');`, `  if (assets.hull) {
    const zoom = findByPath(panel, 'RegionRoot/ZoomRoot');
    const decorations = buildBundle(findBundle('Spaceship'), zoom, 'Spaceship(Clone)');
    const hull = assets.meshes[assets.hull.mesh];
    if (!hull) throw new Error('Missing Dijiang Diorama hull mesh');
    return { panel, stats, decorations, hull };
  }
  const mount = findByPath(panel, 'RegionRoot/ZoomRoot/MoveRoot/' + regionName);
  if (!mount) throw new Error('Missing panel mount for ' + regionName);
  const region = buildBundle(findBundle(regionName), mount, regionName + '(Clone)', !!assets.nativeRegion);
  region.visible = !!assets.nativeRegion;`],
    ["findByPath(region02, 'ModelNode/Buildings')", "findByPath(region, 'ModelNode/Buildings')"],
    ["findByPath(region02, 'ModelNode/BuildingGround')", "findByPath(region, 'ModelNode/BuildingGround')"],
    ["throw new Error('Region02 缺少 Buildings/BuildingGround 挂载点')", "throw new Error('Missing Buildings/BuildingGround mounts for ' + regionName)"],
    ['if (/^fog\\d+$/.test(n))', 'if (!assets.vfsWuling && /^fog\\d+$/.test(n))'],
    ["if (!b.rootName.startsWith('map02_')) continue;", "if (!assets.nativeRegion || !b.rootName.startsWith(levelPrefix)) continue;"],
    ["if (b.rootName === 'map02_lv006_building') built.scale.multiplyScalar(100);",
        "if (!nativeVfs && b.rootName === 'map02_lv006_building') built.scale.multiplyScalar(100);"],
    ['  return { panel, region02, buildings, grounds, stats, findByPath };', `  if (assets.vfsWuling) {
    const slots = (object) => !object?.material ? [] :
      Array.isArray(object.material) ? object.material : [object.material];
    const color = new THREE.Color();
    // Unity's renderer curves apply to every material slot.
    for (const [name, tracks] of Object.entries(graph.neutralTracks ?? {})) {
      const building = buildings.getObjectByName(name + '(Clone)');
      if (!building) continue;
      for (const [path, attribute, value] of tracks) {
        const target = path ? findByPath(building, path) : building;
        const [property, channel] = attribute.split('.');
        for (const material of slots(target)) {
          const uniform = material.uniforms?.[property];
          if (!uniform) continue;
          if (!channel) {
            uniform.value = value;
          } else {
            const index = 'rgba'.indexOf(channel);
            if (index >= 0) {
              const component = index === 3 ? value : color.setRGB(value, value, value).convertSRGBToLinear().r;
              uniform.value.setComponent(index, component);
            }
          }
        }
      }
    }
    for (const { path, property, value } of graph.initialMaterials) {
      const mesh = findByPath(mount, path);
      for (const material of slots(mesh)) {
        const uniform = material.uniforms?.[property];
        if (uniform) uniform.value = value * (material.userData.introScale?.[property] ?? 1);
      }
    }
  }
  return {
    panel, buildings, grounds, stats, nativeRegion: assets.nativeRegion, vfsWuling: assets.vfsWuling,
    hoverTracks: graph.hoverTracks,
  };`],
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
}`, `async function loadMeshPack({ binary, entries, hull, packVersion }, pattern, assetUrl, signal, keys) {
    const v2 = packVersion === 2;
    if (!v2 && packVersion !== undefined) throw new Error('Unsupported Diorama mesh pack version: ' + packVersion);
    if (typeof binary !== 'string' || !pattern.test(binary) || !Array.isArray(entries) || !entries.length ||
        (keys && entries.length !== keys.length))
      throw new Error('Invalid Diorama mesh pack manifest');
    const attributes = /^(region02|dijiang)-/.test(binary) ? ${JSON.stringify(extendedMeshAttributes)}
      : ${JSON.stringify(meshAttributes)};
    const indexSlot = attributes.indexOf('indices');
    const meshes = Object.create(null);
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
      const entry = entries[entryIndex];
      if (!Array.isArray(entry) || entry.length !== (v2 ? 5 : 4))
        throw new Error('Invalid Diorama mesh descriptor');
      const [src, name, counts, subMeshes, mask = 0] = entry;
      if (typeof src !== 'string' || typeof name !== 'string' || Object.hasOwn(meshes, src) ||
          (keys && src !== keys[entryIndex]) || !Array.isArray(counts) || counts.length !== attributes.length ||
          !Array.isArray(subMeshes) || !counts[0] || !counts[indexSlot])
        throw new Error('Invalid mesh descriptor for ' + src);
      if (v2 && (!Number.isSafeInteger(entry[4]) || mask < 0 || mask >= 2 ** attributes.length ||
          (src === hull?.mesh && (mask & 3))))
        throw new Error('Invalid narrow mask for mesh ' + src);
      const vertices = counts[0] / 3;
      for (const [slot, key] of attributes.entries()) {
        const count = counts[slot];
        if (count === null) {
          if (mask & (1 << slot)) throw new Error('Invalid narrow mask for absent ' + key + ' in mesh ' + src);
          continue;
        }
        const itemSize = count / vertices;
        if (!Number.isSafeInteger(count) || count <= 0 ||
            (key === 'indices' ? count % 3 !== 0 : key.startsWith('uv')
              ? ![1, 2, 3, 4].includes(itemSize) : itemSize !== 3) ||
            (key === 'vertices' && count % 3 !== 0))
          throw new Error('Invalid ' + key + ' count for mesh ' + src);
      }
      meshes[src] = { name, subMeshes, mirrored: true };
    }

    const response = await fetch(assetUrl(binary), { signal });
    if (!response.ok) throw new Error(binary + ' returned HTTP ' + response.status);
    const buffer = await response.arrayBuffer();
    signal.throwIfAborted();
    const bytes = new Uint8Array(buffer);
    let offset = 0;
    function readStream([src, , counts, , mask = 0], slot) {
      const count = counts[slot];
      if (count === null) return;
      const key = attributes[slot];
      const narrow = v2 ? Boolean(mask & (1 << slot)) : key === 'indices' && src === hull?.mesh;
      const width = narrow ? 2 : 4;
      const start = v2 ? Math.ceil(offset / width) * width : offset;
      const end = start + count * width;
      if (end > buffer.byteLength) throw new Error(binary + ' is truncated at mesh ' + src);
      for (; offset < start; offset++) {
        if (bytes[offset] !== 0) throw new Error(binary + ' has nonzero alignment padding at mesh ' + src);
      }
      const data = meshes[src];
      if (key === 'indices') {
        data[key] = narrow ? new Uint16Array(buffer, start, count) : new Uint32Array(buffer, start, count);
      } else if (!narrow) {
        data[key] = new Float32Array(buffer, start, count);
      } else if (typeof globalThis.Float16Array === 'function') {
        // Three's WebGLAttributes uploads native Float16Array as HALF_FLOAT.
        data[key] = new globalThis.Float16Array(buffer, start, count);
      } else {
        data[key] = Float32Array.from(new Uint16Array(buffer, start, count), THREE.DataUtils.fromHalfFloat);
      }
      offset = end;
    }
    if (v2) {
      for (let slot = 0; slot < attributes.length; slot++) {
        for (const entry of entries) readStream(entry, slot);
      }
    } else {
      for (const entry of entries) {
        for (let slot = 0; slot < attributes.length; slot++) readStream(entry, slot);
      }
    }
    if (offset !== buffer.byteLength) throw new Error(binary + ' has trailing bytes');
    for (const [src, { vertices, indices, subMeshes }] of Object.entries(meshes)) {
      // Stream lengths and attribute sizes were checked against the vertex count above.
      const vertexCount = vertices.length / 3;
      const restart = indices instanceof Uint16Array ? 0xffff : 0xffffffff;
      for (const index of indices) {
        if (index === restart) throw new Error('Primitive-restart index in Diorama mesh ' + src);
        if (index >= vertexCount) throw new Error('Out-of-range index in Diorama mesh ' + src + ': ' + index);
      }
      // The renderer consumes groups in order. Unity's firstByte refers to the
      // original index width, which can differ from the packed width.
      let covered = 0;
      let sourceWidths = [2, 4];
      for (const [group, descriptor] of subMeshes.entries()) {
        if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor))
          throw new Error('Invalid submesh ' + group + ' in Diorama mesh ' + src);
        const { indexStart = covered, indexCount, firstByte } = descriptor;
        if (firstByte !== undefined) sourceWidths = sourceWidths.filter((width) => firstByte === covered * width);
        if (!Number.isSafeInteger(indexStart) || indexStart < 0 || indexStart !== covered ||
            !Number.isSafeInteger(indexCount) || indexCount < 0 || indexCount % 3 !== 0 ||
            indexCount > indices.length - indexStart || !sourceWidths.length)
          throw new Error('Invalid submesh ' + group + ' range in Diorama mesh ' + src);
        covered += indexCount;
      }
      if (covered !== indices.length) throw new Error('Submeshes do not cover all indices in Diorama mesh ' + src);
    }
    return meshes;
}

export const packedCatalogVersion = 1;
export async function loadAssets(assetUrl, signal, regionKey, packed = import.meta.env?.PROD) {
  const j = (p) => fetch(assetUrl(p), { signal }).then(r => {
    if (!r.ok) throw new Error(p + ' returned HTTP ' + r.status);
    return r.json();
  });
  if (regionKey === 'Dijiang') {
    const catalog = await j('atlos-dijiang.json');
    signal.throwIfAborted();
    if (catalog?.kind !== 'dijiang-exterior' || typeof catalog.hull?.mesh !== 'string' ||
        typeof catalog.hull?.sourceGeneration !== 'string') throw new Error('Missing Dijiang Diorama exterior');
    const meshes = await loadMeshPack(catalog, /^dijiang-[a-f0-9]{12}[.]bin$/, assetUrl, signal);
    signal.throwIfAborted();
    return { scene: catalog.scene, materials: catalog.materials, textures: catalog.textures, meshes, hull: catalog.hull };
  }
  // Production catalogs already contain the common materials and textures.
  // Local exports remain independent so artists can edit one panel at a time.
  const panel = !packed && Promise.all(['index', 'scene', 'materials'].map((name) => j(name + '.json')));
  const source = {
    Valley_4: ['atlos-valley.json', /^region01-[a-f0-9]{12}[.]bin$/],
    Wuling: ['atlos-wuling.json', /^region02-[a-f0-9]{12}[.]bin$/],
  }[regionKey];
  const request = source && j(source[0]).then(async (catalog) => {
    if (!catalog) return;
    signal.throwIfAborted();
    const meshes = await loadMeshPack(catalog, source[1], assetUrl, signal);
    return { scene: catalog.scene, materials: catalog.materials, textures: catalog.textures, meshes };
  });
  const [common, native] = await Promise.all([panel, request]);
  signal.throwIfAborted();
  if (packed && native) return { ...native, nativeRegion: regionKey, vfsWuling: regionKey === 'Wuling' };
  const fallback = packed && await j('index.json');
  const [index, scene, materials] = common || [fallback, fallback.scene, fallback.materials];
  const textures = index.textureFiles;
  if (native) return { ...native, materials: { ...materials, ...native.materials },
    textures: { ...textures, ...native.textures },
    nativeRegion: regionKey, vfsWuling: regionKey === 'Wuling' };
  if (regionKey === 'Wuling') {
    const catalog = packed ? index.legacy : await j('atlos-meshes.json');
    const meshes = await loadMeshPack(catalog, /^meshes-[a-f0-9]{12}[.]bin$/, assetUrl, signal, Object.keys(index.meshBySrc));
    return { scene, materials, textures, meshes, nativeRegion: 'Wuling' };
  }
  // Outside the native regions the hidden Wuling subtree supplies transforms for relief.
  return { scene, materials, textures, meshes: {} };
}`],
    ["new THREE.BufferAttribute(toV3s(d.vertices), 3)", "new THREE.BufferAttribute(d.mirrored ? d.vertices : toV3s(d.vertices), 3)"],
    ['  if (d.normals) {', "  if (d.mirrored && d.normals) g.setAttribute('normal', new THREE.BufferAttribute(d.normals, 3));\n  else if (d.normals) {"],
    ['for (let i = 0; i < 4; i++) {', 'for (let i = 0; i < 8; i++) {'],
    ['new Float32Array(uv), 2', '(d.mirrored ? uv : new Float32Array(uv)), uv.length / g.attributes.position.count'],
    [`  const idx = new Uint32Array(d.indices.length);
  for (let t = 0; t < d.indices.length; t += 3) {
    idx[t] = d.indices[t]; idx[t+1] = d.indices[t+2]; idx[t+2] = d.indices[t+1];
  }`, `  const IndexArray = d.indices instanceof Uint16Array ? Uint16Array : Uint32Array;
  const idx = d.mirrored ? d.indices : new IndexArray(d.indices.length);
  if (!d.mirrored) {
    for (let t = 0; t < d.indices.length; t += 3) {
      idx[t] = d.indices[t]; idx[t+1] = d.indices[t+2]; idx[t+2] = d.indices[t+1];
    }
  }`],
]);

const materialsModule = patchModule('materials.js', materials, [
    ["'./shaders.js?v=2'", "'./shaders.js'"],
    ['export const shared = {', `// Unity BlendMode and CompareFunction enum order.
const BLEND = [
  THREE.ZeroFactor, THREE.OneFactor, THREE.DstColorFactor, THREE.SrcColorFactor,
  THREE.OneMinusDstColorFactor, THREE.SrcAlphaFactor, THREE.OneMinusSrcColorFactor,
  THREE.DstAlphaFactor, THREE.OneMinusDstAlphaFactor, THREE.SrcAlphaSaturateFactor,
  THREE.OneMinusSrcAlphaFactor,
];
const DEPTH = [
  THREE.AlwaysDepth, THREE.NeverDepth, THREE.LessDepth, THREE.EqualDepth,
  THREE.LessEqualDepth, THREE.GreaterDepth, THREE.NotEqualDepth, THREE.GreaterEqualDepth,
  THREE.AlwaysDepth,
];

export function createMaterials(assetUrl, textures) {
const shared = {`],
    [`let texLoader, texCache;
export function initMaterials() {
  texCache = new Map();
  texLoader = new THREE.TextureLoader();
}`, `const texCache = new Map();
const texLoader = new THREE.TextureLoader();
const textureLoads = [];`],
    ["    const t = texLoader.load('assets/textures/' + name + '.png');", `    const meta = textures?.[name];
    let t;
    textureLoads.push(new Promise((done) => {
      t = texLoader.load(assetUrl('textures/' + (meta?.file ?? name + '.webp')), () => done(), undefined, () => done());
    }));`],
    [`    t.wrapS = t.wrapT = CLAMP_TEX.test(name) ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;`,
        `    t.wrapS = t.wrapT = (meta?.clamp ?? CLAMP_TEX.test(name)) ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    if (meta?.sampler) {
      const wrap = [THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, THREE.MirroredRepeatWrapping];
      const { wrapU, wrapV, filterMode } = meta.sampler;
      t.wrapS = wrap[wrapU] ?? THREE.ClampToEdgeWrapping;
      t.wrapT = wrap[wrapV] ?? THREE.ClampToEdgeWrapping;
      t.magFilter = filterMode === 0 ? THREE.NearestFilter : THREE.LinearFilter;
      t.generateMipmaps = meta.mipCount > 1;
      t.minFilter = t.generateMipmaps
        ? [THREE.NearestMipmapNearestFilter, THREE.LinearMipmapNearestFilter, THREE.LinearMipmapLinearFilter][filterMode]
        : t.magFilter;
    }`],
    ['if (!LINEAR_TEX.test(name)) t.colorSpace = THREE.SRGBColorSpace;',
        't.colorSpace = (meta?.srgb ?? !LINEAR_TEX.test(name)) ? THREE.SRGBColorSpace : THREE.NoColorSpace;'],
    ['export function createMaterial(name, def, ctx)', 'function createMaterial(name, def, ctx)'],
    ["  const shader = def ? def.shader : '';",
        "  const shader = name === 'M_DecoCross' && ctx?.nativeRegion ? 'RegionMapDecoCrossRecovered' : def?.shader ?? '';"],
    ['  mat.name = name;\n  return mat;\n}', '  mat.name = name;\n  mat.userData.introScale = def?.introScale;\n  return mat;\n}'],
    [`    mat = new THREE.ShaderMaterial({
      vertexShader: MAPBGDOT_VERT, fragmentShader: MAPBGDOT_FRAG, uniforms,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });`, `    mat = new THREE.ShaderMaterial({
      vertexShader: MAPBGDOT_VERT, fragmentShader: MAPBGDOT_FRAG, uniforms,
      transparent: true, depthWrite: false, depthTest: !ctx?.nativeRegion, side: THREE.DoubleSide,
    });`],
    ['    const defines = {};', `    const native = ctx?.nativeRegion;
    const defines = native ? { _NATIVE_VALLEY: 1 } : {};`],
    ["    else if (kw.includes('_USE_OUTLINE')) defines._USE_OUTLINE = 1;", `    else if (kw.includes('_USE_POINTCLOUD')) defines._USE_POINTCLOUD = 1;
    else if (kw.includes('_USE_OUTLINE')) defines[native ? '_USE_OUTLINE_NATIVE' : '_USE_OUTLINE'] = 1;`],
    ['      uWorldNormalMat: { value: new THREE.Matrix3() },', `      ...(defines._USE_POINTCLOUD && {
        _PointCloudColor: { value: c(def, '_PointCloudColor') },
        _QuadRadius: { value: f(def, '_QuadRadius') },
        _PointDissolveStart: { value: f(def, '_PointDissolveStart') },
        _PointDissolveEnd: { value: f(def, '_PointDissolveEnd') },
      }),
      uWorldNormalMat: { value: new THREE.Matrix3() },`],
    ["    if (name && name.startsWith('M_Region02_buildingGround')) {", `    if (ctx?.wuling) {
      const linearize = (key) => {
        const value = uniforms[key].value;
        const color = new THREE.Color(value.x, value.y, value.z).convertSRGBToLinear();
        value.set(color.r, color.g, color.b, value.w);
      };
      if (name === 'M_countor_map02_miasma' || name === 'M_countor_map02_river') {
        linearize('_MountainFresnelColor');
        linearize('_MountainFresnelColor2');
        defines._WULING_ZERO_AUX = 1;
      }
      if (name === 'M_building' || name === 'M_building01' || name === 'M_river') {
        linearize('_InnerColor');
        linearize('_OuterColor');
      }
    }
    if (native && ctx.groundPlane) {
      // The replacement Unity 10209 plane needs both axes flipped. Glow quads keep UV0.
      uniforms._BuildingTex_ST.value.set(-1, -1, 1, 1);
    } else if (name && name.startsWith('M_Region02_buildingGround')) {`],
    ["    const side2 = name === 'M_Region02_fog' ? THREE.DoubleSide : side;", `    const side2 = name === 'M_Region02_fog' ? THREE.DoubleSide : side;
    // Legacy webmap3d materials use premultiplied alpha.
    const factor = (name, fallback) => BLEND[native ? f(def, name, fallback) : fallback] ?? BLEND[fallback];
    const depthFunc = native && f(def, '_DisableZTest') > .5
      ? THREE.AlwaysDepth : DEPTH[native ? f(def, '_ZTest', 4) : 4] ?? THREE.LessEqualDepth;`],
    [`      transparent: true, depthWrite: f(def, '_MiniMapZWrite', 0) > 0.5,
      // Finish() 输出预乘 alpha：Blend One OneMinusSrcAlpha
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,`, `      transparent: true, depthFunc, depthWrite: f(def, '_MiniMapZWrite', 0) > 0.5,
      blending: THREE.CustomBlending,
      blendSrc: factor('_SrcBlend', 1), blendDst: factor('_DstBlend', 10),
      blendSrcAlpha: factor('_AlphaSrcBlend', 1), blendDstAlpha: factor('_AlphaDstBlend', 10),`],
    ["  } else if (shader.includes('RegionMapUIVFX')) {",
        "  } else if (shader.includes('RegionMapUIVFX') || ctx?.nativeRegion && shader === 'HGRP/UI/UIMeshVfxEffect') {"],
    ["      _TintColorAlpha: { value: f(def, '_TintColorAlpha', 1) },",
        `      _TintColorAlpha: { value: f(def, '_TintColorAlpha', 1) },
      _ExpThreshold: { value: f(def, '_ExpThreshold', 1) },
      _ExpIntensity: { value: f(def, '_ExpIntensity', 0) },`],
    ["      transparent: true, depthWrite: f(def, '_ZWrite', 0) > 0.5,",
        `      transparent: true, depthWrite: f(def, '_ZWrite', 0) > 0.5,
      ...(ctx?.nativeRegion && {
        depthFunc: DEPTH[f(def, '_ZTest', 4)] ?? THREE.LessEqualDepth,
        blending: THREE.CustomBlending,
        blendSrc: BLEND[f(def, '_SrcBlend', 5)],
        blendDst: BLEND[f(def, '_DstBlend', 10)],
        blendSrcAlpha: BLEND[f(def, '_AlphaSrcBlend', 1)],
        blendDstAlpha: BLEND[f(def, '_AlphaDstBlend', 10)],
      }),`],
]) + '\nreturn { shared, createMaterial, texturesReady: () => Promise.all(textureLoads) };\n}\n';

const shadersModule = patchModule('shaders.js', shaders, [
    ['// （_USE_POINTCLOUD 无使用材质，不移植）', '// _USE_POINTCLOUD expands the native Region01 erosion quads.'],
    ['uniform mat3 uWorldNormalMat;', `uniform mat3 uWorldNormalMat;
#if defined(_USE_POINTCLOUD)
uniform float _QuadRadius;
varying float vExpandedX;
#endif
#if defined(_NATIVE_VALLEY)
varying vec4 vNativeClip;
#endif`],
    [`  vAuxNormalWS = normalize(mat3(modelMatrix) * vec3(uv, -uv1.x) + vec3(1e-9));
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);`, `  #if defined(_NATIVE_VALLEY)
  // Interpolate the raw auxiliary normal before normalizing in the fragment shader.
  vAuxNormalWS = mat3(modelMatrix) * vec3(uv, -uv1.x);
  vNativeClip = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);
  #else
  vAuxNormalWS = normalize(mat3(modelMatrix) * vec3(uv, -uv1.x) + vec3(1e-9));
  #endif
  #if defined(_USE_POINTCLOUD)
  float k = uv1.y;
  float s = 2.0 * mod(k, 2.0) - 1.0;
  float t = k < 2.0 ? 1.0 : -1.0;
  vec3 cOS = position - vec3(s, t, 0.0) * 0.00025;
  vec3 pOS = cOS + vec3(t, s, 0.0) * (0.001 * _QuadRadius);
  vec3 cW = (modelMatrix * vec4(cOS, 1.0)).xyz;
  vec3 dW = (modelMatrix * vec4(pOS, 1.0)).xyz - cW;
  vec3 cameraRight = normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
  vec3 cameraUp = normalize(vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]));
  vWorldPos = cW - cameraRight * dW.z + cameraUp * dW.y + normalize(cameraPosition - cW) * dW.x;
  vExpandedX = pOS.x;
  #endif
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);`],
    ['uniform vec4 _BuildingTex_ST;\n\nfloat RecoveredSmoothstep', `uniform vec4 _BuildingTex_ST;
#if defined(_USE_POINTCLOUD)
uniform vec4 _PointCloudColor;
uniform float _PointDissolveStart, _PointDissolveEnd;
varying float vExpandedX;
#endif
#if defined(_NATIVE_VALLEY)
varying vec4 vNativeClip;
#endif

float RecoveredSmoothstep`],
    ['  if (radial < 1e-7) discard;', `  #if defined(_NATIVE_VALLEY)
  if (radial == 0.0 || any(isnan(vNativeClip.xy / vNativeClip.w))) discard;
  #else
  if (radial < 1e-7) discard;
  #endif`],
    ['    vec3 auxN = vAuxNormalWS;', `    #if defined(_NATIVE_VALLEY)
    vec3 auxN = normalize(vAuxNormalWS + vec3(1e-9));
    #else
    vec3 auxN = vAuxNormalWS;
    #endif`],
    [`    float tFace = RecoveredSmoothstep(_TerrainFresnelMin, _TerrainFresnelMax,
                                      clamp(dot(viewWS, terrainN), 0.0, 1.0));`, `    #if defined(_WULING_ZERO_AUX)
    // D3D saturates the invalid facing dot from a zero auxiliary normal to zero.
    float tFace = RecoveredSmoothstep(_TerrainFresnelMin, _TerrainFresnelMax,
                                      dot(vAuxNormalWS, vAuxNormalWS) == 0.0 ? 0.0 : clamp(dot(viewWS, terrainN), 0.0, 1.0));
    #else
    float tFace = RecoveredSmoothstep(_TerrainFresnelMin, _TerrainFresnelMax,
                                      clamp(dot(viewWS, terrainN), 0.0, 1.0));
    #endif`],
    ['uniform float _TintColorIntensity, _TintColorAlpha;',
        'uniform float _TintColorIntensity, _TintColorAlpha;\nuniform float _ExpThreshold, _ExpIntensity;'],
    ['  gl_FragColor = vec4(rgb, alpha);', `  rgb = clamp(rgb + max(rgb - _ExpThreshold, 0.0) * _ExpIntensity, 0.0, 500.0);
  gl_FragColor = vec4(rgb, clamp(alpha, 0.0, 1.0));`],
    ['    vec2 eP = abs(screenUV * 2.0 - 1.0) * _TerrainEdgeBlurIntensity;', `    vec2 eP = abs(screenUV * 2.0 - 1.0) * _TerrainEdgeBlurIntensity;
    #if defined(_NATIVE_VALLEY)
    eP = clamp(eP, 0.0, 1.0);
    #endif`],
    ['  #elif defined(_USE_OUTLINE)', `  #elif defined(_USE_POINTCLOUD)
  {
    float denom = _PointDissolveStart - _PointDissolveEnd;
    float tFade = abs(denom) < 1e-7
      ? (vExpandedX <= _PointDissolveEnd ? 1.0 : 0.0)
      : clamp((vExpandedX - _PointDissolveEnd) / denom, 0.0, 1.0);
    float fade = tFade * tFade * (3.0 - 2.0 * tFade);
    gl_FragColor = Finish(_PointCloudColor.rgb * _Lightness, radial * _Alpha * fade);
    return;
  }
  #elif defined(_USE_OUTLINE_NATIVE) || defined(_USE_OUTLINE)`],
    [`    vec3 content = building.a * building.rgb * _ContentColor.rgb;
    vec3 outline = clamp(building.a - building.r, 0.0, 1.0) * _OutlineColor.rgb;
    vec3 rgb = (content + outline) * _Lightness;`, `    #if defined(_USE_OUTLINE_NATIVE)
    vec3 rgb = (building.a * building.rgb * _OutlineColor.rgb
              + clamp(building.a - building.r, 0.0, 1.0) * _ContentColor.rgb) * _Lightness;
    #else
    vec3 content = building.a * building.rgb * _ContentColor.rgb;
    vec3 outline = clamp(building.a - building.r, 0.0, 1.0) * _OutlineColor.rgb;
    vec3 rgb = (content + outline) * _Lightness;
    #endif`],
]);

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function validateMesh(mesh, file, attributes) {
    const { vertexCount, indices, subMeshes } = mesh;
    const invalid = (detail) => new Error(`Invalid Diorama mesh ${file}: ${detail}`);
    if (typeof mesh.name !== 'string' || !isCount(vertexCount) || vertexCount === 0)
        throw invalid('invalid name or vertex count');

    const counts = attributes.map((key) => {
        const values = mesh[key];
        if (values == null && key !== 'vertices' && key !== 'indices') return null;
        if (!Array.isArray(values)) throw invalid(`missing or invalid ${key} array`);
        if (key === 'indices') {
            if (!values.length || values.length % 3 !== 0) throw invalid('indices must form whole triangles');
        } else {
            const uv = key.startsWith('uv');
            const itemSize = values.length / vertexCount;
            if (uv ? ![1, 2, 3, 4].includes(itemSize) : itemSize !== 3)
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

function narrowStream(values, key) {
    if (key === 'indices') return values.every((value) => value < 0xffff) ? Uint16Array.from(values) : values;
    const bits = new Uint32Array(values.buffer, values.byteOffset, values.length);
    const halves = new Uint16Array(values.length);
    for (let i = 0; i < values.length; i++) {
        const half = float32ToHalfBits(values[i]);
        if (halfBitsToFloat32Bits(half) !== bits[i]) return values;
        halves[i] = half;
    }
    return halves;
}

const digestTexture = (webp) => createHash('sha256').update(webp).digest('hex') + '.webp';
const decodeTexture = (image) => sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const samePixels = (a, b) => a.info.width === b.info.width && a.info.height === b.info.height &&
    a.info.channels === 4 && b.info.channels === 4 && Buffer.compare(a.data, b.data) === 0;

async function prepareTextures(sourceTextures, stagedTextures, written, mappings, previous, legacyDirectory = '') {
    const files = (await readdir(sourceTextures)).sort()
        .filter((file) => file.endsWith('.png') && file !== 'map_spaceship.png');
    if (!files.length) throw new Error(`No Diorama PNG textures in ${sourceTextures}`);
    for (const file of files) {
        const name = file.slice(0, -4);
        // Shared files take precedence over Valley files. Wuling has its own mapping.
        if (Object.hasOwn(mappings, name)) continue;
        const png = await readFile(join(sourceTextures, file));
        const previousFile = previous?.[name]?.file;
        const oldFile = /^[a-f0-9]{64}[.]webp$/.test(previousFile) ? previousFile : join(legacyDirectory, name + '.webp');
        let webp = await readFile(join(dialAssets, 'textures', oldFile)).catch(() => undefined);
        const original = await decodeTexture(png);
        if (!webp || !samePixels(original, await decodeTexture(webp).catch(() => ({ info: {} })))) {
            // Unity texture data can carry nonzero RGB even where alpha is zero.
            webp = await sharp(png).webp({ lossless: true, exact: true, effort: 6, quality: 100 }).toBuffer();
            if (!samePixels(original, await decodeTexture(webp)))
                throw new Error(`Diorama texture ${file} does not round-trip to identical RGBA in lossless WebP`);
        }
        const target = digestTexture(webp);
        if (!written.has(target)) {
            await writeFile(join(stagedTextures, target), webp);
            written.add(target);
        }
        mappings[name] = { file: target };
    }
}

async function prepareMeshPack(directory, { meshBySrc }, scene, stagedAssets, prefix, hull) {
    if (!meshBySrc || typeof meshBySrc !== 'object' || Array.isArray(meshBySrc) || !Object.keys(meshBySrc).length)
        throw new Error('Missing Diorama mesh index');
    for (const { rootName, nodes } of scene.bundles) {
        for (const { mesh } of nodes) {
            if (mesh?.kind === 'asset' && !Object.hasOwn(meshBySrc, String(mesh.sourcePathId)))
                throw new Error(`Diorama bundle ${rootName} references unindexed mesh ${mesh.sourcePathId}`);
        }
    }

    const entries = [];
    const meshes = [];
    const attributes = prefix === 'region02' || prefix === 'dijiang' ? extendedMeshAttributes : meshAttributes;
    function addMesh(id, name, counts, subMeshes, arrays) {
        const narrowMask = arrays.reduce((mask, array, slot) => mask | (array?.BYTES_PER_ELEMENT === 2 ? 1 << slot : 0), 0);
        entries.push([id, name, counts, subMeshes, narrowMask]);
        meshes.push(arrays);
    }
    for (const [id, file] of Object.entries(meshBySrc)) {
        const mesh = JSON.parse(await readFile(join(directory, file), 'utf8'));
        const counts = validateMesh(mesh, file, attributes);
        const arrays = packMesh(mesh, attributes).map((values, slot) => values && narrowStream(values, attributes[slot]));
        addMesh(id, mesh.name, counts, mesh.subMeshes, arrays);
    }
    if (hull) {
        // The Dijiang hull uses its authored Float32 positions/normals and Uint16 indices directly.
        const arrays = attributes.map((key) => hull[key] ?? null);
        const counts = arrays.map((array) => array?.length ?? null);
        addMesh('DijiangHull', 'DijiangHull', counts, [{ indexCount: hull.indices.length }], arrays);
    }

    const chunks = [];
    let offset = 0;
    const littleEndian = endianness() === 'LE';
    for (let slot = 0; slot < attributes.length; slot++) {
        for (const streams of meshes) {
            const stream = streams[slot];
            if (!stream) continue;
            const width = stream.BYTES_PER_ELEMENT;
            const padding = (width - offset % width) % width;
            if (padding) chunks.push(Buffer.alloc(padding));
            let bytes = Buffer.from(stream.buffer, stream.byteOffset, stream.byteLength);
            if (!littleEndian) {
                bytes = Buffer.from(bytes);
                if (width === 2) bytes.swap16();
                else bytes.swap32();
            }
            chunks.push(bytes);
            offset += padding + bytes.length;
        }
    }
    const packed = Buffer.concat(chunks, offset);
    const binary = prefix + '-' + createHash('sha256').update(packed).digest('hex').slice(0, 12) + '.bin';
    await writeFile(join(stagedAssets, binary), packed);
    console.log('Prepared', entries.length, 'Diorama meshes in', packed.length, 'bytes:', binary);
    return { packVersion: 2, binary, entries };
}

async function readNative(directory, optional, wuling) {
    const read = (file) => readFile(join(directory, file + '.json'), 'utf8').then(JSON.parse);
    try {
        await access(directory);
    } catch (error) {
        if (error.code === 'ENOENT' && optional) return;
        throw error;
    }
    const [scene, index, materials, imports] = await Promise.all(['scene', 'index', 'materials', 'textures'].map(read));
    const textures = Object.fromEntries(Object.entries(imports).filter(([name]) => name !== 'map_spaceship')
        .map(([name, { srgb, sampler, mipCount }]) => [
            name, wuling ? { srgb, sampler, mipCount }
                : { srgb, clamp: sampler.wrapU === 1 && sampler.wrapV === 1 },
        ]));
    return { scene, index, materials, textures };
}

async function prepareDijiang(directory, native, reference, stagedAssets, fallbackTextures) {
    const panel = native.scene.bundles.find(({ rootName }) => rootName === 'RegionMap3DPanel');
    const ship = native.scene.bundles.find(({ rootName }) => rootName === 'Spaceship');
    if (!ship) throw new Error('Missing Dijiang decorations');
    const nodes = ship.nodes.filter(({ name }) => name !== 'Equipring').map((node) => {
        if (node.name !== 'SpaceShip') return node;
        // Keep the authored placement origin used to align the six decorations.
        const origin = { ...node, name: 'DijiangDecorOrigin' };
        delete origin.mesh;
        delete origin.renderer;
        return origin;
    });
    const scene = { bundles: [panel, { ...ship, nodes }] };
    const meshIds = new Set();
    const materials = { M_building: reference.M_building, M_map_bg_dot: reference.M_map_bg_dot };
    for (const bundle of scene.bundles) {
        for (const { mesh, renderer } of bundle.nodes) {
            if (mesh?.kind === 'asset') meshIds.add(mesh.sourcePathId);
            for (const name of renderer?.materials ?? []) materials[name] = native.materials[name];
        }
    }
    const textureNames = new Set(Object.values(materials)
        .flatMap((def) => Object.values(def.textures ?? {}).map(({ tex }) => tex)));
    const textures = Object.fromEntries(await Promise.all([...textureNames].map(async (name) => {
        const meta = native.textures[name] ?? fallbackTextures[name];
        if (!meta?.file) throw new Error(`Missing Dijiang Diorama texture ${name}`);
        await access(join(stagedAssets, 'textures', meta.file));
        return [name, meta];
    })));
    const index = { meshBySrc: Object.fromEntries([...meshIds].map((id) => [id, native.index.meshBySrc[id]])) };
    const { prepareDijiangHull } = await import('./prepare-dijiang.mjs');
    const hull = await prepareDijiangHull();
    const pack = await prepareMeshPack(directory, index, scene, stagedAssets, 'dijiang', hull);
    return {
        kind: 'dijiang-exterior', hull: { mesh: 'DijiangHull', sourceGeneration: hull.sourceGeneration },
        ...pack, scene, materials, textures,
    };
}

// Keep webmap3d's display calibration for the base terrain and Valley buildings.
function calibrateMaterials(materials, reference, wuling) {
    const mappings = [
        {
            target: wuling ? 'M_countor_map02' : 'M_countor',
            source: 'M_countor_map02',
            floats: ['_Alpha', '_Lightness', '_TerrainColorIntensity', '_ContourColorIntensity'],
            colors: ['_MountainFresnelColor', '_MountainFresnelColor2'],
        },
        ...(!wuling ? [{
            target: 'M_building',
            source: 'M_building',
            floats: ['_Alpha', '_Lightness'],
            colors: [],
        }] : []),
        {
            target: 'M_terrain_backGround',
            source: 'M_terrain_backGround',
            floats: ['_Alpha'],
            colors: [],
        },
    ];
    for (const { target, source, floats, colors } of mappings) {
        const dest = materials[target];
        const ref = reference[source];
        if (!dest) throw new Error(`Missing native target material ${target}`);
        if (!ref) throw new Error(`Missing reference calibration material ${source}`);
        for (const key of floats) {
            if (ref.floats?.[key] === undefined) throw new Error(`Missing ${source}.floats.${key}`);
            // Region02's intro writes the base terrain alpha in the original material scale.
            if (target === 'M_countor_map02' && key === '_Alpha' && dest.floats[key]) {
                dest.introScale = { _Alpha: ref.floats[key] / dest.floats[key] };
            }
            dest.floats[key] = ref.floats[key];
        }
        for (const key of colors) {
            if (!Array.isArray(ref.colors?.[key])) throw new Error(`Missing ${source}.colors.${key}`);
            dest.colors[key] = [...ref.colors[key]];
        }
    }
}

const dialDirectory = resolve(dialAssets, '..');
const sourceAssets = join(source, 'assets');
await mkdir(dialDirectory, { recursive: true });
const stagedAssets = await mkdtemp(join(dialDirectory, '.assets-'));
try {
    const readSource = (file) => readFile(join(sourceAssets, file), 'utf8').then(JSON.parse);
    const writeJson = (file, data) => writeFile(join(stagedAssets, file), stringifyDialJson(data));
    const [index, scene, referenceMaterials] = await Promise.all([
        readSource('index.json'),
        readSource('scene.json'),
        readSource('materials.json'),
    ]);
    const panel = scene.bundles.find(({ rootName }) => rootName === 'RegionMap3DPanel');
    if (!panel) throw new Error('Missing Diorama RegionMap3DPanel');
    if (panel.nodes.some(({ mesh }) => mesh?.kind === 'asset'))
        throw new Error('Diorama RegionMap3DPanel requires asset meshes outside Wuling. Include them in the runtime pack before preparing.');
    const wuling = await prepareMeshPack(sourceAssets, index, scene, stagedAssets, 'meshes');
    await Promise.all([
        writeJson('scene.json', scene),
        writeJson('materials.json', referenceMaterials),
        writeJson('atlos-meshes.json', wuling),
    ]);
    const stagedTextures = join(stagedAssets, 'textures');
    await mkdir(stagedTextures);
    const previous = (file) => readFile(join(dialAssets, file), 'utf8').then(JSON.parse).catch(() => undefined);
    const previousRoot = (await previous('index.json'))?.textureFiles;
    const rootTextures = Object.create(null);
    const written = new Set();
    await prepareTextures(join(sourceAssets, 'textures'), stagedTextures, written, rootTextures, previousRoot);

    let dijiang = null;
    for (const [name, prefix, key] of [
        ['valley', 'region01', 'valleySource'],
        ['wuling', 'region02', 'wulingSource'],
    ]) {
        const directory = optionalLayersPath(key);
        const isWuling = name === 'wuling';
        const native = directory ? await readNative(directory, false, isWuling) : null;
        let catalog = null;
        if (native) {
            const { scene, index, materials, textures } = native;
            calibrateMaterials(materials, referenceMaterials, isWuling);
            const pack = await prepareMeshPack(directory, index, scene, stagedAssets, prefix);
            const files = isWuling ? Object.create(null) : rootTextures;
            const previousTextures = isWuling ? (await previous('atlos-wuling.json'))?.textures : previousRoot;
            await prepareTextures(join(directory, 'textures'), stagedTextures, written, files, previousTextures,
                isWuling ? prefix : '');
            for (const [logicalName, meta] of Object.entries(textures)) {
                const mapping = files[logicalName];
                if (!mapping) throw new Error(`Missing ${name} Diorama texture ${logicalName}`);
                meta.file = mapping.file;
            }
            if (isWuling) {
                dijiang = await prepareDijiang(directory, native, referenceMaterials, stagedAssets, rootTextures);
                scene.bundles = scene.bundles.filter(({ rootName }) => rootName !== 'Spaceship');
                if (scene.assetUsage?.materials) {
                    scene.assetUsage.materials = scene.assetUsage.materials.filter((name) => name !== 'M_spaceship');
                }
                delete materials.M_spaceship;
            }
            catalog = { ...pack, scene, materials, textures };
        }
        await writeJson('atlos-' + name + '.json', catalog);
    }
    await writeJson('atlos-dijiang.json', dijiang);
    await writeJson('index.json', { ...index, textureFiles: rootTextures });
    console.log('Verified lossless RGBA for', written.size, 'unique Diorama WebP files');
    await mkdir(runtimeDir, { recursive: true });
    await Promise.all(Object.entries({
        'interact.js': interactModule,
        'fxaa.js': fxaaModule,
        'loader.js': loaderModule,
        'materials.js': materialsModule,
        'shaders.js': shadersModule,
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
