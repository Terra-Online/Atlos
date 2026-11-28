import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

if (!process.env.LAYERS_DIAL_SOURCE) throw new Error('Missing required environment variable LAYERS_DIAL_SOURCE');
const source = resolve(process.env.LAYERS_DIAL_SOURCE);
const output = join(import.meta.dirname, 'public/dial');
const html = await readFile(join(source, 'index.html'), 'utf8');
const entry = html.match(/<script type="module" src="(\.\/js\/main\.js[^"]*)"><\/script>/);
if (!entry || !html.includes('</head>')) throw new Error('Unexpected webmap3d entry HTML');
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

const [main, interact, fxaa, bridge] = await Promise.all([
    ...['main', 'interact', 'fxaa'].map((name) => readFile(join(source, 'js', name + '.js'), 'utf8')),
    readFile(join(import.meta.dirname, 'dial/bridge.js'), 'utf8'),
]);

const mainModule = patchModule('main.js', main, [
    ['antialias: true, alpha: false, preserveDrawingBuffer: true',
        'antialias: false, alpha: false, preserveDrawingBuffer: false'],
    ["const loadmsg = document.getElementById('loadmsg');", `const loadmsg = document.getElementById('loadmsg');
const hudVisible = getComputedStyle(hud).display !== 'none';
const listeners = new AbortController();
const listen = (target, type, handler, options) =>
  target.addEventListener(type, handler, { ...options, signal: listeners.signal });
let frame = 0, ambientTimer = 0, lastT, ready = false, drawPending = false;
let atlosLimit = () => {}, atlosFrame, pendingHover;

function scheduleFrame() {
  clearTimeout(ambientTimer);
  ambientTimer = 0;
  if (!ready || listeners.signal.aborted || document.hidden || frame) return;
  lastT ??= performance.now();
  frame = requestAnimationFrame(animate);
}

function requestRender() {
  drawPending = true;
  scheduleFrame();
}

function queueHover(callback) {
  pendingHover = callback;
  scheduleFrame();
}

function cancelFrames() {
  cancelAnimationFrame(frame);
  clearTimeout(ambientTimer);
  frame = ambientTimer = 0;
  lastT = undefined;
}

listen(document, 'visibilitychange', () => {
  if (document.hidden) cancelFrames();
  else requestRender();
});
listen(window, 'pagehide', dispose, { once: true });`],
    ['function applyCameraCenter() {', 'function applyCameraCenter() {\n  atlosLimit(state);\n  requestRender();'],
    [`function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  fxaa.setSize(w * Math.min(devicePixelRatio, 2), h * Math.min(devicePixelRatio, 2));`, `let drawWidth = 0, drawHeight = 0, pixelRatio = 0;
function resize() {
  applyCameraCenter();
  const w = innerWidth, h = innerHeight;
  const dpr = Math.min(devicePixelRatio, 2);
  if (w !== drawWidth || h !== drawHeight || dpr !== pixelRatio) {
    drawWidth = w;
    drawHeight = h;
    if (dpr !== pixelRatio) renderer.setPixelRatio(pixelRatio = dpr);
    renderer.setSize(w, h, false);
    fxaa.setSize(Math.floor(w * dpr), Math.floor(h * dpr));
    shared.uResolution.value.set(canvas.width, canvas.height);
    picking?.cacheRect(canvas);
  }`],
    ["const DEBUG_NAMES = ['正常', 'cov覆盖', '地形底色', 'edgeMask', 'dot(view,n)', 'height相位'];\n", ''],
    ["    console.log('[ContourDebug] mode=' + shared.uDebugContour.value + ' (' + DEBUG_NAMES[shared.uDebugContour.value] + ')');", '    requestRender();'],
    ['  canvas.setPointerCapture?.(e.pointerId);', '  canvas.setPointerCapture?.(e.pointerId);\n  requestRender();'],
    ['  // 建筑 hover 高亮（regionmap3d_map_hover：_Lightness 1→1.4）\n  if (picking && !state.drag && !state.rotate) picking.hover(e, canvas);\n', ''],
    ['    parallax?.setManualOrbit(state.orbitPitch, state.orbitYaw);', '    parallax?.setManualOrbit(state.orbitPitch, state.orbitYaw);\n    requestRender();'],
    ['let lastT = performance.now();\n', ''],
    [`function updateSharedUniforms() {
  shared.uTime.value = performance.now() / 1000;
  shared.uResolution.value.set(canvas.width, canvas.height);
  if (parallax) parallax.pivot.updateMatrixWorld(true);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();`, `function updateSharedUniforms(now) {
  shared.uTime.value = now / 1000;
  camera.updateWorldMatrix(true, false);`],
    [`  // 每材质法线矩阵（世界空间，处理非均匀缩放）
  if (stats && stats.terrainMats) {
    for (const { mesh, mat } of stats.terrainMats) {
      mesh.updateWorldMatrix(true, false);
      normalMat4.copy(mesh.matrixWorld).invert();
      mat.uniforms.uWorldNormalMat.value.setFromMatrix4(normalMat4).transpose();
    }
  }
}

function animate() {
  requestAnimationFrame(animate);
  const now = performance.now();
  const dt = Math.min((now - lastT) / 1000, 0.1);
  lastT = now;
  player.update(dt);
  if (parallax) parallax.update(dt);
  if (picking) picking.update(dt);
  updateSharedUniforms();
  fxaa.render(scene, camera);
  frames++;
  if (now - t0 > 500) {`, `}

function refreshNormalMats(entries = stats.terrainMats) {
  for (const { mesh, mat } of entries) {
    mesh.updateWorldMatrix(true, false);
    normalMat4.copy(mesh.matrixWorld).invert();
    mat.uniforms.uWorldNormalMat.value.setFromMatrix4(normalMat4).transpose();
  }
}

function animate() {
  const now = performance.now();
  const dt = Math.min((now - lastT) / 1000, 0.1);
  lastT = now;
  const clipActive = !!(player.playing || player.fade);
  const moving = drawPending || state.drag || state.rotate || clipActive ||
    !parallax.isSettled() || !picking.isSettled();
  if (moving) {
    player.update(dt);
    parallax.update(dt);
    if (clipActive) {
      refreshNormalMats();
      picking.refreshBounds();
    }
    updateSharedUniforms(now);
  }

  // Picking shares this frame, but a hover check alone need not draw.
  const hover = pendingHover;
  pendingHover = undefined;
  hover?.();
  if (moving || drawPending) {
    if (!moving) updateSharedUniforms(now);
    picking.update(dt, clipActive);
    drawPending = false;
    fxaa.render(scene, camera);
    atlosFrame?.();
    if (hudVisible) updateHud(now);
  }

  frame = 0;
  if (drawPending || pendingHover || state.drag || state.rotate || player.playing || player.fade ||
      !parallax.isSettled() || !picking.isSettled()) {
    scheduleFrame();
  } else if (!listeners.signal.aborted && !document.hidden) {
    lastT = undefined;
    // Native glints and Valley fog use uTime even when the camera is still.
    ambientTimer = setTimeout(requestRender, 83);
  }
}

function updateHud(now) {
  frames++;
  if (now - t0 > 500) {`],
    ['  const assets = await loadAssets(setProgress);', '  const assets = await loadAssets(setProgress);\n  listeners.signal.throwIfAborted();'],
    [`  // ---------- 动画（手动按钮触发，不在加载时自动播放） ----------
  setProgress(90, '加载动画');
  const clips = await loadClips([`, `  picking.groups = picking.buildGroups();
  refreshNormalMats();
  setupUI(built);
  ready = true;
  resize();
  setProgress(100, '完成');

  if (location.search.includes('compare')) await compareWithRef(renderer, canvas);
  if (location.search.includes('diag')) diagPerMesh(built);
  if (location.search.includes('layer')) await layerTest(built, renderer, location.search.includes('mesh'));
  if (location.search.includes('tex')) await analyzeTextures();
  if (location.search.includes('px')) probePixels(renderer);
}

let boundClips;
function playClip(name, built) {
  boundClips ??= loadClips([`],
    [`  ]);
  const bound = {};
  for (const k in clips) bound[k] = bindClip(clips[k], built.panel);
  window.__clips = bound;

  setupUI(bound, built);
  resize();
  animate();
  setProgress(100, '完成');
  setTimeout(() => loading.classList.add('done'), 300);

  console.log('[WulingM3D] stats', stats.nodes, 'nodes,', stats.meshes, 'meshes,', stats.tris, 'tris',
              '| layers', Object.entries(layers).map(([k, v]) => k + ':' + v.length).join(' '));

  if (location.search.includes('compare')) await compareWithRef(renderer, canvas);
  if (location.search.includes('diag')) diagPerMesh(built);
  if (location.search.includes('layer')) await layerTest(built, renderer, location.search.includes('mesh'));
  if (location.search.includes('tex')) await analyzeTextures();
  if (location.search.includes('px')) probePixels(renderer);
}`, `  ]).then((clips) => {
    const bound = {};
    for (const k in clips) bound[k] = bindClip(clips[k], built.panel);
    window.__clips = bound;
    return bound;
  }).catch((error) => {
    boundClips = undefined;
    throw error;
  });
  void boundClips.then((bound) => {
    if (listeners.signal.aborted) return;
    player.play(bound[name]);
    requestRender();
  }).catch((error) => {
    if (!listeners.signal.aborted) console.error(error);
  });
}`],
    ['function setupUI(bound, built) {', 'function setupUI(built) {'],
    ["      player.play(bound.regionmap3d_in);", "      playClip('regionmap3d_in', built);"],
    ["      player.play(bound.regionmap3d_out);\n    }", "      playClip('regionmap3d_out', built);\n    }\n    requestRender();"],
    [`    parallax.n.set((e.clientX / innerWidth - 0.5) * 2, -(e.clientY / innerHeight - 0.5) * 2);`, `    const x = (e.clientX / innerWidth - 0.5) * 2;
    const y = -(e.clientY / innerHeight - 0.5) * 2;
    if (parallax.n.x === x && parallax.n.y === y) return;
    parallax.n.set(x, y);
    requestRender();`],
    ['\ninit().catch(err => {', '\nconst atlosReady = init().catch(err => {\n  if (listeners.signal.aborted) return;'],
]).replace(/^(\s*)(?:(canvas|bar)\.)?addEventListener\(/gm, (_, indent, target) => `${indent}listen(${target ?? 'window'}, `)
    + `
function dispose() {
  if (listeners.signal.aborted) return;
  listeners.abort();
  cancelFrames();
  pendingHover = atlosFrame = undefined;
  player.stop();

  const geometries = new Set(), materials = new Set(), textures = new Set();
  scene.traverse((object) => {
    if (!object.isMesh) return;
    geometries.add(object.geometry);
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      materials.add(material);
    }
  });
  for (const material of materials) {
    for (const uniform of Object.values(material.uniforms ?? {})) {
      if (uniform.value?.isTexture) textures.add(uniform.value);
    }
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
    material.dispose();
  }
  for (const geometry of geometries) geometry.dispose();
  for (const texture of textures) texture.dispose();
  fxaa.dispose();
  renderer.dispose();
  renderer.forceContextLoss();
}

function bindAtlosLimit(limit) { atlosLimit = limit; }
function bindAtlosFrame(callback) { atlosFrame = callback; }
export { atlosReady, bindAtlosLimit, bindAtlosFrame, camera, state, picking, resize,
  parallax, requestRender, queueHover, refreshNormalMats, dispose };
`;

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
    ['  damp1(cur, target, dt) {', '  isSettled() { return this.settled; }\n  damp1(cur, target, dt) {'],
    ['    this.meshes = [];', `    this.meshList = [];
    this.levelByMesh = new Map();
    this.bounds = new Map();
    this.ndc = new THREE.Vector2();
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
  }`, `  cacheRect(dom) { this.rect = dom.getBoundingClientRect(); }
  refreshBounds() {
    for (const mesh of this.meshList) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      mesh.updateWorldMatrix(true, false);
      this.bounds.get(mesh).copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
    }
  }
  hover(x, y) {
    const rect = this.rect;
    if (!rect?.width || !rect.height) return null;
    this.ndc.set((x - rect.left) * 2 / rect.width - 1, 1 - (y - rect.top) * 2 / rect.height);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    for (const mesh of this.meshList) {
      if (this.raycaster.ray.intersectsBox(this.bounds.get(mesh))) this.candidates.push(mesh);
    }
    const hit = this.raycaster.intersectObjects(this.candidates, false, this.hits)[0];
    this.candidates.length = this.hits.length = 0;
    return hit ? this.levelByMesh.get(hit.object) : null;
  }`],
    ['  update(dt) {\n    if (!this.groups) return;', '  update(dt, clipActive) {\n    if (this.settled && !clipActive) return;\n    this.settled = true;'],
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

await mkdir(output, { recursive: true });
await Promise.all(['assets', 'js', 'vendor'].map((name) => cp(join(source, name), join(output, name), { recursive: true })));
await Promise.all([
    writeFile(join(output, 'js/main.js'), mainModule),
    writeFile(join(output, 'js/interact.js'), interactModule),
    writeFile(join(output, 'js/fxaa.js'), fxaaModule),
]);
await writeFile(join(output, 'js/atlos.js'), bridge.replace('./main.js', entry[1].replace('./js/', './')));
await Promise.all(['valley-terrain.js', 'valley-fog.js'].map((name) =>
    cp(join(import.meta.dirname, 'dial', name), join(output, 'js', name))));
await writeFile(join(output, 'index.html'), html
    .replace('</head>', '<style>#hud, #ctrl, #loading { display: none; } #app { touch-action: none; }</style>\n</head>')
    .replace(entry[0], '<script type="module" src="./js/atlos.js"></script>'));

const valley = process.env.LAYERS_VALLEY_SOURCE ? resolve(process.env.LAYERS_VALLEY_SOURCE) : null;
const readValley = (name) => readFile(join(valley, 'region01-' + name + '.json'), 'utf8').then(JSON.parse);
const terrain = valley ? await readValley('terrain') : undefined;
if (terrain) {
    const [meta, anchors] = await Promise.all([readValley('terrain-meta'), readValley('ground-anchors')]);
    const attributes = ['vertices', 'normals', 'uv0', 'uv1', 'indices'];
    const counts = attributes.map((key) => terrain[key].length);
    const bytes = Buffer.concat(attributes.map((key) => Buffer.from((key === 'indices'
        ? new Uint32Array(terrain[key]) : new Float32Array(terrain[key])).buffer)));
    const binary = 'region01-' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.bin';
    await writeFile(join(output, 'assets', binary), bytes);
    const mount = meta.panel.find(({ names }) => names.at(-1) === 'Region01').stack.slice(1);
    const mountain = meta.hierarchy.find(({ names }) => names.at(-1) === 'S_regionMap_mountain').stack;
    const ground = meta.hierarchy.find(({ names }) => names.at(-1) === 'BuildingGround').stack.at(-1).position;
    await writeFile(join(output, 'assets/atlos-valley.json'), JSON.stringify({
        binary, counts, subMeshes: terrain.subMeshes, mount, mountain, ground, anchors,
        contour: { ...meta.contour, shader: 'MinimapTerrainRecovered' },
    }));
    console.log('Prepared native Region01 mountain', bytes.length, 'bytes');
} else await writeFile(join(output, 'assets/atlos-valley.json'), 'null');
console.log('Prepared original webmap3d assets in', output);
