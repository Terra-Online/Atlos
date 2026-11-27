import L from 'leaflet';
import { REGION_DICT } from '@/data/map';
import { hasLayerPreview, type MapScope } from '@/services/routing/mapView';
import useViewState from '@/store/viewState';
import { resolveSubregionAtLocation } from './subregionArea';

export function layerEntryScope(scope: MapScope, map?: Pick<L.Map, 'getCenter' | 'getZoom' | 'project'>): MapScope {
    const remembered = useViewState.getState().getLayerView();
    if (remembered) return { regionKey: remembered.regionKey, subregionKey: remembered.subregionKey };
    if (!hasLayerPreview(scope.regionKey)) return scope;

    const center = map && Number.isFinite(map.getZoom()) ? map.getCenter()
        : useViewState.getState().getViewState(scope.regionKey) ?? REGION_DICT[scope.regionKey].initialCenter;
    const projector = map ?? { project: (location: L.LatLngExpression, zoom = 0) => L.CRS.Simple.latLngToPoint(L.latLng(location), zoom) };
    return {
        regionKey: scope.regionKey,
        subregionKey: resolveSubregionAtLocation(projector, scope.regionKey, center) ?? scope.subregionKey,
    };
}
