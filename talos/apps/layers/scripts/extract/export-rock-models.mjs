import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Matrix3, Matrix4, Vector3 } from 'three';
import { withContext } from '../../../../.cache/noclip/packages/extractor/src/context.ts';
import { loadMesh } from '../../../../.cache/noclip/packages/extractor/src/game/assets/asset-decode.ts';
import { PrefabRoots } from '../../../../.cache/noclip/packages/extractor/src/game/prefabs/prefab-root.ts';
import { readPrefabRenderers } from '../../../../.cache/noclip/packages/extractor/src/game/prefabs/prefab.ts';
import { MeshTopology } from '../../../../.cache/noclip/packages/formats/src/unity/mesh.ts';
import { layersDataFile, requireLayersPath } from '../config/local-sources.mjs';

const config = requireLayersPath('gameConfig', { cli: process.argv[2] });
// The noclip readers cache shared prefab data with this API on newer Node versions.
for (const Collection of [Map, WeakMap]) {
    Collection.prototype.getOrInsertComputed ??= function (key, create) {
        if (!this.has(key)) this.set(key, create(key));
        return this.get(key);
    };
}
const round = (value) => Math.round(value * 1000) / 1000;

await withContext(config, async (context) => {
    const { guid, contentHash } = await context.world.manifest();
    const resolver = await context.resolver();
    const roots = new PrefabRoots(resolver);
    const models = {};
    for (const [type, asset, rendererName] of [
        ['manual', 'int_movingplat_rock_01_postmodel', 'S_imod_map02_rock+1_001_01_lod2'],
        ['automatic', 'int_platform_automove_rock_01_postmodel', 'S_imod_com_rock+1_001_01_lod2'],
        ['board', 'int_jinlong_movingfloor_postmodel', 'S_imod_map02_vehicle+1_001_02_lod2'],
    ]) {
        const path = 'assets/beyond/dynamicassets/gameplay/interactives/postmodels/' + asset + '.prefab';
        const [hash] = await context.world.hashesOf(path);
        const { root } = await roots.root(hash);
        if (root instanceof Error) throw root;
        const renderers = await readPrefabRenderers(resolver, root, {
            viewPose: null, particleQuad: null, decalCube: null, locked: false, effectLod: 'none',
        });
        const body = renderers.find((item) => item.name === rendererName && !item.particles &&
            !item.shadowOnly && !item.pose && !item.motion);
        if (!body) throw new Error('Missing rock body in ' + path);
        const mesh = await loadMesh(resolver, body.mesh);
        if (!mesh.normals || !mesh.submeshes.length) throw new Error('Missing body geometry in ' + path);

        const matrix = new Matrix4().fromArray(body.matrix);
        const normalMatrix = new Matrix3().getNormalMatrix(matrix);
        const vector = new Vector3();
        const vertices = [], normals = [], indices = [];
        for (let i = 0; i < mesh.positions.length; i += 3) {
            vertices.push(...vector.fromArray(mesh.positions, i).applyMatrix4(matrix).toArray().map(round));
            normals.push(...vector.fromArray(mesh.normals, i).applyNormalMatrix(normalMatrix).toArray().map(round));
        }
        const mirrored = matrix.determinant() < 0;
        for (const part of mesh.submeshes) {
            if (part.topology !== MeshTopology.Triangles) throw new Error('Unsupported rock topology in ' + path);
            for (let i = part.firstIndex; i < part.firstIndex + part.indexCount; i += 3) {
                indices.push(part.baseVertex + mesh.indices[i],
                    part.baseVertex + mesh.indices[i + (mirrored ? 2 : 1)],
                    part.baseVertex + mesh.indices[i + (mirrored ? 1 : 2)]);
            }
        }
        models[type] = { vertices, normals, indices };
    }
    const source = { buildGuid: guid, contentHash };
    const output = layersDataFile('rock-models.json');
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify({ source, models }) + '\n');
});
