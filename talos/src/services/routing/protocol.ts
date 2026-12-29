import { REGION_DICT, SUBREGION_DICT } from '@/data/map';
import { REGION_CODE_MAP } from './regionRoutes.js';

export { REGION_CODE_MAP };

export const PARAM_LANG = 'l';
export const PARAM_FILTER = 'f';
export const PARAM_TYPE = 'type';
export const PARAM_REGION = 'r';
export const PARAM_SUBREGION = 's';
export const PARAM_MAP_VIEW = 'view';
export const PARAM_POINT = 'p';
export const PARAM_POINT_TOKEN = 'x';
export const PARAM_IMAGE = 'imageId';
export const PARAM_COMMENT = 'commentId';
export const PARAM_COORDINATE = 'c';
export const PARAM_ZOOM = 'z';

export const MAP_URL_PARAMS = [
    PARAM_LANG,
    PARAM_FILTER,
    PARAM_TYPE,
    PARAM_REGION,
    PARAM_SUBREGION,
    PARAM_MAP_VIEW,
    PARAM_POINT,
    PARAM_POINT_TOKEN,
    'pt',
    PARAM_IMAGE,
    PARAM_COMMENT,
    PARAM_COORDINATE,
    PARAM_ZOOM,
] as const;

export const AUTH_URL_PARAM_WHITELIST = new Set(['auth_code', 'token', 'email', 'error', 'domain']);

export const REGION_CODE_REVERSE: Record<string, string> = Object.fromEntries(
    Object.entries(REGION_CODE_MAP).map(([key, value]) => [value, key]),
);

export const SUBREGION_TO_REGION_MAP = Object.entries(REGION_DICT).reduce(
    (acc, [regionKey, region]) => {
        region.subregions.forEach((subregionKey) => {
            acc[subregionKey] = regionKey;
        });
        return acc;
    },
    {} as Record<string, string>,
);

// Flat regions (Dijiang and Etchspace) have no separate area dictionary.
export const SUBREGION_CODES = new Map(Object.entries(SUBREGION_TO_REGION_MAP).map(([id, region]) =>
    [id, SUBREGION_DICT[id]?.name ?? REGION_CODE_MAP[region]] as const));
const subregionIds = new Map(Array.from(SUBREGION_CODES, ([id, code]) => [code, id]));

export function subregionId(code?: string | null, parent?: string | null): string | null {
    const id = code && subregionIds.get(code);
    if (!id) return null;
    const region = SUBREGION_TO_REGION_MAP[id];
    return !parent || parent === region || parent === REGION_CODE_MAP[region] ? id : null;
}
