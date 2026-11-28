import { useLayerStore } from '@/store/layer';
import useRegion from '@/store/region';
import { PARAM_MAP_VIEW } from './protocol';
import { isLayersHost, readMapScope, type MapScope, type MapView } from './mapView';

const SATELLITE_HOSTS = new Set([
    'satellite.oem.re',
    'satellite.opendfieldmap.org',
    'satellite.opendfieldmap.cn',
]);

type EntryLocation = Pick<Location, 'hostname' | 'pathname'> & Partial<Pick<Location, 'search'>>;

export function readMapView(location: EntryLocation, fallback: MapView = 'map'): MapView {
    const params = new URLSearchParams(location.search);
    const view = params.get(PARAM_MAP_VIEW);
    if (view === 'map' || view === 'satellite' || view === 'layers') return view;
    if (/^\/layer(?:\/|$)/.test(location.pathname) || (location.pathname === '/' && isLayersHost(location.hostname))) {
        return 'layers';
    }
    if (SATELLITE_HOSTS.has(location.hostname.toLowerCase().replace(/\.$/, ''))
        || /^\/satellite(?:\/|$)/.test(location.pathname)) {
        return 'satellite';
    }
    return fallback;
}

export function applyPlanarView(view: Exclude<MapView, 'layers'>, scope?: MapScope) {
    useLayerStore.setState({ satellite: view === 'satellite', currentLayer: 'M' });
    if (scope) {
        useRegion.setState({
            currentRegionKey: scope.regionKey,
            currentSubregionKey: scope.subregionKey,
            subregionSwitchRequest: scope.subregionKey,
        });
    }
}

/** Apply entry defaults before warming tiles or constructing the first map. */
export const applyMapEntry = (location: EntryLocation): void => {
    const params = new URLSearchParams(location.search);
    const explicit = params.get(PARAM_MAP_VIEW);
    if (explicit === 'map' || explicit === 'satellite') {
        applyPlanarView(explicit, readMapScope(params));
    } else if (readMapView(location) === 'satellite') {
        useLayerStore.getState().setSatellite(true);
    }
};
