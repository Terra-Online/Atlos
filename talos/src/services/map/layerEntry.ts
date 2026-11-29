import L from 'leaflet';
import { REGION_DICT } from '@/data/map';
import { hasLayerPreview, type MapScope } from '@/services/routing/mapView';
import useViewState from '@/store/viewState';
import { resolveSubregionAtLocation } from './subregionArea';

export function layerEntryScope(scope: MapScope, map?: Pick<L.Map, 'getCenter' | 'getZoom' | 'project'>): MapScope {
    if (!hasLayerPreview(scope.regionKey) || scope.pointId || scope.layerMode === 'region' && scope.subregionKey) return scope;
    const remembered = useViewState.getState().getRegionLayerView(scope.regionKey);
    if (remembered) return { ...scope, subregionKey: remembered.subregionKey };
    if (!map && scope.subregionKey) return scope;

    const center = map && Number.isFinite(map.getZoom()) ? map.getCenter()
        : useViewState.getState().getViewState(scope.regionKey) ?? REGION_DICT[scope.regionKey].initialCenter;
    const projector = map ?? { project: (location: L.LatLngExpression, zoom = 0) => L.CRS.Simple.latLngToPoint(L.latLng(location), zoom) };
    return {
        ...scope,
        subregionKey: resolveSubregionAtLocation(projector, scope.regionKey, center) ?? scope.subregionKey,
    };
}
