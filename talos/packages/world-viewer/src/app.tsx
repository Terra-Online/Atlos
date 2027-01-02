import { useEffect, useCallback, type ReactNode, useRef, useState } from 'react';

import { nextPreference } from './gfx/preferred-adapter.ts';
import {
	type GraphicsAttempt, type GraphicsInfo, type OpenFallback, type ReportGraphics, type WebGLRetry,
	GfxUnsupportedError, NoAdapterError, graphicsFailure, isDeviceRemoval, recoveryBlocked, startupInterrupted,
} from './gfx/device.ts';
import { sourceFromParam } from './package/dev-packages.ts';
import type { PackageSource } from './package/package-source.ts';
import type { TourCameraPose } from './tour/tour-math.ts';
import { CameraReadout } from './ui/camera-readout.tsx';
import { describeError } from './ui/format.ts';
import { LevelsPanel } from './ui/levels-panel.tsx';
import { type OpenPackage, PackagePanel } from './ui/package-panel.tsx';
import { PhotoFiltersPanel } from './ui/photo-filters.tsx';
import { SceneControls } from './ui/scene-controls/scene-controls.tsx';
import { PhotographyPanel, SettingsPanel } from './ui/settings-panel.tsx';
import { StatsPanel } from './ui/stats-panel.tsx';
import { Viewer } from './viewer/viewer.ts';

const PACKAGE_PARAM = 'package';
const LEVEL_PARAM = 'level';

/** sets or clears a search parameter of the page URL without a navigation */
const setParam = (name: string, value: string | null): void => {
	const url = new URL(location.href);
	if (value === null) {
		url.searchParams.delete(name);
	} else {
		url.searchParams.set(name, value);
	}
	history.replaceState(null, '', url);
};

export interface RetryAction {
	mode: 'normal' | 'reduced' | 'webgl2';
	run: () => void;
}

/** Each step either reduces the load or moves to the last available backend. */
function automaticRetry(info: GraphicsInfo, reason: string, fallback?: OpenFallback): 'reduced' | WebGLRetry | undefined {
	const { backend, failure, reduced } = info;
	if (backend === 'webgl2') {
		if (fallback && !reduced && (failure === 'context-lost' || failure === 'no-context' || failure === 'out-of-memory')) {
			return { reason, from: info.fallbackFrom, reduced: true };
		}
		return;
	}
	if (failure === 'out-of-memory' && !reduced) return 'reduced';
	if (fallback && (failure === 'device-removed' || failure === 'device-lost' || failure === 'no-context' ||
		failure === 'pipeline-layout' || failure === 'pipeline-error' || failure === 'out-of-memory')) {
		return { reason, from: failure, reduced: true };
	}
}

/** optional handoff state when entering 3D mode from the lightweight panoramic tour */
export interface AppProps {
	fallback?: OpenFallback;
	autoRecover?: boolean;
	graphics?: ReportGraphics;
	failureView?: (reason: string, retry: RetryAction | undefined, attempts: readonly GraphicsAttempt[]) => ReactNode;
	/** The host can pause before any device allocation on guarded adapters. */
	guardPrompt?: (start: () => void) => ReactNode;
	/** Pause before even probing an adapter on affected browsers. */
	guardOnOpen?: boolean;
	overlay?: (viewer: Viewer, panel: HTMLElement | null, attempts: readonly GraphicsAttempt[]) => ReactNode;
	filtersUrl?: string;
	/** mounts the right dock and bottom camera readout, including their subscriptions and host portal; on by default */
	showSidePanels?: boolean;
	/** initial camera pose to snap to after opening the package */
	initialCamera?: TourCameraPose;
	/** when true, skips opening the remote `?package=` so the user can open a local package folder */
	skipInitialRemote?: boolean;
	/** callback to return to lightweight panoramic tour mode when available */
	onBackToTour?: () => void;
}

export const App = ({ graphics, fallback, autoRecover = false, failureView, guardPrompt, guardOnOpen, overlay, filtersUrl, initialCamera, skipInitialRemote = false, onBackToTour, showSidePanels = true }: AppProps = {}) => {
	const hosted = overlay !== undefined;
	const hostedRecovery = hosted && failureView !== undefined;
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const appliedInitialCamera = useRef(false);
	const [viewer, setViewer] = useState<Viewer | null>(null);
	const [error, setError] = useState<{ reason: string; retry?: RetryAction } | null>(null);
	const [attempt, setAttempt] = useState(0);
	const recovery = useRef<boolean | GPUPowerPreference>(false);
	const webglRetry = useRef<WebGLRetry | undefined>(undefined);
	const attempts = useRef<readonly GraphicsAttempt[]>([]);
	const approved = useRef(false);
	const [paused, setPaused] = useState(false);
	const [current, setCurrent] = useState<OpenPackage | null>(null);
	const [status, setStatus] = useState('');
	const [pointPanelRoot, setPointPanelRoot] = useState<HTMLDivElement | null>(null);

	const open = useCallback((target: Viewer, source: PackageSource, param: string | null): void => {
		setParam(PACKAGE_PARAM, param);
		setStatus('opening…');
		setCurrent({ label: source.label, param });
		target
			.load(source, new URL(location.href).searchParams.get(LEVEL_PARAM), setStatus)
			.then(() => {
				if (initialCamera !== undefined && !appliedInitialCamera.current) {
					appliedInitialCamera.current = true;
					target.camera.position = [
						initialCamera.position[0],
						initialCamera.position[1],
						initialCamera.position[2],
					];
					target.camera.yaw = initialCamera.yaw;
					target.camera.pitch = initialCamera.pitch;
					target.setOptions({});
				}
				setStatus('');
			})
			.catch((err: unknown) => {
				setCurrent(null);
				setStatus(`couldn't open ${source.label}: ${describeError(err)}`);
			});
	}, [initialCamera]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (canvas === null) {
			return;
		}
		// StrictMode mounts this effect twice in development, so the first creation is aborted mid-flight
		if (guardOnOpen && guardPrompt && !approved.current) {
			setPaused(true);
			setError(null);
			return;
		}
		const abort = new AbortController();
		const forcedWebGL = webglRetry.current;
		let created: Viewer | null = null;
		let info: GraphicsInfo | undefined;
		let deadline: number | undefined;
		let allocating = false;
		const stopDeadline = (): void => {
			window.clearTimeout(deadline);
			document.removeEventListener('visibilitychange', armDeadline);
		};
		const fail = (cause: unknown, retry = true, noAdapter = false): void => {
			if (abort.signal.aborted) return;
			const reason = describeError(cause);
			const blocked = recoveryBlocked(cause);
			abort.abort();
			stopDeadline();
			setViewer(null);
			created?.destroy();
			created = null;
			// Repeating adapter discovery before allocation is independent of recovery.
			const removed = isDeviceRemoval(reason);
			if (hosted && retry && !blocked && !allocating && !removed && !recovery.current && !forcedWebGL) {
				recovery.current = true;
				setAttempt(value => value + 1);
			} else {
				// Avoid sticking to the same preference after repeated failures.
				recovery.current = hosted && (removed || noAdapter || (allocating && recovery.current))
					? nextPreference(recovery.current) : hosted && allocating;
				const failure = info?.failure ??
					(info?.stage === 'device' || info?.stage === 'renderer' ? graphicsFailure(reason) : undefined);
				if (info && failure && !info.failure) {
					info = { ...info, failure };
					graphics?.(info);
				}
				const memory = failure === 'out-of-memory';
				const webgl = info?.backend === 'webgl2';
				const reopen = webgl && (memory || failure === 'context-lost' || failure === 'no-context');
				const next = info && hostedRecovery && autoRecover && !blocked && !forcedWebGL && attempts.current.length < 2
					? automaticRetry(info, reason, fallback) : undefined;
				if (next) {
					attempts.current = [...attempts.current, { reason, graphics: info }];
					if (next === 'reduced') recovery.current = nextPreference(recovery.current);
					else webglRetry.current = next;
					approved.current = true;
					setAttempt(value => value + 1);
					return;
				}
				const switchBackend = !webgl && (failure === 'pipeline-layout' ||
					(failure === 'device-removed' && info?.stage === 'device' && info.reduced));
				const useWebGL = hostedRecovery && !!fallback && (reopen || switchBackend);
				const reduced = hostedRecovery && (approved.current || removed || memory || reopen);
				const mode = useWebGL && switchBackend ? 'webgl2' : reduced ? 'reduced' : 'normal';
				// A failed module download has not opened a context. A user can
				// retry the same WebGL2 entry without returning to WebGPU.
				const loadingWebGL = webgl && info?.stage === 'adapter' && !failure && !blocked;
				const exhausted = !loadingWebGL && (!!forcedWebGL || (attempts.current.length > 0 && blocked) ||
					(hostedRecovery && !useWebGL && approved.current && (removed || memory || reopen)));
				let used = false;
				const run = () => {
					if (used) return;
					used = true;
					if (useWebGL) {
						webglRetry.current = {
							reason, reduced,
							from: webgl ? info?.fallbackFrom :
								failure === 'pipeline-layout' ? failure : 'device-removed',
						};
					}
					approved.current = reduced;
					// Remove the old report and its canvas before loading another device.
					setError(null);
					setAttempt(value => value + 1);
				};
				setError({ reason, retry: exhausted ? undefined : { mode, run } });
			}
		};
		setError(null);
		function armDeadline(): void {
			window.clearTimeout(deadline);
			if (!document.hidden) deadline = window.setTimeout(() => fail('WebGPU initialization timed out'), 8000);
		}
		if (hosted && guardPrompt) {
			document.addEventListener('visibilitychange', armDeadline);
			armDeadline();
		}
		Viewer.create(canvas, (reason) => fail(reason, false), abort.signal, showSidePanels, recovery.current || approved.current, (guarded) => {
			allocating = true;
			if (guarded && guardPrompt && !approved.current) {
				stopDeadline();
				setPaused(true);
				abort.abort();
			}
			return approved.current;
		}, (status, recovered) => {
			if (abort.signal.aborted) return;
			if (recovered && attempts.current.length < 2) attempts.current = [...attempts.current, recovered];
			info = status;
			if (status.backend === 'webgl2') allocating = true;
			graphics?.(status);
		}, fallback, approved.current || forcedWebGL ? { webgl: forcedWebGL, reduced: approved.current } : undefined)
			.then((instance) => {
				// built before the abort, so before any replacement touched the canvas: safe to destroy
				stopDeadline();
				if (abort.signal.aborted) {
					instance.destroy();
					return;
				}
				created = instance;
				if (import.meta.env.DEV) {
					// exposed for debugging and automated measurements
					Object.assign(window, { viewer: instance });
				}
				setViewer(instance);
				const param = new URL(location.href).searchParams.get(PACKAGE_PARAM);
				if (param !== null && !hosted && !skipInitialRemote) {
					open(instance, sourceFromParam(param), param);
				}
			})
			.catch((err: unknown) => {
				fail(err, !(err instanceof GfxUnsupportedError) && !startupInterrupted(err), err instanceof NoAdapterError);
			});
		return () => {
			stopDeadline();
			abort.abort();
			created?.destroy();
		};
	}, [hosted, hostedRecovery, autoRecover, open, attempt, skipInitialRemote, showSidePanels, guardPrompt, guardOnOpen, graphics, fallback]);

	// the current level lives in the URL, so a reload or a shared link opens over the same level
	useEffect(() => {
		if (viewer === null || hosted) {
			return;
		}
		return viewer.subscribe('state', () => {
			// nothing to record while no package is loaded (including mid-load)
			if (viewer.manifest !== null && new URL(location.href).searchParams.get(LEVEL_PARAM) !== viewer.level) {
				setParam(LEVEL_PARAM, viewer.level);
			}
		});
	}, [viewer, hosted]);

	return (
		<main className={`viewer-app${hosted ? ' hosted-viewer' : ''}`}>
			<canvas key={attempt} ref={canvasRef} className="viewport" tabIndex={-1} />
			{paused && guardPrompt?.(() => {
				approved.current = true;
				setPaused(false);
				setAttempt(value => value + 1);
			})}
			{error !== null && (failureView?.(error.reason, error.retry, attempts.current) ?? (
				<div className="panel error" role="alert">
					<h2>can't start the viewer</h2>
					<p>{error.reason}</p>
					{error.retry && <button type="button" onClick={error.retry.run}>Retry viewer</button>}
				</div>
			))}
			{viewer !== null && (
				<>
					{overlay?.(viewer, pointPanelRoot, attempts.current)}
					<div className="dock left">
						{!hosted && (
							<PackagePanel
								current={current}
								status={status}
								onOpen={(source, param) => open(viewer, source, param)}
							/>
						)}
						{!hosted && <StatsPanel viewer={viewer} />}
					</div>
					{showSidePanels && (
						<>
							<div className="dock right">
								{onBackToTour !== undefined && (
									<section className="panel" aria-label="tour mode">
										<button type="button" onClick={onBackToTour}>
											返回轻量全景模式
										</button>
									</section>
								)}
								{hosted && <div ref={setPointPanelRoot} className="host-panel" />}
								{!hosted && <LevelsPanel viewer={viewer} />}
								<SceneControls viewer={viewer} />
								<PhotographyPanel viewer={viewer} />
								<PhotoFiltersPanel viewer={viewer} source={filtersUrl} />
								<SettingsPanel viewer={viewer} />
								{hosted && <StatsPanel viewer={viewer} />}
							</div>
							<div className="dock bottom">
								<CameraReadout viewer={viewer} />
							</div>
						</>
					)}
				</>
			)}
		</main>
	);
};
