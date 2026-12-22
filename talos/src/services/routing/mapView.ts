import { REGION_DICT } from '@/data/map';
import { hasSatelliteTiles } from '@/services/map/tileCoverage';
import { getRootPointToken, readRegionPageCode } from './path';
import { encodePointIdToken } from './pointToken';
import { regionPagePath } from './regionRoutes.js';
import { MAP_URL_PARAMS, PARAM_MAP_VIEW, PARAM_POINT, PARAM_REGION, PARAM_SUBREGION, REGION_CODE_MAP, REGION_CODE_REVERSE, SUBREGION_TO_REGION_MAP, SUBREGION_CODES, subregionId } from './protocol';

export type MapView = 'map' | 'satellite' | 'layers';
export type PreviewMode = 'region' | 'mesh' | 'dial';
export type MapScope = { regionKey: string; subregionKey: string | null; pointId?: string; layerMode?: PreviewMode };
type MapEntry = { view: MapView; scope: MapScope };

const layersOrigin = 'https://layer.opendfieldmap.org';
const previewOrigins = new Set([
    'https://opendfieldmap.org',
    'https://www.opendfieldmap.org',
    'https://satellite.opendfieldmap.org',
    layersOrigin,
]);

export const isLayersHost = (hostname: string): boolean =>
    /^layer\.opendfieldmap\.(?:cn|org)\.?$/i.test(hostname);

export const hasLayerPreview = (regionKey: string): boolean =>
    regionKey === 'Valley_4' || regionKey === 'Wuling' || regionKey === 'Weekraid_1' || regionKey === 'Dijiang';

export function supportedMapView(regionKey: string, view: MapView): MapView {
    if (view === 'layers' && !hasLayerPreview(regionKey) ||
        view === 'satellite' && !hasSatelliteTiles(regionKey)) return 'map';
    return view;
}

export function readQueryMapView(params: URLSearchParams): MapView | undefined {
    const view = params.get(PARAM_MAP_VIEW) ?? params.get('mv');
    return view === 'map' || view === 'satellite' || view === 'layers' ? view : undefined;
}

/** A region path names the region. With no query, keep a history scope for that same region. */
export function restoreMapEntry(
    location: Pick<Location, 'pathname' | 'search'>,
    state: unknown,
): { explicit?: MapScope; entry?: { view: MapView; scope: MapScope } } {
    const params = new URLSearchParams(location.search);
    const queryScope = readMapScope(params);
    const queryView = readQueryMapView(params);
    const pathScope = readRegionPathScope(location.pathname);
    const history = readMapHistory(state);
    if (!queryScope && !queryView && pathScope && !pathScope.subregionKey && history?.scope.regionKey === pathScope.regionKey) {
        return { entry: history };
    }
    const explicit = queryScope ?? pathScope;
    return { explicit, entry: explicit || queryView ? undefined : history };
}

export function readRegionPathScope(pathname: string): MapScope | undefined {
    const code = readRegionPageCode(pathname);
    if (!code) return;
    const [parent, sub] = code.split('/');
    return { regionKey: REGION_CODE_REVERSE[parent], subregionKey: subregionId(sub, parent) };
}

export function readMapScope(params: URLSearchParams): MapScope | undefined {
    const region = params.get(PARAM_REGION);
    const subregionKey = subregionId(params.get(PARAM_SUBREGION), region);
    const regionKey = region
        ? REGION_CODE_REVERSE[region] ?? region
        : subregionKey && SUBREGION_TO_REGION_MAP[subregionKey];
    if (!regionKey || !Object.prototype.hasOwnProperty.call(REGION_DICT, regionKey)) return;
    const pointId = subregionKey && params.get(PARAM_POINT);
    return { regionKey, subregionKey, ...(pointId ? { pointId } : {}) };
}

export function mapViewUrl(view: MapView, location: Pick<Location, 'href'>): URL {
    const url = new URL(location.href);
    MAP_URL_PARAMS.forEach((param) => url.searchParams.delete(param));
    url.searchParams.delete('mv');
    if (view === 'layers') url.pathname = '/layer/';
    else if (view === 'satellite') url.pathname = '/satellite/';
    // Keep view switches on the dedicated Layers entry.
    else url.pathname = isLayersHost(url.hostname) ? '/layer/' : '/';
    return url;
}

export function layerPreviewUrl(scope: MapScope, location: Pick<Location, 'href'>): URL {
    const url = mapViewUrl('layers', location);
    const sub = scope.subregionKey && SUBREGION_CODES.get(scope.subregionKey);
    if (scope.subregionKey && sub && SUBREGION_TO_REGION_MAP[scope.subregionKey] === scope.regionKey) {
        const token = scope.pointId && encodePointIdToken(scope.pointId);
        // Only the point travels to the other origin. Never forward login parameters or fragments.
        if (token && previewOrigins.has(url.origin)) return new URL('/' + token, layersOrigin);
        url.searchParams.set(PARAM_SUBREGION, sub);
        if (scope.pointId) url.searchParams.set(PARAM_POINT, scope.pointId);
    } else {
        url.searchParams.set(PARAM_REGION, REGION_CODE_MAP[scope.regionKey] ?? scope.regionKey);
    }
    return url;
}

export function readMapHistory(state: unknown): MapEntry | undefined {
    if (state && typeof state === 'object' && 'atlosMap' in state) {
        return state.atlosMap as MapEntry | undefined;
    }
    return undefined;
}

/** Keep navigation context on this history entry so the visible URL stays shareable as a view. */
export function writeMapHistory(view: MapView, scope: MapScope, replace = true): void {
    const url = mapViewUrl(view, window.location);
    // Preserve an explicit point link, without turning remembered selections on the home URL into links.
    if (view === 'layers' && url.origin === layersOrigin && scope.pointId && getRootPointToken(window.location.pathname)) {
        const token = encodePointIdToken(scope.pointId);
        if (token) url.pathname = '/' + token;
    }
    // A region page stays a region page. The homepage is not promoted into one.
    const currentPage = readRegionPageCode(window.location.pathname);
    if (view === 'map' && !isLayersHost(url.hostname) && currentPage) {
        const parent = REGION_CODE_MAP[scope.regionKey];
        const sub = currentPage.includes('/') && scope.subregionKey &&
            SUBREGION_TO_REGION_MAP[scope.subregionKey] === scope.regionKey && SUBREGION_CODES.get(scope.subregionKey);
        if (parent) url.pathname = regionPagePath(sub ? `${parent}/${sub}` : parent);
    }
    const atlosMap = { view, scope };
    if (replace) window.history.replaceState({ ...window.history.state, atlosMap }, '', url);
    else window.history.pushState({ atlosMap }, '', url);

    const summary = document.getElementById('region-summary');
    if (!summary) return;
    const code = readRegionPageCode(url.pathname);
    document.body.toggleAttribute('data-region-page', Boolean(code));
    if (!code || summary.dataset.region === code) return;
    const template = document.getElementById(`region-summary-${code}`);
    if (template instanceof HTMLTemplateElement) {
        summary.replaceChildren(template.content.cloneNode(true));
        summary.dataset.region = code;
        if (template.dataset.title) document.title = template.dataset.title;
    }
}
