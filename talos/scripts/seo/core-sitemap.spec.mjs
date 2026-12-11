import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteUrl } from './config.mjs';
import { buildPointHtml } from './documents.mjs';
import { buildRegionCatalogs } from './region-catalog.mjs';
import { buildCoreSitemap, buildLlms } from './site-documents.mjs';

test('sitemap lists the homepage, intel archive, and four region pages', async () => {
    const { en } = await buildRegionCatalogs();
    const xml = buildCoreSitemap(siteUrl, true, en);
    const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
    assert.deepEqual(locs, ['/', '/intel/', '/r/VL/', '/r/WL/', '/r/DJ/', '/r/ES/'].map((route) => siteUrl + route));
    assert.equal(xml.includes('sitemap-points'), false);
    assert.equal(xml.includes('<lastmod>'), false);
    assert.equal(xml.includes('WL_11'), false);
    assert.equal(xml.includes('?r='), false);
});

test('discovery documents keep region pages when a build omits Intel', () => {
    const regions = [{ code: 'WL', name: 'Wuling' }];
    assert.deepEqual(
        [...buildCoreSitemap(siteUrl, false, regions).matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]),
        [`${siteUrl}/`, `${siteUrl}/r/WL/`],
    );
    assert.match(buildLlms(siteUrl), /\/intel\//);
    assert.doesNotMatch(buildLlms(siteUrl), /\/r\/WL\//);
    assert.doesNotMatch(buildLlms(siteUrl, false), /\/intel\//);
    assert.match(buildLlms(siteUrl, false, regions), /\[Wuling\]\([^)]*\/r\/WL\/\)/);
});

test('point pages stay self-canonical and opt out of indexing', () => {
    const html = buildPointHtml({
        documentTitle: 'Rope - Central Ring - Open Endfield Map',
        description: 'Rope near Central Ring.',
        canonicalUrl: 'https://opendfieldmap.org/0000Vuq/',
        ogImageUrl: 'https://cdn.example/0000Vuq.jpg',
        spaUrl: 'https://opendfieldmap.org/?x=0000Vuq',
    });
    assert.match(html, /name="robots" content="noindex, follow"/);
    assert.match(html, /rel="canonical" href="https:\/\/opendfieldmap.org\/0000Vuq\/"/);
    assert.match(html, /https:\/\/opendfieldmap.org\/\?x=0000Vuq/);
    assert.equal(html.includes('rel="canonical" href="https://opendfieldmap.org/"'), false);
});
