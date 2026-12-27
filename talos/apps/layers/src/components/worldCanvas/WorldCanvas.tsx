import canvasStyles from '../regionCanvas/layersCanvas.module.scss';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { SquareButton } from '@/component/button/button';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import { PortalLabel } from '../portal/PortalButton';
import { useFontRegion } from '@/locale/useFontRegion';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { useTheme } from '@/platform/useTheme';
import useViewState, { type DialView, type LayerCamera, type WorldView } from '@/store/viewState';
import { loadLandmark, loadTerrain, localName, type Landmark, type Portal, type Terrain } from '../../model/region';
import { getCachedWorldManifest, loadWorld, loadWorldRelief, type WorldMode, type WorldRegion } from '../../model/world';
import type { DialScene } from '../../dial/dialScene';
import { createWorldScene, type WorldLabel, type WorldScene } from '../../scene/world/worldScene';
import { layoutWorldLabels, pickWorldLabel } from './worldLabelLayout';
import { worldLabels } from './worldLabels';
import { getSubregionName } from '@/services/map/subregionLabel';
import { readFramingLayout } from '../../scene/region/framingLayout';
import styles from './worldCanvas.module.scss';

export type OverviewScene = WorldScene | DialScene;
type Manifest = Awaited<ReturnType<typeof loadWorld>>;
export type TerrainReturn = { subregion: string; level: string; terrain: Terrain; camera: LayerCamera;
    overview?: WorldView; signal: AbortSignal };
type AreaLabel = { element: HTMLElement; width: number; height: number; transform: string; occluded?: boolean };
type PickLabel = (x: number, y: number) => string | undefined;

function useOverviewScene({ enabled, mode, regionKey, regions, manifest, startRegion, host, activeMode, entering,
    enter, place, pick, onHover, terrain, returning, onReturnSettled, portalText, compactLayout }: {
    enabled: boolean;
    mode: WorldMode;
    regionKey: string;
    regions: WorldRegion[];
    manifest?: Manifest;
    startRegion?: string;
    host: RefObject<HTMLDivElement | null>;
    activeMode: RefObject<WorldMode>;
    entering: RefObject<boolean>;
    enter: RefObject<(regionKey: string, subregion: string) => void>;
    place: RefObject<((labels: WorldLabel[], width: number, height: number) => void) | undefined>;
    pick: RefObject<PickLabel | undefined>;
    onHover: (subregion?: string) => void;
    terrain: RefObject<Map<string, Terrain>>;
    returning: RefObject<TerrainReturn | undefined>;
    onReturnSettled?: (signal: AbortSignal) => void;
    portalText: RefObject<(portal: Portal) => string>;
    compactLayout: RefObject<boolean>;
}) {
    const [created, setCreated] = useState<{ regionKey: string; scene: OverviewScene }>();
    const scene = enabled && created?.regionKey === regionKey ? created.scene : undefined;
    const [problem, setProblem] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [assetAttempt, setAssetAttempt] = useState(0);
    const [assetProblem, setAssetProblem] = useState<string>();
    const [pending, setPending] = useState(1);
    const landmarks = useRef(new Map<string, Landmark>());

    useLayoutEffect(() => {
        const container = host.current;
        if (!enabled || !regions.length || !container) return;
        const viewWindow = container.ownerDocument.defaultView ?? window;
        const controller = new AbortController();
        const { signal } = controller;
        const levels = new Map(regions.map(({ subregion, level }) => [subregion, level]));
        let map: OverviewScene | undefined;
        let view: WorldView | DialView | undefined;
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        const capture = () => {
            // Keep the user's overview pose when an area entry animates away from it.
            if (activeMode.current !== mode || entering.current) return;
            view = map?.snapshotView() ?? view;
        };
        const save = () => {
            clearTimeout(saveTimer);
            if (view) useViewState.getState().saveWorldView(regionKey, view);
        };
        const flush = () => { capture(); save(); };
        const onViewChange = () => {
            if (activeMode.current !== mode || entering.current) return;
            capture();
            clearTimeout(saveTimer);
            saveTimer = setTimeout(save, 250);
        };
        viewWindow.addEventListener('pagehide', flush);
        setCreated(undefined);
        setProblem(undefined);
        setAssetProblem(undefined);
        setPending(1);
        const open = (subregion: string) => {
            if (activeMode.current === mode && levels.has(subregion)) enter.current(regionKey, subregion);
        };
        const labels = (labels: WorldLabel[], width: number, height: number) => {
            if (activeMode.current === mode) place.current?.(labels, width, height);
        };
        const hover = (subregion?: string) => {
            if (activeMode.current === mode) onHover(subregion);
        };
        const pickLabel: PickLabel = (x, y) =>
            activeMode.current === mode && (mode === 'mesh' || !entering.current) ? pick.current?.(x, y) : undefined;
        void (async () => {
            if (mode === 'dial') {
                const { createDialScene } = await import('../../dial/dialScene');
                signal.throwIfAborted();
                map = createDialScene(container, regions, regionKey, open, labels, (subregion) => {
                    const level = levels.get(subregion);
                    return level ? terrain.current.get(level) : undefined;
                }, hover, useViewState.getState().getDialView(regionKey), onViewChange, pickLabel);
            } else {
                map = createWorldScene(container, regions, mode, regionKey, open, labels, hover,
                    returning.current?.overview ?? useViewState.getState().getWorldView(regionKey), onViewChange, pickLabel,
                    (region) => readFramingLayout(container, region, portalText.current, compactLayout.current));
                const seed = returning.current;
                if (seed && !seed.signal.aborted) {
                    let departed: ReturnType<WorldScene['leaveFrom']> = undefined;
                    if (levels.get(seed.subregion) === seed.level) {
                        terrain.current.set(seed.level, seed.terrain);
                        map.addTerrain(seed.subregion, seed.terrain);
                        departed = map.leaveFrom(seed.subregion, seed.camera, seed.overview, seed.signal);
                        view = seed.overview;
                    }
                    void Promise.resolve(departed).then(() => onReturnSettled?.(seed.signal));
                }
            }
            map.setPaused(activeMode.current !== mode);
            setCreated({ regionKey, scene: map });
        })().catch((reason: Error) => {
            if (!signal.aborted) {
                setProblem(reason.message);
                if (mode === 'mesh' && returning.current) onReturnSettled?.(returning.current.signal);
            }
        });
        return () => {
            controller.abort();
            viewWindow.removeEventListener('pagehide', flush);
            flush();
            map?.dispose();
        };
    }, [enabled, mode, regionKey, regions, host, activeMode, entering, enter, place, pick, onHover, terrain, returning, onReturnSettled, portalText, compactLayout, attempt]);

    useLayoutEffect(() => {
        if (!manifest || !scene) return;
        const controller = new AbortController();
        const { signal } = controller;
        setAssetProblem(undefined);
        setPending(1);
        const fail = (reason: unknown, subregion?: string) => {
            if (!signal.aborted) setAssetProblem((previous) => previous ??
                [subregion, reason instanceof Error ? reason.message : String(reason)].filter(Boolean).join(' · '));
        };
        const renderer = scene;
        void (async () => {
            const native = renderer.mode === 'dial' ? await renderer.ready.catch((reason: Error) => {
                if (!signal.aborted) setProblem(reason.message);
                return null;
            }) : undefined;
            if (signal.aborted || native === null) return;
            const queue = regions.filter(({ subregion }) => !native?.has(subregion))
                .sort((a, b) => Number(b.subregion === startRegion) - Number(a.subregion === startRegion));
            const relief = renderer.mode === 'dial' && queue.length
                ? await loadWorldRelief(manifest, signal) : undefined;
            if (signal.aborted) return;
            let next = 0;
            setPending(queue.length + Number(renderer.mode === 'dial'));
            async function worker() {
                while (!signal.aborted && next < queue.length) {
                    const region = queue[next++];
                    try {
                        if (renderer.mode === 'mesh') {
                            const data = terrain.current.get(region.level) ?? renderer.readyTerrain(region.subregion)
                                ?? await loadTerrain(region.terrain, signal);
                            if (signal.aborted) return;
                            terrain.current.set(region.level, data);
                            renderer.addTerrain(region.subregion, data);
                        } else {
                            const ground = relief?.get(region.subregion);
                            if (!ground) throw new Error('Could not load the dial area');
                            const model = landmarks.current.get(region.level) ?? await loadLandmark(region, signal);
                            if (signal.aborted) return;
                            if (model) landmarks.current.set(region.level, model);
                            await renderer.addArea(region.subregion, ground, model);
                        }
                    } catch (reason) {
                        fail(reason, region.subregion);
                    } finally {
                        if (!signal.aborted) setPending((n) => n - 1);
                    }
                }
            }
            await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
            if (!signal.aborted) await renderer.complete();
        })().catch(fail).finally(() => { if (!signal.aborted) setPending(0); });
        return () => controller.abort();
    }, [manifest, scene, regions, startRegion, terrain, assetAttempt]);

    return { scene, pending, problem, assetProblem, retry() {
        if (problem) setAttempt((n) => n + 1);
        else setAssetAttempt((n) => n + 1);
    } };
}

export function WorldCanvas({ compact, mode, regionKey, startRegion, returning, onReturnSettled, busy, error, onEnter, onScene, onRegions, onHover }: {
    compact: boolean;
    mode: WorldMode;
    regionKey: string;
    startRegion?: string;
    returning?: TerrainReturn;
    onReturnSettled?: (signal: AbortSignal) => void;
    busy: boolean;
    error?: string;
    onEnter: (regionKey: string, subregion: string) => void;
    onScene: (scene?: OverviewScene) => void;
    onRegions: (region: { regionKey: string; regions: WorldRegion[] }) => void;
    onHover: (subregion?: string) => void;
}) {
    const [manifest, setManifest] = useState<Manifest | undefined>(getCachedWorldManifest);
    const [manifestProblem, setManifestProblem] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [visited, setVisited] = useState({ regionKey, mesh: mode === 'mesh', dial: mode === 'dial' });
    const sameRegion = visited.regionKey === regionKey;
    if (!sameRegion || !visited[mode]) {
        setVisited({ regionKey, mesh: mode === 'mesh' || (sameRegion && visited.mesh),
            dial: mode === 'dial' || (sameRegion && visited.dial) });
    }
    const terrain = useRef(new Map<string, Terrain>());
    const meshHost = useRef<HTMLDivElement>(null);
    const dialHost = useRef<HTMLDivElement>(null);
    const overlay = useRef<HTMLDivElement>(null);
    const setHoveredLabel = useRef<(subregion?: string) => void>(undefined);
    const handleHover = useCallback((subregion?: string) => {
        setHoveredLabel.current?.(subregion);
        onHover(subregion);
    }, [onHover]);
    const locale = useLocale();
    const tGame = useTranslateGame();
    const compactLayout = useRef(compact);
    useLayoutEffect(() => { compactLayout.current = compact; }, [compact]);
    const portalText = useRef((portal: Portal) => localName(portal.names, locale) || getSubregionName(portal.subregion, tGame));
    useLayoutEffect(() => {
        portalText.current = (portal) => localName(portal.names, locale) || getSubregionName(portal.subregion, tGame);
    }, [locale, tGame]);
    const theme = useTheme();
    const tUI = useTranslateUI();
    const [, , terrainLabel, dioramaLabel, retry, , loadFailed] = worldLabels[locale];
    const regions = useMemo(() => (manifest?.regions ?? []).filter((region) => region.regionKey === regionKey), [manifest, regionKey]);
    useLayoutEffect(() => { onRegions({ regionKey, regions }); }, [onRegions, regionKey, regions]);
    const names = useMemo(() => regions.map((region) => ({
        subregion: region.subregion, name: localName(region.names, locale),
    })), [regions, locale]);
    const fonts = useFontRegion(useMemo(() => [
        { faces: [locale === 'ja-JP' ? 'm' : 'h', 'r'], text: names.map(({ name }) => rubyFontText(name)).join(''), localized: 'game' },
    ], [names, locale]));

    useEffect(() => {
        const cached = getCachedWorldManifest();
        if (cached) {
            setManifest(cached);
            return;
        }
        const controller = new AbortController();
        setManifestProblem(undefined);
        void loadWorld(controller.signal).then((manifest) => {
            if (!controller.signal.aborted) setManifest(manifest);
        }).catch((reason: Error) => {
            if (!controller.signal.aborted) setManifestProblem(reason.message);
        });
        return () => controller.abort();
    }, [attempt]);

    const returnSeed = useRef(returning);
    useLayoutEffect(() => { returnSeed.current = returning; }, [returning]);
    const enter = useRef(onEnter);
    const activeMode = useRef(mode);
    const entering = useRef(busy);
    const activeScene = useRef<OverviewScene>(undefined);
    const placeLabels = useRef<(labels: WorldLabel[], width: number, height: number) => void>(undefined);
    const pickLabel = useRef<PickLabel>(undefined);
    const clearLabels = useRef<() => void>(undefined);
    useLayoutEffect(() => { enter.current = onEnter; }, [onEnter]);
    useLayoutEffect(() => { activeMode.current = mode; }, [mode]);
    useLayoutEffect(() => { entering.current = busy; }, [busy]);
    const options = { regionKey, regions, manifest, startRegion, activeMode, entering, enter,
        place: placeLabels, pick: pickLabel, onHover: handleHover, terrain, returning: returnSeed, onReturnSettled, portalText, compactLayout };
    const mesh = useOverviewScene({ ...options, enabled: mode === 'mesh' || (sameRegion && visited.mesh), mode: 'mesh', host: meshHost });
    const dial = useOverviewScene({ ...options, enabled: mode === 'dial' || (sameRegion && visited.dial), mode: 'dial', host: dialHost });
    const selected = mode === 'mesh' ? mesh : dial;
    const { scene, pending, problem, assetProblem } = selected;
    const meshScene = mesh.scene;
    const dialScene = dial.scene;
    useLayoutEffect(() => { meshScene?.setPaused(mode !== 'mesh'); }, [meshScene, mode]);
    useLayoutEffect(() => { dialScene?.setPaused(mode !== 'dial'); }, [dialScene, mode]);
    useLayoutEffect(() => {
        if (meshScene?.mode === 'mesh') meshScene.setBridgeTheme(theme === 'dark');
    }, [meshScene, theme]);

    useLayoutEffect(() => {
        if (!regions.length || !overlay.current) return;
        const labels = new Map<string, AreaLabel>([...overlay.current.querySelectorAll<HTMLElement>('[data-world-area]')]
            .map((element) => [element.dataset.worldArea!, {
                element, width: 0, height: 0, transform: element.style.transform,
            }]));
        let hovered: string | undefined;
        setHoveredLabel.current = (subregion?: string) => {
            if (subregion === hovered) return;
            if (hovered) delete labels.get(hovered)?.element.dataset.hovered;
            hovered = subregion;
            const target = subregion ? labels.get(subregion)?.element : undefined;
            if (target) target.dataset.hovered = 'true';
        };
        const resize = new ResizeObserver((entries) => {
            for (const { target, borderBoxSize } of entries) {
                const element = target as HTMLElement;
                const entry = labels.get(element.dataset.worldArea!)!;
                entry.width = borderBoxSize[0]?.inlineSize ?? element.offsetWidth;
                entry.height = borderBoxSize[0]?.blockSize ?? element.offsetHeight;
            }
            activeScene.current?.refresh();
        });
        for (const { element } of labels.values()) resize.observe(element);

        let placements: ReturnType<typeof layoutWorldLabels> = [];
        pickLabel.current = (x, y) => pickWorldLabel(placements, x, y);
        function place(placed: WorldLabel[], width: number, height: number) {
            placements = layoutWorldLabels(placed, labels, width, height);
            for (const { label: { subregion, x, y, opacity }, onScreen, fits, zIndex } of placements) {
                const entry = labels.get(subregion)!;
                const { element } = entry;
                const occluded = !fits;
                entry.occluded = onScreen ? occluded : undefined;
                const visibility = onScreen ? 'visible' : 'hidden';
                if (element.style.visibility !== visibility) element.style.visibility = visibility;
                const alpha = opacity === 1 || opacity === undefined ? '' : String(opacity);
                if (element.style.getPropertyValue('--world-area-opacity') !== alpha)
                    element.style.setProperty('--world-area-opacity', alpha);
                const attribute = String(occluded);
                if (element.dataset.occluded !== attribute) element.dataset.occluded = attribute;
                const layer = String(zIndex);
                if (element.style.zIndex !== layer) element.style.zIndex = layer;
                if (onScreen) {
                    const transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
                    if (entry.transform !== transform) element.style.transform = entry.transform = transform;
                }
            }
        }
        placeLabels.current = place;
        clearLabels.current = () => {
            placements = [];
            setHoveredLabel.current?.(undefined);
            for (const entry of labels.values()) {
                entry.occluded = undefined;
                entry.element.style.visibility = 'hidden';
                entry.element.style.removeProperty('--world-area-opacity');
                entry.element.dataset.occluded = 'true';
                entry.element.style.zIndex = '0';
            }
        };
        return () => {
            resize.disconnect();
            clearLabels.current?.();
            setHoveredLabel.current = undefined;
            pickLabel.current = undefined;
            placeLabels.current = clearLabels.current = undefined;
        };
    }, [regions]);

    useLayoutEffect(() => {
        activeScene.current = scene;
        clearLabels.current?.();
        handleHover(undefined);
        onScene(scene);
        scene?.refresh();
    }, [scene, mode, onScene, handleHover]);
    useLayoutEffect(() => () => {
        activeScene.current = undefined;
        onScene(undefined);
        handleHover(undefined);
    }, [onScene, handleHover]);

    const status = error ?? manifestProblem ?? problem ?? assetProblem;
    const loading = !scene || (mode === 'dial' && pending > 0);
    return <div id="map" ref={fonts} className={canvasStyles.map} data-layer-world={mode} aria-label={mode === 'mesh' ? terrainLabel : dioramaLabel}
        onContextMenu={(event) => event.preventDefault()}
        aria-busy={busy || loading || pending > 0} data-world-pending={pending} data-world-region={regionKey}>
        <div className={canvasStyles.viewport}>
            {/* Keep parked scenes sized so they retain their camera and framebuffer dimensions. */}
            <div className={canvasStyles.canvas} ref={meshHost} inert={mode !== 'mesh'}
                style={{ opacity: mode === 'mesh' ? 1 : 0 }} />
            <div className={canvasStyles.canvas} ref={dialHost} inert={busy || mode !== 'dial'}
                style={{ opacity: mode === 'dial' ? 1 : 0 }} />
            <div ref={overlay} className={canvasStyles.annotations} inert={busy && mode === 'dial'}>
                {names.map(({ subregion, name }) => <PortalLabel key={subregion} text={name || subregion}
                    className={styles.worldArea} data-world-area={subregion} />)}
            </div>
            {(status || loading) && <div className={canvasStyles.status} role={status ? 'alert' : 'status'}>
                {status ? loadFailed : tUI('common.loading')}
                {manifestProblem && <SquareButton onClick={() => setAttempt((n) => n + 1)}>{retry}</SquareButton>}
                {(problem || assetProblem) && <SquareButton onClick={() => selected.retry()}>{retry}</SquareButton>}
            </div>}
            {!status && !loading && pending > 0 && <div className={styles.worldLoading} role="status">{tUI('common.loading')}</div>}
        </div>
    </div>;
}
