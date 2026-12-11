import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { plainRubyText } from '../../src/lib/i18n/ruby.js';
import { REGION_CODE_MAP } from '../../src/services/routing/regionRoutes.js';
import { REGION_FILE, REGION_LOCALE_DIR, ROOT } from './config.mjs';
import { readJson } from './io.mjs';
import { normalize } from './text.mjs';

// Stable public codes. These are the share-card and /r/{code}/ identifiers.
// They are not the 7-character point tokens.
const REGION_CODES = Object.entries(REGION_CODE_MAP).map(([key, code]) => [code, key]);

const SITE_NAME = {
  en: 'Open Endfield Map',
  zh: '终末地地图集',
};

const CATALOG_FILE = path.resolve(ROOT, 'oem-relink/src/region-catalog.generated.ts');
const AREA_FILES = ['VL', 'WL'].map((code) => path.resolve(ROOT, `src/data/map/subregionData/${code}.json`));

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const plainName = (value) => {
  if (typeof value !== 'string') return '';
  return plainRubyText(normalize(value));
};

const flatSubregion = (bundle, code) => {
  const sub = bundle?.[code]?.sub;
  return isObject(sub) && isObject(sub.site) && typeof sub.name === 'string';
};

const regionDisplayName = (bundle, fallback, code) =>
  plainName(bundle?.[code]?.main) || plainName(fallback?.[code]?.main);

const subregionDisplayName = (bundle, fallback, code, subKey) => {
  const read = (source) => {
    const sub = source?.[code]?.sub;
    if (!isObject(sub)) return '';
    if (flatSubregion(source, code)) return plainName(sub.name);
    return plainName(sub?.[subKey]?.name);
  };
  return read(bundle) || read(fallback);
};

const copyFor = (locale, name, parentName) => {
  if (locale === 'zh') {
    if (parentName) {
      return {
        title: `${name}-${parentName}｜${SITE_NAME.zh}`,
        description: `${parentName}的${name}。在终末地地图集中查看该区域的互动地图与收集点。`,
      };
    }
    return {
      title: `${name}地图｜${SITE_NAME.zh}`,
      description: `${name}的终末地互动地图，可查看该区域的分区与收集点。`,
    };
  }
  if (parentName) {
    return {
      title: `${name} - ${parentName} - ${SITE_NAME.en}`,
      description: `${name} in ${parentName} on the interactive map for Arknights: Endfield.`,
    };
  }
  return {
    title: `${name} Map - ${SITE_NAME.en}`,
    description: `Interactive map of ${name} in Arknights: Endfield, with its areas and collection points.`,
  };
};

async function loadAreas() {
  const lists = await Promise.all(AREA_FILES.map(readJson));
  return new Map(lists.flat().map((area) => [area.id, area]));
}

function buildLocale(locale, bundle, fallback, regionMap, areas, names) {
  return REGION_CODES.map(([code, key]) => {
    const region = regionMap[key];
    const name = regionDisplayName(bundle, fallback, code);
    if (!name) throw new Error(`Missing ${locale} name for region ${code}`);
    const text = copyFor(locale, name, '');
    const subregions = (region?.subregions ?? []).map((id) => {
      const subKey = areas.get(id)?.name;
      const subName = subregionDisplayName(bundle, fallback, code, subKey);
      if (!subName) throw new Error(`Missing ${locale} name for subregion ${id}`);
      const subText = copyFor(locale, subName, name);
      const entry = {
        id,
        name: subName,
        title: subText.title,
        description: subText.description,
        image: `sub-${id}.jpg`,
      };
      const jaName = names?.sub.get(id);
      if (jaName) entry.jaName = jaName;
      return entry;
    });
    const entry = {
      code,
      key,
      name,
      title: text.title,
      description: text.description,
      image: `region-${code}.jpg`,
      subregions,
    };
    const jaName = names?.region.get(code);
    if (jaName) entry.jaName = jaName;
    return entry;
  });
}

// Japanese names are optional. Callers that have not turned them on still
// receive the English and Chinese catalogs the share cards use.
export async function loadRegionSource({ japaneseNames = false } = {}) {
  const [regionMap, areas, en, zh, ja] = await Promise.all([
    readJson(REGION_FILE),
    loadAreas(),
    readJson(path.join(REGION_LOCALE_DIR, 'en-US.json')),
    readJson(path.join(REGION_LOCALE_DIR, 'zh-CN.json')),
    japaneseNames ? readJson(path.join(REGION_LOCALE_DIR, 'ja-JP.json')) : null,
  ]);
  const known = new Set(REGION_CODES.map(([, key]) => key));
  const actual = Object.keys(regionMap);
  if (actual.length !== known.size || actual.some((key) => !known.has(key))) {
    throw new Error(`region.json keys [${actual.join(', ')}] do not match the region catalog`);
  }
  const names = ja ? japaneseNameIndex(ja, en, regionMap, areas) : null;
  const catalogs = {
    en: buildLocale('en', en, en, regionMap, areas, names),
    zh: buildLocale('zh', zh, en, regionMap, areas, names),
  };
  return { catalogs, regionMap, areas };
}

export async function buildRegionCatalogs(options) {
  const { catalogs } = await loadRegionSource(options);
  return catalogs;
}

function japaneseNameIndex(ja, en, regionMap, areas) {
  const region = new Map();
  const sub = new Map();
  for (const [code, key] of REGION_CODES) {
    const name = regionDisplayName(ja, en, code);
    if (name) region.set(code, name);
    for (const id of regionMap[key]?.subregions ?? []) {
      const subName = subregionDisplayName(ja, en, code, areas.get(id)?.name);
      if (subName) sub.set(id, subName);
    }
  }
  return { region, sub };
}

// Centers for the build-time OG crops. Subregions with authored bounds use
// the same midpoint as the in-app subregion camera; the rest use the region.
export function overviewPlacements(catalog, regionMap, areas) {
  const placements = [];
  for (const region of catalog) {
    const mapRegion = regionMap[region.key];
    const regionCenter = [mapRegion.initialCenter.lat, mapRegion.initialCenter.lng];
    placements.push({
      id: `region-${region.code}`,
      regionKey: region.key,
      center: regionCenter,
      image: region.image,
    });
    for (const sub of region.subregions) {
      const bounds = areas.get(sub.id)?.bounds;
      placements.push({
        id: `sub-${sub.id}`,
        regionKey: region.key,
        center: bounds ? boundsCenter(mapRegion, bounds) : regionCenter,
        image: sub.image,
      });
    }
  }
  return placements;
}

function boundsCenter(region, bounds) {
  const [[x1, y1], [x2, y2]] = bounds;
  const scale = 2 ** region.coordZoom;
  return [-(y1 + y2) / (2 * scale), (x1 + x2) / (2 * scale)];
}

export function renderCatalogModule(catalogs) {
  return `// Generated by scripts/seo/region-catalog.mjs. Do not edit.
export type RegionSubregion = {
  id: string;
  name: string;
  title: string;
  description: string;
  image: string;
  jaName?: string;
};

export type RegionEntry = {
  code: string;
  key: string;
  name: string;
  title: string;
  description: string;
  image: string;
  jaName?: string;
  subregions: RegionSubregion[];
};

export type RegionCatalogLocale = 'en' | 'zh';

export const SEO_REGION_CATALOGS: Record<RegionCatalogLocale, RegionEntry[]> = ${JSON.stringify(catalogs, null, 2)};
`;
}

export async function writeTextIfChanged(file, contents) {
  let current = null;
  try {
    current = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (current === contents) return false;
  await writeFile(file, contents);
  return true;
}

export async function writeRegionCatalogFile(options) {
  const catalogs = await buildRegionCatalogs(options);
  await writeTextIfChanged(CATALOG_FILE, renderCatalogModule(catalogs));
  return catalogs;
}

export { CATALOG_FILE };
