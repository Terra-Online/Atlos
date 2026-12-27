import type L from 'leaflet';
import { REGION_DICT } from '@/data/map';
import { loadSubregionMarkers } from '@/data/marker';
import { hasLayerPreview, type MapScope } from '@/services/routing/mapView';
import useViewState from '@/store/viewState';
import { findLayerPointLevel, indexedLayerDestination, loadRegion, loadRegionIndex,
    loadRegionLandmark } from '../../../apps/layers/src/model/region';
import { loadWorld } from '../../../apps/layers/src/model/world';
import { resolveSubregionAtLocation } from './subregionArea';

export function layerEntryScope(scope: MapScope, map?: Pick<L.Map, 'getCenter' | 'getZoom' | 'project'>): MapScope {
    if (!hasLayerPreview(scope.regionKey) || scope.pointId || scope.layerMode === 'region' && scope.subregionKey) return scope;
    const remembered = useViewState.getState().getRegionLayerView(scope.regionKey);
    if (remembered) return { ...scope, subregionKey: remembered.subregionKey };
    if (!map && scope.subregionKey) return scope;

    const center = map && Number.isFinite(map.getZoom()) ? map.getCenter()
        : useViewState.getState().getViewState(scope.regionKey) ?? REGION_DICT[scope.regionKey].initialCenter;
    return {
        ...scope,
        subregionKey: resolveSubregionAtLocation(map, scope.regionKey, center) ?? scope.subregionKey,
    };
}

/** Start the same requests as the mounted surface while its code and CSS are in flight. */
export async function preloadLayerRegion(scope: MapScope, signal: AbortSignal) {
    if (scope.layerMode && scope.layerMode !== 'region') {
        await loadWorld(signal);
        return;
    }
    const available = await loadRegionIndex(signal);
    const views = useViewState.getState();
    const saved = scope.subregionKey ? views.getLayerView(scope.subregionKey) : views.getRegionLayerView(scope.regionKey);
    const target = indexedLayerDestination(scope, available, REGION_DICT[scope.regionKey].subregions, saved);
    if (!target) return;
    if (scope.pointId) {
        const level = await findLayerPointLevel(scope, signal);
        if (!level) return;
        target.level = level;
    }
    signal.throwIfAborted();
    void loadSubregionMarkers(target.subregion).catch(() => undefined);
    const terrain = loadRegion(target, signal);
    // A large or unavailable landmark must never hold up the terrain.
    const landmark = loadRegionLandmark(target, signal).catch(() => undefined);
    return { region: await terrain, landmark };
}
