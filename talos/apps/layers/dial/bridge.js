import * as THREE from 'three';
import { mountDijiang } from './dijiang.js';
import { createEngine } from './engine.js';
import { mountWeekraid } from './weekraid.js';

const xz = (bounds) => [0, 2].map((axis) => (bounds.min[axis] + bounds.max[axis]) / 2);
const midpoint = (region, y) => {
    const [x, z] = xz(region.bounds);
    return [x, y, z];
};

function regression(samples) {
    const mean = (axis) => samples.reduce((total, sample) => total + sample[axis], 0) / samples.length;
    const x = mean(0), y = mean(1);
    const variance = samples.reduce((total, [u]) => total + (u - x) ** 2, 0);
    const slope = samples.reduce((total, [u, v]) => total + (u - x) * (v - y), 0) / variance;
    return (value) => y + slope * (value - x);
}

function materialCopy(source, shared) {
    const material = source.clone();
    for (const [key, uniform] of Object.entries(shared)) {
        if (material.uniforms[key]) material.uniforms[key] = uniform;
    }
    // Uniform values such as colors remain independent, but textures are shared.
    for (const [key, { value }] of Object.entries(source.uniforms)) {
        if (value?.isTexture) material.uniforms[key].value = value;
    }
    material.side = THREE.DoubleSide;
    return material;
}

async function geometry(parts, project, yieldTask) {
    const positions = new Float32Array(parts.reduce((sum, part) => sum + part.positions.length, 0));
    const indices = new Uint32Array(parts.reduce((sum, part) => sum + part.indices.length, 0));
    const batch = 3 * 4096;
    let deadline = performance.now() + 6;
    const overBudget = (i) => i % batch === 0 && performance.now() > deadline;
    async function nextSlice() {
        await yieldTask();
        deadline = performance.now() + 6;
    }
    let vertex = 0, index = 0;
    for (const part of parts) {
        const offset = vertex / 3;
        for (let i = 0; i < part.positions.length; i += 3) {
            if (overBudget(i)) await nextSlice();
            project(positions, vertex, part.positions[i], part.positions[i + 1], part.positions[i + 2]);
            vertex += 3;
        }
        for (let i = 0; i < part.indices.length; i += 3) {
            if (overBudget(i)) await nextSlice();
            indices[index++] = offset + part.indices[i];
            indices[index++] = offset + part.indices[i + 2];
            indices[index++] = offset + part.indices[i + 1];
        }
    }
    const result = new THREE.BufferGeometry();
    const position = new THREE.BufferAttribute(positions, 3);
    result.setAttribute('position', position);
    result.setIndex(new THREE.BufferAttribute(indices, 1));
    const normals = new THREE.BufferAttribute(new Float32Array(positions.length), 3);
    result.setAttribute('normal', normals);
    // Match Three's indexed, area-weighted normals while yielding on large landmarks.
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const ab = new THREE.Vector3(), cb = new THREE.Vector3(), normal = new THREE.Vector3();
    for (let i = 0; i < indices.length; i += 3) {
        if (overBudget(i)) await nextSlice();
        a.fromBufferAttribute(position, indices[i]);
        b.fromBufferAttribute(position, indices[i + 1]);
        c.fromBufferAttribute(position, indices[i + 2]);
        cb.subVectors(c, b).cross(ab.subVectors(a, b));
        for (let k = i; k < i + 3; k++) {
            const vertex = indices[k];
            normal.fromBufferAttribute(normals, vertex).add(cb);
            normals.setXYZ(vertex, normal.x, normal.y, normal.z);
        }
    }
    const uv = new Float32Array(normals.count * 2), uv1 = new Float32Array(uv.length);
    for (let i = 0; i < normals.count; i += 1) {
        if (overBudget(i * 3)) await nextSlice();
        normal.fromBufferAttribute(normals, i).normalize();
        normals.setXYZ(i, normal.x, normal.y, normal.z);
        uv[i * 2] = normals.getX(i);
        uv[i * 2 + 1] = normals.getY(i);
        uv1[i * 2] = -normals.getZ(i);
    }
    result.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    result.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
    return result;
}

export function createDialRuntime(canvas, assetBase, regionKey) {
    const base = new URL(assetBase, window.location.origin);
    const assetUrl = (file) => new URL(file, base).href;
    const engine = createEngine(canvas, assetUrl, regionKey);
    const ready = engine.ready.then((scene) => createOverview(canvas, engine, scene, regionKey));
    return { ready, dispose: engine.dispose };
}

function createOverview(canvas, engine, { built, picking, parallax, materials, createMaterial, shared }, regionKey) {
    const {
        signal, camera, state, viewport, navigation, resize, bindFrame, bindLimit, bindViewportFit, requestRender,
        queueHover, refreshNormalMats, setParallax, lockParallax, setPaused, warmRender,
    } = engine;
    const nativeDomain = built.nativeRegion === 'Wuling';
    const nativeValley = built.nativeRegion === 'Valley_4';
    signal.throwIfAborted();
    async function yieldTask() {
        if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
        else await new Promise((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
    }
    const modelRoot = built.buildings?.parent;
    const template = (branch) => built.stats.terrainMats.find(({ mat }) => mat.defines[branch])?.mat;
    // These are the templates used by the full native scene. The other
    // regions can use their material definitions without constructing its meshes.
    const detachedMaterial = (name) => {
        if (!materials[name]) return undefined;
        const material = createMaterial(name, materials[name], {});
        signal.addEventListener('abort', () => material.dispose(), { once: true });
        return material;
    };
    const diorama = regionKey === 'Dijiang' ? mountDijiang(built, materials, createMaterial, signal)
        : !built.nativeRegion && regionKey === 'Weekraid_1' ? mountWeekraid(built, materials, createMaterial) : undefined;
    const building = diorama ? undefined : built.nativeRegion ? template('_USE_BUILDING') : detachedMaterial('M_GreatWall');
    const contour = diorama ? undefined : built.nativeRegion ? template('_USE_CONTOUR') : detachedMaterial('M_countor_map02');
    if (!diorama && (!building || !contour)) throw new Error('webmap3d is missing the dial materials');

    const extra = diorama?.root ?? new THREE.Group();
    if (!diorama) {
        // Supplemental areas in the native regions use the existing model coordinates.
        modelRoot.updateWorldMatrix(true, false);
        extra.matrix.copy(built.panel.matrixWorld).invert().multiply(modelRoot.matrixWorld);
        extra.matrixAutoUpdate = false;
        extra.matrixWorldNeedsUpdate = true;
        built.panel.add(extra);
        extra.updateWorldMatrix(true, false);
    }
    const areas = new Map();
    const natives = new Map();
    const nativeSubregions = new Map();
    const grounds = new Map(built.grounds?.children.map((object) => [object.name, object]));
    for (const building of built.buildings?.children ?? []) {
        const name = /^(map0[12]_(?:lv\d+|indie_dg\d+))_building\(Clone\)$/.exec(building.name)?.[1];
        const level = name?.replace(/^map02_(?=indie_)/, '');
        if (!level) continue;
        const ground = grounds.get(name + '_ground(Clone)');
        const modelBounds = new THREE.Box3();
        building.traverseVisible((object) => {
            if (!object.isMesh) return;
            const materials = Array.isArray(object.material) ? object.material : [object.material];
            if (materials.every((mat) => mat.defines?._USE_OUTLINE || mat.defines?._USE_OUTLINE_NATIVE)) return;
            if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
            object.updateWorldMatrix(true, false);
            modelBounds.union(object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
        });
        if (modelBounds.isEmpty()) continue;
        const groundBounds = ground && new THREE.Box3().setFromObject(ground, true);
        const anchor = (groundBounds?.isEmpty() === false ? groundBounds : modelBounds).getCenter(new THREE.Vector3());
        const bounds = groundBounds ? modelBounds.union(groundBounds) : modelBounds;
        natives.set(level, { anchor, bounds });
    }
    const hoverRay = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const screen = new THREE.Vector3();
    const platforms = [], landmarks = [], candidates = [], hits = [];
    const labels = [];
    const view = new THREE.Matrix4(), projection = new THREE.Matrix4(), areaMatrix = new THREE.Matrix4();
    const lastPointer = new THREE.Vector2();
    let hover, press, hasPointer = false;
    let pointerHover, externalHover;
    let onFrame, onEnter, onHover, onViewChange, pickLabel;
    let labelsDirty = true, lastWidth, lastHeight, lastSize;
    let lastX, lastY, lastPitch, lastYaw, lastViewSize;
    const farthest = state.size;
    let resetSize = farthest;
    let resetCenter = state.center.clone();
    if (diorama) state.maxSize = resetSize;

    const moveTo = (x, y, size) => {
        navigation.cancel();
        state.center.set(x, y);
        state.size = THREE.MathUtils.clamp(size, state.minSize, state.maxSize);
        resize();
    };
    const fit = (bounds) => {
        if (!bounds || bounds.isEmpty()) return;
        camera.updateWorldMatrix(true, false);
        const view = bounds.clone().applyMatrix4(camera.matrixWorldInverse);
        const center = view.getCenter(new THREE.Vector3());
        const extent = view.getSize(new THREE.Vector3());
        moveTo(state.center.x + center.x, state.center.y + center.y,
            Math.max(extent.y, extent.x * viewport.height / viewport.width) * .59);
    };
    const getAnchor = (area, target) => {
        target.copy(area.anchor);
        return area.native ? target : target.applyMatrix4(extra.matrixWorld);
    };
    bindLimit((navigation) => {
        const travel = resetSize * .15 + (navigation.maxSize - navigation.size) * .88;
        const horizontal = travel * Math.max(1, viewport.width / viewport.height);
        navigation.center.x = THREE.MathUtils.clamp(navigation.center.x, resetCenter.x - horizontal, resetCenter.x + horizontal);
        navigation.center.y = THREE.MathUtils.clamp(navigation.center.y, resetCenter.y - travel, resetCenter.y + travel);
    });
    if (diorama) {
        bindViewportFit((aspect) => {
            const size = diorama.fitSize(aspect);
            if (state.size === resetSize) state.size = size;
            else state.size = Math.min(state.size, size);
            state.maxSize = resetSize = size;
            const offset = diorama.viewportOffset(aspect) * size / state.size;
            // Reserve space for the portrait legend while keeping the navigation origin fixed.
            if (offset) camera.setViewOffset(viewport.width, viewport.height, 0, viewport.height * offset,
                viewport.width, viewport.height);
            else if (camera.view?.enabled) camera.clearViewOffset();
        });
    } else if ((nativeValley || built.vfsWuling) && natives.size) {
        const bounds = new THREE.Box3();
        for (const native of natives.values()) bounds.union(native.bounds);
        if (built.vfsWuling) {
            const center = bounds.getCenter(new THREE.Vector3());
            resetCenter.set(center.x, center.y);
            state.center.copy(resetCenter);
        }
        const halfWidth = Math.max(resetCenter.x - bounds.min.x, bounds.max.x - resetCenter.x);
        const halfHeight = built.vfsWuling ? bounds.getSize(new THREE.Vector3()).y / 2 : 0;
        bindViewportFit((aspect) => {
            const padding = built.vfsWuling ? 1.08 : 1;
            const size = Math.max(farthest, halfHeight * padding, halfWidth * padding / aspect);
            if (state.size === resetSize) state.size = size;
            else state.size = Math.min(state.size, size);
            state.maxSize = resetSize = size;
        });
    }
    function pickTargets() {
        const hit = hoverRay.intersectObjects(candidates, false, hits)[0];
        candidates.length = hits.length = 0;
        return hit;
    }
    function setTargetBounds(mesh, bounds) {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        mesh.updateWorldMatrix(true, false);
        bounds.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
    }
    function addTarget(targets, mesh) {
        const bounds = new THREE.Box3();
        setTargetBounds(mesh, bounds);
        targets.push({ mesh, bounds });
    }
    if (diorama?.hull) {
        const { hull } = diorama;
        hull.userData.subregion = 'DJ_1';
        addTarget(platforms, hull);
        const entry = { mesh: hull, mat: hull.material };
        built.stats.terrainMats.push(entry);
        refreshNormalMats([entry]);
    }
    function refreshTargets() {
        for (const targets of [platforms, landmarks]) {
            for (const { mesh, bounds } of targets) setTargetBounds(mesh, bounds);
        }
    }
    function setPointer(x, y) {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return false;
        const u = (x - rect.left) / rect.width, v = (y - rect.top) / rect.height;
        if (u < 0 || u >= 1 || v < 0 || v >= 1) return false;
        pointer.set(u * 2 - 1, 1 - v * 2);
        return true;
    }
    const labelAtPointer = () => pickLabel?.((pointer.x + 1) * viewport.width / 2, (1 - pointer.y) * viewport.height / 2);
    const locate = () => {
        hoverRay.setFromCamera(pointer, camera);
        for (const { mesh, bounds } of platforms) {
            if (hoverRay.ray.intersectsBox(bounds)) candidates.push(mesh);
        }
        const groundHit = pickTargets();
        const ground = groundHit?.object.userData.subregion;
        let competingArea = false;
        for (const { mesh, bounds } of landmarks) {
            if (!hoverRay.ray.intersectsBox(bounds)) continue;
            competingArea ||= mesh.userData.subregion !== ground;
            candidates.push(mesh);
        }
        // A landmark only changes the result if the ray can reach another area.
        if (competingArea) {
            const hit = pickTargets();
            if (hit && (!groundHit || hit.distance < groundHit.distance)) return hit.object.userData.subregion;
        } else {
            candidates.length = 0;
        }
        return ground ?? nativeSubregions.get(picking.hover(pointer));
    };
    function update() {
        const { center, size, orbitPitch, orbitYaw } = state;
        if (center.x !== lastX || center.y !== lastY || size !== lastViewSize ||
            orbitPitch !== lastPitch || orbitYaw !== lastYaw) {
            lastX = center.x;
            lastY = center.y;
            lastViewSize = size;
            lastPitch = orbitPitch;
            lastYaw = orbitYaw;
            onViewChange?.();
        }
        if (diorama?.updateHover(performance.now())) requestRender();
        const { width, height } = viewport;
        let changed = labelsDirty || width !== lastWidth || height !== lastHeight || state.size !== lastSize;
        if (!changed && view.equals(camera.matrixWorldInverse) && projection.equals(camera.projectionMatrix) &&
            areaMatrix.equals(extra.matrixWorld)) return;
        if (!areaMatrix.equals(extra.matrixWorld)) refreshTargets();
        view.copy(camera.matrixWorldInverse);
        projection.copy(camera.projectionMatrix);
        areaMatrix.copy(extra.matrixWorld);
        for (const [subregion, area] of areas) {
            getAnchor(area, screen).project(camera);
            const x = (screen.x + 1) * width / 2, y = (1 - screen.y) * height / 2;
            const inDepthRange = Math.abs(screen.z) < 1;
            const visible = inDepthRange && Math.abs(screen.x) < .95 && Math.abs(screen.y) < .89;
            const priority = (hover === subregion ? 100 : 0) + (area.native ? 1 : 2);
            const { label } = area;
            changed ||= x !== label.x || y !== label.y || inDepthRange !== label.inDepthRange ||
                visible !== label.visible || priority !== label.priority;
            label.x = x;
            label.y = y;
            label.inDepthRange = inDepthRange;
            label.visible = visible;
            label.priority = priority;
        }
        if (!changed) return;
        labelsDirty = false;
        lastWidth = width;
        lastHeight = height;
        lastSize = state.size;
        onFrame?.(labels, width, height, state.size);
        if (hasPointer) pickHover();
    }
    function setLightness(subregion, factor) {
        const area = areas.get(subregion);
        if (!area) return;
        for (const mesh of area.meshes) {
            mesh.material.uniforms._Lightness.value = mesh.userData.lightness * factor;
        }
    }
    function highlight(subregion) {
        const cursor = subregion ? 'pointer' : '';
        if (!state.drag && !state.rotate && canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
        if (hover === subregion) return;
        if (diorama) diorama.setHover(Boolean(subregion), performance.now());
        else {
            setLightness(hover, 1);
            setLightness(subregion, 1.4);
        }
        hover = subregion;
        labelsDirty = true;
        picking.setHover(areas.get(hover)?.nativeLevel ?? null);
        requestRender();
        onHover?.(hover);
    }
    const pickHover = () => {
        if (state.drag || state.rotate) return;
        const onCanvas = hasPointer && setPointer(lastPointer.x, lastPointer.y);
        const label = onCanvas ? labelAtPointer() : undefined;
        pointerHover = onCanvas ? label ?? locate() : undefined;
        // Freeze passive parallax while the pointer is on a label so it stays under the cursor.
        lockParallax(Boolean(externalHover ?? label));
        highlight(externalHover ?? pointerHover);
        if (onCanvas) setParallax(pointer.x, pointer.y);
    };
    canvas.addEventListener('pointerdown', (e) => {
        if (state.drag || state.rotate) lockParallax(Boolean(externalHover));
        press = e.isPrimary && e.button === 0 && navigation.isSingleOrbit(e.pointerId)
            ? { id: e.pointerId, x: e.clientX, y: e.clientY } : undefined;
    }, { signal });
    const cancelPress = (e) => { if (press?.id === e.pointerId) press = undefined; };
    canvas.addEventListener('pointercancel', cancelPress, { signal });
    canvas.addEventListener('lostpointercapture', cancelPress, { signal });
    window.addEventListener('blur', () => { press = undefined; }, { signal });
    canvas.addEventListener('pointerup', (e) => {
        const at = press;
        cancelPress(e);
        if (e.pointerType !== 'touch') {
            hasPointer = true;
            lastPointer.set(e.clientX, e.clientY);
            queueHover(pickHover);
        }
        if (!e.isPrimary || e.button !== 0 || at?.id !== e.pointerId ||
            Math.hypot(e.clientX - at.x, e.clientY - at.y) > 6) return;
        const subregion = setPointer(e.clientX, e.clientY) ? labelAtPointer() ?? locate() : undefined;
        if (subregion) onEnter?.(subregion);
    }, { signal });
    canvas.addEventListener('pointermove', (e) => {
        if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) {
            press = undefined;
        }
        if (e.pointerType === 'touch') return;
        hasPointer = true;
        lastPointer.set(e.clientX, e.clientY);
        if (!state.drag && !state.rotate) queueHover(pickHover);
    }, { signal });
    canvas.addEventListener('pointerleave', () => {
        hasPointer = false;
        pointerHover = undefined;
        setParallax(0, 0);
        if (!state.drag && !state.rotate) queueHover(pickHover);
    }, { signal });

    return {
        async configure(regions, callbacks) {
            signal.throwIfAborted();
            const supplied = regions.filter(({ level }) => natives.has(level));
            const min = [0, 1, 2].map((i) => Math.min(...regions.map(({ bounds }) => bounds.min[i])));
            const max = [0, 1, 2].map((i) => Math.max(...regions.map(({ bounds }) => bounds.max[i])));
            let mapX = (x) => (x - (min[0] + max[0]) / 2) * .026;
            let mapZ = (z) => -(z - (min[2] + max[2]) / 2) * .026;
            if (nativeDomain && supplied.length >= 3) {
                const samples = supplied.map((entry) => {
                    return { entry, anchor: modelRoot.worldToLocal(natives.get(entry.level).anchor.clone()) };
                });
                mapX = regression(samples.map(({ entry, anchor }) => [xz(entry.bounds)[0], anchor.x]));
                mapZ = regression(samples.map(({ entry, anchor }) => [xz(entry.bounds)[1], anchor.z]));
            }
            const place = (out, i, x, y, z) => {
                out[i] = mapX(x);
                out[i + 1] = -4 + (y - min[1]) * .033;
                out[i + 2] = mapZ(z);
            };
            for (const entry of regions) {
                if (areas.has(entry.subregion)) continue;
                const source = natives.get(entry.level);
                const native = Boolean(source);
                const nativeLevel = native ? entry.level.replace(/^map0[12]_/, '') : undefined;
                if (nativeLevel) nativeSubregions.set(nativeLevel, entry.subregion);
                const project = native || diorama?.hull ? undefined : diorama ? diorama.project(entry.bounds) : place;
                const point = [];
                if (project && !diorama) project(point, 0, ...midpoint(entry, entry.bounds.max[1]));
                const anchor = native ? source.anchor
                    : diorama ? diorama.anchor() : new THREE.Vector3(...point);
                const label = { subregion: entry.subregion, x: 0, y: 0, inDepthRange: false, visible: false, priority: 0 };
                labels.push(label);
                areas.set(entry.subregion, { anchor, entry, native, nativeLevel, label, project, meshes: [] });
            }
            onFrame = callbacks.onFrame;
            onViewChange = callbacks.onViewChange;
            onEnter = callbacks.onEnter;
            onHover = callbacks.onHover;
            pickLabel = callbacks.pickLabel;
            bindFrame(update);
            requestRender();
            return diorama?.hull ? ['DJ_1'] : supplied.map(({ subregion }) => subregion);
        },
        async addArea(subregion, ground, landmark) {
            const area = areas.get(subregion);
            if (!area || area.native || area.meshes.length || diorama?.hull) return;
            await yieldTask();
            const { project } = area;
            if (diorama) {
                const relief = await geometry([ground], project, yieldTask);
                let landmarksGeometry;
                let mounted = false;
                try {
                    landmarksGeometry = landmark && await geometry([landmark.base, ...landmark.rotors], project, yieldTask);
                    signal.throwIfAborted();
                    if (area.meshes.length) return;
                    const { mountain, platform, model } = diorama.addArea(relief, landmarksGeometry, landmark?.styles);
                    mounted = true;
                    area.meshes.push(platform);
                    if (model) area.meshes.push(model);
                    for (const mesh of area.meshes) mesh.userData.subregion = subregion;
                    addTarget(platforms, platform);
                    if (model) addTarget(landmarks, model);
                    const entries = [mountain, ...area.meshes].filter(Boolean).flatMap((mesh) =>
                        (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((mat) => ({ mesh, mat })));
                    built.stats.terrainMats.push(...entries);
                    refreshNormalMats(entries);
                    requestRender();
                } finally {
                    // A navigation abort can arrive while landmark geometry is yielding.
                    if (!mounted) {
                        relief.dispose();
                        landmarksGeometry?.dispose();
                    }
                }
                return;
            }
            const terrain = await geometry([ground], project, yieldTask);
            const modelGeometry = landmark && await geometry([landmark.base, ...landmark.rotors], (out, i, x, y, z) =>
                project(out, i, x, Math.max(y, area.entry.bounds.min[1]), z), yieldTask);
            signal.throwIfAborted();
            const platform = new THREE.Mesh(terrain, materialCopy(building, shared));
            platform.renderOrder = 19;
            platform.material.uniforms._Alpha.value *= .68;
            extra.add(platform);
            area.meshes.push(platform);
            addTarget(platforms, platform);
            const surface = new THREE.Mesh(terrain, materialCopy(contour, shared));
            surface.position.y = -1.8;
            surface.material.uniforms._HeightInterval.value = 1.45;
            surface.material.uniforms._TerrainNormalSmoothness.value = 1;
            surface.renderOrder = 0;
            extra.add(surface);
            if (modelGeometry) {
                const model = new THREE.Mesh(modelGeometry, materialCopy(building, shared));
                model.renderOrder = 20;
                extra.add(model);
                area.meshes.push(model);
                addTarget(landmarks, model);
            }
            const entries = [surface, ...area.meshes].map((mesh) => {
                mesh.userData.subregion = subregion;
                mesh.userData.lightness = mesh.material.uniforms._Lightness.value;
                return { mesh, mat: mesh.material };
            });
            if (hover === subregion) setLightness(subregion, 1.4);
            built.stats.terrainMats.push(...entries);
            refreshNormalMats(entries);
            requestRender();
        },
        async complete() {
            await yieldTask();
            if (!built.nativeRegion && !diorama) {
                const focus = new THREE.Box3().setFromObject(extra);
                if (!focus.isEmpty()) {
                    resetCenter = focus.getCenter(new THREE.Vector3()).applyMatrix4(camera.matrixWorldInverse)
                        .add(new THREE.Vector3(state.center.x, state.center.y, 0));
                    fit(focus);
                    resetSize = state.size;
                    resetCenter = state.center.clone();
                    state.maxSize = resetSize;
                }
            }
            await warmRender(yieldTask);
            requestRender();
        },
        setPaused(paused) {
            if (paused) {
                navigation.cancel();
                hasPointer = false;
                pointerHover = undefined;
                externalHover = undefined;
                press = undefined;
                lockParallax(false);
                highlight();
            }
            labelsDirty = true;
            setPaused(paused);
        },
        select(subregion) {
            const area = areas.get(subregion);
            if (!area) return;
            const anchor = getAnchor(area, screen).applyMatrix4(camera.matrixWorldInverse);
            moveTo(state.center.x + anchor.x, state.center.y + anchor.y, Math.max(state.minSize, state.size * .66));
        },
        reset() {
            state.orbitPitch = state.orbitYaw = 0;
            parallax.setManualOrbit(0, 0);
            moveTo(resetCenter.x, resetCenter.y, resetSize);
        },
        setHover(subregion) {
            externalHover = subregion;
            lockParallax(Boolean(subregion));
            highlight(externalHover ?? pointerHover);
        },
        setSize(size) { moveTo(state.center.x, state.center.y, size); },
        snapshotView() {
            return { center: state.center.toArray(), size: state.size, orbitPitch: state.orbitPitch, orbitYaw: state.orbitYaw };
        },
        restoreView({ center, size, orbitPitch, orbitYaw }) {
            state.orbitPitch = THREE.MathUtils.clamp(orbitPitch, -28, 28);
            state.orbitYaw = THREE.MathUtils.clamp(orbitYaw, -50, 50);
            parallax.setManualOrbit(state.orbitPitch, state.orbitYaw);
            moveTo(center[0], center[1], size);
        },
        refresh() { labelsDirty = true; requestRender(); },
        maxSize: () => state.maxSize,
    };
}
