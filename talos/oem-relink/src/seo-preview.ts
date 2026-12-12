import {
    SEO_POINT_PREVIEW_SHARDS,
    type SeoPointPreview,
    type SeoPointPreviewLocale,
} from './seo-preview-shards.generated';

export type { SeoPointPreview, SeoPointPreviewLocale } from './seo-preview-shards.generated';

const decodedShards = new Map<string, Record<string, SeoPointPreview>>();

export async function getSeoPointPreview(
    locale: SeoPointPreviewLocale,
    token: string,
): Promise<SeoPointPreview | null> {
    const prefix = token.charAt(0);
    const encoded = SEO_POINT_PREVIEW_SHARDS[locale][prefix];
    if (!encoded) return null;

    const key = `${locale}/${prefix}`;
    let shard = decodedShards.get(key);
    if (!shard) {
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        const compressed = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes);
                controller.close();
            },
        });
        const stream = compressed.pipeThrough(new DecompressionStream('gzip'));
        // The build generates this JSON from the point preview records.
        const decoded: Record<string, SeoPointPreview> = await new Response(stream).json();
        shard = decoded;
        decodedShards.set(key, shard);
    }
    return Object.prototype.hasOwnProperty.call(shard, token) ? shard[token] : null;
}
