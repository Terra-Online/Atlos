import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { SquareButton } from '@/component/button/button';
import { useLocale, useTranslateUI } from '@/locale';
import { PortalButton } from './PortalButton';
import { useFontRegion } from '@/locale/useFontRegion';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { useDevice } from '@/platform/device';
import { useMobileDrawerSnapIndex } from '@/store/uiPrefs';
import { loadLandmark, loadTerrain, localName, type Landmark, type Terrain } from './region';
import { loadWorld, loadWorldRelief, type WorldMode } from './world';
import type { DialScene } from './dialScene';
import type { WorldLabel, WorldScene } from './worldScene';
import { worldLabels } from './worldLabels';
import styles from './layers.module.scss';

export type OverviewScene = WorldScene | DialScene;
type Renderer = { mode: 'mesh'; create: typeof import('./worldScene').createWorldScene }
    | { mode: 'dial'; create: typeof import('./dialScene').createDialScene };

export function WorldCanvas({ mode, regionKey, startRegion, busy, error, onEnter, onScene }: {
    mode: WorldMode;
    regionKey: string;
    startRegion?: string;
    busy: boolean;
    error?: string;
    onEnter: (regionKey: string, subregion: string) => void;
    onScene: (scene?: OverviewScene) => void;
}) {
    const [world, setWorld] = useState<{ manifest: Awaited<ReturnType<typeof loadWorld>>; renderer: Renderer }>();
    const [active, setActive] = useState<{ scene: OverviewScene; regionKey: string }>();
    const scene = active?.regionKey === regionKey && active.scene.mode === mode ? active.scene : undefined;
    const [problem, setProblem] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [assetAttempt, setAssetAttempt] = useState(0);
    const [assetProblem, setAssetProblem] = useState<string>();
    const [pending, setPending] = useState(0);
    const terrain = useRef(new Map<string, Terrain>());
    const landmarks = useRef(new Map<string, Landmark>());
    const host = useRef<HTMLDivElement>(null);
    const overlay = useRef<HTMLDivElement>(null);
    const locale = useLocale();
    const tUI = useTranslateUI();
    const [overview, , , , retry] = worldLabels[locale];
    const manifest = world?.manifest;
    const regions = useMemo(() => (manifest?.regions ?? []).filter((region) => region.regionKey === regionKey), [manifest, regionKey]);
    const names = useMemo(() => regions.map((region) => ({
        regionKey: region.regionKey, subregion: region.subregion, name: localName(region.names, locale),
    })), [regions, locale]);
    const fonts = useFontRegion(useMemo(() => [
        { faces: [locale === 'ja-JP' ? 'm' : 'h', 'r'], text: names.map(({ name }) => rubyFontText(name)).join(''), localized: 'game' },
    ], [names, locale]));

    useEffect(() => {
        const controller = new AbortController();
        setProblem(undefined);
        setAssetProblem(undefined);
        const renderer: Promise<Renderer> = mode === 'mesh'
            ? import('./worldScene').then(({ createWorldScene }) => ({ mode, create: createWorldScene }))
            : import('./dialScene').then(({ createDialScene }) => ({ mode, create: createDialScene }));
        void Promise.all([loadWorld(controller.signal), renderer]).then(([manifest, renderer]) => {
            if (!controller.signal.aborted) setWorld({ manifest, renderer });
        }).catch((reason: Error) => {
            if (!controller.signal.aborted) setProblem(reason.message);
        });
        return () => controller.abort();
    }, [attempt, mode]);

    const enter = useRef(onEnter);
    useLayoutEffect(() => { enter.current = onEnter; }, [onEnter]);
    useLayoutEffect(() => {
        if (!world || world.renderer.mode !== mode || !regions.length || !host.current || !overlay.current) return;
        const buttons = new Map([...overlay.current.querySelectorAll<HTMLButtonElement>('[data-world-area]')]
            .map((button) => [button.dataset.worldArea!, {
                button, width: 0, height: 0, visibility: button.style.visibility, transform: button.style.transform,
                bounds: { left: 0, right: 0, top: 0, bottom: 0 },
            }]));
        const subregions = new Set(regions.map(({ subregion }) => subregion));
        const resize = new ResizeObserver((entries) => {
            for (const { target } of entries) {
                const button = target as HTMLButtonElement;
                const entry = buttons.get(button.dataset.worldArea!)!;
                entry.width = button.offsetWidth;
                entry.height = button.offsetHeight;
            }
            map?.refresh();
        });
        for (const { button } of buttons.values()) resize.observe(button);

        const occupied: { left: number; right: number; top: number; bottom: number }[] = [];
        const ordered: WorldLabel[] = [];
        function place(labels: WorldLabel[], width: number) {
            occupied.length = ordered.length = 0;
            for (const label of labels) ordered.push(label);
            ordered.sort((a, b) => b.priority - a.priority);
            for (const { subregion, x, y, visible } of ordered) {
                const entry = buttons.get(subregion);
                if (!entry) continue;
                const { button, bounds, width: w, height: h } = entry;
                bounds.left = x - w / 2 - 4;
                bounds.right = x + w / 2 + 4;
                bounds.top = y - h / 2 - 4;
                bounds.bottom = y + h / 2 + 4;
                const fits = visible && w > 0 && h > 0 && bounds.left >= 4 && bounds.right <= width - 4 && !occupied.some((other) =>
                    bounds.left < other.right && bounds.right > other.left && bounds.top < other.bottom && bounds.bottom > other.top);
                const visibility = fits ? 'visible' : 'hidden';
                if (visibility !== entry.visibility) button.style.visibility = entry.visibility = visibility;
                if (fits) {
                    occupied.push(bounds);
                    const transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0) translate(-50%,-50%)`;
                    if (transform !== entry.transform) button.style.transform = entry.transform = transform;
                }
            }
        }
        let map: OverviewScene | undefined;
        try {
            const open = (subregion: string) => {
                if (subregions.has(subregion)) enter.current(regionKey, subregion);
            };
            const { renderer } = world;
            map = renderer.mode === 'dial'
                ? renderer.create(host.current, regions, regionKey, open, place)
                : renderer.create(host.current, regions, 'mesh', regionKey, open, place);
        } catch (reason) {
            resize.disconnect();
            setProblem(reason instanceof Error ? reason.message : String(reason));
            return;
        }
        setActive({ scene: map, regionKey });
        onScene(map);
        return () => {
            resize.disconnect();
            map.dispose();
            onScene(undefined);
        };
    }, [world, mode, regionKey, regions, onScene]);

    useEffect(() => {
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
            setPending(queue.length);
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
                            renderer.addArea(region.subregion, ground, model);
                        }
                    } catch (reason) {
                        fail(reason, region.subregion);
                    } finally {
                        if (!signal.aborted) setPending((n) => n - 1);
                    }
                }
            }
            await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
            if (!signal.aborted && renderer.mode === 'dial') renderer.complete();
        })().catch(fail).finally(() => { if (!signal.aborted) setPending(0); });
        return () => controller.abort();
    }, [manifest, scene, regions, startRegion, assetAttempt]);

    const status = error ?? problem ?? assetProblem;
    return <div id="map" ref={fonts} className={styles.map} data-layer-world={mode} aria-label={overview}
        aria-busy={busy || !scene || pending > 0} data-world-pending={pending} data-world-region={regionKey}>
        <div className={styles.viewport}>
            <div className={styles.canvas} ref={host} inert={busy} />
            <div className={styles.annotations} ref={overlay} inert={busy}>
                {names.map(({ regionKey, subregion, name }) => <PortalButton key={subregion} text={name || subregion}
                    className={styles.worldArea} data-world-area={subregion} onClick={() => onEnter(regionKey, subregion)} />)}
            </div>
            {(status || !scene) && <div className={styles.status} role={status ? 'alert' : 'status'}>
                {status ?? tUI('common.loading')}
                {problem && <SquareButton onClick={() => setAttempt((n) => n + 1)}>{retry}</SquareButton>}
                {!problem && assetProblem && <SquareButton onClick={() => setAssetAttempt((n) => n + 1)}>{retry}</SquareButton>}
            </div>}
            {!status && scene && pending > 0 && <div className={styles.worldLoading} role="status">{tUI('common.loading')}</div>}
        </div>
    </div>;
}

export function WorldControls({ mode, busy, onMode, onClose }: {
    mode: WorldMode;
    busy: boolean;
    onMode: (mode: WorldMode) => void;
    onClose: () => void;
}) {
    const locale = useLocale();
    const { isMobile } = useDevice();
    const drawerSnap = useMobileDrawerSnapIndex();
    const [overview, dial, mesh, back] = worldLabels[locale];
    const fonts = useFontRegion(useMemo(() => [
        { faces: [locale === 'ja-JP' ? 'm' : 'h'], text: overview + dial + mesh + back, localized: 'ui' },
    ], [back, dial, locale, mesh, overview]));

    if (isMobile && drawerSnap) return null;
    return <div ref={fonts} className={classNames(styles.legendStack, styles.worldControls, isMobile && styles.mobileLegend)}
        data-world-controls>
        <header className={styles.worldControlsHeading}>
            <strong>{overview}</strong>
            <button type="button" onClick={onClose} data-world-back>{back}</button>
        </header>
        <div className={styles.legendControls} role="group" aria-label={overview}>
            <button type="button" aria-pressed={mode === 'dial'} disabled={busy} onClick={() => onMode('dial')} data-world-mode="dial">{dial}</button>
            <button type="button" aria-pressed={mode === 'mesh'} disabled={busy} onClick={() => onMode('mesh')} data-world-mode="mesh">{mesh}</button>
        </div>
    </div>;
}
