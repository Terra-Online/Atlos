import { buildSeoOgImageUrl, resolveTargetChannel, type TargetChannel } from './og-url';
import { readRegionRouteCode, regionPagePath } from '../../src/services/routing/regionRoutes.js';

type Metadata = {
    title: string;
    description: string;
    image: string;
};

type Place = Metadata & {
    name: string;
    views?: Partial<Record<'layer' | 'satellite', Metadata>>;
};

export type CatalogSubregion = Place & { id: string };

export type CatalogRegion = Place & {
    code: string;
    key: string;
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

// Short links also need metadata for clean paths. Pages serves the static
// document directly for those paths in planRegionRequest.
export function resolveShareCard(
    url: URL,
    catalogs: RegionCatalogs,
    regionPages: readonly string[] = [],
): ShareCard | null {
    if (!isRegionSharePath(url.pathname)) return null;
    const regionParam = url.searchParams.get('r')?.trim() ?? '';
    const subParam = url.searchParams.get('s')?.trim() ?? '';
    const pathCode = readRegionRouteCode(url.pathname);
    const { byCode, bySub } = indexCatalog(catalogs[catalogLocale(url.origin)]);
    const [parent, area] = pathCode?.split('/') ?? [];
    const requested = regionParam || parent;
    const subHit = bySub.get(subParam || (!regionParam && area) || '');
    const subMatches = subHit && (!requested || subHit.region.code === requested);
    if (area && !regionParam && !subParam && !subMatches) return null;
    const region = subMatches ? subHit.region : byCode.get(requested);
    if (!region) return null;
    const sub = subMatches ? subHit.sub : undefined;
    const entry = sub ?? region;
    const explicit = url.searchParams.get('view') ?? url.searchParams.get('mv');
    const mode = explicit === 'map' ? 'main' : explicit === 'layers' ? 'layer' : explicit === 'satellite' ? 'satellite'
        : url.pathname.startsWith('/layer') ? 'layer' : url.pathname.startsWith('/satellite') ? 'satellite' : 'main';
    const preview = mode === 'main' ? entry : entry.views?.[mode] ?? entry;
    const subPath = sub && `${region.code}/${sub.id}`;
    const canonical = subPath && regionPages.includes(subPath) ? subPath : region.code;
    return {
        kind: sub ? 'subregion' : 'region',
        code: region.code,
        title: preview.title,
        description: preview.description,
        imageFile: preview.image,
        canonicalPath: regionPages.includes(canonical) ? regionPagePath(canonical) : null,
    };
}

export function planRegionRequest(url: URL, catalogs: RegionCatalogs, regionPages: readonly string[]) {
    const pathCode = readRegionRouteCode(url.pathname);
    const alternate = url.searchParams.get('r')?.trim();
    const cleanRootQuery = (url.pathname === '/' || url.pathname === '/index.html')
        && url.searchParams.size === 1 && alternate && /^[A-Z]{2}$/.test(alternate) && regionPages.includes(alternate);
    let redirect = cleanRootQuery ? new URL(regionPagePath(alternate), url).toString() : null;
    if (pathCode && regionPages.includes(pathCode) && !url.pathname.endsWith('/')) {
        const canonical = new URL(url);
        canonical.pathname = regionPagePath(pathCode);
        redirect = canonical.toString();
    }
    const notFound = Boolean(pathCode && regionPages.length && !regionPages.includes(pathCode));
    const staticPage = pathCode && !url.searchParams.has('s') && (!alternate || alternate === pathCode)
        && !url.searchParams.has('view') && !url.searchParams.has('mv');
    return {
        redirect,
        notFound,
        card: redirect || notFound || staticPage ? null : resolveShareCard(url, catalogs, regionPages),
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
