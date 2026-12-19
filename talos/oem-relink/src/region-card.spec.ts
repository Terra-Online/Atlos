/// <reference lib="dom" />

import { describe, expect, it } from 'vitest';
import { buildSeoOgImageUrl } from './og-url';
import {
    attachRegionRewriter,
    isRegionSharePath,
    planRegionRequest,
    resolveShareCard,
    shareRewrite,
    type RegionCatalogs,
    type RegionRewrite,
} from './region-card';

function applyRegionRewrite(source: string, rewrite: RegionRewrite): string {
    const document = new DOMParser().parseFromString(source, 'text/html');
    attachRegionRewriter({
        on(selector, handler) {
            document.querySelectorAll(selector).forEach((node) => {
                handler.element({
                    getAttribute: (name) => node.getAttribute(name),
                    setAttribute: (name, value) => node.setAttribute(name, value),
                    setInnerContent: (value) => { node.textContent = value; },
                    remove: () => node.remove(),
                    onEndTag: (callback) => callback({
                        before: (markup) => node.insertAdjacentHTML('beforeend', markup),
                    }),
                });
            });
            return this;
        },
    }, rewrite);
    return document.documentElement.outerHTML;
}

const catalogs: RegionCatalogs = {
    en: [{
        code: 'WL',
        key: 'Wuling',
        name: 'Wuling',
        title: 'Wuling Map - Open Endfield Map',
        description: 'Interactive map of Wuling.',
        image: 'region-WL.jpg',
        subregions: [{
            id: 'OD',
            name: 'Old Dam',
            title: 'Old Dam - Wuling - Open Endfield Map',
            description: 'Old Dam in Wuling.',
            image: 'sub-OD.jpg',
        }],
    }, {
        code: 'VL',
        key: 'Valley_4',
        name: 'Valley IV',
        title: 'Valley IV Map - Open Endfield Map',
        description: 'Interactive map of Valley IV.',
        image: 'region-VL.jpg',
        subregions: [],
    }],
    zh: [{
        code: 'WL',
        key: 'Wuling',
        name: '武陵',
        title: '武陵地图｜终末地地图集',
        description: '武陵的终末地互动地图。',
        image: 'region-WL.jpg',
        subregions: [{
            id: 'OD',
            name: '旧坝',
            title: '旧坝-武陵｜终末地地图集',
            description: '武陵的旧坝。',
            image: 'sub-OD.jpg',
        }],
    }],
};

const shell = `<!doctype html>
<html>
<head>
<meta name="description" content="Open Endfield Map is an open-source online map for Arknights: Endfield.">
<meta property="og:type" content="website">
<meta property="og:title" content="Open Endfield Map - Arknights: Endfield Interactive Map">
<meta property="og:description" content="Open Endfield Map is an open-source online map for Arknights: Endfield.">
<meta property="og:url" content="https://opendfieldmap.org">
<meta property="og:image" content="https://opendfieldmap.org/og_preview.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Open Endfield Map - Arknights: Endfield Interactive Map">
<meta name="twitter:description" content="Open Endfield Map is an open-source online map for Arknights: Endfield.">
<meta name="twitter:image" content="https://opendfieldmap.org/og_preview.jpg">
<link rel="canonical" href="https://opendfieldmap.org/">
<title>Open Endfield Map - Arknights: Endfield Interactive Map</title>
</head>
<body><div id="root"></div></body>
</html>`;

describe('region share cards', () => {
    it('keeps Beta region metadata image-free even on a Pages preview hostname', () => {
        const url = new URL('https://preview.example.pages.dev/?r=WL&s=OD');
        const card = resolveShareCard(url, catalogs)!;
        const html = applyRegionRewrite(shell, shareRewrite(url, card, 'beta'));
        expect(html).toContain('<title data-region-meta="">Old Dam - Wuling - Open Endfield Map</title>');
        expect(html).toContain('content="noindex, follow"');
        expect(html).toContain('name="twitter:card" content="summary"');
        expect(html).not.toMatch(/(?:og|twitter):image/);
    });

    it('rewrites homepage, satellite, and layer requests that carry a region', () => {
        for (const path of ['/?r=WL&s=OD', '/satellite/?r=WL', '/layer/?s=OD']) {
            const url = new URL(path, 'https://opendfieldmap.org');
            const card = resolveShareCard(url, catalogs);
            expect(card?.title).toContain(path.includes('s=OD') ? 'Old Dam' : 'Wuling');
            expect(card?.canonicalPath).toBeNull();
        }
        expect(resolveShareCard(new URL('https://opendfieldmap.org/'), catalogs)).toBeNull();
        expect(resolveShareCard(new URL('https://opendfieldmap.org/intel/?r=WL'), catalogs)).toBeNull();
        expect(resolveShareCard(new URL('https://opendfieldmap.org/?r=NO'), catalogs)).toBeNull();
        expect(isRegionSharePath('/assets/main.js')).toBe(false);
    });

    it('keeps a mismatched subregion on the requested region', () => {
        const card = resolveShareCard(new URL('https://opendfieldmap.org/?r=VL&s=OD'), catalogs);
        expect(card).toMatchObject({ kind: 'region', code: 'VL', imageFile: 'region-VL.jpg' });
    });

    it('uses the Chinese catalog for the CN origin', () => {
        const url = new URL('https://opendfieldmap.cn/?r=WL');
        const card = resolveShareCard(url, catalogs);
        expect(card?.title).toBe('武陵地图｜终末地地图集');
        expect(buildSeoOgImageUrl(url.origin, card!.imageFile)).toBe(
            'https://cdn.opendfieldmap.cn/_dev/endfield/atlos/seo/og/oss/region-WL.jpg',
        );
        expect(buildSeoOgImageUrl('https://beta.opendfieldmap.org', 'sub-OD.jpg')).toBe(
            'https://cdn.opendfieldmap.org/_beta/endfield/atlos/seo/og/r2/sub-OD.jpg',
        );
        expect(buildSeoOgImageUrl('https://satellite.opendfieldmap.org', 'region-WL.jpg')).toBe(
            'https://cdn.opendfieldmap.org/_dev/endfield/atlos/seo/og/r2/region-WL.jpg',
        );
    });

    it('writes the region card into the first HTML response and marks the query URL noindex', () => {
        const url = new URL('https://opendfieldmap.org/?r=WL&s=OD');
        const card = resolveShareCard(url, catalogs);
        const html = applyRegionRewrite(shell, shareRewrite(url, card!));
        expect(html).toContain('<title data-region-meta="">Old Dam - Wuling - Open Endfield Map</title>');
        expect(html).toContain('name="description" content="Old Dam in Wuling."');
        expect(html).toContain('property="og:title" content="Old Dam - Wuling - Open Endfield Map"');
        expect(html).toContain('property="og:description" content="Old Dam in Wuling."');
        expect(html).toContain('property="og:url" content="https://opendfieldmap.org/?r=WL&amp;s=OD"');
        expect(html).toContain('property="og:image" content="https://cdn.opendfieldmap.org/_dev/endfield/atlos/seo/og/r2/sub-OD.jpg"');
        expect(html).toContain('property="og:image:width" content="1200"');
        expect(html).toContain('property="og:image:height" content="630"');
        expect(html).toContain('name="twitter:image" content="https://cdn.opendfieldmap.org/_dev/endfield/atlos/seo/og/r2/sub-OD.jpg"');
        expect(html).toContain('name="robots" content="noindex, follow"');
        expect(html).toContain('rel="canonical" href="https://opendfieldmap.org/"');
        expect(html).not.toContain('og_preview.jpg');
        expect(html).toContain('<div id="root"></div>');
    });

    it('redirects a clean region query and canonicalizes subregion cards to the parent', () => {
        const home = new URL('https://opendfieldmap.org/?r=WL');
        const pages = ['VL', 'WL'];
        expect(planRegionRequest(home, catalogs, pages).redirect).toBe('https://opendfieldmap.org/r/WL/');
        const dirty = new URL('https://opendfieldmap.org/?r=WL&s=OD');
        const planned = planRegionRequest(dirty, catalogs, pages);
        expect(planned.redirect).toBeNull();
        expect(planned.card).toMatchObject({ kind: 'subregion', canonicalPath: '/r/WL/' });
        const published = [...pages, 'WL/OD'];
        expect(planRegionRequest(new URL('https://opendfieldmap.org/r/WL_11/'), catalogs, published).notFound).toBe(true);
        expect(resolveShareCard(new URL('https://opendfieldmap.org/?s=WL_11'), catalogs)).toBeNull();
        expect(planRegionRequest(dirty, catalogs, published).card?.canonicalPath).toBe('/r/WL/OD/');
        expect(planRegionRequest(new URL('https://opendfieldmap.org/r/WL/OD/'), catalogs, published))
            .toEqual({ redirect: null, notFound: false, card: null });
        const html = applyRegionRewrite(shell, shareRewrite(dirty, planned.card!));
        expect(html).toContain('rel="canonical" href="https://opendfieldmap.org/r/WL/"');
        expect(html).toContain('name="robots" content="noindex, follow"');
        expect(planRegionRequest(new URL('https://opendfieldmap.org/?r=WL&c=1,2'), catalogs, pages).redirect).toBeNull();
        expect(planRegionRequest(new URL('https://opendfieldmap.org/r/NO/'), catalogs, pages).notFound).toBe(true);
        expect(planRegionRequest(new URL('https://opendfieldmap.org/r/WL/'), catalogs, pages)).toMatchObject({
            redirect: null, notFound: false, card: null,
        });
        expect(planRegionRequest(new URL('https://opendfieldmap.org/AbC1234/'), catalogs, pages).notFound).toBe(false);
        expect(planRegionRequest(home, catalogs, [])).toMatchObject({
            redirect: null, notFound: false, card: { canonicalPath: null },
        });
    });

    it('does not replace an existing noindex policy with a looser one', () => {
        const url = new URL('https://opendfieldmap.org/layer/?r=WL');
        const html = applyRegionRewrite(
            shell.replace('</head>', '<meta name="robots" content="noindex, nofollow"></head>'),
            shareRewrite(url, resolveShareCard(url, catalogs)!),
        );
        expect(html).toContain('name="robots" content="noindex, nofollow"');
        expect(html).toContain('Wuling Map - Open Endfield Map');
    });
});
