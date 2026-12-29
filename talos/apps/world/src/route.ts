import {
    decodePointIdToken,
    encodePointIdToken,
} from '@/services/routing/pointToken';
import { worldRoot } from '@/services/noclip/route';
import { DEFAULT_REGION, REGION_DICT } from '@/data/map';
import { SUBREGION_TO_REGION_MAP } from '@/services/routing/protocol';
import { canonicalPointId } from '@/data/marker/pointId';

export const defaultArea = REGION_DICT[DEFAULT_REGION].subregions[0];

// An overview uses a single path component, distinct from seven-character points.
// Derive the code from the permanent area key so reordering the menu never breaks a link.
const areas = new Map<string, string>();
for (const key of Object.keys(SUBREGION_TO_REGION_MAP)) {
    if (!/^[A-Z]{2}_[1-9][0-9]*$/.test(key))
        throw new Error('Invalid map area key');
    const id = Number.parseInt(key.replace('_', ''), 36);
    const code = encodePointIdToken(String(id));
    if (!code || areas.has('r' + code))
        throw new Error('Invalid map area code');
    areas.set('r' + code, key);
}

export function areaPath(subregion: string, pathname = '/'): string {
    const base = worldRoot(pathname);
    if (subregion !== defaultArea) {
        for (const [code, key] of areas)
            if (key === subregion) return base + code;
    }
    return base;
}

export function savedPath(path: string): string {
    const legacy = /^(\/(?:world\/)?)\?region=([A-Za-z0-9_]+)$/.exec(path);
    return legacy && Object.hasOwn(SUBREGION_TO_REGION_MAP, legacy[2])
        ? areaPath(legacy[2], legacy[1])
        : path;
}

export interface Launch {
    catalog: string;
    point: string;
    region: string;
    subregion: string;
    home?: boolean;
}

/** Public links describe a destination; the build owns its immutable data catalog. */
export function readLaunch(url: URL, catalog: string | undefined): Launch {
    if (!catalog) throw new Error('World data release is not configured');
    const source = new URL(catalog, url);
    if (
        source.username ||
        source.password ||
        source.search ||
        source.hash ||
        (source.protocol !== 'https:' &&
            !(
                source.protocol === 'http:' &&
                ['localhost', '127.0.0.1'].includes(source.hostname)
            ))
    )
        throw new Error('Invalid World data URL');
    const token = url.pathname.slice(worldRoot(url.pathname).length);
    const areaLink = token.startsWith('r') && !token.includes('/');
    const decoded = token && !areaLink ? decodePointIdToken(token) : null;
    if (token && !areaLink && decoded === null)
        throw new Error('Invalid point token');
    const point = decoded === null ? '' : canonicalPointId(decoded);
    const legacy = url.searchParams.getAll('region');
    const key = areaLink
        ? areas.get(token)
        : legacy.length === 1
          ? legacy[0]
          : undefined;
    const available = !!key && Object.hasOwn(SUBREGION_TO_REGION_MAP, key);
    const subregion = available ? key : defaultArea;
    return {
        catalog: source.href,
        point,
        region: SUBREGION_TO_REGION_MAP[subregion],
        subregion,
        home: !point && !available,
    };
}
