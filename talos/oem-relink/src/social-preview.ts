import { ROOT_SHORT_DOMAIN, TARGET_ORG_ORIGIN } from './host';
import { meta } from '../../src/locale/data/ui/en-US.json';

const BOT_KEYWORDS = [
    'telegrambot',
    'discordbot',
    'facebookexternalhit',
    'facebot',
    'qzone',
];

export const MAP_TITLE = 'Open Endfield Map';
export const MAP_DESCRIPTION = meta.description;

const DOMAIN_CARDS: ReadonlyMap<string, { title: string; description: string; image: string }> = new Map([
    ['layer', {
        title: 'Layers · Open Endfield Map',
        description: 'Explore 3D terrain, floors, and dioramas from Arknights: Endfield.',
        image: 'layer-en',
    }],
    ['satellite', {
        title: 'Satellite · Open Endfield Map',
        description: 'Explore Arknights: Endfield from above with detailed aerial imagery.',
        image: 'satellite-en',
    }],
    ['intel', {
        title: 'Intel Archive · Open Endfield Map',
        description: 'Use the Intel Archive tracker on Open Endfield Map to see which entries you’re missing in Arknights: Endfield and how to unlock them.',
        image: 'intel-en',
    }],
    ['oea', {
        title: 'Open Endfield Assistant',
        description: 'Download the Windows assistant to scan your archive collection and import it into Open Endfield Map.',
        image: 'oea',
    }],
]);

const domainImagePath = (image: string): string => `/og/domain-v1/${image}.jpg`;
const DOMAIN_IMAGE_PATHS = new Set(
    [...Array.from(DOMAIN_CARDS.values(), ({ image }) => domainImagePath(image)),
        domainImagePath('layers'), domainImagePath('satellite')],
);

export const entryCard = (key: 'layer' | 'intel' | 'satellite') => {
    const card = DOMAIN_CARDS.get(key);
    if (!card) throw new Error(`Missing preview for ${key}`);
    return { ...card, image: `https://${ROOT_SHORT_DOMAIN}${domainImagePath(card.image)}` };
};

export const entryImage = (key: 'layer' | 'intel' | 'satellite'): string => entryCard(key).image;

export const isDomainPreviewImage = (url: URL): boolean =>
    url.hostname === ROOT_SHORT_DOMAIN && DOMAIN_IMAGE_PATHS.has(url.pathname);

type Preview = {
    title: string;
    description: string;
    url: string;
    image: string;
};

export const isSocialPreviewBot = (userAgent: string, domainPreview: boolean): boolean => {
    const normalized = userAgent.toLowerCase();
    // QQ/<version> also identifies the in-app browser. Keep that match on legacy links only.
    if (!domainPreview && normalized.includes('qq/')) return true;
    return normalized.includes('twitterbot') ||
        BOT_KEYWORDS.some((keyword) => normalized.includes(keyword));
};

export const buildPreviewImageUrl = (targetOrigin: string): string =>
    new URL('/og_preview.jpg', targetOrigin).href;

export const resolveDomainPreview = (url: URL, key: string, targetOrigin = TARGET_ORG_ORIGIN): Preview | null => {
    const entry = url.pathname.match(/^\/(satellite|layer|intel)\/?$/)?.[1];
    if (key === '@' && entry) key = entry;
    if (key === '@' || key === 'beta') {
        if (url.pathname !== '/' || url.search) return null;
        // Beta builds omit og_preview.jpg. Use the corresponding production site.
        const home = new URL(targetOrigin);
        home.hostname = home.hostname.replace(/^beta\./, '');
        return {
            title: MAP_TITLE, description: MAP_DESCRIPTION,
            url: url.href, image: buildPreviewImageUrl(home.origin),
        };
    }
    if (key === 'oea' && (url.pathname !== '/' || url.search)) return null;
    const card = DOMAIN_CARDS.get(key);
    if (!card) return null;
    return {
        title: card.title,
        description: card.description,
        url: url.href,
        image: `https://${ROOT_SHORT_DOMAIN}${domainImagePath(card.image)}`,
    };
};

const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

export const socialPreviewResponse = (
    request: Request,
    redirectUrl: string,
    preview: Preview,
    headers: HeadersInit,
    isDomainPreview: boolean,
): Response => {
    const title = escapeHtml(preview.title);
    const description = escapeHtml(preview.description);
    const url = escapeHtml(preview.url);
    const image = escapeHtml(preview.image);
    const redirect = escapeHtml(redirectUrl);
    const imageMetadata = isDomainPreview ? `
        <meta name="robots" content="noindex, follow" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content="${title}" />
        <meta name="twitter:image:alt" content="${title}" />` : '';
    const html = `<!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
        <meta name="description" content="${description}" />

        <meta property="og:type" content="website" />
        <meta property="og:title" content="${title}" />
        <meta property="og:description" content="${description}" />
        <meta property="og:url" content="${url}" />
        ${image ? `<meta property="og:image" content="${image}" />` : ''}

        <meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}" />
        <meta name="twitter:title" content="${title}" />
        <meta name="twitter:description" content="${description}" />
        ${image ? `<meta name="twitter:image" content="${image}" />` : ''}${imageMetadata}

        <meta http-equiv="refresh" content="0;url=${redirect}" />
        </head>
        <body>
        <p>Redirecting to <a href="${redirect}">${redirect}</a></p>
        </body>
        </html>`;

    const responseHeaders = new Headers(headers);
    responseHeaders.set('content-type', 'text/html; charset=utf-8');
    responseHeaders.set('cache-control', 'no-store');
    responseHeaders.set('content-security-policy',
        "default-src 'none'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    responseHeaders.set('x-frame-options', 'DENY');
    responseHeaders.set('x-content-type-options', 'nosniff');
    responseHeaders.set('referrer-policy', 'no-referrer');
    responseHeaders.set('x-oem-relink-social-preview', '1');
    return new Response(request.method === 'HEAD' ? null : html, { headers: responseHeaders });
};
