import { resolve } from 'node:path';
import { collectTileHashes, isExcludedClipDir, tileRevisions } from '../tile-index.js';
import baseline from '../tile-baseline.json' with { type: 'json' };
import { getSearchDocVersions } from './search-doc-versions.mjs';

// Only the compact, host-independent result crosses process boundaries. A
// direct Vite build computes the same data without needing a previous build.
export async function mapRevisions(root, inventory) {
    const hashes = await collectTileHashes(resolve(root, 'public'), isExcludedClipDir, resolve(root, '.cache/tile-digests'), inventory);
    return {
        tiles: tileRevisions(hashes, baseline),
        search: getSearchDocVersions(resolve(root, 'public/search/docs')),
    };
}

export async function mapDefines(root, building, catalog) {
    const production = building && process.env.ATLOS_SOURCE_ONLY !== '1';
    const shared = process.env.ATLOS_MAP_REVISIONS;
    const { tiles, search } = production
        ? shared ? JSON.parse(shared) : await mapRevisions(root)
        : { tiles: {}, search: getSearchDocVersions(resolve(root, 'public/search/docs')) };
    if (production && (!Object.keys(tiles.clips ?? {}).length || !Object.keys(tiles.satellite ?? {}).length))
        throw new Error('Missing production map tiles. Use --source-only for builds without private data.');
    return {
        __TILE_VERSIONS__: JSON.stringify(tiles),
        __SEARCH_DOC_VERSIONS__: JSON.stringify(search),
        __LAYER_INDEX__: JSON.stringify(catalog?.regions ?? null),
        __LAYER_GEOMETRY__: JSON.stringify(catalog?.geometry ?? null),
    };
}
