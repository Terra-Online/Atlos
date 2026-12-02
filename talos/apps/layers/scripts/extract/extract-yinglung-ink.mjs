// Run from the Layers package with the noclip toolchain's Node 26:
// node extract-yinglung-ink.mjs [noclip-local-config] [point-release-dir] [--write]
// Without --write, verifies the sidecar under data/ against the package and VFS.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withContext } from '../../../../.cache/noclip/packages/extractor/src/context.ts';
import { resolveObjectArg } from '../../../../.cache/noclip/packages/extractor/src/cli/commands/inspect/shared.ts';
import { loadMesh } from '../../../../.cache/noclip/packages/extractor/src/game/assets/asset-decode.ts';
import { walkPrefab } from '../../../../.cache/noclip/packages/extractor/src/game/prefabs/prefab-walk.ts';
import { inkSidecar, openInkPackage, readInkSidecar, sameInkSource } from '../region/ink-surfaces.mjs';
import { requireLayersPath } from '../config/local-sources.mjs';

const args = process.argv.slice(2);
const write = args.includes('--write');
const positional = args.filter((arg) => arg !== '--write');
if (positional.some((arg) => arg.startsWith('-')) || positional.length > 2) {
    throw new Error('Usage: node extract-yinglung-ink.mjs [noclip-local-config] [point-release-dir] [--write]');
}
const config = requireLayersPath('gameConfig', { cli: positional[0] });
const releaseDir = requireLayersPath('pointRelease', { cli: positional[1] });

// Resolve the formats and package-format exports from the noclip workspace.
const noclip = createRequire(new URL('../../../../.cache/noclip/packages/extractor/package.json', import.meta.url));
const fromNoclip = (entry) => import(pathToFileURL(noclip.resolve(entry)));
const [{ readCollisionMesh }, { UnityClass }, { asPPtr, objectsField, pptrField }, { DrawRole }] = await Promise.all([
    fromNoclip('@endfield-noclip/formats/unity/collision-mesh'),
    fromNoclip('@endfield-noclip/formats/unity/serialized-file'),
    fromNoclip('@endfield-noclip/formats/unity/values'),
    fromNoclip('@endfield-noclip/package-format/instances'),
]);
const meshColliderClass = 64;

async function bridgeTriangles(ctx, resolver, ref, { id, prefab }) {
    const path = 'Assets/Beyond/Arts/Gameplay/PCG/InkBridge/group/Prefabs/' + prefab;
    const root = await resolveObjectArg(ctx, resolver, path, UnityClass.GameObject, {});
    const colliders = [];
    const graphicMounts = [];
    await walkPrefab(resolver, root, {
        enter: () => true,
        async visit(node) {
            for (const renderer of node.ofClass(UnityClass.MeshRenderer)) {
                for (const pointer of objectsField(await renderer.read(), 'm_Materials')) {
                    const material = await resolver.resolve(renderer.ref, asPPtr(pointer));
                    if (material && /_freelance_801$/i.test((await resolver.read(material)).m_Name)) graphicMounts.push(node.matrix);
                }
            }
            if (!/^P_road_.*_COL1$/i.test(node.name)) return;
            for (const collider of node.ofClass(meshColliderClass)) {
                const mesh = await resolver.resolve(collider.ref, pptrField(await collider.read(), 'm_Mesh'));
                if (mesh?.info.pathId === ref.info.pathId && mesh.file === ref.file) colliders.push(node.matrix);
            }
        },
    });
    assert.equal(colliders.length, 1, 'Missing authored road collider for ' + id);
    assert.equal(graphicMounts.length, 1, 'Missing authored road graphic mount for ' + id);
    assert.deepEqual(colliders[0], graphicMounts[0], 'Collider and graphic differ for ' + id);
    const { vertices, triangles } = readCollisionMesh((await resolver.read(ref)).m_BakedTriangleCollisionMesh);
    return { vertices, groups: [triangles.flat()] };
}

async function roomTriangles(resolver, ref, slots) {
    const { positions, indices, submeshes } = await loadMesh(resolver, ref);
    assert.equal(slots.length, submeshes.length, 'Packed room omits a source submesh');
    const vertices = Array.from({ length: positions.length / 3 }, (_, i) =>
        [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]]);
    const groups = slots.map((slot) => {
        const { firstIndex, indexCount, baseVertex } = submeshes[slot];
        return Array.from(indices.subarray(firstIndex, firstIndex + indexCount), (i) => i + baseVertex);
    });
    return { vertices, groups };
}

function placeTriangles({ vertices, groups }, block, row) {
    const indices = groups.flat();
    const used = [...new Set(indices)].sort((a, b) => a - b);
    const positions = [];
    const byPosition = new Map(), remap = new Map();
    const transform = block.transforms.subarray(row * 12, row * 12 + 12);
    for (const vertex of used) {
        const [x, y, z] = vertices[vertex];
        const point = block.origin.map((offset, axis) => {
            const m = axis * 4;
            return transform[m] * x + transform[m + 1] * y + transform[m + 2] * z + (transform[m + 3] + offset);
        });
        const key = point.join(',');
        if (!byPosition.has(key)) {
            byPosition.set(key, positions.length);
            positions.push(point);
        }
        remap.set(vertex, byPosition.get(key));
    }
    return { positions, surface: { indices: indices.map((vertex) => remap.get(vertex)) } };
}

const sidecar = await readInkSidecar();
await using pack = await openInkPackage(releaseDir, sidecar);
const chains = await pack.chains();
const blocks = new Map();
const records = await withContext(config, async (ctx) => {
    const build = await ctx.world.manifest();
    if (!sameInkSource({ buildGuid: build.guid, contentHash: build.contentHash }, sidecar.assetSource)) {
        throw new Error('Mismatched Yinglung ink VFS source');
    }
    const resolver = await ctx.resolver();
    const records = [];
    for (const record of sidecar.records) {
        const binding = { ...record };
        delete binding.positions;
        delete binding.surface;
        const { id, blob, row, bundle, pathId, prefab, mesh, indexCountBySubmesh } = binding;
        if (!blocks.has(blob)) blocks.set(blob, await pack.readInstanceBlock(blob));
        const block = blocks.get(blob);
        const draws = chains[block.chains[row]]?.draws.filter((draw) => draw.role === DrawRole.Lit && draw.particles === null);
        const slots = [...new Set(draws?.map((draw) => draw.submesh))].sort((a, b) => a - b);
        assert.deepEqual(slots, indexCountBySubmesh.map((_, i) => i), 'Unexpected packed submesh slots for ' + id);
        const ref = await resolver.object(resolver.bundleIndex(bundle), BigInt(pathId));
        assert.equal(ref.info.classId, UnityClass.Mesh, 'Unexpected mesh class for ' + id);
        const sourceName = (await resolver.read(ref)).m_Name.toLowerCase();
        assert.equal(sourceName, mesh.split('##')[1], 'Unexpected source mesh for ' + id);
        const triangles = prefab ? await bridgeTriangles(ctx, resolver, ref, binding) : await roomTriangles(resolver, ref, slots);
        assert.deepEqual(triangles.groups.map(({ length }) => length), indexCountBySubmesh, 'Unexpected triangle groups for ' + id);
        records.push({ ...binding, ...placeTriangles(triangles, block, row) });
    }
    return records;
});
if (write) {
    const metadata = { ...sidecar };
    delete metadata.records;
    const header = JSON.stringify(metadata, null, 4).slice(0, -2);
    await mkdir(dirname(inkSidecar), { recursive: true });
    await writeFile(inkSidecar, header + ',\n    "records": [\n' +
        records.map((record) => '        ' + JSON.stringify(record)).join(',\n') + '\n    ]\n}\n');
} else {
    assert.deepEqual(records, sidecar.records, 'Yinglung ink sidecar differs from the VFS and packed placements');
}
console.log(`Yinglung ink surfaces: ${records.length} entities, ${records.reduce((sum, r) => sum + r.surface.indices.length / 3, 0)} triangles`);
