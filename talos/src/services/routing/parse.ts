import { MARKER_TYPE_DICT } from '@/data/marker';
import {
    PARAM_FILTER,
    PARAM_LANG,
    PARAM_POINT,
    PARAM_POINT_TOKEN,
    PARAM_IMAGE,
    PARAM_COMMENT,
    PARAM_COORDINATE,
    PARAM_ZOOM,
    PARAM_REGION,
    PARAM_SUBREGION,
    subregionId,
    PARAM_TYPE,
    REGION_CODE_REVERSE,
    MAP_URL_PARAMS,
} from './protocol';
import { getPathPointToken, readRegionPageCode } from './path';
import { decompressFilter } from './filterCodec';

export type UrlLocationLike = Pick<Location, 'pathname' | 'search'>;

export type ParsedUrlState = {
    hasMapUrlState: boolean;
    hasSearchParams: boolean;
    languageCode: string | null;
    filterParam: string | null;
    filterKeys: string[];
    regionKey: string | null;
    regionParam: string | null;
    subregionKey: string | null;
    pointId: string | null;
    pointToken: string | null;
    imageId: string | null;
    commentId: string | null;
    typeKey: string | null;
    pathPointToken: string | null;
    regionFromPath: boolean;
    coordinate: [number, number] | null;
    zoom: number | null;
};

const parseCoordinateParam = (value: string | null): [number, number] | null => {
    if (!value) return null;
    const parts = value.split(',');
    if (parts.length !== 2) return null;
    const lat = Number(parts[0]);
    const lng = Number(parts[1]);
    return Number.isFinite(lat) && Number.isFinite(lng) ? [lat, lng] : null;
};

const parseZoomParam = (value: string | null): number | null => {
    if (!value) return null;
    const zoom = Number(value);
    return Number.isFinite(zoom) ? zoom : null;
};

const parseFilterParam = (value: string | null): string[] => {
    if (!value) return [];

    const rawKeys = value.split(',').map((key) => key.trim()).filter(Boolean);
    const isRawFormat = value.includes(',') || Boolean(rawKeys[0] && MARKER_TYPE_DICT[rawKeys[0]]);
    const decodedKeys = isRawFormat ? rawKeys : decompressFilter(value);
    return decodedKeys.filter((key) => MARKER_TYPE_DICT[key]);
};

export const parseUrlState = (location: UrlLocationLike): ParsedUrlState => {
    const params = new URLSearchParams(location.search);
    const pathPointToken = getPathPointToken(location.pathname);
    const pathCode = readRegionPageCode(location.pathname);
    const queryRegion = params.get(PARAM_REGION);
    const regionParam = queryRegion || pathCode?.split('/')[0] || null;

    return {
        hasMapUrlState: Boolean(pathPointToken || pathCode || MAP_URL_PARAMS.some((param) => params.has(param))),
        hasSearchParams: params.toString().length > 0,
        languageCode: params.get(PARAM_LANG),
        filterParam: params.get(PARAM_FILTER),
        filterKeys: parseFilterParam(params.get(PARAM_FILTER)),
        regionKey: regionParam ? (REGION_CODE_REVERSE[regionParam] || regionParam) : null,
        regionParam,
        subregionKey: subregionId(params.get(PARAM_SUBREGION) ?? (!queryRegion ? pathCode?.split('/')[1] : null), regionParam),
        pointId: params.get(PARAM_POINT),
        pointToken: (params.get(PARAM_POINT_TOKEN) ?? params.get('pt'))?.trim() || pathPointToken,
        imageId: params.get(PARAM_IMAGE)?.trim() || null,
        commentId: params.get(PARAM_COMMENT)?.trim() || null,
        typeKey: params.get(PARAM_TYPE)?.trim() || null,
        pathPointToken,
        regionFromPath: Boolean(pathCode) && !queryRegion,
        coordinate: parseCoordinateParam(params.get(PARAM_COORDINATE)),
        zoom: parseZoomParam(params.get(PARAM_ZOOM)),
    };
};
