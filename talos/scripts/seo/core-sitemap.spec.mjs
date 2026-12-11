import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteUrl } from './config.mjs';
import { buildPointHtml } from './documents.mjs';
import { buildCoreSitemap, buildLlms, REGION_PAGE_PATHS } from './site-documents.mjs';

test('sitemap lists the homepage, intel archive, and four region pages', () => {
    const xml = buildCoreSitemap(siteUrl);
    const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
    assert.deepEqual(locs, [`${siteUrl}/`, `${siteUrl}/intel/`, ...REGION_PAGE_PATHS.map((path) => `${siteUrl}${path}`)]);
    assert.equal(xml.includes('sitemap-points'), false);
    assert.equal(xml.includes('<lastmod>'), false);
    assert.equal(xml.includes('WL_11'), false);
    assert.equal(xml.includes('?r='), false);
});

test('discovery documents keep region pages when a build omits Intel', () => {
    assert.deepEqual(
        [...buildCoreSitemap(siteUrl, false).matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]),
        [`${siteUrl}/`, ...REGION_PAGE_PATHS.map((path) => `${siteUrl}${path}`)],
    );
    assert.match(buildLlms(siteUrl), /\/intel\//);
    assert.match(buildLlms(siteUrl), /\/r\/WL\//);
    assert.doesNotMatch(buildLlms(siteUrl, false), /\/intel\//);
    assert.match(buildLlms(siteUrl, false), /\/r\/WL\//);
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
