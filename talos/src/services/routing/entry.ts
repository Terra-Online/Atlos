import { useLayerStore } from '@/store/layer';
import useRegion from '@/store/region';
import { PARAM_MAP_VIEW } from './protocol';
import { readMapScope } from './mapView';

const SATELLITE_HOSTS = new Set([
    'satellite.oem.re',
    'satellite.opendfieldmap.org',
    'satellite.opendfieldmap.cn',
]);

/** Apply entry defaults before warming tiles or constructing the first map. */
export const applyMapEntry = (location: Pick<Location, 'hostname' | 'pathname'> & Partial<Pick<Location, 'search'>>): void => {
    const params = new URLSearchParams(location.search);
    const view = params.get(PARAM_MAP_VIEW);
    if (view === 'map' || view === 'satellite') {
        useLayerStore.setState({ satellite: view === 'satellite', currentLayer: 'M' });
        const scope = readMapScope(params);
        if (scope) {
            useRegion.setState({
                currentRegionKey: scope.regionKey,
                currentSubregionKey: scope.subregionKey,
                subregionSwitchRequest: scope.subregionKey,
            });
        }
        return;
    }
    if (SATELLITE_HOSTS.has(location.hostname.toLowerCase().replace(/\.$/, ''))
        || /^\/satellite(?:\/|$)/.test(location.pathname)) {
        useLayerStore.getState().setSatellite(true);
    }
};
