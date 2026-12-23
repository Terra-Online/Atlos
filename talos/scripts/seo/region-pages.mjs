import path from 'node:path';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { regionPagePath } from '../../src/services/routing/regionRoutes.js';
import { html } from './text.mjs';
import { htmlLang, seoOgUrlBase, SITE_NAME } from './config.mjs';
import { writeRegionHead } from './region-html.mjs';

function jsonLd(region, pageUrl, siteUrl) {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: region.title,
    description: region.description,
    url: pageUrl,
    inLanguage: htmlLang,
    ...(region.jaName && region.jaName !== region.name ? { alternateName: region.jaName } : {}),
    isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: `${siteUrl}/` },
    breadcrumb: {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Open Endfield Map', item: `${siteUrl}/` },
        ...(region.parent ? [{ '@type': 'ListItem', position: 2, name: region.parent.name,
          item: siteUrl + regionPagePath(region.parent.code) }] : []),
        { '@type': 'ListItem', position: region.parent ? 3 : 2, name: region.name, item: pageUrl },
      ],
    },
  };
}

const isChinese = htmlLang.startsWith('zh');
const overviewLabel = isChinese ? '区域概览' : 'Region overview';

function summary(region, regions, siteUrl, includeIntel) {
  const alternate = (entry, tag) => entry.jaName && entry.jaName !== entry.name
    ? `<${tag} lang="ja">${html(entry.jaName)}</${tag}>`
    : '';
  const areas = region.subregions.map((sub) => {
    const japanese = alternate(sub, 'span');
    return `<li><a href="${regionPagePath(`${region.code}/${sub.id}`)}">${html(sub.name)}</a>${japanese ? ` (${japanese})` : ''}</li>`;
  }).join('');
  const siblings = regions
    .filter((entry) => !entry.parent && entry.code !== (region.parent?.code ?? region.code))
    .map((entry) => `<a href="${html(siteUrl + regionPagePath(entry.code))}">${html(entry.name)}</a>`)
    .join(' · ');
  const intel = includeIntel ? `<span data-region-intel> · <a href="${html(`${siteUrl}/intel/`)}">${isChinese ? '档案' : 'Intel Archive'}</a></span>` : '';
  const heading = region.title.replace(/ - Open Endfield Map$/, '').replace(/｜终末地地图集$/, '');
  return `<h1>${html(heading)}</h1>
<p>${html(region.description)}</p>
${alternate(region, 'p')}
${region.parent ? `<p><a href="${regionPagePath(region.parent.code)}">${html(region.parent.name)}</a></p>`
    : `<h2>${isChinese ? '分区' : 'Areas'}</h2><ul>${areas}</ul>`}
<nav><a href="#root">${isChinese ? '返回地图' : 'Back to map'}</a> · <a href="${html(`${siteUrl}/`)}">Open Endfield Map</a>${intel}${siblings ? ` · ${siblings}` : ''}</nav>`;
}

export function buildRegionPage(shell, region, { siteUrl, regions, includeIntel = true, channel = 'prod' }) {
  const pageUrl = siteUrl + regionPagePath(region.code);
  const imageUrl = channel === 'prod' ? `${seoOgUrlBase}/${region.image}` : null;
  // The sitemap documents live below the root shell. Keep its scripts,
  // manifest and icons resolvable at every depth.
  let page = shell.replace(/((?:src|href)=["'])\.\//g, '$1/');
  page = writeRegionHead(page, {
    title: region.title, description: region.description, pageUrl, imageUrl,
    canonicalUrl: pageUrl, noindex: channel === 'beta',
  });
  const structuredData = JSON.stringify(jsonLd(region, pageUrl, siteUrl)).replace(/</g, '\\u003c');
  page = page.replace(/<\/head>/i, () => `<script type="application/ld+json">${structuredData}</script></head>`);
  page = page.replace(/<body\b/i, '<body data-region-page');
  const templates = regions.map((entry) => `<template id="region-summary-${entry.code}" data-title="${html(entry.title)}">${summary(entry, regions, siteUrl, includeIntel)}</template>`);
  page = page.replace(/<\/body>/i, () => `<a class="region-summary-link" href="#region-summary">${overviewLabel}</a>
<article id="region-summary" tabindex="-1" data-region="${region.code}">${summary(region, regions, siteUrl, includeIntel)}</article>
${templates.join('\n')}</body>`);
  return page;
}

export async function writeRegionPages(outDir, regions, options) {
  const shellPath = path.join(outDir, 'index.html');
  let shell = '';
  try {
    shell = await readFile(shellPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
  // The source template is not a built document. Wait for the Vite shell.
  if (!shell || shell.includes('<%')) return [];
  const pages = regions.flatMap((parent) => [parent, ...parent.subregions.map((sub) => ({
    ...sub, code: `${parent.code}/${sub.id}`, parent, subregions: [],
  }))]);
  for (const region of pages) {
    const directory = path.join(outDir, regionPagePath(region.code).slice(1));
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'index.html'), buildRegionPage(shell, region, {
      ...options, regions: pages,
    }));
  }
  return pages;
}
