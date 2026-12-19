import type { MarkerContentTarget } from '@/services/map/navigation';
import { getPathPointToken } from './path';
import { decodePointIdToken } from './pointToken';
import { PARAM_COMMENT, PARAM_IMAGE, PARAM_POINT_TOKEN } from './protocol';

const POINT_SHARE_SHORT_ORIGIN = 'https://oem.re';
const POINT_SHARE_CN_HOSTNAME = 'opendfieldmap.cn';
const POINT_SHARE_CN_ORIGIN = `https://${POINT_SHARE_CN_HOSTNAME}`;
const POINT_SHARE_HOSTS = new Set([
    new URL(POINT_SHARE_SHORT_ORIGIN).hostname,
    POINT_SHARE_CN_HOSTNAME,
    'opendfieldmap.org',
    'www.opendfieldmap.cn',
    'www.opendfieldmap.org',
]);

const isPointShareCnHostname = (hostname: string): boolean => (
    hostname === POINT_SHARE_CN_HOSTNAME || hostname.endsWith(`.${POINT_SHARE_CN_HOSTNAME}`)
);

// Only the short-link Worker can resolve a current public comment or caption
// at preview time. Plain points and coordinates keep the direct CN entry.
export const getPointShareOrigin = (content?: MarkerContentTarget): string => {
    if (!content && typeof window !== 'undefined' && isPointShareCnHostname(window.location.hostname)) {
        return POINT_SHARE_CN_ORIGIN;
    }

    return POINT_SHARE_SHORT_ORIGIN;
};

export const getPointShareContent = (
    imageId: string | null,
    commentId: string | null,
): MarkerContentTarget | undefined => {
    if (imageId) return { kind: 'image', id: imageId };
    if (commentId) return { kind: 'comment', id: commentId };
    return undefined;
};

export const readShortPointLink = (url: URL) => {
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.port ||
        url.username || url.password || !POINT_SHARE_HOSTS.has(url.hostname)) return null;
    const token = getPathPointToken(url.pathname);
    if (!token || (url.pathname !== `/${token}` && url.pathname !== `/${token}/`)) return null;

    const pointId = decodePointIdToken(url.searchParams.get(PARAM_POINT_TOKEN)?.trim() || token);
    if (!pointId) return null;
    const content = getPointShareContent(
        url.searchParams.get(PARAM_IMAGE)?.trim() || null,
        url.searchParams.get(PARAM_COMMENT)?.trim() || null,
    );
    return { pointId, content };
};

export const getCurrentLocale = (): string | null => {
    try {
        if (typeof localStorage !== 'undefined') {
            return localStorage.getItem('talos:locale');
        }
    } catch {
        // Ignore unavailable storage during startup or SSR.
    }
    return null;
};
