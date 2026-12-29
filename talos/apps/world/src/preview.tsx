import { sceneReference, type SceneRequest, type Scenes } from './services/scene';
import type { RouteRequest } from './services/routing';
import { useLayerStore } from '@/store/layer';
import { useUIVisibility } from '@/component/shared/siteShell/useUIVisibility';
import { getCurrentLocale } from '@/locale';
import { setWorldLocale } from './locale';
import type { Navigation } from '@endfield/noclip-format/navigation';
import {
    Crossing,
    destinationAt,
    destinationKey,
    rebasePosition,
} from './navigation';
import { pointPath, worldRoot } from '@/services/noclip/route';
import { areaPath, savedPath } from './route';
import {
    type Catalog,
    type Companion,
    type Point,
    type PointView,
} from '@endfield/noclip-format/oem';
import { openTraversalPicks } from '@endfield/noclip-format/story';

import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useRef,
    useState,
} from 'react';
import { createPortal } from 'react-dom';

import { type GraphicsInfo, type Viewer } from '@endfield/noclip-viewer/host';
import { Failure } from './failure';

import type { Sample } from './minimap';
import { useMinimap } from './use-minimap';
import { Regions } from './regions';
import { REGION_DICT } from '@/data/map';
import { connectWorld } from './bridge';
import { PointConditions } from './point-conditions.tsx';
import { TargetMarker } from './target-marker.tsx';
import { readView, writeView, displayOptions } from './view-storage';
import { CameraBar } from './camera-bar';
import { WorldHeadBar } from './headbar';
import type { StudioHandle } from './trajectory/studio';
import guideIds from './guides/data/points.json';
import { createBetaWatermark } from './beta-watermark';

const guided = new Set(guideIds);
const PointGuide = lazy(() =>
    import('./guides/point-guide').catch((error) => {
        // A missing optional overlay chunk must not take down the viewer.
        console.warn('Could not load point guide renderer', error);
        return { default: () => null };
    }),
);

const Studio = lazy(() => import('./trajectory/studio'));
const NearestRoute = import.meta.env.DEV
    ? lazy(() => import('./nearest-route'))
    : null;
const planRoute =
    import.meta.env.DEV &&
    new URL(location.href).searchParams.get('planRoute') === 'nearest';

const SHIP_SPEED = 10;

/** existing viewer with an OEM launch bridge and a passive, OEM-owned minimap */
export const Preview = ({
    viewer,
    graphics,
    scenes,
    panelRoot,
    showCamera,
}: {
    viewer: Viewer;
    graphics?: GraphicsInfo;
    scenes: Scenes;
    panelRoot: HTMLElement | null;
    showCamera: boolean;
}) => {
    const [bar, setBar] = useState<HTMLElement | null>(null);
    const [studioOpen, setStudioOpen] = useState(false);
    const studio = useRef<StudioHandle>(null);
    const { uiVisible, toggleUI, showUI } = useUIVisibility();
    const visible = !showCamera || uiVisible;
    const { element: mapRoot, present, phase, enabled, change, setReveal, setRoute, update } =
        useMinimap('point' in scenes.initial, visible);
    const navigate = useRef<(request: SceneRequest) => void>(() => {});
    const [area, setArea] = useState<{
        region: string;
        subregion: string;
    } | null>(null);
    const channel = useRef<ReturnType<typeof connectWorld> | null>(null);
    const [view, setView] = useState<PointView | null>(null);
    const [point, setPoint] = useState<Point | null>(null);
    const [routeRequest, setRouteRequest] = useState<RouteRequest | null>(null);
    const [metadata, setMetadata] = useState<Companion | null>(null);
    const [preset, setPreset] = useState('');
    const [loading, setLoading] = useState(true);
    const [status, setStatus] = useState('Opening OEM preview…');
    const [failure, setFailure] = useState<{ reason: string; request: SceneRequest } | null>(null);

    useEffect(() => {
        const watermark = createBetaWatermark(bar);
        const remove = viewer.setDisplayOverlay(watermark.encode);
        return () => {
            remove();
            watermark.destroy();
        };
    }, [viewer, bar]);
    const applyRoute = useCallback(
        (points: [number, number, number][] | null) => {
            setRoute(points && point ? { point, points } : null);
        },
        [point, setRoute],
    );
    const reply = useCallback((type: string, payload: object = {}) => {
        channel.current?.send(type, payload);
    }, []);
    const apply = useCallback(
        (target: Point, presetId?: string) => {
            let id: string, picks: Record<string, number>;
            if (presetId === undefined || presetId === 'completed') {
                id = 'completed';
                picks = openTraversalPicks(
                    viewer.scene?.pkg.manifest.states.controls ?? [],
                );
            } else {
                const chosen = target.presets.find((p) => p.id === presetId);
                if (!chosen) {
                    throw new Error('point has no preview preset');
                }
                id = chosen.id;
                picks = chosen.picks;
            }
            viewer.resetSceneValues();
            viewer.setSceneValues(picks);
            setPreset(id);
            reply('state', {
                point: target.id,
                preset: id,
                unknown: target.unknown,
            });
        },
        [viewer, reply],
    );

    useEffect(() => {
        const abort = new AbortController();
        let framing: AbortController | null = null;
        const saved = readView(viewer.options);
        // Keep the ship's indoor speed independent of the outdoor speed trim.
        const speeds = {
            speed: saved?.speed ?? viewer.controls.speed,
            shipSpeed: saved?.shipSpeed ?? SHIP_SPEED,
        };
        let speedKey: keyof typeof speeds = 'speed';
        let resume =
            saved && savedPath(saved.route) === savedPath(location.pathname + location.search)
                ? saved
                : null;
        if (saved) {
            // Only records written with the graphics picker can opt into lower resolution.
            viewer.setOptions({
                ...saved.options,
                renderScale: saved.graphics ? saved.options.renderScale ?? 1 : 1,
                textureBias: 0,
                maxTexels: saved.graphics ? saved.options.maxTexels ?? 0 : 0,
            });
            viewer.camera.fovY = saved.fovY;
            viewer.controls.speed = saved.speed;
        }
        let loadError:string|null=null;
        let catalog: Catalog | null = null,
            selected: Point | null = null,
            preparing: Point | null = null;
        let desired: ReturnType<Scenes['start']> | null = scenes.start(scenes.initial),
            busy = false,
            loaded = '';
        let pointTarget = true;
        let goal: Point | null = null;
        let navigation: Navigation | null = null;
        let anchor: number[] | null = null;
        let armed = false;
        let failedCrossing = '';
        const crossing = new Crossing();
        let groundSample: {
            context: string;
            at: number;
            height: number | null;
        } | null = null;
        const readMinimap = (): Sample | null => {
            const target = selected ?? preparing;
            if (!target) return null;
            const camera = viewer.camera;
            const context = `${target.scene}/${target.level}/${target.tier}`;
            const now = performance.now();
            // Position/bearing follow every display frame; terrain queries only
            // influence zoom and need not compete with the renderer at that rate.
            if (
                !groundSample ||
                groundSample.context !== context ||
                now - groundSample.at >= 100
            ) {
                groundSample = {
                    context,
                    at: now,
                    height: viewer.groundHeight,
                };
            }
            const ground = groundSample.height;
            // Share the cached terrain query with adaptive movement. Below-ground
            // cameras stay slow; scenes without terrain use the selected floor.
            viewer.controls.groundHeight = ground ?? target.position[1];
            const sample: Sample = {
                point: target,
                tracking: selected !== null,
                target: goal,
                position: selected ? [...camera.position] : target.position,
                forward: selected ? [...camera.forward()] : [0, 0, 1],
                ...(selected
                    ? {
                          view: {
                              groundY:
                                  ground !== null && ground < camera.position[1]
                                      ? ground
                                      : target.position[1],
                              fovY: camera.fovY,
                              aspect: innerWidth / Math.max(1, innerHeight),
                          },
                      }
                    : {}),
            };
            return sample;
        };
        const minimap = () => update(readMinimap);
        const drain = async () => {
            if (busy) {
                return;
            }
            busy = true;
            setLoading(true);
            setFailure(null);
            loadError=null;
            try {
                while (desired && !abort.signal.aborted) {
                    const { request, ready } = desired;
                    desired = null;
                    const before = selected;
                    try {
                        const selection = await ready;
                        if (!selection || desired || abort.signal.aborted) {
                            continue;
                        }
                        const { target, pack, companion, source } = selection;
                        catalog = selection.catalog;
                        navigation = selection.navigation;
                        const animate =
                            selected !== null &&
                            viewer.scene?.pkg.manifest.scene.id ===
                                target.scene &&
                            viewer.scene.pkg.manifest.generation ===
                                pack.generation;
                        const previous = selected;
                        const streaming = 'stream' in request;
                        if (!streaming) {
                            // Wait for the accepted destination so a cancelled jump
                            // cannot reveal or fetch tiles for the previous point.
                            if (request !== scenes.initial) {
                                setReveal('point' in request);
                                if ('point' in request) showUI();
                            }
                            setRouteRequest(null);
                            selected = null;
                            goal = 'point' in request ? target : null;
                            pointTarget = 'point' in request;
                            anchor = null;
                            armed = false;
                            failedCrossing = '';
                            crossing.reset();
                        }
                        preparing = target;
                        viewer.controls.groundHeight = target.position[1];
                        minimap();
                        setView(null);
                        setStatus('Opening scene…');
                        const key = `${target.scene}/${pack.generation}`;
                        if (
                            loaded !== key ||
                            viewer.scene?.pkg.manifest.generation !==
                                pack.generation
                        ) {
                            await viewer.load(
                                source,
                                target.level,
                                setStatus,
                                { preserveCamera: streaming },
                            );
                            loaded = key;
                        }
                        if (desired || abort.signal.aborted) {
                            continue;
                        }
                        const manifest = viewer.scene?.pkg.manifest;
                        if (
                            !manifest ||
                            manifest.generation !== pack.generation ||
                            manifest.version !== pack.version ||
                            manifest.source.buildGuid !==
                                catalog.source.buildGuid ||
                            manifest.source.contentHash !==
                                catalog.source.contentHash ||
                            !manifest.levels.some(
                                (l) => l.id === target.level && l.instances > 0,
                            )
                        ) {
                            loaded = '';
                            throw new Error(
                                'scene package does not match OEM release',
                            );
                        }
                        if (viewer.level !== target.level) {
                            viewer.showLevel(target.level, { fly: !streaming });
                        }
                        viewer.setCompanion(
                            companion.controls,
                            companion.missions,
                        );
                        if (streaming) {
                            if (previous && previous.scene !== target.scene) {
                                // Both position and heading pass through the shared map frame; height stays source-authored.
                                const camera = viewer.camera;
                                const eye = rebasePosition(
                                    previous,
                                    target,
                                    camera.position,
                                );
                                const forward = camera.forward();
                                const ahead = rebasePosition(
                                    previous,
                                    target,
                                    camera.position.map(
                                        (v, i) => v + forward[i],
                                    ),
                                );
                                camera.position = eye;
                                camera.yaw = Math.atan2(
                                    ahead[0] - eye[0],
                                    ahead[2] - eye[2],
                                );
                                camera.pitch = Math.atan2(
                                    ahead[1] - eye[1],
                                    Math.hypot(
                                        ahead[0] - eye[0],
                                        ahead[2] - eye[2],
                                    ),
                                );
                            }
                            setPreset('completed');
                            viewer.resetSceneValues();
                            viewer.setSceneValues(
                                openTraversalPicks(
                                    viewer.scene?.pkg.manifest.states
                                        .controls ?? [],
                                ),
                            );
                        } else {
                            apply(target);
                        }
                        if (resume && resume.release !== catalog.release)
                            resume = null;
                        const restoring =
                            resume &&
                            resume.scene === target.scene &&
                            resume.level === target.level;
                        if (restoring && resume) {
                            viewer.controls.cancelFlight();
                            viewer.camera.position = [...resume.position];
                            viewer.camera.yaw = resume.yaw;
                            viewer.camera.pitch = resume.pitch;
                            viewer.camera.fovY = resume.fovY;
                            viewer.setOptions({});
                        } else if (
                            !streaming &&
                            (pointTarget || selection.entrance)
                        ) {
                            setStatus('Finding a clear view…');
                            framing = new AbortController();
                            const framed = await viewer.framePoint(
                                target.position,
                                framing.signal,
                                { baked: target.view, animate },
                            );
                            if (!desired && !abort.signal.aborted)
                                setView(framed);
                        } else if (!streaming) {
                            // Re-entering another area can reuse the live package, skipping core loading.
                            if (selection.focus && viewer.scene)
                                viewer.scene.stream.startView(selection.focus, viewer.scene.textures, true);
                            viewer.flyToLevel(target.level);
                        }
                        if (desired || abort.signal.aborted) {
                            continue;
                        }
                        selected = streaming
                            ? { ...target, tier: request.stream.tier }
                            : target;
                        speeds[speedKey] = viewer.controls.speed;
                        speedKey =
                            target.region === 'Dijiang' ? 'shipSpeed' : 'speed';
                        viewer.controls.speed = speeds[speedKey];
                        preparing = null;
                        if (restoring && resume) {
                            selected = {
                                ...selected,
                                tier: resume.tier,
                                subregion: resume.subregion,
                            };
                            resume = null;
                        } else if (resume) {
                            // Load the public destination first to retain its target/panel,
                            // then resume the scene reached by automatic roaming.
                            const route = navigation?.routes.find(
                                (r) =>
                                    r.scene === resume?.scene &&
                                    r.level === resume.level &&
                                    r.subregion === resume.subregion,
                            );
                            if (route)
                                desired = scenes.start({
                                    stream: { route, tier: resume.tier },
                                });
                            else resume = null;
                        }
                        if (!streaming) {
                            setPoint(goal);
                            setMetadata(companion);
                            // A roaming camera must not rebind the destination's query.
                            if (planRoute && goal) {
                                setRouteRequest({
                                    ...sceneReference(viewer),
                                    scene: goal.scene,
                                    level: goal.level,
                                    point: goal.id,
                                    x: String(goal.position[0]),
                                    y: String(goal.position[1]),
                                    z: String(goal.position[2]),
                                    ...manifest.source,
                                });
                            }
                        }
                        const url = new URL(location.href);
                        const singleArea =
                            (scenes.subregions?.length ?? Object.keys(catalog.files).length) === 1;
                        url.pathname = goal
                            ? pointPath(goal.id, url.pathname)
                            : singleArea
                              ? worldRoot(url.pathname)
                              : areaPath(target.subregion, url.pathname);
                        url.search = '';
                        if (
                            import.meta.env.DEV &&
                            new URL(location.href).searchParams.has('benchmark')
                        )
                            url.searchParams.set('benchmark', '1');
                        if (planRoute)
                            url.searchParams.set('planRoute', 'nearest');
                        url.hash = '';
                        history.replaceState(null, '', url);
                        setStatus('');
                        setArea(
                            singleArea
                                ? null
                                : {
                                      region: selected.region,
                                      subregion: selected.subregion,
                                  },
                        );
                        minimap();
                    } catch (error) {
                        if (!abort.signal.aborted && !desired) {
                            const message =
                                error instanceof Error
                                    ? error.message
                                    : String(error);
                            loadError=message;
                            if (!viewer.scene && !('stream' in request)) {
                                setFailure({ reason: message, request });
                                setStatus('');
                            } else {
                                setStatus(message);
                            }
                            if ('stream' in request) {
                                failedCrossing = destinationKey(request.stream);
                                selected =
                                    before &&
                                    viewer.scene?.pkg.manifest.scene.id ===
                                        before.scene &&
                                    viewer.level === before.level
                                        ? before
                                        : null;
                            } else {
                                selected = null;
                                setPoint(null);
                                setRouteRequest(null);
                                goal = null;
                            }
                            preparing = null;
                            reply('error', {
                                message,
                                point: 'point' in request ? request.point : '',
                            });
                        }
                    }
                }
            } finally {
                busy = false;
                setLoading(false);
            }
        };
        const request = (next: SceneRequest) => {
            if (studio.current && !studio.current.close()) return;
            setStudioOpen(false);
            resume = null;
            framing?.abort();
            desired = scenes.start(next);
            void drain();
        };
        navigate.current = request;
        let localeRevision = 0;
        channel.current = connectWorld(
            (id) => request({ point: id }),
            (preferences) => {
                useLayerStore.getState().setSatellite(preferences.satellite);
                const revision = ++localeRevision;
                if (preferences.locale !== getCurrentLocale())
                    void setWorldLocale(
                        preferences.locale,
                        () =>
                            !abort.signal.aborted &&
                            revision === localeRevision,
                    ).catch((error: unknown) => console.warn('World language switch failed', error));
            },
        );
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        const save = () => {
            clearTimeout(saveTimer);
            saveTimer = undefined;
            if (
                !selected ||
                !catalog ||
                busy ||
                desired ||
                viewer.controls.flying
            )
                return;
            speeds[speedKey] = viewer.controls.speed;
            writeView({
                version: 1,
                graphics: true,
                route: location.pathname + location.search,
                release: catalog.release,
                scene: selected.scene,
                level: selected.level,
                subregion: selected.subregion,
                tier: selected.tier,
                position: [...viewer.camera.position],
                yaw: viewer.camera.yaw,
                pitch: viewer.camera.pitch,
                fovY: viewer.camera.fovY,
                speed: speeds.speed,
                shipSpeed:
                    speeds.shipSpeed === SHIP_SPEED ? undefined : speeds.shipSpeed,
                // Keep temporary GPU limits out of the next unrestricted session.
                options: viewer.guarded
                    ? saved?.options ?? {}
                    : displayOptions(viewer.options, viewer.options),
            });
        };
        const scheduleSave = () => {
            if (saveTimer === undefined) saveTimer = setTimeout(save, 500);
        };
        let stateRevision = viewer.stateRevision;
        const stopSettings = viewer.subscribe('state', () => {
            if (stateRevision !== viewer.stateRevision) {
                stateRevision = viewer.stateRevision;
                scheduleSave();
            }
        });
        window.addEventListener('pagehide', save, { signal: abort.signal });
        document.addEventListener(
            'visibilitychange',
            () => {
                if (document.hidden) save();
            },
            { signal: abort.signal },
        );
        window.addEventListener('wheel', scheduleSave, {
            passive: true,
            signal: abort.signal,
        });
        window.addEventListener('resize', minimap, { signal: abort.signal });
        const stop = viewer.subscribeCamera(() => {
            if (selected) {
                minimap();
                scheduleSave();
            }
        });
        // A baked pose can be stationary before the first terrain page
        // arrives. Reuse the renderer's sampled height on streaming updates
        // so the minimap can leave its provisional zoom without a camera move.
        const stopTerrain = viewer.subscribe('stats', () => {
            if (!selected || !groundSample || document.hidden) return;
            const height = viewer.controls.groundHeight;
            if (height !== groundSample.height) {
                groundSample = { ...groundSample, at: performance.now(), height };
                minimap();
            }
        });
        const auto = window.setInterval(() => {
            if (
                studio.current ||
                !navigation ||
                !selected ||
                busy ||
                desired ||
                viewer.controls.flying
            ) {
                if (viewer.controls.flying) anchor = null;
                crossing.reset();
                return;
            }
            const eye = viewer.camera.position;
            if (!anchor) {
                anchor = [...eye];
                return;
            }
            if (!armed)
                armed = Math.hypot(...eye.map((v, i) => v - anchor![i])) > 1;
            if (!armed) return;
            const next = destinationAt(navigation, selected, eye);
            const current = `${selected.scene}/${selected.level}/${selected.subregion}/${selected.tier}`;
            if (next && destinationKey(next) === failedCrossing) return;
            const destination = crossing.update(
                next,
                current,
                performance.now(),
            );
            if (destination) request({ stream: destination });
        }, 150);
        let stopWorkload: (() => void) | undefined;
        if (
            import.meta.env.DEV &&
            new URL(location.href).searchParams.has('benchmark')
        ) {
            void import('./services/workload').then(({ installWorkload }) => {
                if (abort.signal.aborted) return;
                stopWorkload = installWorkload(viewer, {
                    select: (id) => request({ point: id }),
                    current: () => selected,
                    pending: () => busy || !!desired,
                    failure: () => loadError,
                    release: () => catalog?.release,
                });
            });
        }
        void drain();
        return () => {
            stopWorkload?.();
            save();
            stopSettings();
            clearInterval(auto);
            abort.abort();
            scenes.stop();
            framing?.abort();
            stop();
            stopTerrain();
            channel.current?.close();
            channel.current = null;
            update(null);
            viewer.controls.groundHeight = null;
            navigate.current = () => {};
        };
    }, [viewer, scenes, reply, apply, update, setReveal, showUI]);
    return (
        <>
            {visible && area && (
                <Regions
                    {...area}
                    available={scenes.subregions}
                    preparing={loading ? area.region : null}
                    onSelect={(region, subregion) =>
                        navigate.current({
                            region,
                            subregion:
                                subregion ?? REGION_DICT[region].subregions[0],
                        })
                    }
                />
            )}
            {visible && panelRoot &&
                point &&
                metadata &&
                createPortal(
                    <PointConditions
                        viewer={viewer}
                        view={view}
                        point={point}
                        companion={metadata}
                        preset={preset}
                        disabled={
                            loading ||
                            viewer.scene?.pkg.manifest.scene.id !==
                                point.scene ||
                            viewer.level !== point.level
                        }
                        onPreset={(id) => apply(point, id)}
                    />,
                    panelRoot,
                )}
            {NearestRoute && routeRequest && (
                <Suspense fallback={null}>
                    <NearestRoute
                        viewer={viewer}
                        request={routeRequest}
                        panelRoot={panelRoot}
                        onRoute={applyRoute}
                    />
                </Suspense>
            )}
            {present && (
                <div
                    ref={mapRoot}
                    className='oem-minimap'
                    data-state={phase}
                    aria-hidden='true'
                />
            )}
            {status && <output className='panel oem-status'>{status}</output>}
            {failure && (
                <Failure scene reason={failure.reason} graphics={graphics}
                    retry={() => navigate.current(failure.request)} />
            )}
            {showCamera && <CameraBar viewer={viewer} onBar={setBar} hidden={!visible} />}
            {showCamera && (
                <WorldHeadBar
                    viewer={viewer}
                    visible={visible}
                    onToggle={toggleUI}
                    minimap={enabled}
                    onMinimapChange={change}
                    studioOpen={studioOpen}
                    onStudio={!loading && viewer.scene ? () => {
                        if (studio.current) studio.current.close();
                        else setStudioOpen(!studioOpen);
                    } : undefined}
                />
            )}
            {studioOpen && viewer.scene && (
                <Suspense fallback={null}>
                    <div hidden={!visible}>
                        <Studio
                            ref={studio}
                            viewer={viewer}
                            scene={viewer.scene.pkg.manifest.scene.id}
                            onClose={() => setStudioOpen(false)}
                        />
                    </div>
                </Suspense>
            )}
            {visible && point && viewer.scene?.pkg.manifest.scene.id === point.scene && (
                <TargetMarker viewer={viewer} point={point} />
            )}
            {visible && showCamera && !loading && point && guided.has(point.id) &&
                point.level === viewer.level && viewer.scene?.pkg.manifest.scene.id === point.scene && (
                    <Suspense fallback={null}>
                        <PointGuide key={point.id} viewer={viewer} point={point} />
                    </Suspense>
                )}
        </>
    );
};
