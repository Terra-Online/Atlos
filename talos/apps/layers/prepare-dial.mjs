import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
    ['  constructor(camera, panel, layers) {', '  constructor(camera, panel) {'],
    ['// mesh → lv 归属：沿父链找 map02_lvXXX_building 组节点。',
        '// Find the level on the building bundle root, including nested building meshes.'],
    ['/^map02_(lv\\d+)_building/', '/^map0[12]_(lv\\d+)_building/'],
    ['    this.meshes = [];', `    this.meshList = [];
    this.levelByMesh = new Map();
    this.bounds = new Map();
    this.candidates = [];
    this.hits = [];
    this.settled = true;
    this.nativeTracks = new Map();
    this.transitions = new Map();
    this.meshes = [];`],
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
      for (const mat of materials) {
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
      const t = Math.min(transition.time / (1 / 6), 1);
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
      for (const { uniform, base, active } of this.nativeTracks.get(level)?.values() ?? []) {
        this.transitions.set(uniform, { from: uniform.value, to: entering ? active : base, time: 0 });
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
const loaderModule = patchModule('loader.js', loader, [
    ['export function buildScene(assets, threeScene, matFactory) {',
        `export function buildScene(assets, threeScene, matFactory) {
  const nativeValley = assets.nativeRegion === 'Valley_4';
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
    ['if (src.mesh && src.renderer) {',
        "if (renderMeshes && src.mesh && src.renderer && !(nativeValley && name === 'Equipring')) {"],
    ['{ loadTex, rendererName: name }', `{
              nativeRegion: nativeValley,
              groundPlane: nativeValley && meshSrc.kind === 'plane' && meshSrc.sourcePathId === '10209' &&
                /^map01_lv\\d+_ground$/.test(bundle.rootName),
            }`],
    ["matFactory('M_fallback', null, { loadTex })", "matFactory('M_fallback', null)"],
    ["matFactory('M_map_bg_dot', assets.materials['M_map_bg_dot'], { loadTex })",
        "matFactory('M_map_bg_dot', assets.materials.M_map_bg_dot, { nativeRegion: nativeValley })"],
    ["          const ORDER_BY_MAT = [", `          const ORDER_BY_MAT = nativeValley ? [
            [/^M_terrain_backGround$/, -1],
            [/^M_countor$/, 0],
            [/^M_regionMap_Erosion$/, 4],
            [/^M_(Region01_)?buildingGlow(?:_|$)/, 5],
            [/^M_(Region01_)?buildingGround/, 6],
            [/^M_DecoCross$/, 7],
            [/^M_building$/, 20],
            [/^M_(Region01_)?buildingGlowHover/, 21],
          ] : [`],
    [`  const mount = findByPath(panel, 'RegionRoot/ZoomRoot/MoveRoot/Region02');
  if (!mount) throw new Error('Panel 缺少 Region02 挂载点');
  const region02 = buildBundle(findBundle('Region02'), mount, 'Region02(Clone)');`, `  const mount = findByPath(panel, 'RegionRoot/ZoomRoot/MoveRoot/' + regionName);
  if (!mount) throw new Error('Missing panel mount for ' + regionName);
  const region = buildBundle(findBundle(regionName), mount, regionName + '(Clone)', !!assets.nativeRegion);
  region.visible = !!assets.nativeRegion;`],
    ["findByPath(region02, 'ModelNode/Buildings')", "findByPath(region, 'ModelNode/Buildings')"],
    ["findByPath(region02, 'ModelNode/BuildingGround')", "findByPath(region, 'ModelNode/BuildingGround')"],
    ["throw new Error('Region02 缺少 Buildings/BuildingGround 挂载点')", "throw new Error('Missing Buildings/BuildingGround mounts for ' + regionName)"],
    ["if (!b.rootName.startsWith('map02_')) continue;", "if (!assets.nativeRegion || !b.rootName.startsWith(levelPrefix)) continue;"],
    ['  return { panel, region02, buildings, grounds, stats, findByPath };',
        '  return { panel, buildings, grounds, stats, nativeRegion: assets.nativeRegion };'],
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
}`, `async function loadMeshPack({ binary, entries }, pattern, assetUrl, signal, keys) {
    if (typeof binary !== 'string' || !pattern.test(binary) || !Array.isArray(entries) || !entries.length ||
        entries.some((entry, i) => !Array.isArray(entry) || typeof entry[0] !== 'string' ||
          (keys && entry[0] !== keys[i])) || (keys && entries.length !== keys.length))
      throw new Error('Invalid Diorama mesh pack manifest');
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
}

export async function loadAssets(assetUrl, signal, regionKey) {
  const j = (p) => fetch(assetUrl(p), { signal }).then(r => {
    if (!r.ok) throw new Error(p + ' returned HTTP ' + r.status);
    return r.json();
  });
  const panel = Promise.all(['index', 'scene', 'materials'].map((name) => j(name + '.json')));
  const valley = regionKey === 'Valley_4' ? j('atlos-valley.json').then(async (catalog) => {
    if (!catalog) return;
    signal.throwIfAborted();
    const meshes = await loadMeshPack(catalog, /^region01-[a-f0-9]{12}[.]bin$/, assetUrl, signal);
    return { scene: catalog.scene, materials: catalog.materials, textures: catalog.textures, meshes };
  }) : undefined;
  const [[index, scene, materials], native] = await Promise.all([panel, valley]);
  signal.throwIfAborted();
  if (native) return { ...native, materials: { ...materials, ...native.materials }, nativeRegion: 'Valley_4' };
  if (regionKey === 'Wuling') {
    const catalog = await j('atlos-meshes.json');
    const meshes = await loadMeshPack(catalog, /^meshes-[a-f0-9]{12}[.]bin$/, assetUrl, signal, Object.keys(index.meshBySrc));
    return { scene, materials, meshes, nativeRegion: 'Wuling' };
  }
  // Outside the native regions the hidden Wuling subtree supplies transforms for relief.
  return { scene, materials, meshes: {} };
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
    ["    const t = texLoader.load('assets/textures/' + name + '.png');", `    let t;
    textureLoads.push(new Promise((done) => {
      t = texLoader.load(assetUrl('textures/' + name + '.webp'), () => done(), undefined, () => done());
    }));`],
    [`    t.wrapS = t.wrapT = CLAMP_TEX.test(name) ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;`,
        `    const meta = textures?.[name];
    t.wrapS = t.wrapT = (meta?.clamp ?? CLAMP_TEX.test(name)) ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;`],
    ['if (!LINEAR_TEX.test(name)) t.colorSpace = THREE.SRGBColorSpace;',
        't.colorSpace = (meta?.srgb ?? !LINEAR_TEX.test(name)) ? THREE.SRGBColorSpace : THREE.NoColorSpace;'],
    ['export function createMaterial(name, def, ctx)', 'function createMaterial(name, def, ctx)'],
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
    ["    if (name && name.startsWith('M_Region02_buildingGround')) {", `    if (native && ctx.groundPlane) {
      // The replacement Unity 10209 plane needs both axes flipped. Glow quads keep UV0.
      uniforms._BuildingTex_ST.value.set(-1, -1, 1, 1);
    } else if (name && name.startsWith('M_Region02_buildingGround')) {`],
    ["    const side2 = name === 'M_Region02_fog' ? THREE.DoubleSide : side;", `    const side2 = name === 'M_Region02_fog' ? THREE.DoubleSide : side;
    // Wuling's shipped masks use the legacy premultiplied blend state.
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
    await mkdir(stagedTextures, { recursive: true });
    const staged = new Set(await readdir(stagedTextures));
    const decode = (image) => sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let bytes = 0, convertedCount = 0;
    for (const file of files) {
        const target = file.slice(0, -4) + '.webp';
        // The shared Wuling texture takes precedence, even if the native export differs.
        if (staged.has(target)) continue;
        const png = await readFile(join(sourceTextures, file));
        // Unity texture data can carry nonzero RGB even where alpha is zero.
        const webp = await sharp(png).webp({ lossless: true, exact: true, effort: 6, quality: 100 }).toBuffer();
        const [original, converted] = await Promise.all([decode(png), decode(webp)]);
        if (original.info.width !== converted.info.width || original.info.height !== converted.info.height ||
            original.info.channels !== 4 || converted.info.channels !== 4 ||
            Buffer.compare(original.data, converted.data) !== 0)
            throw new Error(`Diorama texture ${file} does not round-trip to identical RGBA in lossless WebP`);
        await writeFile(join(stagedTextures, target), webp);
        convertedCount++;
        bytes += webp.length;
    }
    console.log('Verified RGBA equality for', convertedCount, 'Diorama WebP textures in', bytes, 'bytes');
}

async function prepareMeshPack(directory, { meshBySrc }, scene, stagedAssets, prefix) {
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
    let expectedBytes = 0;
    for (const [id, file] of Object.entries(meshBySrc)) {
        const mesh = JSON.parse(await readFile(join(directory, file), 'utf8'));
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
    const binary = prefix + '-' + createHash('sha256').update(packed).digest('hex').slice(0, 12) + '.bin';
    await writeFile(join(stagedAssets, binary), packed);
    console.log('Prepared', entries.length, 'Diorama meshes in', packed.length, 'bytes:', binary);
    return { binary, entries };
}

async function readValley(directory, optional) {
    const read = (file) => readFile(join(directory, file + '.json'), 'utf8').then(JSON.parse);
    const scene = await read('scene').catch((error) => {
        if (error.code === 'ENOENT' && optional) return undefined;
        throw error;
    });
    if (!scene) return;
    const [index, materials, imports] = await Promise.all(['index', 'materials', 'textures'].map(read));
    const textures = Object.fromEntries(Object.entries(imports).map(([name, { srgb, sampler }]) => [
        name, { srgb, clamp: sampler.wrapU === 1 && sampler.wrapV === 1 },
    ]));
    return { scene, index, materials, textures };
}

// Raw Unity VFS values for Region01 and Region02 share identical base shading constants in Unity's
// linear pipeline, whereas ShaderMaterial + RegionMapFXAA renders directly in sRGB. Apply webmap3d's
// shared display-calibrated shading baselines while keeping Valley-specific topography and states intact.
function calibrateValleyMaterials(materials, reference) {
    const mappings = [
        {
            target: 'M_countor',
            source: 'M_countor_map02',
            floats: ['_Alpha', '_Lightness', '_TerrainColorIntensity', '_ContourColorIntensity'],
            colors: ['_MountainFresnelColor', '_MountainFresnelColor2'],
        },
        {
            target: 'M_building',
            source: 'M_building',
            floats: ['_Alpha', '_Lightness'],
            colors: [],
        },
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
        if (!dest) throw new Error(`Missing Valley target material ${target}`);
        if (!ref) throw new Error(`Missing reference calibration material ${source}`);
        for (const key of floats) {
            if (ref.floats?.[key] === undefined) throw new Error(`Missing ${source}.floats.${key}`);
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
    await Promise.all(['index.json', 'scene.json', 'materials.json'].map((file) =>
        copyFile(join(sourceAssets, file), join(stagedAssets, file))));
    const readStaged = (file) => readFile(join(stagedAssets, file), 'utf8').then(JSON.parse);
    const [index, scene, referenceMaterials] = await Promise.all([
        readStaged('index.json'),
        readStaged('scene.json'),
        readStaged('materials.json'),
    ]);
    const panel = scene.bundles.find(({ rootName }) => rootName === 'RegionMap3DPanel');
    if (!panel) throw new Error('Missing Diorama RegionMap3DPanel');
    if (panel.nodes.some(({ mesh }) => mesh?.kind === 'asset'))
        throw new Error('Diorama RegionMap3DPanel requires asset meshes outside Wuling. Include them in the runtime pack before preparing.');
    const wuling = await prepareMeshPack(sourceAssets, index, scene, stagedAssets, 'meshes');
    await writeFile(join(stagedAssets, 'atlos-meshes.json'), JSON.stringify(wuling));
    const stagedTextures = join(stagedAssets, 'textures');
    await prepareTextures(join(sourceAssets, 'textures'), stagedTextures);

    const directory = process.env.LAYERS_VALLEY_SOURCE ? resolve(process.env.LAYERS_VALLEY_SOURCE) : null;
    const valley = directory ? await readValley(directory, false) : null;
    let valleyCatalog = null;
    if (valley) {
        const { scene, index, materials, textures } = valley;
        calibrateValleyMaterials(materials, referenceMaterials);
        const pack = await prepareMeshPack(directory, index, scene, stagedAssets, 'region01');
        await prepareTextures(join(directory, 'textures'), stagedTextures);
        await Promise.all(Object.keys(textures).map((name) => access(join(stagedTextures, name + '.webp'))));
        valleyCatalog = { ...pack, scene, materials, textures };
    }
    await writeFile(join(stagedAssets, 'atlos-valley.json'), JSON.stringify(valleyCatalog));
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
