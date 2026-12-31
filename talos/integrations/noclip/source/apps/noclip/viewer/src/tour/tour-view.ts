/**
 * ultra-lightweight pure-DOM mount for pre-baked 360° + 6-DoF depth tour mode. avoids importing React,
 * TypeGPU, or the WebGPU 3D renderer until the visitor clicks to unlock full 3D noclip mode.
 *
 * @module
 */

import type { TourManifest, TourProbe } from '@endfield/noclip-format/tour';
import type { Vec3 } from '@endfield/noclip-format/values';

import { TourRenderer } from './tour-gl.ts';
import {
	type TourCameraPose,
	cameraBasis,
	clampParallaxOffset,
	projectWorldPoint,
} from './tour-math.ts';
import './tour.css';

interface DecodedProbe {
	color: ImageBitmap;
	depth: ImageBitmap | null;
	bytes: number;
}

/** callbacks and options for mounting the lightweight tour view */
export interface MountTourOptions {
	/** root container element (`#root`) */
	root: HTMLElement;
	/** package query parameter (e.g. `map02-map02_lv005`) */
	packageParam: string;
	/** trailing-slash base URL of the package */
	baseUrl: string;
	/** validated tour manifest */
	manifest: TourManifest;
	/** byte size of the already-fetched manifest JSON for the traffic readout */
	manifestBytes: number;
	/** optional initial probe id from `?probe=` */
	initialProbeId: string | null;
	/** invoked when the visitor unlocks full 3D noclip mode or local package loading */
	onUnlock3d: (request: { pose: TourCameraPose; openLocal: boolean }) => void;
}

const formatKb = (bytes: number): string =>
	bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`;

const setProbeParam = (id: string): void => {
	const url = new URL(location.href);
	url.searchParams.set('probe', id);
	history.replaceState(null, '', url);
};

const fetchBitmap = async (url: string, signal: AbortSignal): Promise<{ bitmap: ImageBitmap; bytes: number }> => {
	const res = await fetch(url, { signal });
	if (!res.ok) {
		throw new Error(`HTTP ${res.status} for ${url}`);
	}
	const blob = await res.blob();
	const bitmap = await createImageBitmap(blob);
	return { bitmap, bytes: blob.size };
};

/**
 * mounts the zero-React, zero-WebGPU 360° + 6-DoF tour viewer into `options.root`.
 *
 * @param options mount parameters, manifest, and 3D unlock callback
 * @returns cleanup function that stops animation, listeners, and WebGL2 resources
 */
export const mountTour = (options: MountTourOptions): (() => void) => {
	const { root, packageParam, baseUrl, manifest, onUnlock3d } = options;
	root.innerHTML = '';

	const container = document.createElement('div');
	container.className = 'tour-root';
	const canvas = document.createElement('canvas');
	canvas.className = 'tour-canvas';
	const pinsLayer = document.createElement('div');
	pinsLayer.className = 'tour-pins';

	// top-left: title, traffic readout, probe selector
	const topLeft = document.createElement('div');
	topLeft.className = 'tour-dock top-left';
	const navPanel = document.createElement('div');
	navPanel.className = 'tour-panel';
	const title = document.createElement('h1');
	title.className = 'tour-title';
	title.textContent = packageParam;
	const trafficEl = document.createElement('p');
	trafficEl.className = 'tour-meta';
	const probesList = document.createElement('div');
	probesList.className = 'tour-probes';
	navPanel.append(title, trafficEl, probesList);
	topLeft.append(navPanel);

	// top-right: unlock full 3D & local folder buttons
	const topRight = document.createElement('div');
	topRight.className = 'tour-dock top-right';
	const actionsPanel = document.createElement('div');
	actionsPanel.className = 'tour-panel tour-actions';
	const btn3d = document.createElement('button');
	btn3d.type = 'button';
	btn3d.className = 'tour-btn primary';
	btn3d.textContent = '进入自由 3D 漫游';
	const btnLocal = document.createElement('button');
	btnLocal.type = 'button';
	btnLocal.className = 'tour-btn';
	btnLocal.textContent = '打开本地包（零流量 3D）';
	actionsPanel.append(btn3d, btnLocal);
	topRight.append(actionsPanel);

	// bottom: live camera/parallax readout + controls hint
	const bottom = document.createElement('div');
	bottom.className = 'tour-dock bottom';
	const statusPanel = document.createElement('div');
	statusPanel.className = 'tour-panel tour-status';
	bottom.append(statusPanel);

	container.append(canvas, pinsLayer, topLeft, topRight, bottom);
	root.append(container);

	const renderer = new TourRenderer(canvas);
	const cache = new Map<string, DecodedProbe>();
	const probeButtons = new Map<string, HTMLButtonElement>();
	const pinElements = new Map<string, HTMLButtonElement>();
	const pressed = new Set<string>();

	let downloadedBytes = options.manifestBytes;
	let activeProbe: TourProbe =
		manifest.probes.find((p) => p.id === options.initialProbeId) ??
		manifest.probes.find((p) => p.id === manifest.start) ??
		manifest.probes[0];
	let yaw = activeProbe.yaw;
	let pitch = activeProbe.pitch;
	let fovY = (60 * Math.PI) / 180;
	let offset: Vec3 = [0, 0, 0];
	let opacity = 0;
	let dragging = false;
	let lastX = 0;
	let lastY = 0;
	let disposed = false;
	let loadAbort: AbortController | null = null;
	let loadingLabel = '';

	const currentWorldPos = (): Vec3 => [
		activeProbe.position[0] + offset[0],
		activeProbe.position[1] + offset[1],
		activeProbe.position[2] + offset[2],
	];

	const updateTraffic = (): void => {
		const modeLabel = activeProbe.depth !== null ? '360° + 6-DoF 深度全景' : '360° 全景';
		trafficEl.textContent = `${modeLabel} · 已下载 ${formatKb(downloadedBytes)}`;
	};

	const loadProbe = async (probe: TourProbe): Promise<void> => {
		loadAbort?.abort();
		const abort = new AbortController();
		loadAbort = abort;
		activeProbe = probe;
		yaw = probe.yaw;
		pitch = probe.pitch;
		offset = [0, 0, 0];
		setProbeParam(probe.id);
		for (const [id, btn] of probeButtons) {
			btn.classList.toggle('active', id === probe.id);
		}
		loadingLabel = `加载 ${probe.name}…`;
		updateTraffic();

		const cached = cache.get(probe.id);
		if (cached !== undefined) {
			renderer.setProbe({
				color: cached.color,
				depth: cached.depth,
				faceSize: probe.faceSize,
				depthNear: probe.depthNear,
				depthFar: probe.depthFar,
				parallaxRadius: probe.parallaxRadius,
			});
			opacity = 0.25;
			loadingLabel = '';
			updateTraffic();
			return;
		}
		try {
			const colorPromise = fetchBitmap(`${baseUrl}${probe.color}`, abort.signal);
			const depthPromise =
				probe.depth !== null ? fetchBitmap(`${baseUrl}${probe.depth}`, abort.signal) : Promise.resolve(null);
			const [colorRes, depthRes] = await Promise.all([colorPromise, depthPromise]);
			if (abort.signal.aborted || disposed) {
				colorRes.bitmap.close();
				depthRes?.bitmap.close();
				return;
			}
			const bytes = colorRes.bytes + (depthRes?.bytes ?? 0);
			downloadedBytes += bytes;
			cache.set(probe.id, { color: colorRes.bitmap, depth: depthRes?.bitmap ?? null, bytes });
			renderer.setProbe({
				color: colorRes.bitmap,
				depth: depthRes?.bitmap ?? null,
				faceSize: probe.faceSize,
				depthNear: probe.depthNear,
				depthFar: probe.depthFar,
				parallaxRadius: probe.parallaxRadius,
			});
			opacity = 0.15;
			loadingLabel = '';
			updateTraffic();
		} catch (err: unknown) {
			if (!abort.signal.aborted) {
				loadingLabel = `加载失败: ${err instanceof Error ? err.message : String(err)}`;
			}
		}
	};

	for (const probe of manifest.probes) {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'tour-btn';
		btn.textContent = probe.name;
		btn.addEventListener('click', () => {
			void loadProbe(probe);
		});
		probeButtons.set(probe.id, btn);
		probesList.append(btn);

		const pin = document.createElement('button');
		pin.type = 'button';
		pin.className = 'tour-pin';
		pin.textContent = probe.name;
		pin.style.display = 'none';
		pin.addEventListener('click', () => {
			void loadProbe(probe);
		});
		pinElements.set(probe.id, pin);
		pinsLayer.append(pin);
	}

	const triggerUnlock = (openLocal: boolean): void => {
		onUnlock3d({
			pose: { position: currentWorldPos(), yaw, pitch },
			openLocal,
		});
	};
	btn3d.addEventListener('click', () => triggerUnlock(false));
	btnLocal.addEventListener('click', () => triggerUnlock(true));

	const onPointerDown = (ev: PointerEvent): void => {
		if (ev.button !== 0) {
			return;
		}
		dragging = true;
		lastX = ev.clientX;
		lastY = ev.clientY;
		canvas.classList.add('dragging');
		canvas.setPointerCapture(ev.pointerId);
	};
	const onPointerMove = (ev: PointerEvent): void => {
		if (!dragging) {
			return;
		}
		const dx = ev.clientX - lastX;
		const dy = ev.clientY - lastY;
		lastX = ev.clientX;
		lastY = ev.clientY;
		const sens = (fovY / Math.max(canvas.clientHeight, 1)) * 1.15;
		yaw -= dx * sens;
		pitch = Math.max(-Math.PI * 0.49, Math.min(Math.PI * 0.49, pitch + dy * sens));
	};
	const onPointerUp = (ev: PointerEvent): void => {
		if (!dragging) {
			return;
		}
		dragging = false;
		canvas.classList.remove('dragging');
		if (canvas.hasPointerCapture(ev.pointerId)) {
			canvas.releasePointerCapture(ev.pointerId);
		}
	};
	const onWheel = (ev: WheelEvent): void => {
		ev.preventDefault();
		fovY = Math.max((28 * Math.PI) / 180, Math.min((95 * Math.PI) / 180, fovY * Math.exp(ev.deltaY * 0.001)));
	};
	const onKeyDown = (ev: KeyboardEvent): void => {
		const key = ev.code;
		if (key === 'KeyR') {
			offset = [0, 0, 0];
			yaw = activeProbe.yaw;
			pitch = activeProbe.pitch;
			return;
		}
		pressed.add(key);
	};
	const onKeyUp = (ev: KeyboardEvent): void => {
		pressed.delete(ev.code);
	};

	canvas.addEventListener('pointerdown', onPointerDown);
	canvas.addEventListener('pointermove', onPointerMove);
	canvas.addEventListener('pointerup', onPointerUp);
	canvas.addEventListener('pointercancel', onPointerUp);
	canvas.addEventListener('wheel', onWheel, { passive: false });
	window.addEventListener('keydown', onKeyDown);
	window.addEventListener('keyup', onKeyUp);

	let rafId = 0;
	let lastTime = performance.now();
	const frame = (now: number): void => {
		if (disposed) {
			return;
		}
		const dt = Math.min(0.05, (now - lastTime) / 1000);
		lastTime = now;

		// local 6-DoF WASD + Q/E parallax movement clamped to probe.parallaxRadius
		if (activeProbe.parallaxRadius > 0 && pressed.size > 0) {
			const { forward, right } = cameraBasis(yaw, pitch);
			const speed = Math.max(1.5, activeProbe.parallaxRadius * 0.65) * dt;
			let dx = 0;
			let dy = 0;
			let dz = 0;
			if (pressed.has('KeyW') || pressed.has('ArrowUp')) {
				dx += forward[0];
				dy += forward[1];
				dz += forward[2];
			}
			if (pressed.has('KeyS') || pressed.has('ArrowDown')) {
				dx -= forward[0];
				dy -= forward[1];
				dz -= forward[2];
			}
			if (pressed.has('KeyD') || pressed.has('ArrowRight')) {
				dx += right[0];
				dz += right[2];
			}
			if (pressed.has('KeyA') || pressed.has('ArrowLeft')) {
				dx -= right[0];
				dz -= right[2];
			}
			if (pressed.has('KeyE') || pressed.has('Space')) {
				dy += 1;
			}
			if (pressed.has('KeyQ') || pressed.has('ShiftLeft')) {
				dy -= 1;
			}
			const len = Math.hypot(dx, dy, dz);
			if (len > 0) {
				offset = clampParallaxOffset(
					[offset[0] + (dx / len) * speed, offset[1] + (dy / len) * speed, offset[2] + (dz / len) * speed],
					activeProbe.parallaxRadius,
				);
			}
		}

		opacity = Math.min(1, opacity + dt * 4.5);

		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
		const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
		if (canvas.width !== width || canvas.height !== height) {
			canvas.width = width;
			canvas.height = height;
		}
		renderer.render({ width, height, offset, yaw, pitch, fovY, opacity });

		// project nearby probes as clickable 3D pins
		const worldPos = currentWorldPos();
		const aspect = Math.max(canvas.clientWidth, 1) / Math.max(canvas.clientHeight, 1);
		for (const probe of manifest.probes) {
			const pin = pinElements.get(probe.id);
			if (pin === undefined) {
				continue;
			}
			if (probe.id === activeProbe.id) {
				pin.style.display = 'none';
				continue;
			}
			const projected = projectWorldPoint(probe.position, {
				position: worldPos,
				yaw,
				pitch,
				fovY,
				aspect,
			});
			if (
				projected === null ||
				projected[0] < 0.04 ||
				projected[0] > 0.96 ||
				projected[1] < 0.06 ||
				projected[1] > 0.94
			) {
				pin.style.display = 'none';
			} else {
				pin.style.display = 'block';
				pin.style.left = `${(projected[0] * 100).toFixed(2)}%`;
				pin.style.top = `${(projected[1] * 100).toFixed(2)}%`;
				pin.textContent = `${probe.name} · ${Math.round(projected[2])} m`;
			}
		}

		const offDist = Math.hypot(offset[0], offset[1], offset[2]);
		statusPanel.textContent =
			loadingLabel !== ''
				? loadingLabel
				: `${activeProbe.name} · 局部视差 ${offDist.toFixed(1)} / ${activeProbe.parallaxRadius} m · 拖拽 360° 环顾 · WASD/QE 视差平移 · 滚轮缩放 · R 复位`;

		rafId = requestAnimationFrame(frame);
	};

	if (import.meta.env.DEV) {
		Object.assign(window, {
			tour: {
				get probe() {
					return activeProbe;
				},
				get downloadedBytes() {
					return downloadedBytes;
				},
				get offset() {
					return offset;
				},
				setPose(next: { offset?: Vec3; yaw?: number; pitch?: number; fovY?: number }) {
					if (next.offset !== undefined) {
						offset = clampParallaxOffset(next.offset, activeProbe.parallaxRadius);
					}
					if (next.yaw !== undefined) {
						yaw = next.yaw;
					}
					if (next.pitch !== undefined) {
						pitch = next.pitch;
					}
					if (next.fovY !== undefined) {
						fovY = next.fovY;
					}
				},
				selectProbe: (id: string) => {
					const found = manifest.probes.find((p) => p.id === id);
					if (found !== undefined) {
						return loadProbe(found);
					}
					return Promise.resolve();
				},
				unlock3d: () => triggerUnlock(false),
			},
		});
	}

	void loadProbe(activeProbe);
	rafId = requestAnimationFrame(frame);

	return () => {
		disposed = true;
		loadAbort?.abort();
		cancelAnimationFrame(rafId);
		canvas.removeEventListener('pointerdown', onPointerDown);
		canvas.removeEventListener('pointermove', onPointerMove);
		canvas.removeEventListener('pointerup', onPointerUp);
		canvas.removeEventListener('pointercancel', onPointerUp);
		canvas.removeEventListener('wheel', onWheel);
		window.removeEventListener('keydown', onKeyDown);
		window.removeEventListener('keyup', onKeyUp);
		for (const item of cache.values()) {
			item.color.close();
			item.depth?.close();
		}
		cache.clear();
		renderer.dispose();
		container.remove();
	};
};
