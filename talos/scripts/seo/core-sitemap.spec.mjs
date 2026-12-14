import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteUrl } from './config.mjs';
import { buildPointHtml } from './documents.mjs';
import { buildCoreSitemap, buildLlms } from './site-documents.mjs';

test('sitemap lists the homepage and intel archive only', () => {
    const xml = buildCoreSitemap(siteUrl);
    const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
    assert.deepEqual(locs, [`${siteUrl}/`, `${siteUrl}/intel/`]);
    assert.equal(xml.includes('sitemap-points'), false);
    assert.equal(xml.includes('<lastmod>'), false);
});

test('discovery documents list only the homepage for a build that omits Intel', () => {
    assert.deepEqual([...buildCoreSitemap(siteUrl, false).matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]), [`${siteUrl}/`]);
    assert.match(buildLlms(siteUrl), /\/intel\//);
    assert.doesNotMatch(buildLlms(siteUrl, false), /\/intel\//);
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
