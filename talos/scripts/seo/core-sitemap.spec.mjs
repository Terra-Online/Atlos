import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteUrl } from './config.mjs';
import { buildPointHtml } from './documents.mjs';
import { buildRegionCatalogs } from './region-catalog.mjs';
import { writeRegionPages } from './region-pages.mjs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildCoreSitemap, buildLlms } from './site-documents.mjs';

test('sitemap lists the homepage, intel archive, four regions and twenty real subregion pages', async (t) => {
    const { en } = await buildRegionCatalogs();
    const dir = await mkdtemp(path.join(tmpdir(), 'region-sitemap-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, 'index.html'), '<html><head></head><body><div id="root"></div></body></html>');
    const pages = await writeRegionPages(dir, en, { siteUrl });
    const xml = buildCoreSitemap(siteUrl, true, pages);
    const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
    assert.equal(locs.length, 26);
    assert.equal(new Set(locs).size, 26);
    for (const route of ['/', '/intel/', '/r/VL/', '/r/WL/', '/r/DJ/', '/r/ES/', '/r/WL/OD/', '/r/WL/WL/', '/r/VL/HB/']) {
        assert.ok(locs.includes(siteUrl + route));
    }
    for (const url of locs.slice(2)) {
        const doc = await readFile(path.join(dir, new URL(url).pathname, 'index.html'), 'utf8');
        assert.ok(doc.includes(`rel="canonical" href="${url}"`));
        assert.doesNotMatch(doc, /noindex/);
    }
    assert.equal(xml.includes('sitemap-points'), false);
    assert.equal(xml.includes('<lastmod>'), false);
    assert.equal(xml.includes('/layer/'), false);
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
    }, '<html><head><link rel="canonical" href="https://opendfieldmap.org/"></head><body><div id="root"></div><script type="module" src="/assets/entry.js"></script></body></html>');
    assert.match(html, /name="robots" content="noindex, follow"/);
    assert.match(html, /rel="canonical" href="https:\/\/opendfieldmap.org\/0000Vuq\/"/);
    assert.match(html, /src="\/assets\/entry\.js"/);
    assert.match(html, /id="root"/);
    assert.doesNotMatch(html, /\?x=|location\.replace|http-equiv="refresh"/);
    assert.equal(html.includes('rel="canonical" href="https://opendfieldmap.org/"'), false);
});

test('point descriptions separate qualifiers without renaming the point', () => {
    const html = buildPointHtml({
        documentTitle: '储藏箱·中级',
        description: '位于旧水坝附近的储藏箱·中级。在地图中查看。',
        canonicalUrl: 'https://opendfieldmap.cn/0000Vuq/',
        ogImageUrl: 'https://cdn.example/0000Vuq.jpg',
    }, '<html><head></head><body></body></html>');
    assert.match(html, /property="og:title" content="储藏箱·中级"/);
    assert.match(html, /property="og:description" content="位于旧水坝附近的储藏箱（中级）。在地图中查看。"/);
});
