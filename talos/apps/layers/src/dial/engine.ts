import type { BuiltScene } from './runtimeTypes';
import type { Listen, Pose } from './navigation';
import * as THREE from 'three';
import { RegionMapFXAA } from '../../.dial-runtime/fxaa.js';
import { MapParallax, MapPicking } from '../../.dial-runtime/interact.js';
import { buildScene, loadAssets as loadRuntimeAssets } from '../../.dial-runtime/loader.js';
import { createMaterials } from '../../.dial-runtime/materials.js';
import { bindNavigation } from './navigation.ts';
import styles from '../styles/tokens.module.scss';

// Use the declared loader contract even when generated JS is present locally.
const loadAssets: typeof import('*/.dial-runtime/loader.js').loadAssets = loadRuntimeAssets;

function isMesh(object: THREE.Object3D): object is THREE.Mesh {
    return object instanceof THREE.Mesh;
}

function isTexture(value: unknown): value is THREE.Texture {
    return value instanceof THREE.Texture;
}

function meshMaterials(mesh: THREE.Mesh): THREE.Material[] {
    return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

export function createEngine(canvas: HTMLCanvasElement, assetUrl: (file: string) => string, regionKey: string) {
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    // Three interprets the encoded clear color as sRGB.
    renderer.setClearColor(styles.dialBackground);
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
    const listen: Listen = (target, type, listener, options) =>
        target.addEventListener(type, listener as EventListener, { ...options, signal });
    const normalMatrix = new THREE.Matrix4();
    const cameraRotation = new THREE.Quaternion();
    let ambientTimer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0, lastTime: number | undefined, pixelRatio = 0;
    let built: BuiltScene, parallax: MapParallax, picking: import('*/.dial-runtime/interact.js').MapPicking;
    let limit: ((pose: Pose) => void) | undefined, onFrame: (() => void) | undefined, pendingHover: (() => void) | undefined;
    let shared: ReturnType<typeof createMaterials>['shared'], texturesReady: () => Promise<unknown>;
    let fitViewport: ((aspect: number) => void) | undefined;
    let paused = true, drawPending = false, parallaxLocked = false;

    function scheduleFrame() {
        clearTimeout(ambientTimer);
        ambientTimer = undefined;
        if (!picking || paused || signal.aborted || document.hidden || frame) return;
        lastTime ??= performance.now();
        frame = requestAnimationFrame(renderFrame);
    }

    function requestRender() {
        drawPending = true;
        scheduleFrame();
    }

    function queueHover(callback: () => void) {
        pendingHover = callback;
        scheduleFrame();
    }

    function setParallax(x: number, y: number) {
        if (paused || !parallax) return;
        const changed = reducedMotion.matches ? parallax.setPointer(0, 0) : parallax.setPointer(x, y);
        if (changed) requestRender();
    }

    function lockParallax(locked: boolean) {
        if (parallaxLocked === locked) return;
        parallaxLocked = locked;
        if (!locked) requestRender();
    }

    function cancelFrames() {
        cancelAnimationFrame(frame);
        clearTimeout(ambientTimer);
        frame = 0;
        ambientTimer = undefined;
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

    function setPaused(value: boolean) {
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
    reducedMotion.addEventListener('change', () => { if (reducedMotion.matches) setParallax(0, 0); }, { signal });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) cancelFrames();
        else if (!paused) requestRender();
    }, { signal });

    function updateUniforms(now: number) {
        shared.uTime.value = now / 1000;
        camera.updateWorldMatrix(true, false);
        shared.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        shared.uViewDir.value.set(0, 0, 1).applyQuaternion(camera.getWorldQuaternion(cameraRotation));
    }

    function refreshNormalMats(entries = built.stats.terrainMats) {
        for (const { mesh, mat } of entries) {
            mesh.updateWorldMatrix(true, false);
            normalMatrix.copy(mesh.matrixWorld).invert();
            const normal: THREE.Matrix3 = mat.uniforms.uWorldNormalMat.value as THREE.Matrix3;
            normal.setFromMatrix4(normalMatrix).transpose();
        }
    }

    function renderFrame(now: number) {
        const elapsed = (now - (lastTime ?? now)) / 1000;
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
            type RenderItem = { groupOrder: number; renderOrder: number; z: number; id: number; material: THREE.Material };
            renderer.setTransparentSort((a: RenderItem, b: RenderItem) => a.groupOrder - b.groupOrder ||
                (a.material.userData.itemOrder ?? a.renderOrder) - (b.material.userData.itemOrder ?? b.renderOrder) ||
                b.z - a.z || a.id - b.id);
            const gl = renderer.getContext();
            if (renderer.capabilities.isWebGL2 && 'getInternalformatParameter' in gl &&
                (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) {
                // Keep the tree's HDR color through blending with the buildings and the FXAA pass.
                fxaa.rt.texture.type = THREE.HalfFloatType;
                const colorSamples = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES) as Int32Array | null;
                const depthSamples = new Set(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, gl.SAMPLES) as Int32Array | null);
                let samples = 0;
                for (const count of colorSamples ?? []) {
                    if (count > samples && count <= 4 && depthSamples.has(count)) samples = count;
                }
                fxaa.rt.samples = samples;
            }
        }
        // The pivot carries the camera while the panel stays in world coordinates.
        const pivot = new THREE.Object3D();
        pivot.position.set(center.x, center.y, state.pivotZ);
        scene.add(pivot);
        pivot.add(camera);
        parallax = new MapParallax(pivot);
        built.panel.position.copy(pivot.position);
        scene.add(built.panel);
        const picker = new MapPicking(camera, built.panel, built.hoverTracks);
        picking = Object.assign(picker, { groups: picker.buildGroups() });
        refreshNormalMats();
        resize();
        return { built, parallax, picking, materials: assets.materials, createMaterial: materials.createMaterial, shared };
    })();

    async function warmRender(yieldTask: () => Promise<void>) {
        const compile = (root: THREE.Scene, view: THREE.Camera, target: THREE.WebGLRenderTarget | null) => {
            renderer.setRenderTarget(target);
            try {
                return renderer.compileAsync(root, view);
            } finally {
                renderer.setRenderTarget(null);
            }
        };
        await Promise.all([compile(scene, camera, fxaa.rt), compile(fxaa.scene, fxaa.quadCam, null), texturesReady()]);
        signal.throwIfAborted();
        const textures = new Set<THREE.Texture>();
        scene.traverseVisible((object) => {
            if (!isMesh(object)) return;
            for (const material of meshMaterials(object)) {
                for (const uniform of Object.values<THREE.IUniform<unknown>>(material instanceof THREE.ShaderMaterial ? material.uniforms : {})) {
                    if (isTexture(uniform.value) && uniform.value.image) textures.add(uniform.value);
                }
                if ('map' in material && isTexture(material.map) && material.map.image) textures.add(material.map);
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
        const geometries = new Set<THREE.BufferGeometry>(), materials = new Set<THREE.Material>(), textures = new Set<THREE.Texture>();
        scene.traverse((object) => {
            if (!isMesh(object)) return;
            geometries.add(object.geometry);
            for (const material of meshMaterials(object)) materials.add(material);
        });
        for (const material of materials) {
            for (const uniform of Object.values<THREE.IUniform<unknown>>(material instanceof THREE.ShaderMaterial ? material.uniforms : {})) {
                if (isTexture(uniform.value)) textures.add(uniform.value);
            }
            for (const value of Object.values(material) as unknown[]) if (isTexture(value)) textures.add(value);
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
        bindFrame: (callback: () => void) => { onFrame = callback; },
        bindLimit: (callback: (pose: Pose) => void) => { limit = callback; },
        bindViewportFit: (callback: (aspect: number) => void) => { fitViewport = callback; },
        requestRender, queueHover, refreshNormalMats, setParallax, lockParallax, setPaused, warmRender, dispose,
    };
}
