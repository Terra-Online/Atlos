import { useLayerStore } from '@/store/layer';
import useRegion from '@/store/region';
import { getRootPointToken } from './path';
import { isLayersHost, readMapScope, readQueryMapView, supportedMapView, type MapScope, type MapView } from './mapView';

const SATELLITE_HOSTS = new Set([
    'satellite.oem.re',
    'satellite.opendfieldmap.org',
    'satellite.opendfieldmap.cn',
]);

type EntryLocation = Pick<Location, 'hostname' | 'pathname'> & Partial<Pick<Location, 'search'>>;

export function readMapView(location: EntryLocation, fallback: MapView = 'map'): MapView {
    const view = readQueryMapView(new URLSearchParams(location.search));
    if (view) return view;
    if (/^\/layer(?:\/|$)/.test(location.pathname)) return 'layers';
    if (isLayersHost(location.hostname) &&
        (location.pathname === '/' || getRootPointToken(location.pathname))) return 'layers';
    if (SATELLITE_HOSTS.has(location.hostname.toLowerCase().replace(/\.$/, ''))
        || /^\/satellite(?:\/|$)/.test(location.pathname)) {
        return 'satellite';
    }
    return fallback;
}

export function applyPlanarView(view: Exclude<MapView, 'layers'>, scope?: MapScope, remember = true) {
    const regionKey = scope?.regionKey ?? useRegion.getState().currentRegionKey;
    useLayerStore.getState().setRegionView(regionKey, view, remember);
    useLayerStore.getState().setCurrentLayer('M');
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
    const explicit = readQueryMapView(params);
    if (explicit === 'map' || explicit === 'satellite') {
        applyPlanarView(explicit, readMapScope(params));
        return;
    }
    const { currentRegionKey } = useRegion.getState();
    const { satellite, setRegionView } = useLayerStore.getState();
    if (readMapView(location) === 'satellite') {
        setRegionView(currentRegionKey, 'satellite');
    } else if (satellite && supportedMapView(currentRegionKey, 'satellite') === 'map') {
        setRegionView(currentRegionKey, 'map', false);
    }
};
