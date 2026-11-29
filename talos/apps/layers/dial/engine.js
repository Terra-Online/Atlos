import * as THREE from 'three';
import { RegionMapFXAA } from '../.dial-runtime/fxaa.js';
import { MapParallax, MapPicking } from '../.dial-runtime/interact.js';
import { buildScene, loadAssets } from '../.dial-runtime/loader.js';
import { createMaterials } from '../.dial-runtime/materials.js';
import { bindNavigation } from './navigation.js';

export function createEngine(canvas, assetUrl, regionKey) {
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    // Three interprets the encoded clear color as sRGB.
    renderer.setClearColor(0x2c3337);
    const fxaa = new RegionMapFXAA(renderer);
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 30000);
    const center = new THREE.Vector2(140, 303.5);
    const state = {
        size: 750, center: center.clone(), pivotZ: -130, minSize: 200, maxSize: 20000,
        drag: false, rotate: false, orbitPitch: 0, orbitYaw: 0,
    };
    const viewport = { width: 1, height: 1 };
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const listen = (target, type, listener, options) =>
        target.addEventListener(type, listener, { ...options, signal });
    const normalMatrix = new THREE.Matrix4();
    const cameraRotation = new THREE.Quaternion();
    let frame = 0, ambientTimer = 0, lastTime, pixelRatio = 0;
    let built, parallax, picking, limit, onFrame, pendingHover;
    let shared, texturesReady, fitViewport;
    let paused = true, drawPending = false, parallaxLocked = false;

    function scheduleFrame() {
        clearTimeout(ambientTimer);
        ambientTimer = 0;
        if (!picking || paused || signal.aborted || document.hidden || frame) return;
        lastTime ??= performance.now();
        frame = requestAnimationFrame(renderFrame);
    }

    function requestRender() {
        drawPending = true;
        scheduleFrame();
    }

    function queueHover(callback) {
        pendingHover = callback;
        scheduleFrame();
    }

    function setParallax(x, y) {
        if (paused || !parallax) return;
        const changed = reducedMotion.matches ? parallax.setPointer(0, 0) : parallax.setPointer(x, y);
        if (changed) requestRender();
    }

    function lockParallax(locked) {
        if (parallaxLocked === locked) return;
        parallaxLocked = locked;
        if (!locked) requestRender();
    }

    function cancelFrames() {
        cancelAnimationFrame(frame);
        clearTimeout(ambientTimer);
        frame = ambientTimer = 0;
        lastTime = undefined;
    }

    function updateCenter() {
        limit?.(state);
        camera.position.set(state.center.x - center.x, state.center.y - center.y, 10130);
        requestRender();
    }

    function resize() {
        const width = Math.max(1, canvas.clientWidth);
        const height = Math.max(1, canvas.clientHeight);
        const dpr = Math.min(devicePixelRatio, 2);
        viewport.width = width;
        viewport.height = height;
        fitViewport?.(width / height);
        if (dpr !== pixelRatio || renderer.domElement.width !== Math.floor(width * dpr) ||
            renderer.domElement.height !== Math.floor(height * dpr)) {
            // setPixelRatio calls setSize internally, so only update it when it changes.
            if (dpr !== pixelRatio) renderer.setPixelRatio(pixelRatio = dpr);
            renderer.setSize(width, height, false);
            fxaa.setSize(canvas.width, canvas.height);
            shared.uResolution.value.set(canvas.width, canvas.height);
        }
        updateCenter();
        const aspect = width / height;
        camera.top = state.size;
        camera.bottom = -state.size;
        camera.left = -state.size * aspect;
        camera.right = state.size * aspect;
        camera.updateProjectionMatrix();
    }

    const navigation = bindNavigation(canvas, state, {
        listen,
        limit: (pose) => limit?.(pose),
        requestRender,
        neutralizeParallax: () => setParallax(0, 0),
    });

    function setPaused(value) {
        if (paused === value || signal.aborted) return;
        paused = value;
        if (paused) {
            navigation.cancel();
            parallaxLocked = false;
            parallax?.setPointer(0, 0);
            pendingHover = undefined;
            cancelFrames();
        } else resize();
    }

    const observer = new ResizeObserver(() => { if (!paused) resize(); });
    observer.observe(canvas);
    listen(window, 'resize', () => { if (!paused) resize(); });
    listen(reducedMotion, 'change', () => { if (reducedMotion.matches) setParallax(0, 0); });
    listen(document, 'visibilitychange', () => {
        if (document.hidden) cancelFrames();
        else if (!paused) requestRender();
    });

    function updateUniforms(now) {
        shared.uTime.value = now / 1000;
        camera.updateWorldMatrix(true, false);
        shared.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        shared.uViewDir.value.set(0, 0, 1).applyQuaternion(camera.getWorldQuaternion(cameraRotation));
    }

    function refreshNormalMats(entries = built.stats.terrainMats) {
        for (const { mesh, mat } of entries) {
            mesh.updateWorldMatrix(true, false);
            normalMatrix.copy(mesh.matrixWorld).invert();
            mat.uniforms.uWorldNormalMat.value.setFromMatrix4(normalMatrix).transpose();
        }
    }

    function renderFrame(now) {
        const elapsed = (now - lastTime) / 1000;
        const dt = Math.max(0, Math.min(elapsed, .1));
        lastTime = now;
        const wheelZooming = navigation.wheelZooming;
        const size = state.size;
        const navigating = navigation.update(elapsed);
        if (navigating) {
            if (size !== state.size) resize();
            else updateCenter();
            parallax.setManualOrbit(state.orbitPitch, state.orbitYaw);
        }
        const moving = drawPending || navigating || (!parallaxLocked && !parallax.isSettled()) || !picking.isSettled();
        if (moving) {
            // A hovered label keeps the visible passive pose. Manual orbit still applies.
            if (!wheelZooming) parallax.update(reducedMotion.matches ? Infinity : parallaxLocked ? 0 : dt);
            updateUniforms(now);
        }
        // A hover check can share a frame without requiring an otherwise idle scene to draw.
        const hover = pendingHover;
        pendingHover = undefined;
        hover?.();
        if (moving || drawPending) {
            if (!moving) updateUniforms(now);
            picking.update(dt);
            drawPending = false;
            fxaa.render(scene, camera);
            onFrame?.();
        }

        frame = 0;
        if (drawPending || pendingHover || !navigation.isSettled() ||
            (!parallaxLocked && !parallax.isSettled()) || !picking.isSettled())
            scheduleFrame();
        else if (!paused && !signal.aborted && !document.hidden) {
            lastTime = undefined;
            // Native glints animate even when the camera is still.
            ambientTimer = setTimeout(requestRender, 83);
        }
    }

    const ready = (async () => {
        const assets = await loadAssets(assetUrl, signal, regionKey);
        signal.throwIfAborted();
        const materials = createMaterials(assetUrl, assets.textures);
        ({ shared, texturesReady } = materials);
        built = buildScene(assets, scene, materials.createMaterial);
        if (built.vfsWuling) {
            // Unity can sort the material slots of a single transparent mesh into different queues.
            renderer.setTransparentSort((a, b) => a.groupOrder - b.groupOrder ||
                (a.material.userData.itemOrder ?? a.renderOrder) - (b.material.userData.itemOrder ?? b.renderOrder) ||
                b.z - a.z || a.id - b.id);
            const gl = renderer.getContext();
            if (renderer.capabilities.isWebGL2 &&
                (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) {
                // Keep the tree's HDR color through blending with the buildings and the FXAA pass.
                fxaa.rt.texture.type = THREE.HalfFloatType;
                const colorSamples = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES);
                const depthSamples = new Set(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, gl.SAMPLES) ?? []);
                let samples = 0;
                for (const count of colorSamples ?? []) {
                    if (count > samples && count <= 4 && depthSamples.has(count)) samples = count;
                }
                fxaa.rt.samples = samples;
            }        }
        // The pivot carries the camera while the panel stays in world coordinates.
        const pivot = new THREE.Object3D();
        pivot.position.set(center.x, center.y, state.pivotZ);
        scene.add(pivot);
        pivot.add(camera);
        parallax = new MapParallax(pivot);
        built.panel.position.copy(pivot.position);
        scene.add(built.panel);
        picking = new MapPicking(camera, built.panel, built.hoverTracks);
        picking.groups = picking.buildGroups();
        refreshNormalMats();
        resize();
        return { built, parallax, picking, materials: assets.materials, createMaterial: materials.createMaterial, shared };
    })();

    async function warmRender(yieldTask) {
        const compile = (root, view, target) => {
            renderer.setRenderTarget(target);
            try {
                return renderer.compileAsync(root, view);
            } finally {
                renderer.setRenderTarget(null);
            }
        };
        await Promise.all([compile(scene, camera, fxaa.rt), compile(fxaa.scene, fxaa.quadCam, null), texturesReady()]);
        signal.throwIfAborted();
        const textures = new Set();
        scene.traverseVisible((object) => {
            if (!object.isMesh) return;
            for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
                for (const uniform of Object.values(material.uniforms ?? {})) {
                    if (uniform.value?.isTexture && uniform.value.image) textures.add(uniform.value);
                }
                if (material.map?.image) textures.add(material.map);
            }
        });
        let start = performance.now();
        for (const texture of textures) {
            if (performance.now() - start > 6) {
                await yieldTask();
                start = performance.now();
            }
            renderer.initTexture(texture);
        }
        await yieldTask();
        resize();
        updateUniforms(performance.now());
        fxaa.render(scene, camera);
    }

    function dispose() {
        if (signal.aborted) return;
        lifetime.abort();
        observer.disconnect();
        cancelFrames();
        pendingHover = onFrame = undefined;
        const geometries = new Set(), materials = new Set(), textures = new Set();
        scene.traverse((object) => {
            if (!object.isMesh) return;
            geometries.add(object.geometry);
            for (const material of Array.isArray(object.material) ? object.material : [object.material]) materials.add(material);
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

    return {
        ready, signal, camera, state, viewport, navigation, resize,
        bindFrame(callback) { onFrame = callback; },
        bindLimit(callback) { limit = callback; },
        bindViewportFit(callback) { fitViewport = callback; },
        requestRender, queueHover, refreshNormalMats, setParallax, lockParallax, setPaused, warmRender, dispose,
    };
}
