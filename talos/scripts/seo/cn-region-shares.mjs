import fs from 'node:fs/promises';
import path from 'node:path';
import { regionPagePath } from '../../src/services/routing/regionRoutes.js';
import { pathExists, readJson } from './io.mjs';
import { seoOgUrlBase, siteUrl } from './config.mjs';
import { writeRegionHead } from './region-html.mjs';

const shells = [
  ['map', '/', 'index.html'],
  ['satellite', '/satellite/', 'satellite/index.html'],
  ['layer', '/layer/', 'layer/index.html'],
];

async function writeShares(distDir) {
  const catalogPath = path.join(distDir, 'region-cards.json');
  if (!(await pathExists(catalogPath))) return;
  const { catalogs, regionPages } = await readJson(catalogPath);
  const outputDir = path.join(distDir, 'seo/region-shares');
  await fs.mkdir(outputDir, { recursive: true });
  for (const [name, pathname, file] of shells) {
    const shellPath = path.join(distDir, file);
    if (!(await pathExists(shellPath))) continue;
    const shell = (await fs.readFile(shellPath, 'utf8'))
      .replace(/((?:src|href)=["'])\.\//g, `$1${pathname}`);
    const dir = path.join(outputDir, name);
    await fs.mkdir(dir, { recursive: true });
    for (const region of catalogs.zh) {
      const entries = [[`region-${region.code}`, `r=${region.code}`, region],
        ...region.subregions.map((sub) => [`sub-${sub.id}`, `r=${region.code}&s=${sub.id}`, sub])];
      for (const [id, query, place] of entries) {
        const code = place.id && regionPages.includes(place.id) ? place.id : region.code;
        const canonicalUrl = regionPages.includes(code) ? siteUrl + regionPagePath(code) : undefined;
        const entry = place.views?.[name] ?? place;
        await fs.writeFile(path.join(dir, `${id}.html`), writeRegionHead(shell, {
          title: entry.title,
          description: entry.description,
          pageUrl: `${siteUrl}${pathname}?${query}`,
          imageUrl: `${seoOgUrlBase}/${entry.image}`,
          canonicalUrl,
          noindex: true,
        }));
      }
    }
  }
}

await writeShares(process.argv[2]);
