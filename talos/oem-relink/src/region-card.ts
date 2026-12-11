import { buildSeoOgImageUrl } from './og-url';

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
    imageUrl: string;
    canonicalUrl: string | null;
};

type RewriterLike = {
    on(selector: string, handler: { element(element: RewriterElement): void }): RewriterLike;
};

type RewriterElement = {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    setInnerContent(value: string): void;
    onEndTag(handler: (tag: { before(html: string, options?: { html?: boolean }): void }) => void): void;
};

const REGION_PATH = /^\/r\/([A-Z]{2})\/?$/;

export const isRegionSharePath = (pathname: string): boolean =>
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/satellite' ||
    pathname === '/satellite/' ||
    pathname === '/satellite/index.html' ||
    pathname === '/layer' ||
    pathname === '/layer/' ||
    pathname === '/layer/index.html' ||
    REGION_PATH.test(pathname);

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
    canonical = false,
): ShareCard | null {
    if (!isRegionSharePath(url.pathname)) return null;
    const regionParam = url.searchParams.get('r')?.trim() ?? '';
    const subParam = url.searchParams.get('s')?.trim() ?? '';
    if (!regionParam && !subParam) return null;
    const pathCode = url.pathname.match(REGION_PATH)?.[1];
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
        canonicalPath: canonical ? `/r/${region.code}/` : null,
    };
}

export function cleanRegionRedirect(url: URL, catalogs: RegionCatalogs): string | null {
    if (url.pathname !== '/' && url.pathname !== '/index.html') return null;
    const names = [...url.searchParams.keys()];
    if (names.length !== 1 || names[0] !== 'r' || url.searchParams.getAll('r').length !== 1) return null;
    const code = url.searchParams.get('r')?.trim() ?? '';
    const known = catalogs[catalogLocale(url.origin)].some((region) => region.code === code);
    return known ? `${url.origin}/r/${code}/` : null;
}

export function unknownRegionPath(url: URL, catalogs: RegionCatalogs): boolean {
    const match = url.pathname.match(/^\/r\/([^/]+)\/?$/);
    if (!match) return false;
    return !catalogs[catalogLocale(url.origin)].some((region) => region.code === match[1]);
}

export function planRegionRequest(url: URL, catalogs: RegionCatalogs): {
    redirect: string | null;
    notFound: boolean;
    card: ShareCard | null;
} {
    const redirect = cleanRegionRedirect(url, catalogs);
    if (redirect) return { redirect, notFound: false, card: null };
    if (unknownRegionPath(url, catalogs)) return { redirect: null, notFound: true, card: null };
    return { redirect: null, notFound: false, card: resolveShareCard(url, catalogs, true) };
}

export function shareRewrite(url: URL, card: ShareCard): RegionRewrite {
    const canonicalPath = card.canonicalPath;
    return {
        title: card.title,
        description: card.description,
        pageUrl: url.origin + url.pathname + url.search,
        imageUrl: buildSeoOgImageUrl(url.origin, card.imageFile),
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
    if (name === 'description') {
        setContent(element, rewrite.description);
        seen.description = true;
    } else if (name === 'robots') {
        const current = element.getAttribute('content') ?? '';
        if (!current.includes('noindex')) setContent(element, 'noindex, follow');
        seen.robots = true;
    } else if (name === 'twitter:card') {
        setContent(element, 'summary_large_image');
        seen.twitterCard = true;
    } else if (name === 'twitter:title') {
        setContent(element, rewrite.title);
        seen.twitterTitle = true;
    } else if (name === 'twitter:description') {
        setContent(element, rewrite.description);
        seen.twitterDescription = true;
    } else if (name === 'twitter:image') {
        setContent(element, rewrite.imageUrl);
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
        setContent(element, rewrite.imageUrl);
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
    if (!seen.ogImage) tags.push(meta('property', 'og:image', rewrite.imageUrl));
    if (!seen.ogWidth) tags.push(meta('property', 'og:image:width', '1200'));
    if (!seen.ogHeight) tags.push(meta('property', 'og:image:height', '630'));
    if (!seen.twitterCard) tags.push(meta('name', 'twitter:card', 'summary_large_image'));
    if (!seen.twitterTitle) tags.push(meta('name', 'twitter:title', rewrite.title));
    if (!seen.twitterDescription) tags.push(meta('name', 'twitter:description', rewrite.description));
    if (!seen.twitterImage) tags.push(meta('name', 'twitter:image', rewrite.imageUrl));
    if (rewrite.canonicalUrl && !seen.canonical) {
        tags.push(`<link rel="canonical" href="${escapeAttr(rewrite.canonicalUrl)}">`);
    }
    return tags.join('');
}

export function attachRegionRewriter<T extends RewriterLike>(rewriter: T, rewrite: RegionRewrite): T {
    const seen = seenKeys();
    rewriter.on('title', {
        element(element) {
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

type TestElement = RewriterElement & {
    attrs: Record<string, string>;
    text: string;
    inserted: string;
    finish(): void;
};

const testElement = (attrs: Record<string, string> = {}, text = ''): TestElement => {
    let endHandler: ((tag: { before(html: string, options?: { html?: boolean }): void }) => void) | null = null;
    const element: TestElement = {
        attrs: { ...attrs },
        text,
        inserted: '',
        getAttribute: (name) => element.attrs[name] ?? null,
        setAttribute: (name, value) => {
            element.attrs[name] = value;
        },
        setInnerContent: (value) => {
            element.text = value;
        },
        onEndTag: (handler) => {
            endHandler = handler;
        },
        finish() {
            endHandler?.({
                before: (html) => {
                    element.inserted += html;
                },
            });
        },
    };
    return element;
};

const parseAttrs = (tag: string): Record<string, string> => {
    const attrs: Record<string, string> = {};
    for (const match of tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) attrs[match[1]] = match[2];
    return attrs;
};

const escapeText = (value: string): string =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const serializeMeta = (element: TestElement): string => {
    const attrs = Object.entries(element.attrs)
        .map(([key, value]) => `${key}="${escapeAttr(value)}"`)
        .join(' ');
    return `<meta ${attrs}>`;
};

// Drives the same handlers the Pages Function registers on HTMLRewriter.
// Node tests do not have the Workers HTMLRewriter global.
export function applyRegionRewrite(html: string, rewrite: RegionRewrite): string {
    const handlers = new Map<string, { element(element: RewriterElement): void }>();
    attachRegionRewriter({
        on(selector, handler) {
            handlers.set(selector, handler);
            return this;
        },
    }, rewrite);
    const head = testElement();
    handlers.get('head')?.element(head);
    let next = html.replace(/<title>([^<]*)<\/title>/i, () => {
        const element = testElement();
        handlers.get('title')?.element(element);
        return `<title>${escapeText(element.text)}</title>`;
    });
    next = next.replace(/<meta\b[^>]*>/gi, (tag) => {
        const element = testElement(parseAttrs(tag));
        handlers.get('meta')?.element(element);
        return serializeMeta(element);
    });
    next = next.replace(/<link\b[^>]*>/gi, (tag) => {
        const element = testElement(parseAttrs(tag));
        handlers.get('link')?.element(element);
        const attrs = Object.entries(element.attrs)
            .map(([key, value]) => `${key}="${escapeAttr(value)}"`)
            .join(' ');
        return `<link ${attrs}>`;
    });
    head.finish();
    if (head.inserted) next = next.replace(/<\/head>/i, `${head.inserted}</head>`);
    return next;
}
