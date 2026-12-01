import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { containsVolume } from '../../.cache/noclip/packages/package-format/src/navigation.ts';
import { traversalDevice } from '../../.cache/noclip/packages/extractor/src/game/traversal-devices.ts';
import { mapRegionKeyToLocaleCode } from '../../src/data/map/label/placeIndex.ts';
import { outdoorMapTransforms } from '../../src/services/endfield/outdoorMapTransforms.ts';
import { formatRuby, normalizeRuby } from '../../src/lib/i18n/ruby.js';
import { boundsOf, terrainShards, unprotectedShards, vertexKey } from './terrain-shards.mjs';
import { hideTerrainFace } from './terrain-overrides.mjs';
import { collectMechanisms, isWaterLift, platformKind, presentRockModels, waterLiftStops } from './mechanisms.mjs';
import { loadLandmarks } from './landmark-source.mjs';
import { landmarkFitPoints } from './landmark-framing.mjs';
import { heightScale } from './src/floorMesh.ts';
import { labelHeight } from './label-height.mjs';
import { packGeometry, writeWorld } from './generate-world.mjs';
import { bridgeLinks, isBridgePlacement } from './bridge-links.mjs';
import { loadPaintingBridgeSurfaces, loadYinglungInkSurfaces } from './ink-surfaces.mjs';
import { ziplineLinks } from './zipline-links.mjs';
import { stringifyRegionJson } from './region-json.mjs';
import { regionTerrain } from './region-terrain.mjs';
import { separateTerrain } from './terrain-seams.mjs';

const repo = resolve(import.meta.dirname, '../../..');
function requireEnvPath(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing required environment variable ${name}`);
    return resolve(value);
}
const data = requireEnvPath('LAYERS_SOURCE_DATA');
const exportsDir = requireEnvPath('LAYERS_EXPORTS');
const releaseDir = requireEnvPath('LAYERS_POINT_RELEASE');
const output = resolve(process.env.LAYERS_OUTPUT ?? join(import.meta.dirname, 'public/regions'));
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const readGame = (path) => read(join(data, 'Json', path + '.json'));
const readTextIds = async (table) => JSON.parse((await readFile(join(data, 'TableCfg', table + '.json'), 'utf8'))
    .replace(/("id"\s*:\s*)(-?\d{10,})/g, '$1"$2"'));

const supportedRegions = ['Valley_4', 'Wuling', 'Weekraid_1', 'Dijiang'];
const outdoorScenes = ['map01', 'map02'];
const [mapRegions, terrain, catalog, navigation, textIds, descriptions, mapText, valleySubregions, wulingSubregions, regions] = await Promise.all([
    readGame('GameplayConfig/MapRegionTable'),
    Promise.all(outdoorScenes.map(async (scene) => {
        const [ground, traversal] = await Promise.all([
            read(join(exportsDir, scene + '-ground-all.json')),
            read(join(exportsDir, scene + '-traversal-devices.json')),
        ]);
        return [scene, { ground, traversal }];
    })),
    read(join(releaseDir, 'index.json')),
    read(join(releaseDir, 'navigation.json')),
    readTextIds('TextTable'),
    readTextIds('LevelDescTable'),
    read(join(repo, 'talos/src/locale/data/region/zh-CN.json')),
    read(join(repo, 'talos/src/data/map/subregionData/VL.json')),
    read(join(repo, 'talos/src/data/map/subregionData/WL.json')),
    read(join(repo, 'talos/src/data/map/region.json')),
]);

const sameSource = (a, b) => a?.buildGuid === b?.buildGuid && a?.contentHash === b?.contentHash;
if (terrain.some(([, { ground, traversal }]) =>
    !sameSource(catalog.source, ground.source) || !sameSource(catalog.source, traversal.source))
    || !sameSource(navigation.source, catalog.source) || navigation.release !== catalog.release) {
    throw new Error('Outdoor ground, facilities and World point catalog must share the same build.');
}
const outdoor = new Map(terrain);
const isLauncher = (template) => template === 'int_jump_mushroom' || template?.startsWith('int_jumpmachine');
const launcherTemplates = new Map();
for (const { traversal } of outdoor.values()) for (const [name, template] of Object.entries(traversal.templates)) {
    if (!isLauncher(name)) continue;
    launcherTemplates.set(name, template);
    for (const [variant] of template.variants ?? []) launcherTemplates.set(variant, template);
}

const languages = {
    'zh-CN': 'CN', 'zh-HK': 'TC', 'en-US': 'EN', 'ja-JP': 'JP', 'ko-KR': 'KR',
    'de-DE': 'DE', 'es-ES': 'MX', 'fr-FR': 'FR', 'pt-BR': 'BR', 'ru-RU': 'RU',
    'it-IT': 'IT', 'id-ID': 'ID', 'th-TH': 'TH', 'vi-VN': 'VN',
};
const translations = Object.fromEntries(await Promise.all(Object.entries(languages).map(async ([lang, file]) =>
    [lang, await read(join(data, 'TableCfg', 'I18nTextTable_' + file + '.json'))],
)));
const namesForId = (id) => Object.fromEntries(Object.entries(translations).flatMap(([lang, table]) =>
    table[id] ? [[lang, lang === 'ja-JP' ? normalizeRuby(table[id]) : table[id]]] : [],
));
const names = (key) => namesForId(textIds[key]?.id);
const vector = ({ x, y, z }) => [x, y, z];
const gridSize = 128;
const gridKey = (x, z) => x + ',' + z;
const surfaceGrid = (position) => gridKey(Math.floor(position[0] / gridSize), Math.floor(position[2] / gridSize));
const center = (vertices) => [0, 1, 2].map((axis) =>
    vertices.reduce((sum, vertex) => sum + vertex[axis], 0) / vertices.length,
);
const distanceXZ = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const subregions = supportedRegions.flatMap((region) => regions[region].subregions);
const subregionById = new Map([...valleySubregions, ...wulingSubregions].map((item) => [item.id, item]));

const routes = navigation.routes.filter((route) =>
    supportedRegions.includes(route.region) && regions[route.region].subregions.includes(route.subregion),
);
const companions = new Map(await Promise.all(subregions.map(async (id) => {
    const companion = await read(join(releaseDir, 'points', id + '.json'));
    if (companion.release !== catalog.release) throw new Error('Mismatched point companion ' + id);
    return [id, companion];
})));

const levels = new Map(await Promise.all(routes.map(async (route) => {
    const level = route.level;
    const [config, ui, filenames] = await Promise.all([
        readGame('LevelConfig/' + level),
        readGame('UILevelMapLoadConfig/' + level),
        readdir(join(data, 'Json/LevelData', level)),
    ]);
    const files = await Promise.all(filenames.filter((file) => file.endsWith('.json'))
        .map(async (name) => [name, await read(join(data, 'Json/LevelData', level, name))]));
    const labels = files.filter(([name]) => /toast/i.test(name) || name === level + '_lv_data.json');
    const bridges = files.flatMap(([, file]) => (file.interactives ?? []).filter(isBridgePlacement));
    // LevelData places persistent launchers. Script-only slots spawn as part of their encounters.
    const launchers = new Map(files.flatMap(([, file]) => (file.interactives ?? []).flatMap((row) =>
        isLauncher(row.entityDataIdKey) ? [[String(row.levelLogicId), row]] : [])));
    const ziplines = ziplineLinks(files);
    return [level, { ...route, config, ui, bridges, launchers, ziplines, toasts: labels.flatMap(([, file]) => {
        const area = file.functionArea;
        return (area?.specificDatas ?? []).flatMap((item, i) =>
            item?.subTitle?.key && area.ranges?.[i]?.m_center ? [[item.subTitle.key, area.ranges[i].m_center]] : [],
        );
    }) }];
})));
if (subregions.some((id) => !routes.some((route) => route.subregion === id))) {
    throw new Error('World release does not cover all configured layers regions.');
}

const mainSurfaces = new Map();
const mainShards = new Map();
const nativeSurfaces = new Map();
for (const [scene, { ground, traversal }] of outdoor) {
    const owners = new Map();
    const sceneLevels = [...levels.values()].filter((level) => level.scene === scene);
    for (const level of sceneLevels) {
        mainSurfaces.set(level.level, []);
        nativeSurfaces.set(level.level, []);
        for (const { x, y } of level.config.levelGrids) owners.set(gridKey(x, y), level.level);
    }
    const ownerOf = (vertices) => owners.get(surfaceGrid(center(vertices)));
    const region = sceneLevels[0].region;
    const transform = outdoorMapTransforms[mapRegionKeyToLocaleCode(region)];
    const areas = sceneLevels.map(({ level, subregion }) => ({ level, area: subregionById.get(subregion) }));
    const split = regionTerrain(areas, owners, gridSize, transform, regions[region].coordZoom);
    const faces = ground.surfaces.filter(({ id, vertices }) => vertices.length >= 3 &&
        !hideTerrainFace(ground.source, ownerOf(vertices), id));
    const sourceShards = terrainShards(faces, ownerOf, ground.options.portals);
    const shards = new Map();
    for (const { vertices } of faces) {
        const owner = ownerOf(vertices);
        if (owner) nativeSurfaces.get(owner).push(vertices);
    }
    const anchors = new Map(sceneLevels.map((level) => [level.level, [
        vector(level.config.playerInitPos),
        ...companions.get(level.subregion).points.filter((point) => point.level === level.level).map(({ position }) => position),
        ...traversal.devices.filter((device) => device.level === level.level).map(({ position }) => position),
        ...Object.values(level.ui.staticElements ?? {}).filter(({ position }) => position?.y).map(({ position }) => vector(position)),
    ]]));
    const moved = separateTerrain(faces, ground.options.portals, ownerOf, split, anchors, (level, piece, { vertices }) => {
        mainSurfaces.get(level).push(piece);
        const shard = sourceShards.get(vertices);
        if (shard) shards.set(piece, shard);
    });
    console.log(scene, moved, 'terrain components reassigned by seam topology');
    mainShards.set(scene, shards);
}

// Four independent strips in Suiming's collision snapshot sit at ~348 m, far above
// every authored landing. Several polygons advertise unresolved tile seam flags.
const suimingStripAssets = new Set([
    '163943304_NavMeshChunkData.asset', '163812236_NavMeshChunkData.asset',
    '164074372_NavMeshChunkData.asset', '163615621_NavMeshChunkData.asset',
]);

async function geometryFor(level) {
    const ground = outdoor.get(level.scene)?.ground;
    if (ground) {
        return {
            source: ground.source, kind: 'ground', faces: mainSurfaces.get(level.level), shards: mainShards.get(level.scene),
        };
    }
    const nav = await read(join(exportsDir, level.scene + '-navmesh.json'));
    if (nav.partial || nav.scene !== level.scene || nav.source?.buildGuid !== catalog.source.buildGuid) {
        throw new Error('Invalid navigation snapshot for ' + level.scene);
    }
    const grids = new Set(level.config.levelGrids.map(({ x, y }) => gridKey(x, y)));
    const ownerOf = (vertices) => grids.has(surfaceGrid(center(vertices))) ? level.level : undefined;
    const faces = [];
    for (const asset of nav.assets) {
        const { x, y, z, w } = asset.rotation;
        if (x !== 0 || y !== 0 || z !== 0 || w !== 1) throw new Error('Unexpected rotated navigation asset ' + asset.asset);
        const hasSuimingStrips = level.level === 'indie_dg016' && suimingStripAssets.has(asset.asset);
        for (const [tileIndex, tile] of asset.tiles.entries()) {
            for (const [polygonIndex, polygon] of tile.polygons.entries()) {
                if (polygon.type !== 0 || polygon.area !== 0 || polygon.vertices.length < 3) continue;
                if (hideTerrainFace(nav.source, level.level, `${asset.asset}/${tileIndex}/${polygonIndex}`)) continue;
                const vertices = polygon.vertices.map((index) => tile.vertices[index].map((value, axis) => value + asset.position[axis]));
                if (hasSuimingStrips && vertices.every(([, y]) => y >= 347.7 && y < 348)) continue;
                // Standalone snapshots do not carry resolved cross-tile portals.
                const border = polygon.neighbours.some((neighbour) => neighbour & 0x8000);
                faces.push({ vertices, border });
            }
        }
    }
    return {
        source: nav.source, kind: 'navmesh',
        faces: faces.map(({ vertices }) => vertices).filter(ownerOf),
        shards: terrainShards(faces, ownerOf),
    };
}

const footprint = (floor) => Math.min(...floor.shapes.map((s) => Math.abs(s.size[0] * s.size[2])));
const volumes = Object.values(mapRegions).flat();

function makeFloors(level, tierNames = {}) {
    const floors = volumes.filter((row) => row.levelId === level && row.mapRegionType === 3)
        .map((row) => ({
            id: row.mapRegionId, number: row.tierIndex, names: names(tierNames[row.mapRegionId]),
            priority: row.priority,
            shapes: row.shapeList.map((shape) => ({
                kind: { 1: 'box', 2: 'sphere', 3: 'polygon' }[shape.shapeType],
                position: vector(shape.position), rotation: vector(shape.rotation), size: vector(shape.size),
                radius: shape.radius, points: shape.polyLinePoints.map(({ x, y }) => [x, y]),
            })),
        }));
    return floors.sort((a, b) => b.priority - a.priority || footprint(a) - footprint(b) || a.id - b.id);
}

function packFaces(faces, floors, floorAt) {
    const parts = new Map([0, ...floors.map(({ id }) => id)].map((id) => [id, {
        positions: [], indices: [], vertices: new Map(), faces: 0,
    }]));
    for (const vertices of faces) {
        if (vertices.length < 3) continue;
        const part = parts.get(floorAt(center(vertices)));
        const face = vertices.map((vertex) => {
            const key = vertexKey(vertex);
            let index = part.vertices.get(key);
            if (index === undefined) {
                index = part.positions.length / 3;
                part.positions.push(...vertex);
                part.vertices.set(key, index);
            }
            return index;
        });
        part.faces += 1;
        for (let i = 1; i + 1 < face.length; i += 1) {
            const [a, b, c] = [vertices[0], vertices[i], vertices[i + 1]];
            const up = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
            if (Math.abs(up) <= 1e-8) continue;
            if (up > 0) part.indices.push(face[0], face[i], face[i + 1]);
            else part.indices.push(face[0], face[i + 1], face[i]);
        }
    }
    return parts;
}

function nearestSurface(parts, position, tier, height) {
    const exact = parts.get(tier)?.positions;
    const candidates = exact?.length ? [exact] : [...parts.values()].map((part) => part.positions);
    let best = Infinity;
    let result = position;
    for (const p of candidates) {
        for (let i = 0; i < p.length; i += 3) {
            const horizontal = (p[i] - position[0]) ** 2 + (p[i + 2] - position[2]) ** 2;
            const d = horizontal + (height === undefined ? 0 : (p[i + 1] - height) ** 2);
            if (d >= best) continue;
            best = d;
            result = [p[i], p[i + 1], p[i + 2]];
        }
    }
    return result;
}

function mushroomCap([x, y, z], support) {
    if (!support) return [x, y, z];
    const { positions, indices } = support;
    let height = -Infinity;
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
        const bx = positions[b] - positions[a], bz = positions[b + 2] - positions[a + 2];
        const cx = positions[c] - positions[a], cz = positions[c + 2] - positions[a + 2];
        const det = bx * cz - bz * cx;
        if (Math.abs(det) <= 1e-8) continue;
        const dx = x - positions[a], dz = z - positions[a + 2];
        const u = (dx * cz - dz * cx) / det, v = (bx * dz - bz * dx) / det;
        if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) {
            height = Math.max(height, positions[a + 1] +
                u * (positions[b + 1] - positions[a + 1]) + v * (positions[c + 1] - positions[a + 1]));
        }
    }
    return [x, Number.isFinite(height) && height >= y - 0.2 ? height : y, z];
}

function jumpPath(device, template, support) {
    const property = (list, key) => list?.find((p) => p.key === key)?.value;
    const mushroom = device.template === 'int_jump_mushroom';
    const start = mushroom ? mushroomCap(device.position, support) : device.position;
    const origin = { positions: [start] };
    const overrides = device.placement.componentProperties;
    // The mushroom's template target is a placeholder. Read the placed component.
    const target = property(device.placement.properties, 'target_position') ??
        (mushroom ? property(overrides.find(([id]) => id === 216)?.[1], 'target_position') : undefined);
    if (target?.type !== 11 || target.valueArray?.length !== 3 ||
        target.valueArray.some(({ valueBit64 }) => !/^-?\d+$/.test(valueBit64))) return origin;

    // A placement can set a free-jump template back to fixed mode.
    const variant = template?.variants?.find(([id]) => id === device.template)?.[1];
    const componentType = mushroom ? /JumpMushroomComponentData/ : /JumpMachine(?:Electric)?ComponentData/;
    const component = template?.components?.find(({ type }) => componentType.test(type));
    const parameters = [
        ...overrides.map(([, properties]) => properties),
        device.placement.properties,
        ...(variant?.componentDiffProperties ?? []).map(([, diff]) => diff.value),
        variant?.diffProperties, template?.saved, template?.config, component?.properties,
    ];
    const resolve = (key) => parameters.map((list) => property(list, key)).find((value) => value !== undefined);
    const free = resolve('free_jump');
    if (free && (free.type !== 1 || String(free.valueArray?.[0]?.valueBit64) !== '0')) return origin;

    const bits = new DataView(new ArrayBuffer(4));
    const float = ({ valueBit64 }) => {
        bits.setUint32(0, Number(BigInt.asUintN(32, BigInt(valueBit64))));
        return bits.getFloat32(0);
    };
    const position = target.valueArray.map(float);
    if (!position.every(Number.isFinite) || position.every((value, axis) => value === start[axis])) return origin;

    const heightParam = resolve('height');
    const heightAtom = heightParam?.valueArray?.[0];
    const height = (heightParam?.type === 5 || heightParam?.type === 6) && /^-?\d+$/.test(heightAtom?.valueBit64)
        ? float(heightAtom) : NaN;
    // Fixed pads and mushrooms use different minimum clearances above their configured target.
    const apex = Math.max(start[1] + (Number.isFinite(height) && height > 0 ? height : 3),
        position[1] + (mushroom ? 0.1 : 3));
    return { positions: [start, position], apex };
}

function facilityLinks(level, traversal, floorAt, waterLifts, bridges, launchers, bridgeSurfaces) {
    const links = [...bridgeLinks(level, traversal, bridges), ...bridgeSurfaces].map((link) => {
        const used = link.surface ? [...new Set(link.surface.indices)].map((index) => link.positions[index]) : link.positions;
        return { ...link, floors: [...new Set(used.map(floorAt))] };
    });
    const devices = new Map((traversal?.devices ?? []).filter((x) => x.level === level).map((device) => [device.id, device]));
    const supports = new Map((traversal?.staticSupports ?? []).filter((x) => x.level === level).map((support) => [support.id, support]));
    // The traversal snapshot covers the outdoor maps. Standalone stages still carry authored launcher placements.
    for (const [id, row] of launchers) {
        if (devices.has(id)) continue;
        const device = traversalDevice({
            ...row, position: vector(row.position), rotation: vector(row.rotation), scale: vector(row.scale),
            componentProperties: Object.entries(row.componentProperties ?? {}).map(([id, properties]) => [Number(id), properties]),
        }, level);
        devices.set(id, { ...device, id });
    }
    const add = (id, kind, positions, apex) => {
        if (positions.some((p) => !Array.isArray(p) || p.length !== 3 || p.some((v) => !Number.isFinite(v)))) return;
        links.push({ id, kind, positions, floors: positions.map(floorAt), apex });
    };
    for (const pair of traversal?.ropes.pairs ?? []) {
        const a = devices.get(pair.bottom), b = devices.get(pair.top);
        if (a && b) add(a.id, 'rope', [a.position, b.position]);
    }
    for (const { id, positions } of waterLifts) add(id, 'waterLift', positions);
    for (const support of traversal?.movingSupports ?? []) {
        if (support.level !== level || !support.model.includes('lifter')) continue;
        const stops = new Map();
        for (const transfer of support.transfers) {
            stops.set(transfer.fromPose, transfer.from);
            stops.set(transfer.toPose, transfer.to);
        }
        if (stops.size > 1) add(support.id, 'lift', [...stops.values()].sort((a, b) => a[1] - b[1]));
    }
    for (const device of devices.values()) {
        if (device.kind !== 'launch' || !launchers.has(device.id)) continue;
        const mushroom = device.template === 'int_jump_mushroom';
        const { positions, apex } = jumpPath(device, launcherTemplates.get(device.template), supports.get(device.id));
        add(device.id, mushroom ? 'launch' : 'jumpMachine', positions, apex);
    }
    return links;
}

function traversalAnchors(traversal) {
    return traversal ? {
        positions: traversal.devices.map(({ position }) => position)
            .concat(traversal.movingSupports.flatMap(({ transfers }) => transfers.flatMap(({ from, to }) => [from, to])),
                (traversal.followingSupports ?? []).map(({ spawn }) => spawn)),
        bounds: (traversal.staticSupports ?? []).filter(({ positions }) => positions.length)
            .map(({ positions }) => boundsOf(positions))
            .concat(traversal.movingSupports.flatMap(({ endpoints }) => Object.values(endpoints ?? {}))),
        movingBounds: traversal.movingSupports.flatMap(({ poses }) => poses ?? []).concat(
            (traversal.followingSupports ?? []).map(({ spawn, maxDistance }) => ({
                min: [spawn[0] - maxDistance, spawn[1], spawn[2] - maxDistance],
                max: [spawn[0] + maxDistance, spawn[1], spawn[2] + maxDistance],
            })),
        ),
    } : { positions: [], bounds: [], movingBounds: [] };
}

function displayParts(parts, faces, floors, floorAt, shards, anchors, supports, movingBounds) {
    const hidden = unprotectedShards(faces, shards, anchors, supports, movingBounds);
    if (!hidden.size) return { parts, removed: 0 };
    const pack = () => packFaces(faces.filter((face) => !hidden.has(shards.get(face))), floors, floorAt);
    const filtered = pack();
    const emptied = new Set([...parts].filter(([id, part]) => part.indices.length && !filtered.get(id).indices.length)
        .map(([id]) => id));
    // A small named floor or standalone scene can consist entirely of eligible shards.
    if (emptied.size) {
        for (const vertices of faces) {
            const shard = shards.get(vertices);
            if (hidden.has(shard) && emptied.has(floorAt(center(vertices)))) hidden.delete(shard);
        }
    }
    return { parts: emptied.size ? pack() : filtered, removed: hidden.size };
}

const traversalByScene = new Map([...outdoor].map(([scene, { traversal }]) => [scene, traversalAnchors(traversal)]));
const landmarks = await loadLandmarks(releaseDir);
const bridgeSurfaces = new Map((await Promise.all([
    loadYinglungInkSurfaces(releaseDir, catalog.source),
    loadPaintingBridgeSurfaces(releaseDir, catalog.source),
])).map(({ level, links }) => [level, links]));
const levelsData = new Map();
for (const level of levels.values()) {
    const { faces, source, kind, shards } = await geometryFor(level);
    if (!faces.length) throw new Error('No surface geometry for ' + level.level);
    const floors = makeFloors(level.level, level.ui.tierNames);
    const floorAt = (position) => floors.find((f) => f.shapes.some((s) => containsVolume(s, position)))?.id ?? 0;
    const parts = packFaces(faces, floors, floorAt);
    // Entrance anchors describe the original gameplay crossing, independent of
    // which side of the displayed boundary contains its walking surface.
    const sourceFaces = nativeSurfaces.get(level.level);
    const sourceParts = sourceFaces ? packFaces(sourceFaces, floors, floorAt) : parts;
    const published = new Set([...parts].filter(([, part]) => part.indices.length).map(([id]) => id));
    if (!published.size) throw new Error('No surface triangles for ' + level.level);
    const visibleFloor = (id) => published.has(id) ? id : 0;
    const sub = mapText[mapRegionKeyToLocaleCode(level.region)]?.sub;
    const siteNames = sub?.[subregionById.get(level.subregion)?.name]?.site ?? sub?.site ?? {};
    const sites = new Map(Object.entries(siteNames).map(([key, value]) => [value, key]));
    const toast = new Map(level.toasts);
    const elements = Object.values(level.ui.staticElements ?? {});
    const labelEntries = elements.filter((label) => Number(label.type) === 2 && label.textId).map((label) => {
        const text = names(label.textId);
        const authoredFloor = Number(label.displayTierId) || 0;
        const volume = toast.get(label.textId);
        const original = vector(label.position);
        const floor = visibleFloor(authoredFloor);
        const reference = volume && Number.isFinite(volume.y) && distanceXZ(original, vector(volume)) <= gridSize * 0.75 &&
            (!floor || floorAt(vector(volume)) === floor) ? volume.y : undefined;
        // Mesh cleanup retains the source label's previous support independently of the UI height.
        const supportFloor = visibleFloor(authoredFloor || (volume ? floorAt(vector(volume)) : 0));
        const supportPoint = volume && (!supportFloor || floorAt(vector(volume)) === supportFloor)
            ? vector(volume) : original;
        const support = supportPoint[1] ? supportPoint : nearestSurface(parts, supportPoint, supportFloor);
        return { id: label.id, names: text, site: sites.get(text['zh-CN']), original, floor, reference, support };
    });
    const points = Object.fromEntries(companions.get(level.subregion).points
        .filter((point) => point.level === level.level)
        .map(({ id, position }) => [id, { position, floor: visibleFloor(floorAt(position)) }]));
    const portals = elements.filter((e) => (Number(e.type) === 1 || e.type === 'SwitchButton')
        && levels.has(e.targetLevelId)).map((e) => {
        const original = vector(e.position);
        const floor = visibleFloor(Number(e.displayTierId) || 0);
        const ground = nearestSurface(sourceParts, original, floor, original[1] || undefined);
        // SwitchButton is anchored to the authored horizontal map position.
        // Supply the missing height for the 3D view without moving that anchor.
        const position = [original[0], original[1] || ground[1], original[2]];
        const angle = (e.directionAngle ?? 0) * Math.PI / 180;
        // Preserve the v2 encoding. The renderer maps its zero angle to the game's east-facing arrow.
        return { id: e.id, target: e.targetLevelId, position, original, floor,
            bearing: [-Math.sin(angle), Math.cos(angle)] };
    });
    const facilities = outdoor.get(level.scene)?.traversal;
    const unresolved = new Set([...(facilities?.unsupportedMovingSupports ?? []), ...(facilities?.unsupportedTransports ?? []),
        ...(facilities?.unsupportedStructures ?? [])].map(({ id }) => id));
    const structures = (facilities?.structuralObjects ?? []).filter((row) => row.level === level.level);
    const previewSources = new Set(structures.filter(({ template }) => platformKind(template) || isWaterLift(template))
        .map(({ source }) => source));
    const sources = new Set([...previewSources, ...structures.filter(({ id }) => unresolved.has(id)).map(({ source }) => source)]);
    const files = await Promise.all([...sources].map(async (source) =>
        [source, await read(join(data, source.replace(/^Data\//, '')))]));
    const previewFiles = files.filter(([source]) => previewSources.has(source)).map(([, file]) => file);
    const connections = facilityLinks(level.level, facilities, floorAt, waterLiftStops(previewFiles), level.bridges, level.launchers,
        bridgeSurfaces.get(level.level) ?? []);
    for (const { id, positions } of level.ziplines) {
        connections.push({ id, kind: 'zipline', positions, floors: [...new Set(positions.map(floorAt))] });
    }
    const mechanisms = collectMechanisms(level.level, facilities, previewFiles, floorAt);
    const rockModels = presentRockModels(mechanisms);
    const traversal = traversalByScene.get(level.scene) ?? traversalAnchors();
    const movingBounds = traversal.movingBounds.concat(mechanisms.flatMap((item) =>
        item.path ? [boundsOf(item.path.flat())] : []));
    for (const [, file] of files) {
        for (const item of file.interactives ?? []) {
            if (!unresolved.has(String(item.levelLogicId)) || !item.position) continue;
            const position = vector(item.position);
            movingBounds.push({ min: position, max: position });
        }
    }
    // Unresolved launchers may still reach an unmarked platform. Leave room
    // for at least the largest jumps seen in the exported, paired launchers.
    for (const { kind, positions } of connections) {
        if ((kind !== 'launch' && kind !== 'jumpMachine') || positions.length !== 1) continue;
        const [[x, y, z]] = positions;
        movingBounds.push({ min: [x - 50, -Infinity, z - 50], max: [x + 50, y + 32, z + 50] });
    }
    const initial = vector(level.config.playerInitPos);
    const anchors = [...Object.values(points), ...portals].map(({ position }) => position)
        .concat(labelEntries.map(({ support }) => support), connections.flatMap(({ positions }) => positions), traversal.positions,
            [initial, nearestSurface(parts, initial, 0, initial[1])]);
    const displayed = displayParts(parts, faces, floors, floorAt, shards, anchors, traversal.bounds, movingBounds);
    const labels = labelEntries.map(({ id, names, site, original, floor, reference }) => ({
        id, names, site, floor,
        position: [original[0], labelHeight(displayed.parts, original, floor, reference), original[2]],
    }));
    const buffer = [];
    let minHeight = Infinity, maxHeight = -Infinity;
    const batches = [...displayed.parts].filter(([, part]) => part.indices.length).map(([id, { positions, indices, faces }]) => {
        // Only drawn triangles define the legend and color normalization range.
        for (const index of indices) {
            const height = positions[index * 3 + 1];
            minHeight = Math.min(minHeight, height);
            maxHeight = Math.max(maxHeight, height);
        }
        return { id, ...packGeometry(buffer, { positions, indices }), faces };
    });
    const low = Math.round(minHeight / 10) * 10;
    const elevation = [low, Math.max(low + 10, Math.round(maxHeight / 10) * 10)];
    const whiteMeshes = landmarks.get(level.level);
    const landmarkBuffers = [];
    const landmarkBase = whiteMeshes && packGeometry(landmarkBuffers, whiteMeshes);
    const landmarkRotors = whiteMeshes?.rotors.map(({ positions, indices, pivot, axis, speed, motion }) => ({
        ...packGeometry(landmarkBuffers, { positions, indices }), pivot, axis, speed, motion,
    }));
    const landmarkGeometry = whiteMeshes && Buffer.concat(landmarkBuffers);
    const landmarkHash = landmarkGeometry && createHash('sha256').update(landmarkGeometry).digest('hex').slice(0, 12);
    const geometry = Buffer.concat(buffer);
    const binary = level.level + '-' + createHash('sha256').update(geometry).digest('hex').slice(0, 12) + '.bin';
    const description = descriptions[level.level];
    const levelNames = namesForId(description?.showName?.id);
    const reading = description?.phoneticName?.trim();
    if (reading && levelNames['ja-JP']) levelNames['ja-JP'] = formatRuby(levelNames['ja-JP'], reading);
    const entry = {
        version: 2, level: level.level, scene: level.scene, regionKey: level.region, subregion: level.subregion, source, kind, binary,
        elevation, batches, points, labels, portals,
        names: levelNames,
        floors: floors.filter(({ id }) => published.has(id)).map(({ id, number, names }) => ({ id, number, names })),
        connections, ...(whiteMeshes ? { landmark: {
            binary: level.level + '-landmarks-' + landmarkHash + '.bin',
            ...landmarkBase,
            fitPoints: landmarkFitPoints(level.level, whiteMeshes, minHeight, heightScale),
            ...(whiteMeshes.styles.length ? { styles: whiteMeshes.styles.map(({ start, count, style }) => ({ start, count, ...style })) } : {}),
            ...(landmarkRotors.length ? { rotors: landmarkRotors } : {}),
        } } : {}),
        ...(mechanisms.length ? { mechanisms } : {}),
        ...(Object.keys(rockModels).length ? { rockModels } : {}),
    };
    levelsData.set(level.level, { entry, geometry, landmarkGeometry, arrival: nearestSurface(sourceParts, initial, 0, initial[1]),
        display: displayed.parts, removed: displayed.removed });
}

await mkdir(output, { recursive: true });
async function writeJson(file, value) {
    const pending = join(output, file + '-' + process.pid + '.tmp');
    await writeFile(pending, stringifyRegionJson(value));
    await rename(pending, join(output, file));
}

for (const { entry, geometry, landmarkGeometry, removed } of levelsData.values()) {
    const portals = entry.portals.map(({ original, floor, ...portal }) => {
        const destination = levelsData.get(portal.target);
        const reverse = destination.entry.portals.filter((candidate) => candidate.target === entry.level);
        const sameScene = entry.scene === destination.entry.scene;
        const arrival = (sameScene
            ? reverse.sort((a, b) => distanceXZ(a.original, original) - distanceXZ(b.original, original))[0]
            : reverse[0])?.position;
        return {
            ...portal, floor, regionKey: destination.entry.regionKey, subregion: destination.entry.subregion,
            names: entry.subregion === destination.entry.subregion ? destination.entry.names : {},
            arrival: arrival ?? destination.arrival,
        };
    });
    await writeFile(join(output, entry.binary), geometry);
    if (entry.landmark) await writeFile(join(output, entry.landmark.binary), landmarkGeometry);
    await writeJson(entry.level + '.json', { ...entry, portals });
    console.log(entry.subregion, entry.level, entry.kind, entry.batches.reduce((n, part) => n + part.faces, 0),
        'faces,', portals.length, 'portals,', Object.keys(entry.points).length, 'points,', removed, 'terrain shards removed');
}

const entries = subregions.map((subregion) => {
    const levels = routes.filter((route) => route.subregion === subregion);
    const route = levels.find((item) => outdoor.has(item.scene)) ?? levels[0];
    return [subregion, route.level];
});
await writeJson('index.json', { version: 2, regions: Object.fromEntries(entries) });
const worldBinary = await writeWorld(entries, levelsData, output, writeJson);

// Keep all generated levels, including portal destinations outside the index.
// World terrain and landmarks reuse the same binary filenames.
const referenced = new Set([worldBinary]);
for (const { entry } of levelsData.values()) {
    referenced.add(entry.binary);
    if (entry.landmark) referenced.add(entry.landmark.binary);
}
for (const file of await readdir(output, { withFileTypes: true })) {
    if (file.isFile() && file.name.endsWith('.bin') && !referenced.has(file.name)) {
        await rm(join(output, file.name), { force: true });
    }
}
