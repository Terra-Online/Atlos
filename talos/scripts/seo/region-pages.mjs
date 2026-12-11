import path from 'node:path';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { html } from './text.mjs';
import { htmlLang, seoOgUrlBase, SITE_NAME } from './config.mjs';

const escapeAttr = html;

// The summary is real document text for clients that read HTML. The map shell
// covers the viewport, so the addressable page still opens the interactive map.
const SUMMARY_STYLE = `<style>
body.region-page{overflow:hidden}
body.region-page #root{position:fixed;inset:0}
.region-summary{box-sizing:border-box;max-width:42rem;margin:0;padding:1.5rem;font-family:sans-serif;line-height:1.5}
</style>`;

function replaceNamedMeta(source, attr, key, value) {
  const escaped = escapeAttr(value);
  const after = new RegExp(`(<meta\\s+${attr}=(["'])${key}\\2\\s+content=(["']))[^"']*(["'])`, 'i');
  if (after.test(source)) return source.replace(after, `$1${escaped}$4`);
  const before = new RegExp(`(<meta\\s+content=(["']))[^"']*(["']\\s+${attr}=(["'])${key}\\4)`, 'i');
  if (before.test(source)) return source.replace(before, `$1${escaped}$3`);
  return source.replace(/<\/head>/i, `<meta ${attr}="${key}" content="${escaped}"></head>`);
}

function replaceTitle(source, title) {
  const next = `<title>${html(title)}</title>`;
  return /<title>[^<]*<\/title>/i.test(source)
    ? source.replace(/<title>[^<]*<\/title>/i, next)
    : source.replace(/<\/head>/i, `${next}</head>`);
}

function replaceCanonical(source, url) {
  const escaped = escapeAttr(url);
  const pattern = /(<link\s+rel=(["'])canonical\2[^>]*href=(["']))[^"']*(["'])/i;
  if (pattern.test(source)) return source.replace(pattern, `$1${escaped}$4`);
  return source.replace(/<\/head>/i, `<link rel="canonical" href="${escaped}"></head>`);
}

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
        { '@type': 'ListItem', position: 2, name: region.name, item: pageUrl },
      ],
    },
  };
}

function summary(region, regions, siteUrl, includeIntel) {
  const areas = region.subregions.map((sub) => {
    const ja = sub.jaName && sub.jaName !== sub.name
      ? ` (<span lang="ja">${html(sub.jaName)}</span>)`
      : '';
    return `<li>${html(sub.name)}${ja}</li>`;
  }).join('');
  const japanese = region.jaName && region.jaName !== region.name
    ? `<p lang="ja">${html(region.jaName)}</p>`
    : '';
  const siblings = regions
    .filter((entry) => entry.code !== region.code)
    .map((entry) => `<a href="${html(`${siteUrl}/r/${entry.code}/`)}">${html(entry.name)}</a>`)
    .join(' · ');
  const intel = includeIntel ? ` · <a href="${html(`${siteUrl}/intel/`)}">Intel Archive</a>` : '';
  const heading = region.title.replace(/ - Open Endfield Map$/, '').replace(/｜终末地地图集$/, '');
  return `<article class="region-summary">
<h1>${html(heading)}</h1>
<p>${html(region.description)}</p>
${japanese}
<h2>Areas</h2>
<ul>${areas}</ul>
<nav><a href="${html(`${siteUrl}/`)}">Open Endfield Map</a>${intel}${siblings ? ` · ${siblings}` : ''}</nav>
</article>`;
}

export function buildRegionPage(shell, region, { siteUrl, regions, includeIntel = true }) {
  const pageUrl = `${siteUrl}/r/${region.code}/`;
  const imageUrl = `${seoOgUrlBase}/${region.image}`;
  // Vite's relative ./assets/ URLs resolve under /r/{code}/. Root-absolute
  // and CDN-absolute URLs are left as they are.
  let page = shell.replace(/((?:src|href)=")\.\/assets\//g, '$1/assets/');
  page = replaceTitle(page, region.title);
  page = replaceNamedMeta(page, 'name', 'description', region.description);
  page = replaceNamedMeta(page, 'property', 'og:title', region.title);
  page = replaceNamedMeta(page, 'property', 'og:description', region.description);
  page = replaceNamedMeta(page, 'property', 'og:url', pageUrl);
  page = replaceNamedMeta(page, 'property', 'og:image', imageUrl);
  page = replaceNamedMeta(page, 'property', 'og:image:width', '1200');
  page = replaceNamedMeta(page, 'property', 'og:image:height', '630');
  page = replaceNamedMeta(page, 'name', 'twitter:title', region.title);
  page = replaceNamedMeta(page, 'name', 'twitter:description', region.description);
  page = replaceNamedMeta(page, 'name', 'twitter:image', imageUrl);
  page = replaceNamedMeta(page, 'name', 'twitter:card', 'summary_large_image');
  page = replaceCanonical(page, pageUrl);
  page = page.replace(/<\/head>/i, `${SUMMARY_STYLE}<script type="application/ld+json">${JSON.stringify(jsonLd(region, pageUrl, siteUrl))}</script></head>`);
  page = page.replace(/<body([^>]*)>/i, (full, attrs) => (
    /\bclass=/.test(attrs) ? full : `<body class="region-page"${attrs}>`
  ));
  page = page.replace(/<body[^>]*>/i, (open) => `${open}${summary(region, regions, siteUrl, includeIntel)}`);
  return page;
}

export async function writeRegionPages(outDir, regions, siteUrl, includeIntel = true) {
  const shellPath = path.join(outDir, 'index.html');
  let shell = '';
  try {
    shell = await readFile(shellPath, 'utf8');
  } catch {
    return 0;
  }
  // The source template is not a built document. Wait for the Vite shell.
  if (!shell || shell.includes('<%')) return 0;
  for (const region of regions) {
    const directory = path.join(outDir, 'r', region.code);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'index.html'), buildRegionPage(shell, region, {
      siteUrl, regions, includeIntel,
    }));
  }
  return regions.length;
}
