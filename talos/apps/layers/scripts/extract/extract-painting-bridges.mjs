import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Matrix4 } from 'three';
import { withContext } from '../../../../.cache/noclip/packages/extractor/src/context.ts';
import { readColliderGeometry } from '../../../../.cache/noclip/packages/extractor/src/game/collision-inputs.ts';
import { loadDynamicStructures } from '../../../../.cache/noclip/packages/extractor/src/game/dynamic/dynamic-structures.ts';
import { PRUNE, walkPrefab } from '../../../../.cache/noclip/packages/extractor/src/game/prefabs/prefab-walk.ts';
import { bindingKey, clipPaths, posedLocal } from '../../../../.cache/noclip/packages/extractor/src/game/prefabs/pose-paths.ts';
import { GameState } from '../../../../.cache/noclip/packages/extractor/src/game/state/game-state.ts';
import { loadMapVariables } from '../../../../.cache/noclip/packages/extractor/src/game/state/scene-conditions.ts';
import { PackedPackage } from '../../../../.cache/noclip/packages/extractor/src/pack/read-package.ts';
import { UnityClass } from '../../../../.cache/noclip/packages/formats/src/unity/serialized-file.ts';
import { multiplyMatrices, transformPoint, trsMatrix, unityEulerQuaternion } from '../../../../.cache/noclip/packages/formats/src/unity/transform.ts';
import { arrayField, objectField, pptrField } from '../../../../.cache/noclip/packages/formats/src/unity/values.ts';
import { paintingSidecar } from '../region/ink-surfaces.mjs';
import { requireLayersPath } from '../config/local-sources.mjs';
import { vertexKey } from '../region/terrain-shards.mjs';

const args = process.argv.slice(2);
const write = args.includes('--write');
const positional = args.filter((arg) => arg !== '--write');
if (positional.some((arg) => arg.startsWith('-')) || positional.length > 4) {
    throw new Error('Usage: node extract-painting-bridges.mjs [game config] [point release dir] [source data dir] [traversal export] [--write]');
}
const config = requireLayersPath('gameConfig', { cli: positional[0] });
const releaseDir = requireLayersPath('pointRelease', { cli: positional[1] });
const sourceData = requireLayersPath('sourceData', { cli: positional[2] });
const traversalFile = positional[3] ? resolve(positional[3]) : join(requireLayersPath('exports'), 'map02-traversal-devices.json');

// The noclip readers use the cache insertion API available in Node 26.
for (const Collection of [Map, WeakMap]) {
    Collection.prototype.getOrInsertComputed ??= function (key, create) {
        if (!this.has(key)) this.set(key, create(key));
        return this.get(key);
    };
}

const scene = 'map02';
const level = 'map02_lv010';
const output = paintingSidecar;
const bridgeCollider = /^P_.*bridge\+1.*_COL1$/i;
const roadCollider = /^P_road_.*_COL1$/i;
const ecsColliderClass = 135183052;
const xyz = ({ x, y, z }) => [x, y, z];
const read = async (file) => JSON.parse(await readFile(file, 'utf8'));

async function deck(resolver, root, model, pose) {
    const world = trsMatrix(model.position, unityEulerQuaternion(model.rotation), model.scale);
    const clips = pose.clips;
    const transforms = clips.map((clip) => clip.transforms);
    const nodes = new Set();
    const positions = [], indices = [];
    const vertices = new Map();
    const vertex = (position) => {
        assert(position.every(Number.isFinite), 'Invalid painting bridge vertex');
        const key = vertexKey(position);
        if (!vertices.has(key)) {
            vertices.set(key, positions.length);
            positions.push(position);
        }
        return vertices.get(key);
    };

    await walkPrefab(resolver, root, {
        enter(node, parentPaths) {
            const paths = clipPaths(clips, parentPaths, node);
            let active = pose.active.get(node.name);
            clips.forEach((clip, index) => {
                const path = paths[index];
                if (path) active = clip.active.get(bindingKey(path)) ?? active;
            });
            return (active ?? node.active) ? paths : PRUNE;
        },
        local: (node, paths) => posedLocal(node.saved, transforms, paths),
        async visit(node) {
            if (!bridgeCollider.test(node.name) && !roadCollider.test(node.name)) return;
            for (const component of node.ofClass(ecsColliderClass)) {
                for (const item of arrayField(await component.read(), 'm_MeshColliders')) {
                    if (item.isTrigger) continue;
                    const mesh = await resolver.resolve(component.ref, pptrField(item, 'mesh'));
                    assert(mesh, 'Missing mesh for ' + node.name);
                    const rotation = objectField(item, 'rotation');
                    const local = trsMatrix(xyz(objectField(item, 'position')), [...xyz(rotation), rotation.w],
                        xyz(objectField(item, 'scale')));
                    const matrix = multiplyMatrices(multiplyMatrices(world, node.matrix), local);
                    const mirrored = new Matrix4().fromArray(matrix).determinant() < 0;
                    const geometry = readColliderGeometry(await resolver.read(mesh), 'triangle', false);
                    const placed = geometry.vertices.map((point) => transformPoint(matrix, point)
                        .map((value) => Math.round(value * 10000) / 10000));
                    for (const [a, b, c] of geometry.triangles) {
                        const triangle = (mirrored ? [a, c, b] : [a, b, c]).map((index) => placed[index]);
                        const [[ax, , az], [bx, , bz], [cx, , cz]] = triangle;
                        // Export the existing top faces. The standard bridge mesh adds the slab rim and underside.
                        if ((bz - az) * (cx - ax) - (bx - ax) * (cz - az) > 1e-8) {
                            indices.push(...triangle.map(vertex));
                        }
                    }
                    nodes.add(node.name);
                }
            }
        },
    }, []);
    return { positions, surface: { indices }, nodes: [...nodes].sort() };
}

const [levelConfig, table, traversal] = await Promise.all([
    read(join(sourceData, 'Json/LevelConfig', level + '.json')),
    read(join(sourceData, 'Json/GameplayConfig/PaintingScrollConfigTable.json')),
    read(traversalFile),
]);
const placements = new Map(Object.entries(table.paintingScrollConfigDatas)
    .filter(([id]) => id.startsWith(String(levelConfig.idNum)))
    .flatMap(([, scroll]) => scroll.paintingObjConfigs.map(({ decoId, mapVal }) => [String(decoId), mapVal])));
assert(placements.size, 'No painting-scroll entities for ' + level);
assert.equal(traversal.scene, scene, 'Wrong painting bridge traversal scene');
const supports = new Map(traversal.staticSupports.filter((support) => support.level === level)
    .map((support) => [support.id, support]));
const structures = new Map(traversal.structuralObjects.filter((record) => record.level === level)
    .map((record) => [record.id, record]));

await using pack = await PackedPackage.open(join(releaseDir, 'packages', scene));
const { source, generation } = pack.manifest;
const controls = new Map(pack.manifest.states.controls.map((control) => [control.id, control]));
const { assetSource, records } = await withContext(config, async (ctx) => {
    const { guid, contentHash } = await ctx.world.manifest();
    assert.equal(guid, source.buildGuid, 'Painting bridge assets and placements need the same game build');
    const assetSource = { buildGuid: guid, contentHash };
    assert.deepEqual(traversal.source, assetSource, 'Painting bridge traversal and VFS source differ');
    const variables = await loadMapVariables(ctx.world, scene);
    const keys = new Set([...placements.values()].map((name) => variables.ids[name]));
    assert(!keys.has(undefined), 'A painting-scroll variable is missing from the game map');
    const partition = await ctx.world.partition(scene);
    const levelTag = partition.levels.find(({ id }) => id === level).tag;
    const { models } = await loadDynamicStructures(ctx, scene, partition, new GameState({ variables }), {
        includeEcs: false, painting: { mapId: variables.mapId, keys },
    });
    const resolver = await ctx.resolver();
    const records = [];
    for (const [id, variable] of [...placements].sort()) {
        const owner = models.filter((model) => model.levelTag === levelTag && model.owner === id && model.painting);
        assert.equal(owner.length, 1, 'Expected one restored painting model for ' + id);
        const [placed] = owner;
        const support = supports.get(id);
        if (!support) {
            const record = structures.get(id);
            assert(record?.status === 'no-solid' && record.source === placed.source,
                'Missing source-bound support for ' + id);
            continue;
        }
        assert.equal(support.parts.length, 1, 'Expected one painted support prefab for ' + id);
        const part = support.parts[0];
        // The traversal export binds the prefab hash and transform to this exact dynamic resource and pose.
        assert.equal(part.source, placed.source, 'Painting placement source changed for ' + id);
        assert.equal(part.pose, placed.pose.key, 'Painting placement pose changed for ' + id);
        const root = await resolver.findUnique({ hash: BigInt(part.model.pathHash), path: part.path }, UnityClass.GameObject);
        const { positions, surface, nodes } = await deck(resolver, root, part.model, placed.pose);
        if (!nodes.length) continue;
        assert(surface.indices.length, 'No deck triangles for ' + id);
        const controlId = `mapVar:${variables.mapId}:#${variables.ids[variable]}`;
        const control = controls.get(controlId);
        assert.equal(placed.painting.control, controlId, 'Incorrect restored control for ' + id);
        assert.equal(control?.values.find(({ value }) => value === placed.painting.value)?.label, '> 0',
            'Missing completed state in the packed scene for ' + id);
        const { bounds } = control.place;
        assert(positions.every((point) => point.every((value, i) => value >= bounds.min[i] - 1 && value <= bounds.max[i] + 1)),
            'Collider is outside the packed painting bounds for ' + id);
        records.push({ id, variable, prefab: (await resolver.read(root)).m_Name,
            kind: 'bridge', deckType: nodes.some((name) => bridgeCollider.test(name)) ? 'bridge' : 'ink-road',
            nodes, positions, surface });
    }
    return { assetSource, records };
});

const metadata = { scene, level, generation, source, assetSource };
if (write) {
    const header = JSON.stringify(metadata, null, 4).slice(0, -2);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, header + ',\n    "records": [\n' +
        records.map((record) => '        ' + JSON.stringify(record)).join(',\n') + '\n    ]\n}\n');
} else {
    assert.deepEqual({ ...metadata, records }, await read(output), 'Painting bridge sidecar differs from the game source');
}
console.log(`LV010 painting bridges: ${records.length} entities, ${records.reduce((sum, r) => sum + r.surface.indices.length / 3, 0)} deck triangles`);
