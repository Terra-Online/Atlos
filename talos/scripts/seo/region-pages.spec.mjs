import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRegionPage } from './region-pages.mjs';

const regions = [
  {
    code: 'WL', key: 'Wuling', name: 'Wuling',
    title: 'Wuling Map - Open Endfield Map',
    description: 'Interactive map of Wuling in Arknights: Endfield, with its areas and collection points.',
    image: 'region-WL.jpg',
    subregions: [{ id: 'WL_11', name: 'Old Dam', title: '', description: '', image: 'sub-WL_11.jpg' }],
  },
  {
    code: 'VL', key: 'Valley_4', name: 'Valley IV',
    title: 'Valley IV Map - Open Endfield Map',
    description: 'Interactive map of Valley IV.',
    image: 'region-VL.jpg',
    subregions: [],
  },
];

const shell = `<!doctype html>
<html>
<head>
<meta name="description" content="Home description">
<meta property="og:title" content="Home">
<meta property="og:description" content="Home description">
<meta property="og:url" content="https://opendfieldmap.org">
<meta property="og:image" content="https://opendfieldmap.org/og_preview.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Home">
<meta name="twitter:description" content="Home description">
<meta name="twitter:image" content="https://opendfieldmap.org/og_preview.jpg">
<link rel="canonical" href="https://opendfieldmap.org/">
<title>Home</title>
<script type="module" src="./assets/index.js"></script>
<link rel="stylesheet" href="./assets/index.css">
<link rel="manifest" href="./manifest.json">
<link rel="icon" href="./favicon.svg">
</head>
<body>
<div id="root"></div>
</body>
</html>`;

test('region pages are indexable, self-canonical, and carry visible text', () => {
  const page = buildRegionPage(shell, regions[0], {
    siteUrl: 'https://opendfieldmap.org',
    regions,
    includeIntel: true,
  });
  assert.match(page, /<title data-region-meta>Wuling Map - Open Endfield Map<\/title>/);
  assert.match(page, /rel="canonical" href="https:\/\/opendfieldmap\.org\/r\/WL\/"/);
  assert.match(page, /property="og:url" content="https:\/\/opendfieldmap\.org\/r\/WL\/"/);
  assert.match(page, /property="og:image" content="https:\/\/cdn\.opendfieldmap\.org\/_dev\/endfield\/atlos\/seo\/og\/r2\/region-WL\.jpg"|property="og:image" content="[^"]+\/region-WL\.jpg"/);
  assert.match(page, /<h1>Wuling Map<\/h1>/);
  assert.match(page, /<li><a href="\/r\/WL_11\/">Old Dam<\/a><\/li>/);
  assert.match(page, /href="https:\/\/opendfieldmap\.org\/r\/VL\/"/);
  assert.match(page, /href="https:\/\/opendfieldmap\.org\/intel\/"/);
  assert.match(page, /"@type":"WebPage"/);
  assert.match(page, /"@type":"BreadcrumbList"/);
  assert.match(page, /<div id="root"><\/div>/);
  assert.match(page, /<a class="region-summary-link" href="#region-summary">/);
  assert.match(page, /id="region-summary" tabindex="-1" data-region="WL"/);
  assert.match(page, /src="\/assets\/index\.js"/);
  assert.match(page, /href="\/assets\/index\.css"/);
  assert.match(page, /href="\/manifest\.json"/);
  assert.match(page, /href="\/favicon\.svg"/);
  assert.equal(page.includes('./assets/'), false);
  assert.equal(page.includes('noindex'), false);
  assert.equal(page.includes('hreflang'), false);
  const withJapanese = buildRegionPage(shell, {
    ...regions[0],
    jaName: '武陵',
    subregions: [{ ...regions[0].subregions[0], jaName: '廃ダム' }],
  }, { siteUrl: 'https://opendfieldmap.org', regions, includeIntel: true });
  assert.match(withJapanese, /<p lang="ja">武陵<\/p>/);
  assert.match(withJapanese, /<span lang="ja">廃ダム<\/span>/);
  assert.match(withJapanese, /"alternateName":"武陵"/);
  assert.equal(withJapanese.includes('hreflang'), false);
  assert.equal(withJapanese.includes('rel="alternate"'), false);
  assert.doesNotMatch(page, /rel="canonical" href="[^"]*WL_11/);
  assert.equal(page.includes('og_preview.jpg'), false);
});

test('Beta documents are noindex and omit region preview images', () => {
  const page = buildRegionPage(shell, regions[0], { siteUrl: 'https://beta.opendfieldmap.org', regions, channel: 'beta' });
  assert.match(page, /name="robots" content="noindex, follow"/);
  assert.match(page, /name="twitter:card" content="summary"/);
  assert.doesNotMatch(page, /og:image|twitter:image|og_preview.jpg/);
});
