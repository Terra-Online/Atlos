import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { SquareButton } from '@/component/button/button';
import { useLocale, useTranslateUI } from '@/locale';
import { PortalButton } from './PortalButton';
import { useFontRegion } from '@/locale/useFontRegion';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { useTheme } from '@/platform/useTheme';
import { loadLandmark, loadTerrain, localName, type Landmark, type Terrain } from './region';
import { loadWorld, loadWorldRelief, type WorldMode, type WorldRegion } from './world';
import type { DialScene } from './dialScene';
import type { WorldLabel, WorldScene } from './worldScene';
import { layoutWorldLabels } from './worldLabelLayout';
import { worldLabels } from './worldLabels';
import styles from './layers.module.scss';

export type OverviewScene = WorldScene | DialScene;
type Manifest = Awaited<ReturnType<typeof loadWorld>>;
type LabelButton = { button: HTMLButtonElement; width: number; height: number; transform: string; occluded?: boolean };

function useOverviewScene({ enabled, mode, regionKey, regions, manifest, startRegion, host, activeMode,
    enter, place, onHover, terrain }: {
    enabled: boolean;
    mode: WorldMode;
    regionKey: string;
    regions: WorldRegion[];
    manifest?: Manifest;
    startRegion?: string;
    host: RefObject<HTMLDivElement | null>;
    activeMode: RefObject<WorldMode>;
    enter: RefObject<(regionKey: string, subregion: string) => void>;
    place: RefObject<((labels: WorldLabel[], width: number, height: number) => void) | undefined>;
    onHover: (subregion?: string) => void;
    terrain: RefObject<Map<string, Terrain>>;
}) {
    const [scene, setScene] = useState<OverviewScene>();
    const [problem, setProblem] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [assetAttempt, setAssetAttempt] = useState(0);
    const [assetProblem, setAssetProblem] = useState<string>();
    const [pending, setPending] = useState(1);
    const landmarks = useRef(new Map<string, Landmark>());

    useLayoutEffect(() => {
        const container = host.current;
        if (!enabled || !regions.length || !container) return;
        const controller = new AbortController();
        const { signal } = controller;
        const levels = new Map(regions.map(({ subregion, level }) => [subregion, level]));
        let map: OverviewScene | undefined;
        setScene(undefined);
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
        void (async () => {
            if (mode === 'dial') {
                const { createDialScene } = await import('./dialScene');
                signal.throwIfAborted();
                map = createDialScene(container, regions, regionKey, open, labels, (subregion) => {
                    const level = levels.get(subregion);
                    return level ? terrain.current.get(level) : undefined;
                }, hover);
            } else {
                const { createWorldScene } = await import('./worldScene');
                signal.throwIfAborted();
                map = createWorldScene(container, regions, mode, regionKey, open, labels, hover);
            }
            map.setPaused(activeMode.current !== mode);
            setScene(map);
        })().catch((reason: Error) => {
            if (!signal.aborted) setProblem(reason.message);
        });
        return () => {
            controller.abort();
            map?.dispose();
        };
    }, [enabled, mode, regionKey, regions, host, activeMode, enter, place, onHover, terrain, attempt]);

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
                            const data = terrain.current.get(region.level) ?? await loadTerrain(region.terrain, signal);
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
            if (!signal.aborted && renderer.mode === 'dial') await renderer.complete();
        })().catch(fail).finally(() => { if (!signal.aborted) setPending(0); });
        return () => controller.abort();
    }, [manifest, scene, regions, startRegion, terrain, assetAttempt]);

    return { scene, pending, problem, assetProblem, retry() {
        if (problem) setAttempt((n) => n + 1);
        else setAssetAttempt((n) => n + 1);
    } };
}

export function WorldCanvas({ mode, regionKey, startRegion, busy, error, onEnter, onScene, onRegions, onHover }: {
    mode: WorldMode;
    regionKey: string;
    startRegion?: string;
    busy: boolean;
    error?: string;
    onEnter: (regionKey: string, subregion: string) => void;
    onScene: (scene?: OverviewScene) => void;
    onRegions: (region: { regionKey: string; regions: WorldRegion[] }) => void;
    onHover: (subregion?: string) => void;
}) {
    const [manifest, setManifest] = useState<Manifest>();
    const [manifestProblem, setManifestProblem] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [keepMesh, setKeepMesh] = useState(mode === 'mesh');
    const [keepDial, setKeepDial] = useState(mode === 'dial');
    const terrain = useRef(new Map<string, Terrain>());
    const meshHost = useRef<HTMLDivElement>(null);
    const dialHost = useRef<HTMLDivElement>(null);
    const overlay = useRef<HTMLDivElement>(null);
    const buttonHover = useRef<{ pointer?: string; focus?: string }>({});
    const locale = useLocale();
    const theme = useTheme();
    const tUI = useTranslateUI();
    const [, , terrainLabel, dioramaLabel, retry] = worldLabels[locale];
    const regions = useMemo(() => (manifest?.regions ?? []).filter((region) => region.regionKey === regionKey), [manifest, regionKey]);
    useLayoutEffect(() => { onRegions({ regionKey, regions }); }, [onRegions, regionKey, regions]);
    const names = useMemo(() => regions.map((region) => ({
        regionKey: region.regionKey, subregion: region.subregion, name: localName(region.names, locale),
    })), [regions, locale]);
    const fonts = useFontRegion(useMemo(() => [
        { faces: [locale === 'ja-JP' ? 'm' : 'h', 'r'], text: names.map(({ name }) => rubyFontText(name)).join(''), localized: 'game' },
    ], [names, locale]));

    useEffect(() => {
        const controller = new AbortController();
        setManifestProblem(undefined);
        void loadWorld(controller.signal).then((manifest) => {
            if (!controller.signal.aborted) setManifest(manifest);
        }).catch((reason: Error) => {
            if (!controller.signal.aborted) setManifestProblem(reason.message);
        });
        return () => controller.abort();
    }, [attempt]);

    const enter = useRef(onEnter);
    const activeMode = useRef(mode);
    const activeScene = useRef<OverviewScene>(undefined);
    const placeLabels = useRef<(labels: WorldLabel[], width: number, height: number) => void>(undefined);
    const clearLabels = useRef<() => void>(undefined);
    useLayoutEffect(() => { enter.current = onEnter; }, [onEnter]);
    useLayoutEffect(() => {
        activeMode.current = mode;
        if (mode === 'mesh') setKeepMesh(true);
        else setKeepDial(true);
    }, [mode]);
    const options = { regionKey, regions, manifest, startRegion, activeMode, enter, place: placeLabels, onHover, terrain };
    const mesh = useOverviewScene({ ...options, enabled: keepMesh || mode === 'mesh', mode: 'mesh', host: meshHost });
    const dial = useOverviewScene({ ...options, enabled: keepDial || mode === 'dial', mode: 'dial', host: dialHost });
    const selected = mode === 'mesh' ? mesh : dial;
    const { scene, pending, problem, assetProblem } = selected;
    const meshScene = mesh.scene;
    const dialScene = dial.scene;
    useLayoutEffect(() => { meshScene?.setPaused(mode !== 'mesh'); }, [meshScene, mode]);
    useLayoutEffect(() => { dialScene?.setPaused(mode !== 'dial'); }, [dialScene, mode]);
    useLayoutEffect(() => {
        if (meshScene?.mode === 'mesh') meshScene.setBridgeTheme(theme === 'dark');
    }, [meshScene, theme]);

    useEffect(() => {
        if (mode !== 'mesh' || keepDial || !meshScene || mesh.pending || mesh.problem || mesh.assetProblem) return;
        const prepare = () => setKeepDial(true);
        if (typeof requestIdleCallback === 'function') {
            const id = requestIdleCallback(prepare);
            return () => cancelIdleCallback(id);
        }
        const timer = window.setTimeout(prepare, 60);
        return () => window.clearTimeout(timer);
    }, [mode, keepDial, meshScene, mesh.pending, mesh.problem, mesh.assetProblem]);

    useLayoutEffect(() => {
        if (!regions.length || !overlay.current) return;
        const buttons = new Map<string, LabelButton>([...overlay.current.querySelectorAll<HTMLButtonElement>('[data-world-area]')]
            .map((button) => [button.dataset.worldArea!, {
                button, width: 0, height: 0, transform: button.style.transform,
            }]));
        const resize = new ResizeObserver((entries) => {
            for (const { target } of entries) {
                const button = target as HTMLButtonElement;
                const entry = buttons.get(button.dataset.worldArea!)!;
                entry.width = button.offsetWidth;
                entry.height = button.offsetHeight;
            }
            activeScene.current?.refresh();
        });
        for (const { button } of buttons.values()) resize.observe(button);

        function place(labels: WorldLabel[], width: number, height: number) {
            for (const { label: { subregion, x, y }, onScreen, fits, zIndex } of layoutWorldLabels(labels, buttons, width, height)) {
                const entry = buttons.get(subregion)!;
                const { button } = entry;
                const occluded = !fits;
                entry.occluded = onScreen ? occluded : undefined;
                const visibility = onScreen ? 'visible' : 'hidden';
                if (button.style.visibility !== visibility) button.style.visibility = visibility;
                const attribute = String(occluded);
                if (button.dataset.occluded !== attribute) button.dataset.occluded = attribute;
                if (button.inert !== occluded) button.inert = occluded;
                const layer = String(zIndex);
                if (button.style.zIndex !== layer) button.style.zIndex = layer;
                if (onScreen) {
                    const transform = `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) translate(-50%,-50%)`;
                    if (entry.transform !== transform) button.style.transform = entry.transform = transform;
                }
            }
        }
        placeLabels.current = place;
        clearLabels.current = () => {
            buttonHover.current = {};
            for (const entry of buttons.values()) {
                entry.occluded = undefined;
                entry.button.style.visibility = 'hidden';
                entry.button.dataset.occluded = 'true';
                entry.button.inert = true;
                entry.button.style.zIndex = '0';
            }
        };
        return () => {
            resize.disconnect();
            clearLabels.current?.();
            placeLabels.current = clearLabels.current = undefined;
        };
    }, [regions]);

    useLayoutEffect(() => {
        activeScene.current = scene;
        clearLabels.current?.();
        if (mode !== 'dial' && dialScene?.mode === 'dial') dialScene.setHover(undefined);
        onHover(undefined);
        onScene(scene);
        scene?.refresh();
    }, [scene, dialScene, mode, onScene, onHover]);
    useLayoutEffect(() => () => {
        activeScene.current = undefined;
        onScene(undefined);
        onHover(undefined);
    }, [onScene, onHover]);

    function hoverButton(source: 'pointer' | 'focus', subregion?: string) {
        const hover = buttonHover.current;
        const previous = hover.pointer ?? hover.focus;
        hover[source] = subregion;
        const next = hover.pointer ?? hover.focus;
        if (next === previous) return;
        if (scene?.mode === 'dial') scene.setHover(next);
        else onHover(next);
    }

    const status = error ?? manifestProblem ?? problem ?? assetProblem;
    const loading = !scene || (mode === 'dial' && pending > 0);
    return <div id="map" ref={fonts} className={styles.map} data-layer-world={mode} aria-label={mode === 'mesh' ? terrainLabel : dioramaLabel}
        aria-busy={busy || loading || pending > 0} data-world-pending={pending} data-world-region={regionKey}>
        <div className={styles.viewport}>
            {/* Keep parked scenes sized so they retain their camera and framebuffer dimensions. */}
            <div className={styles.canvas} ref={meshHost} inert={busy || mode !== 'mesh'}
                style={{ opacity: mode === 'mesh' ? 1 : 0 }} />
            <div className={styles.canvas} ref={dialHost} inert={busy || mode !== 'dial'}
                style={{ opacity: mode === 'dial' ? 1 : 0 }} />
            <div className={styles.annotations} ref={overlay} inert={busy}>
                {names.map(({ regionKey, subregion, name }) => <PortalButton key={subregion} text={name || subregion}
                    className={styles.worldArea} data-world-area={subregion} onClick={() => onEnter(regionKey, subregion)}
                    onPointerEnter={() => hoverButton('pointer', subregion)} onPointerLeave={() => hoverButton('pointer')}
                    onFocus={() => hoverButton('focus', subregion)} onBlur={() => hoverButton('focus')} />)}
            </div>
            {(status || loading) && <div className={styles.status} role={status ? 'alert' : 'status'}>
                {status ?? tUI('common.loading')}
                {manifestProblem && <SquareButton onClick={() => setAttempt((n) => n + 1)}>{retry}</SquareButton>}
                {(problem || assetProblem) && <SquareButton onClick={() => selected.retry()}>{retry}</SquareButton>}
            </div>}
            {!status && !loading && pending > 0 && <div className={styles.worldLoading} role="status">{tUI('common.loading')}</div>}
        </div>
    </div>;
}
