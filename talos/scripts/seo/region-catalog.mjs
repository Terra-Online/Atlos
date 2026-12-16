import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { plainRubyText } from '../../src/lib/i18n/ruby.js';
import { REGION_CODE_MAP } from '../../src/services/routing/regionRoutes.js';
import { REGION_FILE, REGION_LOCALE_DIR, ROOT } from './config.mjs';
import { readJson } from './io.mjs';
import { normalize } from './text.mjs';
import { jpegDigest } from './jpeg.mjs';

export const coverModes = ['main', 'layer', 'satellite'];
export const coverFilename = (mode, image) => mode === 'main' ? image : `${mode}-${image}`;

// Existing shared artwork remains a fallback until the corresponding mode is supplied.
export async function readCover(mode, image, parent) {
  const directory = path.resolve(ROOT, '../seo-og/regions');
  const candidates = [path.join(directory, mode, image), path.join(directory, image)];
  if (image.startsWith('sub-')) candidates.push(path.join(directory, mode, `region-${parent}.jpg`));
  for (const file of candidates) {
    try {
      return await readFile(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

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

const copyFor = (locale, name, parentName, code) => {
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
      description: code === 'WL' || code === 'VL'
        ? `Find chests and gathering spots in ${name}, ${parentName}. Use the Arknights: Endfield interactive map to track your collection progress.`
        : `${name} in ${parentName} on the interactive map for Arknights: Endfield.`,
    };
  }
  return {
    title: `${name} Map - ${SITE_NAME.en}`,
    description: code === 'WL'
      ? 'Explore the Wuling map in Arknights: Endfield. Find chests, Aurylene and resources in Wuling City, Jingyu Valley and the North Wuling Exclusion Zone.'
      : `Interactive map of ${name} in Arknights: Endfield, with its areas and collection points.`,
  };
};

async function loadAreas() {
  const lists = await Promise.all(AREA_FILES.map(readJson));
  return new Map(lists.flat().map((area) => [area.id, area]));
}

function buildLocale(locale, bundle, fallback, regionMap, areas, names) {
  const used = new Set();
  return REGION_CODES.map(([code, key]) => {
    const region = regionMap[key];
    const name = regionDisplayName(bundle, fallback, code);
    if (!name) throw new Error(`Missing ${locale} name for region ${code}`);
    const text = copyFor(locale, name, '', code);
    const subregions = (region?.subregions ?? []).map((id) => {
      const subKey = areas.get(id)?.name ?? (flatSubregion(bundle, code) ? code : null);
      if (!subKey || !/^[A-Z]{2}$/.test(subKey) || used.has(subKey)) throw new Error(`Invalid or duplicate area code for ${id}`);
      used.add(subKey);
      // Dijiang has a single area with the same name as its parent. The flat
      // locale entry uses an English label even in the Chinese source.
      const subName = code === 'DJ' ? name : subregionDisplayName(bundle, fallback, code, subKey);
      if (!subName) throw new Error(`Missing ${locale} name for subregion ${id}`);
      const subText = id === 'DJ_1' ? (locale === 'zh'
        ? { title: `${name}舰内地图｜${SITE_NAME.zh}`, description: '查看帝江号舰桥、中央环厅与生活区等舱室的位置和收集点。' }
        : { title: `${name} Interior - ${SITE_NAME.en}`, description: 'Locate the bridge, central ring, living quarters and collection points aboard OMV Dijiang.' })
        : copyFor(locale, subName, name, code);
      const entry = {
        id: subKey,
        name: subName,
        title: subText.title,
        description: subText.description,
        image: `sub-${subKey}.jpg`,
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

export async function loadRegionSource() {
  const [regionMap, areas, en, zh, ja] = await Promise.all([
    readJson(REGION_FILE),
    loadAreas(),
    readJson(path.join(REGION_LOCALE_DIR, 'en-US.json')),
    readJson(path.join(REGION_LOCALE_DIR, 'zh-CN.json')),
    readJson(path.join(REGION_LOCALE_DIR, 'ja-JP.json')),
  ]);
  const known = new Set(REGION_CODES.map(([, key]) => key));
  const actual = Object.keys(regionMap);
  if (actual.length !== known.size || actual.some((key) => !known.has(key))) {
    throw new Error(`region.json keys [${actual.join(', ')}] do not match the region catalog`);
  }
  const names = japaneseNameIndex(ja, regionMap, areas);
  const catalogs = {
    en: buildLocale('en', en, en, regionMap, areas, names),
    zh: buildLocale('zh', zh, en, regionMap, areas, names),
  };
  return { catalogs, regionMap, areas };
}

export async function buildRegionCatalogs() {
  const { catalogs } = await loadRegionSource();
  const satellite = await readJson(path.join(ROOT, 'src/data/map/satelliteCoverage.json'));
  const versions = new Map();
  for (const [locale, regions] of Object.entries(catalogs)) {
    for (const region of regions) {
      for (const entry of [region, ...region.subregions]) {
        const image = entry.image;
        const place = entry.name === region.name ? entry.name :
          locale === 'zh' ? `${region.name}「${entry.name}」` : `${entry.name}, ${region.name}`;
        entry.views = {};
        for (const mode of coverModes) {
          if (mode === 'satellite' && !satellite.regions[region.key]) continue;
          const file = coverFilename(mode, image);
          if (!versions.has(file)) {
            const cover = await readCover(mode, image, region.code);
            versions.set(file, cover ? `?v=${jpegDigest(cover).slice(0, 12)}` : '');
          }
          const url = file + versions.get(file);
          if (mode === 'main') {
            entry.image = url;
            continue;
          }
          const layer = mode === 'layer';
          entry.views[mode] = locale === 'zh' ? {
            image: url,
            title: `${place}${layer ? '分层地图' : '卫星地图'}｜${SITE_NAME.zh}`,
            description: layer ? `从三维分层视角探索${place}的地形、建筑结构和通道。` : `从卫星视角俯瞰${place}`,
          } : {
            image: url,
            title: `${place} ${layer ? 'Layers' : 'Satellite'} - ${SITE_NAME.en}`,
            description: layer ? `Explore the terrain, structures and routes of ${place} in 3D.` : `See the terrain, buildings and roads of ${place} from above in Arknights: Endfield.`,
          };
        }
      }
    }
  }
  return catalogs;
}

function japaneseNameIndex(ja, regionMap, areas) {
  const region = new Map();
  const sub = new Map();
  for (const [code, key] of REGION_CODES) {
    const name = regionDisplayName(ja, null, code);
    if (name) region.set(code, name);
    for (const id of regionMap[key]?.subregions ?? []) {
      const subName = code === 'DJ' ? name : subregionDisplayName(ja, null, code, areas.get(id)?.name);
      if (subName) sub.set(id, subName);
    }
  }
  return { region, sub };
}

// Centers for the build-time OG crops. Subregions with authored bounds use
// the same midpoint as the in-app subregion camera; the rest use the region.
export function overviewPlacements(catalog, regionMap, areas) {
  const placements = [];
  const boundsByCode = new Map(Array.from(areas.values(), (area) => [area.name, area.bounds]));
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
      const bounds = boundsByCode.get(sub.id);
      placements.push({
        id: `sub-${sub.id}`,
        parent: region.code,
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
  views: Partial<Record<'layer' | 'satellite', { title: string; description: string; image: string }>>;
  id: string;
  name: string;
  title: string;
  description: string;
  image: string;
  jaName?: string;
};

export type RegionEntry = {
  views: RegionSubregion['views'];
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

export async function writeRegionCatalogFile() {
  const catalogs = await buildRegionCatalogs();
  await writeTextIfChanged(CATALOG_FILE, renderCatalogModule(catalogs));
  return catalogs;
}

export { CATALOG_FILE };
