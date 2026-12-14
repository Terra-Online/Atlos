import { CDN_PREFIXES, TARGET_CN_CDN_ORIGIN, TARGET_ORG_CDN_ORIGIN } from './host';

export type TargetKind = 'cn' | 'org';
export type TargetChannel = 'beta' | 'prod';

export const resolveTargetKind = (origin: string): TargetKind =>
    new URL(origin).hostname.endsWith('opendfieldmap.cn') ? 'cn' : 'org';

export const resolveTargetChannel = (origin: string): TargetChannel =>
    new URL(origin).hostname.startsWith('beta.') ? 'beta' : 'prod';

/** CDN URL for a point token or a region overview file such as region-WL.jpg. */
export function buildSeoOgImageUrl(origin: string, filename: string): string {
    const kind = resolveTargetKind(origin);
    const channel = resolveTargetChannel(origin);
    const cdn = kind === 'cn' ? TARGET_CN_CDN_ORIGIN : TARGET_ORG_CDN_ORIGIN;
    const variant = kind === 'cn' ? 'oss' : 'r2';
    const version = filename.match(/\?v=[a-f0-9]{12}$/)?.[0] ?? '';
    const file = filename.slice(0, filename.length - version.length);
    return `${cdn}${CDN_PREFIXES[kind][channel]}/seo/og/${variant}/${encodeURIComponent(file)}${version}`;
}
