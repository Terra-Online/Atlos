import { Evented } from 'leaflet';
import type { ZoomMap } from '@/pages/scale/scale';
import type { Geometry, Landmark, Terrain } from './region';
import type { WorldRegion } from './world';
import type { WorldLabel } from './worldScene';

interface Runtime {
    configure: (regionKey: string, regions: WorldRegion[], listeners: {
        onEnter: (subregion: string) => void;
        onFrame: (labels: WorldLabel[], width: number, height: number, size: number) => void;
        onHover: (subregion?: string) => void;
    }) => Promise<string[]>;
    addArea: (subregion: string, ground: Geometry, landmark?: Landmark) => Promise<void>;
    complete: () => Promise<void>;
    setPaused: (paused: boolean) => void;
    select: (subregion: string) => void;
    reset: () => void;
    setHover: (subregion?: string) => void;
    setSize: (size: number) => void;
    refresh: () => void;
    maxSize: () => number;
    dispose: () => void;
}

type DialWindow = Window & { atlosDial?: Promise<Runtime>; atlosDispose?: () => void };

class ZoomEvents extends Evented {}
const defaultSize = 750;
const minSize = 200;

export function createDialScene(host: HTMLDivElement, regions: WorldRegion[], regionKey: string,
    onEnter: (subregion: string) => void, onLabels: (labels: WorldLabel[], width: number, height: number) => void,
    readyTerrain: (subregion: string) => Terrain | undefined, onHover: (subregion?: string) => void) {
    const iframe = document.createElement('iframe');
    iframe.title = 'RegionMap3D';
    iframe.dataset.worldDial = '';
    iframe.style.cssText = 'display:block;width:100%;height:100%;border:0;visibility:hidden';
    iframe.src = new URL('dial/index.html', new URL(import.meta.env.BASE_URL, location.origin)).href;
    const events = new ZoomEvents();
    let zoomEndTimer: number | undefined;
    let finishEnter: (() => void) | undefined;
    const lifetime = new AbortController();
    let runtime: Runtime | undefined;
    let paused = true;
    let prepared = false;
    let dragging = true;
    let size = defaultSize;
    const change = (labels: WorldLabel[], width: number, height: number, value: number) => {
        if (!paused) onLabels(labels, width, height);
        if (value !== size) {
            size = value;
            if (!paused) {
                window.clearTimeout(zoomEndTimer);
                zoomEndTimer = window.setTimeout(() => events.fire('zoomend'), 120);
                events.fire('zoom');
            }
        }
    };
    const ready = new Promise<ReadonlySet<string>>((resolve, reject) => {
        iframe.addEventListener('load', () => {
            const child = iframe.contentWindow as DialWindow | null;
            if (!child?.atlosDial) {
                reject(new Error('The RegionMap3D renderer could not load'));
                return;
            }
            void child.atlosDial.then(async (value) => {
                lifetime.signal.throwIfAborted();
                runtime = value;
                const native = await runtime.configure(regionKey, regions, { onEnter, onFrame: change, onHover });
                lifetime.signal.throwIfAborted();
                resolve(new Set(native));
            }).catch(reject);
        }, { once: true, signal: lifetime.signal });
        lifetime.signal.addEventListener('abort', () => reject(lifetime.signal.reason), { once: true });
    });
    void ready.catch(() => {});
    host.append(iframe);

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
            enable: () => { dragging = true; iframe.inert = false; },
            disable: () => { dragging = false; iframe.inert = true; },
        },
    }) satisfies ZoomMap;

    return {
        mode: 'dial' as const,
        ready,
        zoom,
        refresh() { runtime?.refresh(); },
        readyTerrain,
        focus(_regionKey: string | null) { runtime?.reset(); },
        addArea(subregion: string, geometry: Geometry, landmark?: Landmark) { return runtime?.addArea(subregion, geometry, landmark); },
        async complete() {
            await runtime?.complete();
            lifetime.signal.throwIfAborted();
            prepared = true;
            runtime?.setPaused(paused);
            iframe.style.visibility = 'visible';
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
            if (runtime) runtime.dispose();
            else (iframe.contentWindow as DialWindow | null)?.atlosDispose?.();
            iframe.remove();
        },
    };
}

export type DialScene = ReturnType<typeof createDialScene>;
