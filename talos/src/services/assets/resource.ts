/* global __ASSETS_HOST, __TILE_VERSIONS__ */
import { itemIconGroup } from './markerKeys.js';
import { parseTile, tileBlock } from '@/data/map/tilePath.js';
import { resolveFileContentLocale } from '@/lib/i18n/lang';

// Access global objects or environment variables to avoid direct references to potentially undefined variables
const prefix: string = (typeof __ASSETS_HOST !== 'undefined' && __ASSETS_HOST) ? String(__ASSETS_HOST) : '';

/** CDN / static path prefix (empty in local dev). Exposed for non-resource URL composition (e.g. Detail HTML). */
export const getAssetsHostPrefix = (): string => prefix;

/** Resolve only concrete tiles. Leaflet templates don't have a block until substitution. */
export function withTileVersion(url: string): string {
    if (typeof __TILE_VERSIONS__ === 'undefined') {
        // Standalone World builds can supply one release revision without a tile index.
        return typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__ ? `${url}?v=${__APP_VERSION__}` : url;
    }
    const path = url.slice(prefix.length);
    const end = path.indexOf('/', 1);
    const source = path.slice(1, end);
    if (source !== 'clips' && source !== 'satellite') return url;
    const versions = __TILE_VERSIONS__[source];
    if (!versions) return url;
    const tile = parseTile(path.slice(end + 1));
    const version = tile && (versions[tileBlock(tile)] ?? versions[tile.region]);
    return version ? `${url}?v=${version}` : url;
}

// Replaced item art needs a fresh URL because existing URLs can be cached as immutable.
const itemIconRevisions = new Map([
    ['boing_mushroom', '460ea91d9b2c'],
]);

/**
 * Get resource URL with shared resource fallback mechanism
 * @param {string} property - Resource category
 * @param {string} key - Resource key name
 * @param {string} [ext="webp"] - File extension
 * @returns {string} - Assembled URL
 */
export function getResourceUrl(property: string, key: string, ext: string = 'webp'): string {
    if (property === 'tiles') {
        return withTileVersion(prefix + key);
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
        const revision = itemIconRevisions.get(key);
        return `${prefix}/assets/images/item/${key}.${ext}${revision ? `?v=${revision}` : ''}`;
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
    return getResourceUrl(itemIconGroup(key), key, ext);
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
