import { REGION_DICT } from '@/data/map';
import { PARAM_MAP_VIEW, PARAM_REGION, PARAM_SUBREGION, REGION_CODE_MAP, REGION_CODE_REVERSE, SUBREGION_TO_REGION_MAP } from './protocol';

export type MapView = 'map' | 'satellite' | 'layers';
type Scope = { regionKey: string; subregionKey: string | null };

export const hasLayerPreview = (regionKey: string): boolean =>
    regionKey === 'Valley_4' || regionKey === 'Wuling' || regionKey === 'Weekraid_1';

export function readMapScope(params: URLSearchParams): Scope | undefined {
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

export function mapViewUrl(view: MapView, scope: Scope, location: Pick<Location, 'href' | 'hostname'>): URL | undefined {
    const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    const mapDefault = local
        ? 'http://localhost:5173/'
        : location.hostname.endsWith('.opendfieldmap.cn') ? 'https://opendfieldmap.cn/' : 'https://opendfieldmap.org/';
    const target = view === 'layers'
        ? import.meta.env.VITE_LAYERS_URL || (local ? 'http://127.0.0.1:5177/' : '')
        : import.meta.env.VITE_LAYERS_MAIN_URL || mapDefault;
    if (!target) return;
    const url = new URL(target, location.href);
    url.searchParams.set(PARAM_MAP_VIEW, view);
    url.searchParams.set(PARAM_REGION, REGION_CODE_MAP[scope.regionKey] ?? scope.regionKey);
    if (scope.subregionKey && SUBREGION_TO_REGION_MAP[scope.subregionKey] === scope.regionKey) {
        url.searchParams.set(PARAM_SUBREGION, scope.subregionKey);
    } else {
        url.searchParams.delete(PARAM_SUBREGION);
    }
    return url;
}
