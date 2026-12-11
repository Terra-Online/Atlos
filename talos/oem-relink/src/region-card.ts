import { buildSeoOgImageUrl, resolveTargetChannel, type TargetChannel } from './og-url';
import { readRegionRouteCode, regionPagePath } from '../../src/services/routing/regionRoutes.js';

export type CatalogSubregion = {
    id: string;
    name: string;
    title: string;
    description: string;
    image: string;
};

export type CatalogRegion = {
    code: string;
    key: string;
    name: string;
    title: string;
    description: string;
    image: string;
    subregions: CatalogSubregion[];
};

export type RegionCatalogs = {
    en: CatalogRegion[];
    zh: CatalogRegion[];
};

export type RegionCatalogAsset = {
    channel: TargetChannel;
    catalogs: RegionCatalogs;
    regionPages: string[];
};

export type ShareCard = {
    kind: 'region' | 'subregion';
    code: string;
    title: string;
    description: string;
    imageFile: string;
    // Filled in when the share URL should point search engines at /r/{code}/.
    canonicalPath: string | null;
};

export type RegionRewrite = {
    title: string;
    description: string;
    pageUrl: string;
    imageUrl: string | null;
    canonicalUrl: string | null;
};

type RewriterLike = {
    on(selector: string, handler: { element(element: RewriterElement): void }): RewriterLike;
};

type RewriterElement = {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    setInnerContent(value: string): void;
    remove(): void;
    onEndTag(handler: (tag: { before(html: string, options?: { html?: boolean }): void }) => void): void;
};

export const isRegionSharePath = (pathname: string): boolean =>
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/satellite' ||
    pathname === '/satellite/' ||
    pathname === '/satellite/index.html' ||
    pathname === '/layer' ||
    pathname === '/layer/' ||
    pathname === '/layer/index.html' ||
    readRegionRouteCode(pathname) !== null;

export const catalogLocale = (origin: string): keyof RegionCatalogs =>
    new URL(origin).hostname.toLowerCase().endsWith('opendfieldmap.cn') ? 'zh' : 'en';

const indexCatalog = (entries: CatalogRegion[]) => {
    const byCode = new Map(entries.map((entry) => [entry.code, entry]));
    const bySub = new Map<string, { region: CatalogRegion; sub: CatalogSubregion }>();
    for (const region of entries) {
        for (const sub of region.subregions) bySub.set(sub.id, { region, sub });
    }
    return { byCode, bySub };
};

// Query-string region links are share cards. The static /r/{code}/ pages, once
// they exist, stay the indexable documents. A region path with no extra
// place parameter is left alone so its own head is not replaced.
export function resolveShareCard(
    url: URL,
    catalogs: RegionCatalogs,
    regionPages: readonly string[] = [],
): ShareCard | null {
    if (!isRegionSharePath(url.pathname)) return null;
    const regionParam = url.searchParams.get('r')?.trim() ?? '';
    const subParam = url.searchParams.get('s')?.trim() ?? '';
    if (!regionParam && !subParam) return null;
    const pathCode = readRegionRouteCode(url.pathname);
    if (pathCode && !subParam && (!regionParam || regionParam === pathCode)) return null;

    const { byCode, bySub } = indexCatalog(catalogs[catalogLocale(url.origin)]);
    const subHit = subParam ? bySub.get(subParam) : undefined;
    const subMatches = subHit && (!regionParam || subHit.region.code === regionParam);
    const region = subMatches ? subHit.region : regionParam ? byCode.get(regionParam) : subHit?.region;
    if (!region) return null;
    const sub = subMatches ? subHit.sub : undefined;
    return {
        kind: sub ? 'subregion' : 'region',
        code: region.code,
        title: sub?.title ?? region.title,
        description: sub?.description ?? region.description,
        imageFile: sub?.image ?? region.image,
        canonicalPath: regionPages.includes(region.code) ? regionPagePath(region.code) : null,
    };
}

export function planRegionRequest(url: URL, catalogs: RegionCatalogs, regionPages: readonly string[]) {
    const pathCode = readRegionRouteCode(url.pathname);
    const alternate = url.searchParams.get('r')?.trim();
    const cleanRootQuery = (url.pathname === '/' || url.pathname === '/index.html')
        && url.searchParams.size === 1 && alternate && regionPages.includes(alternate);
    let redirect = cleanRootQuery ? new URL(regionPagePath(alternate), url).toString() : null;
    if (pathCode && regionPages.includes(pathCode) && !url.pathname.endsWith('/')) {
        const canonical = new URL(url);
        canonical.pathname = regionPagePath(pathCode);
        redirect = canonical.toString();
    }
    const notFound = Boolean(pathCode && regionPages.length && !regionPages.includes(pathCode));
    return {
        redirect,
        notFound,
        card: redirect || notFound ? null : resolveShareCard(url, catalogs, regionPages),
    };
}

export function shareRewrite(url: URL, card: ShareCard, channel = resolveTargetChannel(url.origin)): RegionRewrite {
    const canonicalPath = card.canonicalPath;
    return {
        title: card.title,
        description: card.description,
        pageUrl: url.origin + url.pathname + url.search,
        imageUrl: channel === 'prod' ? buildSeoOgImageUrl(url.origin, card.imageFile) : null,
        canonicalUrl: canonicalPath ? new URL(canonicalPath, url.origin).toString() : null,
    };
}

const escapeAttr = (value: string): string =>
    value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const seenKeys = () => ({
    description: false,
    robots: false,
    ogTitle: false,
    ogDescription: false,
    ogUrl: false,
    ogImage: false,
    ogWidth: false,
    ogHeight: false,
    twitterCard: false,
    twitterTitle: false,
    twitterDescription: false,
    twitterImage: false,
    canonical: false,
});

type Seen = ReturnType<typeof seenKeys>;

const setContent = (element: RewriterElement, value: string) => {
    element.setAttribute('content', value);
};

function rewriteMeta(element: RewriterElement, rewrite: RegionRewrite, seen: Seen) {
    const name = element.getAttribute('name');
    const property = element.getAttribute('property');
    const image = rewrite.imageUrl ?? '';
    if (!image && (name === 'twitter:image' || name === 'twitter:image:alt' || property?.startsWith('og:image'))) {
        element.remove();
        return;
    }
    if (name === 'description') {
        setContent(element, rewrite.description);
        seen.description = true;
    } else if (name === 'robots') {
        const current = element.getAttribute('content') ?? '';
        if (!current.includes('noindex')) setContent(element, 'noindex, follow');
        seen.robots = true;
    } else if (name === 'twitter:card') {
        setContent(element, image ? 'summary_large_image' : 'summary');
        seen.twitterCard = true;
    } else if (name === 'twitter:title') {
        setContent(element, rewrite.title);
        seen.twitterTitle = true;
    } else if (name === 'twitter:description') {
        setContent(element, rewrite.description);
        seen.twitterDescription = true;
    } else if (name === 'twitter:image') {
        setContent(element, image);
        seen.twitterImage = true;
    } else if (property === 'og:title') {
        setContent(element, rewrite.title);
        seen.ogTitle = true;
    } else if (property === 'og:description') {
        setContent(element, rewrite.description);
        seen.ogDescription = true;
    } else if (property === 'og:url') {
        setContent(element, rewrite.pageUrl);
        seen.ogUrl = true;
    } else if (property === 'og:image') {
        setContent(element, image);
        seen.ogImage = true;
    } else if (property === 'og:image:width') {
        setContent(element, '1200');
        seen.ogWidth = true;
    } else if (property === 'og:image:height') {
        setContent(element, '630');
        seen.ogHeight = true;
    }
}

function missingHead(rewrite: RegionRewrite, seen: Seen): string {
    const tags: string[] = [];
    const meta = (attr: string, key: string, content: string) =>
        `<meta ${attr}="${key}" content="${escapeAttr(content)}">`;
    if (!seen.description) tags.push(meta('name', 'description', rewrite.description));
    if (!seen.robots) tags.push(meta('name', 'robots', 'noindex, follow'));
    if (!seen.ogTitle) tags.push(meta('property', 'og:title', rewrite.title));
    if (!seen.ogDescription) tags.push(meta('property', 'og:description', rewrite.description));
    if (!seen.ogUrl) tags.push(meta('property', 'og:url', rewrite.pageUrl));
    if (rewrite.imageUrl) {
        if (!seen.ogImage) tags.push(meta('property', 'og:image', rewrite.imageUrl));
        if (!seen.ogWidth) tags.push(meta('property', 'og:image:width', '1200'));
        if (!seen.ogHeight) tags.push(meta('property', 'og:image:height', '630'));
        if (!seen.twitterImage) tags.push(meta('name', 'twitter:image', rewrite.imageUrl));
    }
    if (!seen.twitterCard) tags.push(meta('name', 'twitter:card', rewrite.imageUrl ? 'summary_large_image' : 'summary'));
    if (!seen.twitterTitle) tags.push(meta('name', 'twitter:title', rewrite.title));
    if (!seen.twitterDescription) tags.push(meta('name', 'twitter:description', rewrite.description));
    if (rewrite.canonicalUrl && !seen.canonical) {
        tags.push(`<link rel="canonical" href="${escapeAttr(rewrite.canonicalUrl)}">`);
    }
    return tags.join('');
}

export function attachRegionRewriter<T extends RewriterLike>(rewriter: T, rewrite: RegionRewrite): T {
    const seen = seenKeys();
    rewriter.on('title', {
        element(element) {
            element.setAttribute('data-region-meta', '');
            element.setInnerContent(rewrite.title);
        },
    });
    rewriter.on('meta', {
        element(element) {
            rewriteMeta(element, rewrite, seen);
        },
    });
    rewriter.on('link', {
        element(element) {
            if (element.getAttribute('rel') !== 'canonical' || !rewrite.canonicalUrl) return;
            element.setAttribute('href', rewrite.canonicalUrl);
            seen.canonical = true;
        },
    });
    rewriter.on('head', {
        element(element) {
            element.onEndTag((tag) => {
                const extra = missingHead(rewrite, seen);
                if (extra) tag.before(extra, { html: true });
            });
        },
    });
    return rewriter;
}
