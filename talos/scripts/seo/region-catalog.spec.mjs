import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REGION_FILE, ROOT } from './config.mjs';
import { buildRegionCatalogs, overviewPlacements, renderCatalogModule, writeTextIfChanged } from './region-catalog.mjs';

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

test('catalog covers the four regions and their subregions', async () => {
  const [catalogs, regionMap] = await Promise.all([
    buildRegionCatalogs(),
    readJson(REGION_FILE),
  ]);
  assert.deepEqual(catalogs.en.map((region) => region.code), ['VL', 'WL', 'DJ', 'ES']);
  assert.deepEqual(catalogs.zh.map((region) => region.key), ['Valley_4', 'Wuling', 'Dijiang', 'Weekraid_1']);

  const expectedIds = 'HB OP VP AQ OL PL WL JY QB MS TA SV YL EZ SF SP SM OD DJ ES'.split(' ').sort();
  assert.equal(expectedIds.length, Object.values(regionMap).flatMap((region) => region.subregions).length);
  for (const locale of [catalogs.en, catalogs.zh]) {
    const ids = locale.flatMap((region) => region.subregions.map((sub) => sub.id)).sort();
    assert.deepEqual(ids, expectedIds);
    assert.equal(ids.length, 20);
  }

  const wuling = catalogs.en.find((region) => region.code === 'WL');
  const oldDam = wuling.subregions.find((sub) => sub.id === 'OD');
  assert.equal(wuling.name, 'Wuling');
  assert.equal(wuling.title, 'Wuling Map - Open Endfield Map');
  assert.equal(oldDam.name, 'Old Dam');
  assert.equal(oldDam.title, 'Old Dam - Wuling - Open Endfield Map');
  assert.equal(oldDam.image.split('?')[0], 'sub-OD.jpg');
  assert.equal(wuling.image.split('?')[0], 'region-WL.jpg');
  assert.equal(oldDam.views.layer.image.split('?')[0], 'layer-sub-OD.jpg');
  assert.equal(wuling.views.satellite.image.split('?')[0], 'satellite-region-WL.jpg');
  assert.match(oldDam.views.layer.title, /Old Dam.*Layers/);

  const dam = catalogs.zh.find(region => region.code === 'WL').subregions.find(sub => sub.id === 'OD');
  assert.equal(dam.views.satellite.description, '从卫星视角俯瞰武陵「旧水坝」');
  assert.match(dam.views.layer.description, /武陵「旧水坝」/);
  const etchspace = catalogs.en.find((region) => region.code === 'ES');
  assert.equal(etchspace.subregions[0].name, "Valley's Aberrants");
  assert.equal(catalogs.zh.find((region) => region.code === 'WL').title, '武陵地图｜终末地地图集');
  assert.equal(catalogs.zh.find((region) => region.code === 'DJ').name, 'O.M.V.帝江号');
  for (const catalog of [catalogs.en, catalogs.zh]) {
    const ship = catalog.find((region) => region.code === 'DJ');
    assert.equal(ship.subregions[0].title.split(ship.name).length, 2);
    assert.notEqual(ship.subregions[0].description, ship.description);
    assert.equal(catalog.find((region) => region.code === 'ES').views.satellite.image.split('?')[0], 'satellite-region-ES.jpg');
  }

  const serialized = JSON.stringify(catalogs);
  assert.equal(serialized.includes('<ruby'), false);
  assert.equal(serialized.includes('<rt>'), false);
  assert.equal(wuling.jaName, '武陵');
  assert.equal(oldDam.jaName, '廃ダム');
  assert.equal(etchspace.jaName, '蝕像探索');
  assert.equal(etchspace.subregions[0].jaName, '谷地の歪');
  assert.match(renderCatalogModule(catalogs), /SEO_REGION_CATALOGS/);
});

test('overview placements keep subregion crops on that subregion', async () => {
  const [catalogs, regionMap, areas] = await Promise.all([
    buildRegionCatalogs(),
    readJson(REGION_FILE),
    readJson(path.join(ROOT, 'src/data/map/subregionData/WL.json')),
  ]);
  const areaMap = new Map(areas.map((area) => [area.id, area]));
  const placements = overviewPlacements(catalogs.en, regionMap, areaMap);
  assert.equal(placements.length, 24);
  const region = placements.find((item) => item.id === 'region-WL');
  const sub = placements.find((item) => item.id === 'sub-OD');
  assert.deepEqual(region.center, [regionMap.Wuling.initialCenter.lat, regionMap.Wuling.initialCenter.lng]);
  assert.notDeepEqual(sub.center, region.center);
  assert.equal(sub.regionKey, 'Wuling');
  assert.match(placements.map((item) => item.id).join(','), /^(?:region-[A-Z]{2}|sub-[A-Z]{2})(?:,(?:region-[A-Z]{2}|sub-[A-Z]{2}))*$/);
});

test('an unchanged catalog write does not touch the file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'atlos-region-catalog-'));
  const file = path.join(dir, 'region-catalog.generated.ts');
  assert.equal(await writeTextIfChanged(file, 'export {};\n'), true);
  const first = await stat(file);
  assert.equal(await writeTextIfChanged(file, 'export {};\n'), false);
  const second = await stat(file);
  assert.equal(second.mtimeMs, first.mtimeMs);
  assert.equal(second.ino, first.ino);
  assert.equal(await readFile(file, 'utf8'), 'export {};\n');
});
