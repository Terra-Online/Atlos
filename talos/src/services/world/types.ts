// Main-site subset of the catalog produced by @atlos/world-format/oem.
export const VERSION = 1;
export interface CameraView {
    groundY: number;
    fovY: number;
    aspect: number;
}
/** Location-only camera target; legacy messages may contain additional companion fields. */
export interface Point {
    id: string;
    scene: string;
    level: string;
    region: string;
    subregion: string;
    tier: number;
    position: [number, number, number];
}
export interface CameraSample {
    point: Point;
    position: [number, number, number];
    forward: [number, number, number];
    view?: CameraView;
}
export interface Catalog {
    format: 'oem-noclip';
    version: number;
    release: string;
    files: Record<string, string>;
    pointIndex: Record<string, string>;
}
export const record = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
export const vector = (v: unknown): v is [number, number, number] =>
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n));
// A different port is another origin. Only local development uses variable ports.
function matchesOrigin(origin: string, hosts: string[]): boolean {
    try {
        const url = new URL(origin);
        return (
            url.origin === origin &&
            ((url.protocol === 'https:' && !url.port && hosts.includes(url.hostname)) ||
                (url.protocol === 'http:' &&
                    ['127.0.0.1', 'localhost'].includes(url.hostname)))
        );
    } catch {
        return false;
    }
}

const dictionary = (value: unknown): value is Record<string, string> =>
    record(value) && Object.values(value).every((v) => typeof v === 'string');
export const isCatalog = (v: unknown): v is Catalog =>
    record(v) &&
    v.format === 'oem-noclip' &&
    v.version === VERSION &&
    typeof v.release === 'string' &&
    dictionary(v.pointIndex) &&
    dictionary(v.files) &&
    Object.values(v.files).every(
        (path) => /^[A-Za-z0-9_/-]+\.json$/.test(path) && !path.startsWith('/'),
    );

/** Exact map and diorama origins allowed to control their own World window. */
export const isMapOrigin = (origin: string): boolean =>
    matchesOrigin(origin, [
        'opendfieldmap.org',
        'layer.opendfieldmap.org',
        'opendfieldmap.cn',
        'oem.re',
        'www.opendfieldmap.org',
        'www.opendfieldmap.cn',
        'beta.opendfieldmap.org',
        'beta.opendfieldmap.cn',
    ]);
