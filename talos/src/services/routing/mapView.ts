import { REGION_DICT } from '@/data/map';
import { MAP_URL_PARAMS, PARAM_MAP_VIEW, PARAM_REGION, PARAM_SUBREGION, REGION_CODE_MAP, REGION_CODE_REVERSE, SUBREGION_TO_REGION_MAP } from './protocol';

export type MapView = 'map' | 'satellite' | 'layers';
export type MapScope = { regionKey: string; subregionKey: string | null };

export const hasLayerPreview = (regionKey: string): boolean =>
    regionKey === 'Valley_4' || regionKey === 'Wuling' || regionKey === 'Weekraid_1';

export function readMapScope(params: URLSearchParams): MapScope | undefined {
    const region = params.get(PARAM_REGION);
    const subregion = params.get(PARAM_SUBREGION);
    const regionKey = region
        ? REGION_CODE_REVERSE[region] ?? region
        : subregion && SUBREGION_TO_REGION_MAP[subregion];
    if (!regionKey || !Object.prototype.hasOwnProperty.call(REGION_DICT, regionKey)) return;
    return {
        regionKey,
        subregionKey: subregion && SUBREGION_TO_REGION_MAP[subregion] === regionKey ? subregion : null,
    };
}

/** Every map entry can restore any mode from its own URL after a same-document switch. */
export function mapViewUrl(view: MapView, scope: MapScope, location: Pick<Location, 'href'>): URL {
    const url = new URL(location.href);
    MAP_URL_PARAMS.forEach((param) => url.searchParams.delete(param));
    url.searchParams.set(PARAM_MAP_VIEW, view);
    url.searchParams.set(PARAM_REGION, REGION_CODE_MAP[scope.regionKey] ?? scope.regionKey);
    if (scope.subregionKey && SUBREGION_TO_REGION_MAP[scope.subregionKey] === scope.regionKey) {
        url.searchParams.set(PARAM_SUBREGION, scope.subregionKey);
    } else {
        url.searchParams.delete(PARAM_SUBREGION);
    }
    return url;
}
