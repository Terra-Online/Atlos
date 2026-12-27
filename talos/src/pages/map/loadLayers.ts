import { withModuleRecovery } from '@/lib/dom/useRetryImport';
import { preloadLayerRegion } from '@/services/map/layerEntry';
import type { MapScope } from '@/services/routing/mapView';
import { canRetainGraphics, expireGraphics } from '../../../apps/layers/src/model/retention';
import type { GraphicsCache, RegionGraphics } from '../../../apps/layers/src/scene/region/scene';

export const loadLayers = withModuleRecovery(() => import('./layers'));

/** A quick pass over the switch should not download megabytes of terrain. */
export function layerWarmup() {
    let pending: { scope: MapScope; controller: AbortController; selected: boolean } | undefined;
    let surface: Awaited<ReturnType<typeof loadLayers>> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idle: RegionGraphics | undefined;
    let cancelExpiry: (() => void) | undefined;
    let returning = false;

    function loadSurface() {
        if (!surface) void loadLayers().then((module) => { surface = module; }).catch(() => undefined);
    }
    function cancelHint() {
        clearTimeout(timer);
        pending?.controller.abort();
        pending = undefined;
    }
    function detach() {
        cancelExpiry?.();
        cancelExpiry = undefined;
        idle?.renderer.domElement.removeEventListener('webglcontextlost', release);
        const previous = idle;
        idle = undefined;
        return previous;
    }
    function release() {
        detach()?.dispose();
    }
    const graphics: GraphicsCache = {
        take(region) {
            const previous = detach();
            if (previous?.scenery?.region === region && !previous.renderer.getContext().isContextLost()) return previous;
            previous?.dispose();
            return undefined;
        },
        canPark: () => returning && canRetainGraphics(),
        park(next) {
            release();
            next.renderer.domElement.remove();
            idle = next;
            next.renderer.domElement.addEventListener('webglcontextlost', release);
            cancelExpiry = expireGraphics(release);
        },
    };
    function prepare(scope: MapScope, intent: 'hover' | 'press' | 'select') {
        clearTimeout(timer);
        const selected = intent === 'select';
        const previous = pending?.scope;
        if (pending && previous?.regionKey === scope.regionKey && previous.subregionKey === scope.subregionKey &&
            previous.layerMode === scope.layerMode && previous.pointId === scope.pointId) {
            pending.selected ||= selected;
            return;
        }
        cancelHint();
        const controller = new AbortController();
        pending = { scope, controller, selected };
        void preloadLayerRegion(scope, controller.signal).then(async (entry) => {
            if (!entry || intent !== 'hover' || idle?.scenery?.region === entry.region) return;
            const { prepareRegionGraphics } = surface ?? await loadLayers();
            // Give a press queued during the terrain decode priority over speculative WebGL work.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            if (controller.signal.aborted || pending?.selected || !canRetainGraphics()) return;
            release();
            const staged = prepareRegionGraphics(entry.region, entry.landmark, controller.signal);
            graphics.park(staged.graphics);
            await staged.ready.catch(() => {
                if (idle === staged.graphics) release();
            });
        }).catch(() => undefined);
    }
    return {
        graphics,
        get surface() { return surface; },
        hint(scope?: MapScope, action?: 'press') {
            if (pending?.selected) return;
            if (!scope) return cancelHint();
            const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; type?: string; effectiveType?: string } };
            if (navigator.onLine === false || document.hidden || connection?.saveData || connection?.type === 'cellular' ||
                (connection?.effectiveType && connection.effectiveType !== '4g')) return;
            loadSurface();
            clearTimeout(timer);
            if (action === 'press') prepare(scope, 'press');
            else timer = setTimeout(() => prepare(scope, 'hover'), 90);
        },
        select(scope: MapScope) {
            returning = false;
            if (scope.layerMode && scope.layerMode !== 'region') release();
            loadSurface();
            prepare(scope, 'select');
        },
        leave() {
            returning = true;
            cancelHint();
        },
        clear() {
            cancelHint();
            release();
        },
    };
}
