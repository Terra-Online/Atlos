import { ZoomEvents } from '../scene/region/zoomEvents.ts';
import { createDialRuntime, type DialRuntime } from '@dial-runtime';
import type { Geometry, Landmark, Terrain } from '../model/region';
import type { WorldRegion } from '../model/world';
import type { WorldLabel } from '../scene/world/worldScene';
import type { DialView } from '@/store/viewState';

const defaultSize = 750;
const minSize = 200;

export function createDialScene(host: HTMLDivElement, regions: WorldRegion[], regionKey: string,
    onEnter: (subregion: string) => void, onLabels: (labels: WorldLabel[], width: number, height: number) => void,
    readyTerrain: (subregion: string) => Terrain | undefined, onHover: (subregion?: string) => void,
    initialView?: DialView, onViewChange?: () => void, pickLabel?: (x: number, y: number) => string | undefined) {
    const canvas = document.createElement('canvas');
    canvas.dataset.worldDial = '';
    canvas.style.visibility = 'hidden';
    const handle = createDialRuntime(canvas, import.meta.env.VITE_LAYERS_DIAL_ASSETS, regionKey);
    const events = new ZoomEvents();
    let zoomEndTimer: number | undefined;
    let finishEnter: (() => void) | undefined;
    const lifetime = new AbortController();
    let runtime: DialRuntime | undefined;
    let paused = true;
    let prepared = false;
    let dragging = true;
    let size = defaultSize;
    const change = (labels: Omit<WorldLabel, 'opacity'>[], width: number, height: number, value: number) => {
        if (!paused) onLabels(labels.map((label) => ({ ...label, opacity: 1 })), width, height);
        if (value !== size) {
            size = value;
            if (!paused) {
                window.clearTimeout(zoomEndTimer);
                zoomEndTimer = window.setTimeout(() => events.fire('zoomend'), 120);
                events.fire('zoom');
            }
        }
    };
    const ready = handle.ready.then(async (value): Promise<ReadonlySet<string>> => {
        lifetime.signal.throwIfAborted();
        runtime = value;
        const native = await value.configure(regions, {
            onEnter, onFrame: change, onHover, pickLabel, onViewChange: () => {
                if (prepared && !paused) onViewChange?.();
            },
        });
        lifetime.signal.throwIfAborted();
        return new Set(native);
    });
    void ready.catch(() => {});
    host.append(canvas);

    const zoom = Object.assign(events, {
        options: { zoomSnap: 0 },
        getZoom: () => Math.log2(defaultSize / size),
        getMinZoom: () => Math.log2(defaultSize / (runtime?.maxSize() ?? defaultSize)),
        getMaxZoom: () => Math.log2(defaultSize / minSize),
        setZoom(level: number) { runtime?.setSize(defaultSize / 2 ** level); },
        zoomIn(delta: number) { this.setZoom(this.getZoom() + delta); },
        zoomOut(delta: number) { this.setZoom(this.getZoom() - delta); },
        dragging: {
            enabled: () => dragging,
            enable: () => { dragging = true; canvas.inert = false; },
            disable: () => { dragging = false; canvas.inert = true; },
        },
    });

    return {
        mode: 'dial' as const,
        ready,
        zoom,
        refresh() { runtime?.refresh(); },
        snapshotView() { return prepared ? runtime?.snapshotView() : undefined; },
        readyTerrain,
        focus(_regionKey: string | null) { runtime?.reset(); },
        addArea(subregion: string, geometry: Geometry, landmark?: Landmark) { return runtime?.addArea(subregion, geometry, landmark); },
        async complete() {
            await runtime?.complete();
            lifetime.signal.throwIfAborted();
            if (!prepared && initialView) runtime?.restoreView(initialView);
            prepared = true;
            runtime?.setPaused(paused);
            if (!paused) onViewChange?.();
            canvas.style.visibility = 'visible';
        },
        setHover(subregion?: string) { runtime?.setHover(subregion); },
        setPaused(value: boolean) {
            paused = value;
            if (value) {
                window.clearTimeout(zoomEndTimer);
                finishEnter?.();
            }
            if (prepared) runtime?.setPaused(value);
        },
        async enter(subregion: string, signal: AbortSignal) {
            if (!runtime || paused || signal.aborted || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
            finishEnter?.();
            runtime.select(subregion);
            await new Promise<void>((resolve) => {
                const finish = () => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', finish);
                    finishEnter = undefined;
                    resolve();
                };
                const timer = window.setTimeout(finish, 180);
                finishEnter = finish;
                signal.addEventListener('abort', finish, { once: true });
            });
        },
        dispose() {
            window.clearTimeout(zoomEndTimer);
            finishEnter?.();
            lifetime.abort();
            handle.dispose();
            canvas.remove();
        },
    };
}

export type DialScene = ReturnType<typeof createDialScene>;
