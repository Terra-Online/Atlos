// Refresh a previously exported Wuling preview without changing the shared native archives.
import { hash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createServer } from 'vite';
import { canonicalPointId } from '../src/data/marker/pointId.ts';
import { loadEffectiveMarkers, readManualOverrides } from './marker-data.mjs';
import { localFile } from './world-cdn.mjs';
import { selectScene } from './world-scene.mjs';

const scenes = 'map02,indie_dg005,indie_dg007,indie_dg016';
const commands = new URL('../.cache/noclip/apps/noclip/packer/src/commands/', import.meta.url);
const command = (name) => import(new URL(name + '.ts', commands));
const [input, output] = process.argv.slice(2);
if (!input || !output || process.argv.length !== 4)
    throw new Error('Usage: world-wuling.mjs <v7 preview> <output directory>');

const root = await realpath(input);
const read = async (file) => JSON.parse(await readFile(await localFile(root, file), 'utf8'));
const source = await read('index.json');
if (source.release !== basename(root) || source.framing?.version !== 7 || source.delivery)
    throw new Error('Use a verified native v7 preview before CDN packaging');
const { run: check } = await command('oem-check');
await check([root]);
const { catalog, companions } = await selectScene(source, scenes, read);
const routes = companions.get(catalog.navigation).routes;
const markers = (await loadEffectiveMarkers()).filter((m) => m.subregId.startsWith('WL_'));
const markerById = new Map(markers.map((m) => [m.id, m]));
const overrides = new Map((await readManualOverrides()).map((m) => [m.id, m]));
const types = JSON.parse(await readFile('src/data/marker/type.json', 'utf8'));

// Use the map's own scene profiles (two subregions have both indoor and outdoor levels).
const server = await createServer({
    configFile: false,
    resolve: { alias: { '@': resolve('src') } },
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true },
});
const { convertMapMarkerToEFGamePosition, convertEFPosition } = await server
    .ssrLoadModule('/src/services/endfield/locatorTransform.ts')
    .finally(() => server.close());
const position = (marker, scene, level) => {
    const { mode } = convertEFPosition({ mapId: scene, levelId: level, pos: { x: 0, y: 0, z: 0 }, isOnline: true });
    const { x, y, z } = convertMapMarkerToEFGamePosition(marker, 'Wuling', mode);
    return [x, y, z];
};

for (const [region, file] of Object.entries(catalog.files)) {
    const partition = companions.get(file);
    partition.points = partition.points.filter((p) => {
        const marker = markerById.get(p.id);
        const override = overrides.get(p.id);
        if (override?.op === 'delete' || canonicalPointId(p.id) !== p.id || p.source.kind === 'marker') {
            delete catalog.pointIndex[p.id];
            delete catalog.pointScenes[p.id];
            return false;
        }
        if (marker?.subregId !== region || /^680000000\d{2}$/.test(p.id))
            throw new Error('Unexpected Wuling placement or reserved ID collision: ' + p.id);
        p.tier = marker.tier;
        if (override?.pos) {
            p.position = position(marker, p.scene, p.level);
            delete p.view;
        }
        return true;
    });

    // The 68… bosses are map destinations, not client entity IDs. They must
    // never inherit another entity's activation, locks or quest presets.
    for (const marker of markers) {
        const { id, type, tier, subregId } = marker;
        if (subregId !== region || Object.hasOwn(catalog.pointIndex, id)) continue;
        if (!/^680000000\d{2}$/.test(id) || types[type]?.category.sub !== 'boss')
            throw new Error('Missing client placement: ' + id);
        const [route, duplicate] = routes.filter((r) => r.subregion === region && r.scene === 'map02');
        if (!route || duplicate) throw new Error('Ambiguous outdoor level for ' + region);
        const { scene, level } = route;
        partition.points.push({
            id, scene, level, region: 'Wuling', subregion: region, tier,
            position: position(marker, scene, level),
            condition: null, locks: [], drivers: [], unknown: ['npc-activation'],
            presets: [{ id: 'default', label: 'Viewer defaults', picks: {}, satisfies: true }],
            source: { path: 'src/data/marker/data/' + region + '.json', kind: 'marker', createState: null },
        });
        catalog.pointIndex[id] = region;
        catalog.pointScenes[id] = scene;
    }
}
if (markers.length !== markerById.size || markers.some((m) => catalog.pointIndex[m.id] !== m.subregId))
    throw new Error('Incomplete or duplicate Wuling markers');

const { readCore } = await command('oem');
const { checkBoot } = await command('oem-boot');
const { writeJson } = await command('oem-release');
const { run: bake } = await command('oem-views');
await mkdir(output, { recursive: true });
const parent = await realpath(output);
if (parent === root || parent.startsWith(root + sep)) throw new Error('Keep the source immutable');
const temp = await mkdtemp(join(parent, '.wuling-'));
try {
    const stage = join(temp, 'preview');
    for (const [name, entry] of Object.entries(catalog.packages)) {
        if (entry.path !== 'packages/' + name + '/') throw new Error('Unexpected package directory');
        const dir = join(root, entry.path);
        const core = await readCore(dir);
        if (core.subset || core.maxTextureSize || core.generation !== entry.generation)
            throw new Error('Expected a complete scene: ' + name);
        const { info } = await checkBoot(dir, entry.coreSha256, entry.bootSha256);
        const paths = core.archives.map((ar) => ar.name);
        paths.push('core.czar.br', 'boot.czar', 'boot.czar.br');
        for (const key of ['layer', 'clothPages', 'colours', 'surfaces', 'probes'])
            if (info[key]) paths.push(info[key].name);
        for (const file of paths) {
            const original = await localFile(root, entry.path + file);
            const target = join(stage, entry.path, file);
            await mkdir(dirname(target), { recursive: true });
            await link(original, target);
        }
    }
    const save = async (index) => {
        for (const [path, record] of companions)
            await writeJson(join(stage, path), { ...record, release: index.release });
        await writeJson(join(stage, 'index.json'), index);
    };
    const pending = Object.values(catalog.files).flatMap((file) =>
        companions.get(file).points.filter((p) => !p.view?.clear));
    if (pending.length) {
        const cache = join(temp, 'views');
        const initial = { ...catalog };
        delete initial.framing;
        await save(initial);
        await bake([stage, '-o', temp, '--cache', cache, '--preview', '--points', pending.map((p) => p.id).join(',')]);
        const checkpoints = new Map();
        for (const p of pending) {
            const path = join(cache, p.scene + '-' + p.subregion + '.json');
            if (!checkpoints.has(path)) checkpoints.set(path, JSON.parse(await readFile(path, 'utf8')));
            const view = checkpoints.get(path)[p.id];
            if (!view || (p.view && p.view.key !== view.key)) throw new Error('View key mismatch: ' + p.id);
            if (!p.view || view.clear) p.view = view;
        }
    }
    catalog.framing.points = markers.length;
    catalog.release = hash('sha256', JSON.stringify([catalog, ...companions])).slice(0, 16);
    await save(catalog);
    const verified = join(temp, catalog.release);
    await rename(stage, verified);
    await check([verified]);
    const destination = join(parent, catalog.release);
    await rename(verified, destination);
    console.log(destination);
} finally {
    await rm(temp, { recursive: true, force: true });
}
