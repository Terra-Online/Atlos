import fs from 'node:fs/promises';
import path from 'node:path';
import { REGION_CODE_MAP, regionPagePath } from '../../src/services/routing/regionRoutes.js';
import { pathExists } from './io.mjs';

const codes = Object.values(REGION_CODE_MAP);

export async function readRegionArtifact(dir, channel) {
  const catalogPath = path.join(dir, 'region-cards.json');
  const catalog = await pathExists(catalogPath)
    ? JSON.parse(await fs.readFile(catalogPath, 'utf8'))
    : null;
  if (catalog && (catalog.channel !== channel
    || !Array.isArray(catalog.catalogs?.en) || !Array.isArray(catalog.catalogs?.zh)
    || !Array.isArray(catalog.regionPages) || catalog.regionPages.some((code) => !codes.includes(code)))) {
    throw new Error('Invalid region catalog for this release artifact.');
  }
  const sitemapPath = path.join(dir, 'sitemap.xml');
  const sitemap = await pathExists(sitemapPath) ? await fs.readFile(sitemapPath, 'utf8') : '';
  const advertised = codes.some((code) => sitemap.includes(`${regionPagePath(code)}</loc>`));
  const expected = advertised ? codes : catalog?.regionPages ?? [];

  const pages = [];
  for (const code of codes) {
    const file = path.join(regionPagePath(code).slice(1), 'index.html');
    if (await pathExists(path.join(dir, file))) {
      pages.push({ code, file, name: catalog?.catalogs.en.find((region) => region.code === code)?.name ?? code });
    } else if (expected.includes(code)) {
      throw new Error(`Missing indexable region page ${regionPagePath(code)}`);
    }
  }
  return { catalog, pages };
}
