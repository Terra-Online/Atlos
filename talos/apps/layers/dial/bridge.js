import * as THREE from 'three';
import { createMaterial, shared } from './materials.js?v=6';
import { buildGeometry, toV3, toQuat } from './loader.js?v=10';
import {
    atlosReady, bindAtlosFrame, bindAtlosLimit, camera, state, picking, resize, parallax,
    requestRender, queueHover, refreshNormalMats, dispose as disposeEngine,
} from './main.js';
import { buildValleyTerrain } from './valley-terrain.js';
import { buildValleyFog } from './valley-fog.js';

const canvas = document.getElementById('app');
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

function materialCopy(source) {
    const material = source.clone();
    for (const [key, uniform] of Object.entries(shared)) {
        if (material.uniforms[key]) material.uniforms[key] = uniform;
    }
    material.side = THREE.DoubleSide;
    return material;
}

function geometry(parts, project) {
    const positions = new Float32Array(parts.reduce((sum, part) => sum + part.positions.length, 0));
    const indices = new Uint32Array(parts.reduce((sum, part) => sum + part.indices.length, 0));
    let vertex = 0, index = 0;
    for (const part of parts) {
        const offset = vertex / 3;
        for (let i = 0; i < part.positions.length; i += 3) {
            const [x, y, z] = project(part.positions[i], part.positions[i + 1], part.positions[i + 2]);
            positions[vertex++] = x;
            positions[vertex++] = y;
            positions[vertex++] = z;
        }
        for (let i = 0; i < part.indices.length; i += 3) {
            indices[index++] = offset + part.indices[i];
            indices[index++] = offset + part.indices[i + 2];
            indices[index++] = offset + part.indices[i + 1];
        }
    }
    const result = new THREE.BufferGeometry();
    result.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    result.setIndex(new THREE.BufferAttribute(indices, 1));
    result.computeVertexNormals();
    const normals = result.getAttribute('normal');
    const uv = new Float32Array(normals.count * 2), uv1 = new Float32Array(uv.length);
    for (let i = 0; i < normals.count; i += 1) {
        uv[i * 2] = normals.getX(i);
        uv[i * 2 + 1] = normals.getY(i);
        uv1[i * 2] = -normals.getZ(i);
    }
    result.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    result.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
    return result;
}

async function nativeValley(signal) {
    const response = await fetch('assets/atlos-valley.json', { signal });
    if (!response.ok) throw new Error('Could not load the Region01 catalog');
    const meta = await response.json();
    if (!meta) return;
    const data = await fetch('assets/' + meta.binary, { signal });
    if (!data.ok) throw new Error('Could not load the Region01 mountain');
    const bytes = await data.arrayBuffer();
    let offset = 0;
    const values = meta.counts.map((count, i) => {
        const array = i === 4 ? new Uint32Array(bytes, offset, count) : new Float32Array(bytes, offset, count);
        offset += count * 4;
        return array;
    });
    if (bytes.byteLength !== offset) throw new Error('Invalid Region01 mountain geometry');
    const [vertices, normals, uv0, uv1, indices] = values;
    const geometry = buildGeometry({ vertices, normals, uv0, uv1, indices, subMeshes: meta.subMeshes });
    // The standalone contour node uses one material for all source submeshes.
    geometry.clearGroups();
    return { ...meta, geometry };
}

function authoredTransform(stack) {
    const result = new THREE.Matrix4();
    for (const { position, rotation, scale } of stack) {
        result.multiply(new THREE.Matrix4().compose(toV3(position), toQuat(rotation), new THREE.Vector3(...scale)));
    }
    return result;
}

function valleyMaterial(contour, bounds, authored) {
    const material = materialCopy(contour);
    const min = bounds.min, max = bounds.max;
    material.uniforms.valleyElevation = { value: new THREE.Vector2(min.y, 1 / Math.max(1, max.y - min.y)) };
    material.uniforms.valleyFootprint = { value: new THREE.Vector4(
        (min.x + max.x) / 2, (min.z + max.z) / 2,
        2 / Math.max(1, max.x - min.x), 2 / Math.max(1, max.z - min.z)) };
    if (!authored) {
        material.uniforms._HeightInterval.value = 2.3;
        material.uniforms._TerrainNormalSmoothness.value = 1;
        material.uniforms._ContourColorIntensity.value = .56;
        material.uniforms._TerrainColorIntensity.value = .37;
    }
    // Keep the reference contour ramp and slope coverage. Elevation tints
    // the terrain fill separately from the contour lines.
    material.fragmentShader = 'uniform vec2 valleyElevation;\nuniform vec4 valleyFootprint;\n' + material.fragmentShader
        .replace('vec3 rgb = (cov', `
            float elevation = clamp((vPosOS.y - valleyElevation.x) * valleyElevation.y, 0., 1.);
            vec3 tint = mix(vec3(.45, .68, .86), vec3(.91, .76, .47), smoothstep(.16, .89, elevation));
            terrainRGB *= tint * mix(.53, 1.11, elevation);
            vec3 rgb = (cov`)
        .replace('gl_FragColor = Finish(rgb, radial * _Alpha * edgeMask);', `
            vec2 border = abs((vPosOS.xz - valleyFootprint.xy) * valleyFootprint.zw);
            float feather = 1. - smoothstep(.70, 1., max(border.x, border.y));
            gl_FragColor = Finish(rgb, radial * _Alpha * edgeMask * feather);
        `);
    return material;
}

const lifetime = new AbortController();
const { signal } = lifetime;
function disposeDial() {
    lifetime.abort();
    disposeEngine();
}
window.atlosDispose = disposeDial;
window.atlosDial = atlosReady.then(() => {
    signal.throwIfAborted();
    if (document.getElementById('loadbar').style.width !== '100%') {
        throw new Error(document.getElementById('loadmsg').textContent || 'Could not load the dial');
    }
    const built = window.__map;
    const modelRoot = built.buildings.parent;
    const template = (branch) => built.stats.terrainMats.find(({ mat }) => mat.defines[branch])?.mat;
    const building = template('_USE_BUILDING');
    const contour = template('_USE_CONTOUR');
    if (!building || !contour) throw new Error('webmap3d is missing the dial materials');

    const extra = new THREE.Group();
    // The reference's Wuling subtree is hidden in other Region Switch views.
    // Keep the supplemental group under the panel in the same model coordinates.
    modelRoot.updateWorldMatrix(true, false);
    extra.matrix.copy(built.panel.matrixWorld).invert().multiply(modelRoot.matrixWorld);
    extra.matrixAutoUpdate = false;
    built.panel.add(extra);
    const areas = new Map();
    const natives = new Map();
    const nativeSubregions = new Map();
    for (const ground of built.grounds.children) {
        const level = /^(map02_lv\d+)_ground/.exec(ground.name)?.[1];
        if (level) natives.set(level, ground);
    }
    const hoverRay = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const screen = new THREE.Vector3();
    const platforms = [], landmarks = [], candidates = [], hits = [];
    const labels = [];
    const view = new THREE.Matrix4(), projection = new THREE.Matrix4(), areaMatrix = new THREE.Matrix4();
    const lastPointer = new THREE.Vector2();
    let nativeDomain = false, hover, press, hasPointer = false;
    let valley = false, valleySource, landscape;
    const valleyAreas = [];
    let onFrame, onEnter;
    let labelsDirty = true, lastWidth, lastHeight, lastSize;
    let place;
    const farthest = state.size;
    let resetSize = farthest;
    let resetCenter = state.center.clone();

    const moveTo = (x, y, size) => {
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
            Math.max(extent.y, extent.x * innerHeight / innerWidth) * .59);
    };
    const getAnchor = (area, target) => {
        target.copy(area.anchor);
        return area.native ? target : target.applyMatrix4(extra.matrixWorld);
    };
    bindAtlosLimit((navigation) => {
        const travel = resetSize * .15 + (navigation.maxSize - navigation.size) * .88;
        const horizontal = travel * Math.max(1, innerWidth / innerHeight);
        navigation.center.x = THREE.MathUtils.clamp(navigation.center.x, resetCenter.x - horizontal, resetCenter.x + horizontal);
        navigation.center.y = THREE.MathUtils.clamp(navigation.center.y, resetCenter.y - travel, resetCenter.y + travel);
    });
    function pickTargets() {
        const hit = hoverRay.intersectObjects(candidates, false, hits)[0];
        candidates.length = hits.length = 0;
        return hit;
    }
    function addTarget(targets, mesh) {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        mesh.updateWorldMatrix(true, false);
        targets.push({ mesh, bounds: mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld) });
    }
    const locate = (x, y) => {
        pointer.set(x * 2 / innerWidth - 1, 1 - y * 2 / innerHeight);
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
        return ground ?? (nativeDomain ? nativeSubregions.get(picking.hover(x, y)) : undefined);
    };
    function update() {
        const width = innerWidth, height = innerHeight;
        let changed = labelsDirty || width !== lastWidth || height !== lastHeight || state.size !== lastSize;
        if (!changed && view.equals(camera.matrixWorldInverse) && projection.equals(camera.projectionMatrix) &&
            areaMatrix.equals(extra.matrixWorld)) return;
        view.copy(camera.matrixWorldInverse);
        projection.copy(camera.projectionMatrix);
        areaMatrix.copy(extra.matrixWorld);
        for (const [subregion, area] of areas) {
            getAnchor(area, screen).project(camera);
            const x = (screen.x + 1) * width / 2, y = (1 - screen.y) * height / 2;
            const visible = Math.abs(screen.z) < 1 && Math.abs(screen.x) < .95 && Math.abs(screen.y) < .89;
            const priority = (hover === subregion ? 100 : 0) + (area.native ? 1 : 2);
            const { label } = area;
            changed ||= x !== label.x || y !== label.y || visible !== label.visible || priority !== label.priority;
            label.x = x;
            label.y = y;
            label.visible = visible;
            label.priority = priority;
        }
        if (!changed) return;
        labelsDirty = false;
        lastWidth = width;
        lastHeight = height;
        lastSize = state.size;
        onFrame?.(labels, width, height, state.size);
    }
    function setLightness(subregion, factor) {
        const area = areas.get(subregion);
        if (!area) return;
        for (const mesh of area.meshes) {
            mesh.material.uniforms._Lightness.value = mesh.userData.lightness * factor;
        }
    }
    function setHover(subregion) {
        const cursor = subregion ? 'pointer' : '';
        if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
        if (hover === subregion) return;
        setLightness(hover, 1);
        setLightness(subregion, 1.4);
        hover = subregion;
        labelsDirty = true;
        picking.setHover(areas.get(hover)?.nativeLevel ?? null);
        requestRender();
    }
    const pickHover = () => {
        if (hasPointer && !state.drag && !state.rotate) setHover(locate(lastPointer.x, lastPointer.y));
    };
    canvas.addEventListener('pointerdown', (e) => {
        if (e.isPrimary && e.button === 0) press = [e.clientX, e.clientY];
    }, { signal });
    canvas.addEventListener('pointercancel', () => { press = undefined; }, { signal });
    canvas.addEventListener('pointerup', (e) => {
        const at = press;
        press = undefined;
        if (!e.isPrimary || !at || Math.hypot(e.clientX - at[0], e.clientY - at[1]) > 5) return;
        const subregion = locate(e.clientX, e.clientY);
        if (subregion) onEnter?.(subregion);
    }, { signal });
    canvas.addEventListener('pointermove', (e) => {
        if (state.drag || state.rotate || e.pointerType === 'touch') return;
        hasPointer = true;
        lastPointer.set(e.clientX, e.clientY);
        queueHover(pickHover);
    }, { signal });
    canvas.addEventListener('pointerleave', () => {
        hasPointer = false;
        if (!state.drag && !state.rotate) setHover();
    }, { signal });

    const runtime = {
        async configure(regionKey, regions, callbacks) {
            nativeDomain = regionKey === 'Wuling';
            valley = regionKey === 'Valley_4';
            state.maxSize = farthest;
            built.region02.visible = nativeDomain;
            if (valley) valleySource = await nativeValley(signal);
            signal.throwIfAborted();
            if (valleySource) {
                extra.matrix.copy(authoredTransform(valleySource.mount))
                    .multiply(authoredTransform(valleySource.mountain.slice(0, -1)));
                extra.matrixWorldNeedsUpdate = true;
            }
            const supplied = regions.filter(({ level }) => nativeDomain && natives.has(level));
            const min = [0, 1, 2].map((i) => Math.min(...regions.map(({ bounds }) => bounds.min[i])));
            const max = [0, 1, 2].map((i) => Math.max(...regions.map(({ bounds }) => bounds.max[i])));
            let mapX = (x) => (x - (min[0] + max[0]) / 2) * .026;
            let mapZ = (z) => -(z - (min[2] + max[2]) / 2) * .026;
            if (supplied.length >= 3) {
                const samples = supplied.map((entry) => {
                    const anchor = new THREE.Box3().setFromObject(natives.get(entry.level)).getCenter(new THREE.Vector3());
                    return { entry, anchor: modelRoot.worldToLocal(anchor) };
                });
                mapX = regression(samples.map(({ entry, anchor }) => [xz(entry.bounds)[0], anchor.x]));
                mapZ = regression(samples.map(({ entry, anchor }) => [xz(entry.bounds)[1], anchor.z]));
            }
            const suimingAngle = -70 * Math.PI / 180;
            const suimingCos = Math.cos(suimingAngle), suimingSin = Math.sin(suimingAngle);
            place = (entry, x, y, z) => {
                const [centerX, centerZ] = xz(entry.bounds);
                if (nativeDomain && entry.subregion === 'WL_16') {
                    const dx = (x - centerX) * .018, dz = -(z - centerZ) * .018;
                    // Region02 Buildings mount plus the authored 遂明 prefab root.
                    return [45 + dx * suimingCos + dz * suimingSin, -6 + (y - entry.bounds.min[1]) * .033,
                        25.9 - dx * suimingSin + dz * suimingCos];
                }
                const anchor = valleySource?.anchors[entry.level];
                if (anchor) {
                    const [a, b, c] = valleySource.ground;
                    return [a + anchor[0] + (x - centerX) * .026, b + anchor[1] + (y - entry.bounds.min[1]) * .033,
                        -c - anchor[2] - (z - centerZ) * .026];
                }
                return [mapX(x), -4 + (y - min[1]) * .033, mapZ(z)];
            };
            for (const entry of regions) {
                const native = supplied.includes(entry);
                const nativeLevel = native ? entry.level.slice('map02_'.length) : undefined;
                if (nativeLevel) nativeSubregions.set(nativeLevel, entry.subregion);
                const anchor = native ? new THREE.Box3().setFromObject(natives.get(entry.level)).getCenter(new THREE.Vector3())
                    : new THREE.Vector3(...place(entry, ...midpoint(entry, entry.bounds.max[1])));
                const label = { subregion: entry.subregion, x: 0, y: 0, visible: false, priority: 0 };
                labels.push(label);
                areas.set(entry.subregion, { anchor, entry, native, nativeLevel, label, meshes: [] });
            }
            onFrame = callbacks.onFrame;
            onEnter = callbacks.onEnter;
            bindAtlosFrame(update);
            requestRender();
            return supplied.map(({ subregion }) => subregion);
        },
        addArea(subregion, ground, landmark) {
            const area = areas.get(subregion);
            if (!area || area.native || area.meshes.length) return;
            const project = (x, y, z) => place(area.entry, x, y, z);
            const terrain = geometry([ground], project);
            const platform = new THREE.Mesh(terrain, materialCopy(building));
            platform.renderOrder = 19;
            platform.material.uniforms._Alpha.value *= .68;
            extra.add(platform);
            area.meshes.push(platform);
            addTarget(platforms, platform);
            const surfaces = [];
            if (valley) {
                valleyAreas.push({ ground, project });
            } else {
                const surface = new THREE.Mesh(terrain, materialCopy(contour));
                surface.position.y = -1.8;
                surface.material.uniforms._HeightInterval.value = 1.45;
                surface.material.uniforms._TerrainNormalSmoothness.value = 1;
                surface.renderOrder = 0;
                extra.add(surface);
                surfaces.push(surface);
            }
            if (landmark) {
                const model = new THREE.Mesh(geometry([landmark.base, ...landmark.rotors], (x, y, z) =>
                    project(x, Math.max(y, area.entry.bounds.min[1]), z)), materialCopy(building));
                model.renderOrder = 20;
                extra.add(model);
                area.meshes.push(model);
                addTarget(landmarks, model);
            }
            const entries = [...surfaces, ...area.meshes].map((mesh) => {
                mesh.userData.subregion = subregion;
                mesh.userData.lightness = mesh.material.uniforms._Lightness.value;
                return { mesh, mat: mesh.material };
            });
            built.stats.terrainMats.push(...entries);
            refreshNormalMats(entries);
            requestRender();
        },
        complete() {
            if (!nativeDomain) {
                if (landscape) {
                    extra.remove(landscape);
                    built.stats.terrainMats = built.stats.terrainMats.filter(({ mesh }) => mesh.parent !== landscape);
                    const geometries = new Set();
                    landscape.traverse((object) => {
                        if (!object.isMesh) return;
                        if (object.geometry !== valleySource?.geometry) geometries.add(object.geometry);
                        object.material.dispose();
                    });
                    for (const geometry of geometries) geometry.dispose();
                }
                const focus = new THREE.Box3().setFromObject(extra);
                state.maxSize = farthest;
                resetCenter = focus.getCenter(new THREE.Vector3()).applyMatrix4(camera.matrixWorldInverse)
                    .add(new THREE.Vector3(state.center.x, state.center.y, 0));
                fit(focus);
                resetSize = state.size;
                resetCenter = state.center.clone();
                state.maxSize = resetSize;
                if (valleyAreas.length) {
                    const terrain = valleySource?.geometry ?? buildValleyTerrain(valleyAreas);
                    terrain.computeBoundingBox();
                    const base = valleySource
                        ? createMaterial('M_countor', valleySource.contour, {})
                        : contour;
                    const surface = new THREE.Mesh(terrain, valleyMaterial(base, terrain.boundingBox, !!valleySource));
                    if (valleySource) {
                        surface.matrix.copy(authoredTransform(valleySource.mountain.slice(-1)));
                        surface.matrixAutoUpdate = false;
                        surface.material.depthWrite = false;
                        base.dispose();
                    }
                    surface.name = 'ValleyContourTerrain';
                    surface.renderOrder = 0;
                    const fogMask = built.stats.terrainMats.find(({ mat }) => mat.name === 'M_Region02_fog')
                        ?.mat.uniforms._BuildingTex.value;
                    if (!fogMask) throw new Error('webmap3d is missing the fog mask');
                    landscape = new THREE.Group();
                    const fogBounds = new THREE.Box3();
                    for (const { meshes } of areas.values()) for (const mesh of meshes) {
                        mesh.geometry.computeBoundingBox();
                        fogBounds.union(mesh.geometry.boundingBox);
                    }
                    landscape.add(surface, buildValleyFog(fogBounds, fogMask, shared));
                    extra.add(landscape);
                    const entry = { mesh: surface, mat: surface.material };
                    built.stats.terrainMats.push(entry);
                    refreshNormalMats([entry]);
                }
            }
            requestRender();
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
        setSize(size) { moveTo(state.center.x, state.center.y, size); },
        refresh() { labelsDirty = true; requestRender(); },
        maxSize: () => state.maxSize,
        dispose() {
            if (signal.aborted) return;
            if (!landscape) valleySource?.geometry.dispose();
            disposeDial();
        },
    };
    window.atlosDispose = runtime.dispose;
    return runtime;
});
void window.atlosDial.catch(() => {});
