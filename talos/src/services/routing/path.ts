import { REGION_CODE_REVERSE, SUBREGION_TO_REGION_MAP } from './protocol';
import { readRegionRouteCode } from './regionRoutes.js';

export const POINT_TOKEN_PATTERN = /^[0-9a-zA-Z]{7}$/;

// Region pages live under /r/{code}/ so they cannot match the 7-character
// point-token route. The code is the public region id, not a point token.
export const readRegionPageCode = (pathname: string): string | null => {
    const code = readRegionRouteCode(pathname);
    return code && (Object.prototype.hasOwnProperty.call(REGION_CODE_REVERSE, code)
        || Object.prototype.hasOwnProperty.call(SUBREGION_TO_REGION_MAP, code)) ? code : null;
};

export const getPathPointToken = (pathname: string): string | null => {
    const segments = pathname.split('/').filter(Boolean);
    const lastSegment = segments[segments.length - 1];
    return lastSegment && POINT_TOKEN_PATTERN.test(lastSegment) ? lastSegment : null;
};

export const stripPathPointToken = (pathname: string): string => {
    const segments = pathname.split('/').filter(Boolean);
    if (!segments.length || !POINT_TOKEN_PATTERN.test(segments[segments.length - 1])) {
        return pathname;
    }
    const keptSegments = segments.slice(0, -1);
    return keptSegments.length ? `/${keptSegments.join('/')}/` : '/';
};
