/* global __ASSETS_HOST, __APP_VERSION__, __TILE_VERSIONS__ */
import { parseTile, tileBlock } from '@/data/map/tilePath.js';
import { resolveFileContentLocale } from '@/lib/i18n/lang';

// Access global objects or environment variables to avoid direct references to potentially undefined variables
const prefix: string = (typeof __ASSETS_HOST !== 'undefined' && __ASSETS_HOST) ? String(__ASSETS_HOST) : '';

/** CDN / static path prefix (empty in local dev). Exposed for non-resource URL composition (e.g. Detail HTML). */
export const getAssetsHostPrefix = (): string => prefix;
const version:string = (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__) ? String(__APP_VERSION__) : '';

/** Resolve only concrete tiles. Leaflet templates don't have a block until substitution. */
export function withTileVersion(url: string): string {
    if (typeof __TILE_VERSIONS__ === 'undefined') return url;
    const path = url.slice(prefix.length);
    const end = path.indexOf('/', 1);
    const source = path.slice(1, end);
    if (source !== 'clips' && source !== 'satellite') return url;
    const versions = __TILE_VERSIONS__[source];
    if (!versions) return url;
    const tile = parseTile(path.slice(end + 1));
    const revision = tile && (versions[tileBlock(tile)] ?? versions[tile.region]);
    return revision ? `${url}?v=${revision}` : url;
}

/**
 * Get resource URL with shared resource fallback mechanism
 * @param {string} property - Resource category
 * @param {string} key - Resource key name
 * @param {string} [ext="webp"] - File extension
 * @returns {string} - Assembled URL
 */
export function getResourceUrl(property: string, key: string, ext: string = 'webp'): string {
    if (property === 'tiles') {
        if (typeof __TILE_VERSIONS__ !== 'undefined') return withTileVersion(prefix + key);
        return `${prefix}${key}${version ? `?v=${version}` : ''}`;
    }

    // Route per new convention:
    // - marker: all spot icons (地图点位底图) → /assets/images/marker
    // - marker/sub: sub icons overlay → /assets/images/marker/sub
    // - item: normal item icons (用于 UI 等) → /assets/images/item
    // - category: remains in /assets/images/category
    if (property === 'marker') {
        return `${prefix}/assets/images/marker/${key}.${ext}`;
    }
    if (property === 'marker/sub') {
        return `${prefix}/assets/images/marker/sub/${key}.${ext}`;
    }
    if (property === 'item') {
        return `${prefix}/assets/images/item/${key}.${ext}`;
    }
    return `${prefix}/assets/images/${property}/${key}.${ext}`;
}

export type TileSource = 'clips' | 'satellite';

/** Accept existing /clips paths as well as paths relative to the tile source. */
export const getTileResourceUrl = (path: string, source: TileSource = 'clips') =>
    getResourceUrl('tiles', `/${source}/${path.replace(/^\/?(?:clips\/|satellite\/)?/, '')}`);
// remove get MarkerIconUrl - use getItemIconUrl with _spot suffix instead
export const getItemIconUrl = (key:string, ext = 'webp') => {
    if (!key) return '';
    if (key.endsWith('_spot')) {
        return getResourceUrl('marker', key, ext);
    }
    return getResourceUrl('item', key, ext);
};
export const getCtgrIconUrl = (key:string, ext = 'svg') =>
    getResourceUrl('category', key, ext);
export const getMarkerSubIconUrl = (key:string | undefined, ext = 'webp') =>
    getResourceUrl('marker/sub', `${key}`, ext);

export const getFileContentUrl = (locale: string, prtsId: string): string =>
    `${prefix}/files/text/${resolveFileContentLocale(locale)}/${prtsId}.json`;

export function fetchArchiveFile(url: string, signal?: AbortSignal): Promise<Response> {
    return fetch(url, {
        method: 'GET',
        signal,
        headers: { Accept: 'application/json' },
    });
}
