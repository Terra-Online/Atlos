export const REGION_CODE_MAP = {
    Valley_4: 'VL',
    Wuling: 'WL',
    Dijiang: 'DJ',
    Weekraid_1: 'ES',
};

export const regionPagePath = (code) => `/r/${code}/`;

export const readRegionRouteCode = (pathname) => pathname.match(/^\/r\/([^/]+(?:\/[^/]+)?)\/?$/)?.[1] ?? null;
