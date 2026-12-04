import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteUrl } from './config.mjs';
import { buildCoreSitemap, buildPointHtml } from './documents.mjs';

test('sitemap lists the homepage and intel archive only', () => {
    const xml = buildCoreSitemap('2026-12-04');
    const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
    assert.deepEqual(locs, [`${siteUrl}/`, `${siteUrl}/intel/`]);
    assert.equal(xml.includes('sitemap-points'), false);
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
