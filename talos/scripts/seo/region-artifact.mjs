import fs from 'node:fs/promises';
import path from 'node:path';
import { REGION_CODE_MAP, regionPagePath } from '../../src/services/routing/regionRoutes.js';
import { pathExists } from './io.mjs';

export async function readRegionArtifact(dir, channel) {
  const parents = Object.values(REGION_CODE_MAP);
  const catalogPath = path.join(dir, 'region-cards.json');
  const catalog = await pathExists(catalogPath)
    ? JSON.parse(await fs.readFile(catalogPath, 'utf8'))
    : null;
  if (catalog && (catalog.channel !== channel
    || !Array.isArray(catalog.catalogs?.en) || !Array.isArray(catalog.catalogs?.zh)
    || !Array.isArray(catalog.regionPages))) {
    throw new Error('Invalid region catalog for this release artifact.');
  }
  // Repack using the IDs shipped with this build, even if the checkout has newer map data.
  const names = new Map();
  for (const region of catalog?.catalogs.en ?? []) {
    if (!parents.includes(region.code)) throw new Error('Invalid region code in release artifact.');
    names.set(region.code, region.name);
    for (const sub of region.subregions) {
      if (!/^[A-Z]{2}_\d+$/.test(sub.id) || !sub.id.startsWith(region.code + '_')) {
        throw new Error('Invalid subregion code in release artifact.');
      }
      names.set(sub.id, sub.name);
    }
  }
  const codes = new Set([...parents, ...names.keys()]);
  const sitemapPath = path.join(dir, 'sitemap.xml');
  const sitemap = await pathExists(sitemapPath) ? await fs.readFile(sitemapPath, 'utf8') : '';
  const advertised = [...sitemap.matchAll(/\/r\/([^/<>]+)\/<\/loc>/g)].map((match) => match[1]);
  const expected = new Set([...(catalog?.regionPages ?? []), ...advertised, ...(advertised.length ? parents : [])]);
  for (const code of expected) {
    if (!codes.has(code)) throw new Error(`Unknown indexable region page ${regionPagePath(code)}`);
  }

  const pages = [];
  for (const code of codes) {
    const file = path.join(regionPagePath(code).slice(1), 'index.html');
    if (await pathExists(path.join(dir, file))) {
      pages.push({ code, file, name: names.get(code) ?? code });
    } else if (expected.has(code)) {
      throw new Error(`Missing indexable region page ${regionPagePath(code)}`);
    }
  }
  return { catalog, pages };
}
