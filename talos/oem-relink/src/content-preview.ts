import { decodePointIdToken } from '../../src/services/routing/pointToken';
import type { TargetKind } from './og-url';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

function excerpt(content: string): string {
    // Stop before a spoiler, including an unclosed one. Never expose its text
    // by truncating the raw Markdown or removing its delimiters first.
    const plain = content.split('||', 1)[0]
        .replace(/https?:\/\/\S+|:sns_\d+:|·/gi, ' ')
        .replace(/\*+|`+|~~|__/g, '')
        .replace(/\s+/g, ' ').trim();
    const chars = Array.from(plain);
    return chars.length > 80 ? chars.slice(0, 80).join('').trimEnd() + '…' : plain;
}

export async function publicContentDescription(
    params: URLSearchParams, canonical: URL, token: string, site: TargetKind,
    queryDomain: 'ugc' | 'uploads',
): Promise<string | undefined> {
    const image = params.get('imageId')?.trim();
    const id = image || params.get('commentId')?.trim();
    if (!id || !/^[\w-]{1,64}$/.test(id)) return;
    const markerId = decodePointIdToken(token);
    if (!markerId) return;
    canonical.searchParams.set(image ? 'imageId' : 'commentId', id);
    const endpoint = new URL(`https://api.opendfieldmap.${site}/${queryDomain}/v1/${image ? 'images' : 'comments'}/${id}`);
    endpoint.searchParams.set('markerId', markerId);
    if (image) endpoint.searchParams.set('scope', 'prod');

    try {
        // Do not forward viewer credentials. A signed-in author may see
        // pending content that is absent from the public thread.
        const response = await fetch(endpoint, {
            credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(1200),
        });
        if (!response.ok) return;
        const body: unknown = await response.json();
        if (!isRecord(body) || !isRecord(body.item)) return;
        let target = body.item;
        if (!image) {
            if (target.targetId !== id || !Array.isArray(target.path)) return;
            const reply: unknown = target.path.at(-1);
            if (!isRecord(reply) || reply.type !== 'comment') return;
            target = reply;
        }
        if (target.id !== id || target.markerId !== markerId
            || (target.status !== undefined && target.status !== 'active')) return;
        const text = typeof target.content === 'string' ? excerpt(target.content) : '';
        if (!text && image && typeof target.url === 'string' && target.url) {
            return site === 'cn' ? '查看玩家分享的点位图片。' : 'View a player’s photo of this map location.';
        }
        if (!text) return;
        return site === 'cn'
            ? `${image ? '图片说明' : '评论'}「${text}」`
            : `${image ? 'Image caption' : 'Comment'} “${text}”`;
    } catch {
        // Unavailable or malformed detail responses keep the point card.
        return;
    }
}
