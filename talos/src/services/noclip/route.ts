import { encodePointIdToken } from '@/services/routing/pointToken';

const WORLD_PATH = '/world/';

/** A dedicated host uses / and a shared site uses /world/. */
export function worldRoot(pathname: string): string {
    return pathname === '/world' || pathname.startsWith(WORLD_PATH)
        ? WORLD_PATH
        : '/';
}

/** World reuses the main map's point tokens within its own route. */
export function pointPath(id: string, pathname = '/'): string {
    const token = encodePointIdToken(id);
    if (!token)
        throw new Error('Point ID cannot be represented by an OEM short token');
    return worldRoot(pathname) + token;
}
