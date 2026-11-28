import { REGION_DICT } from '@/data/map';
import { MAP_URL_PARAMS, PARAM_POINT, PARAM_REGION, PARAM_SUBREGION, REGION_CODE_MAP, REGION_CODE_REVERSE, SUBREGION_TO_REGION_MAP } from './protocol';

export type MapView = 'map' | 'satellite' | 'layers';
export type MapScope = { regionKey: string; subregionKey: string | null; pointId?: string };
type MapEntry = { view: MapView; scope: MapScope };

export const isLayersHost = (hostname: string): boolean =>
    /^layer\.opendfieldmap\.(?:cn|org)\.?$/i.test(hostname);

export const hasLayerPreview = (regionKey: string): boolean =>
    regionKey === 'Valley_4' || regionKey === 'Wuling' || regionKey === 'Weekraid_1';

export function readMapScope(params: URLSearchParams): MapScope | undefined {
    const region = params.get(PARAM_REGION);
    const subregion = params.get(PARAM_SUBREGION);
    const regionKey = region
        ? REGION_CODE_REVERSE[region] ?? region
        : subregion && SUBREGION_TO_REGION_MAP[subregion];
    if (!regionKey || !Object.prototype.hasOwnProperty.call(REGION_DICT, regionKey)) return;
    const subregionKey = subregion && SUBREGION_TO_REGION_MAP[subregion] === regionKey ? subregion : null;
    const pointId = subregionKey && params.get(PARAM_POINT);
    return { regionKey, subregionKey, ...(pointId ? { pointId } : {}) };
}

export function mapViewUrl(view: MapView, location: Pick<Location, 'href'>): URL {
    const url = new URL(location.href);
    MAP_URL_PARAMS.forEach((param) => url.searchParams.delete(param));
    if (view === 'layers') url.pathname = '/layer/';
    else if (view === 'satellite') url.pathname = '/satellite/';
    // Keep view switches on the dedicated Layers entry.
    else url.pathname = isLayersHost(url.hostname) ? '/layer/' : '/';
    return url;
}

export function layerPreviewUrl(scope: MapScope, location: Pick<Location, 'href'>): URL {
    const url = mapViewUrl('layers', location);
    if (scope.subregionKey && SUBREGION_TO_REGION_MAP[scope.subregionKey] === scope.regionKey) {
        url.searchParams.set(PARAM_SUBREGION, scope.subregionKey);
        if (scope.pointId) url.searchParams.set(PARAM_POINT, scope.pointId);
    } else {
        url.searchParams.set(PARAM_REGION, REGION_CODE_MAP[scope.regionKey] ?? scope.regionKey);
    }
    return url;
}

export function readMapHistory(state: { atlosMap?: MapEntry } | null): MapEntry | undefined {
    return state?.atlosMap;
}

/** Keep navigation context on this history entry so the visible URL stays shareable as a view. */
export function writeMapHistory(view: MapView, scope: MapScope, replace = true): void {
    const url = mapViewUrl(view, window.location);
    const atlosMap = { view, scope };
    if (replace) window.history.replaceState({ ...window.history.state, atlosMap }, '', url);
    else window.history.pushState({ atlosMap }, '', url);
}
