// Run with Node.js 24+ and python3 with Pillow from any working directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { sourceRoot } from '../../../../integrations/noclip/paths.ts';
import { optionalLayersPath, requireLayersPath } from '../config/local-sources.mjs';

const atlos = resolve(import.meta.dirname, '../../../../..');
const extractor = optionalLayersPath('extractor', { fallback: sourceRoot });
const { values } = parseArgs({ options: { config: { type: 'string' }, out: { type: 'string' } } });
const config = requireLayersPath('gameConfig', { cli: values.config });
const destination = requireLayersPath('wulingSource', { cli: values.out });
const reference = requireLayersPath('dialSource');
const webpDirectory = join(atlos, 'talos/apps/layers/public/dial/assets/textures');
const prefabDirectory = 'Assets/Beyond/DynamicAssets/Gameplay/UI/Prefabs/Map/';
const monoScriptClassId = 115;
const builtInPlane = '10209';
const attributes = ['vertices', 'normals', 'uv0', 'uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7', 'indices'];
const panelPaths = [
    'RegionMap3DPanel/RegionRoot/ZoomRoot/MoveRoot/Region02',
    'RegionMap3DPanel/RegionRoot/TerrainBackGround',
];

for (const ctor of [Map, WeakMap]) {
    ctor.prototype.getOrInsertComputed ??= function (key, create) {
        if (!this.has(key)) this.set(key, create(key));
        return this.get(key);
    };
}

const load = (entry, path) => resolve(extractor) === sourceRoot
    ? import(entry)
    : import(pathToFileURL(join(extractor, 'packages', path)).href);
const [
    { withContext },
    { resolveObjectArg },
    { PRUNE, walkPrefab },
    { objectKey },
    { loadMesh, loadShaderSummary, loadTexture },
    { parseMaterial },
    { UnityClass },
    { asPPtr, booleanField, numberField },
    { writeDds },
] = await Promise.all([
    load('3d-data-builder/install/context', 'extractor/src/context.ts'),
    load('3d-data-builder/cli/commands/inspect/shared', 'extractor/src/cli/commands/inspect/shared.ts'),
    load('3d-data-builder/game/prefabs/prefab-walk', 'extractor/src/game/prefabs/prefab-walk.ts'),
    load('3d-data-builder/install/assets/assets', 'extractor/src/game/assets/assets.ts'),
    load('3d-data-builder/install/assets/asset-decode', 'extractor/src/game/assets/asset-decode.ts'),
    load('3d-data-builder/formats/unity/material', 'formats/src/unity/material.ts'),
    load('3d-data-builder/formats/unity/serialized-file', 'formats/src/unity/serialized-file.ts'),
    load('3d-data-builder/formats/unity/values', 'formats/src/unity/values.ts'),
    load('3d-data-builder/formats/binary/dds', 'formats/src/binary/dds.ts'),
]);

const asString = value => value.toString();
const json = (value, indent) => JSON.stringify(value, (_, item) =>
    typeof item === 'bigint' ? asString(item) : item, indent);
const writeJson = (path, value) => writeFile(path, json(value, 2) + '\n');
const sorted = map => Object.fromEntries([...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const readJson = path => readFile(path, 'utf8').then(JSON.parse);

async function compareReference(scene, materials, index, stage) {
    const assets = join(reference, 'assets');
    const referenceScene = await readJson(join(assets, 'scene.json')).catch(error => {
        if (error.code === 'ENOENT') return;
        throw error;
    });
    if (!referenceScene) return;
    const [referenceIndex, referenceMaterials, referenceHover] = await Promise.all([
        readJson(join(assets, 'index.json')),
        readJson(join(assets, 'materials.json')),
        readJson(join(assets, 'animations/regionmap3d_map_hover.json')),
    ]);
    const changedFields = (native, old, fields) => fields.filter(key => !isDeepStrictEqual(native[key], old[key]));
    const compare = (native, old, fields) => Object.fromEntries(Object.entries(native).map(([key, value]) => [
        key, Object.hasOwn(old, key) ? changedFields(value, old[key], fields) : 'missing',
    ]));
    const byPath = bundle => {
        const nodes = new Map(bundle.nodes.map(row => [row.pathId, row]));
        const path = row => row.pathId !== bundle.rootPathId ? path(nodes.get(row.parentPathId)) + '/' + row.name : row.name;
        return Object.fromEntries(bundle.nodes.map(row => [path(row), row]));
    };
    const bundles = Object.fromEntries(scene.bundles.map(bundle => {
        const old = referenceScene.bundles.find(({ rootName }) => rootName === bundle.rootName);
        const fields = ['localPosition', 'localRotation', 'localScale', 'active', 'layer', 'mesh', 'renderer'];
        const current = byPath(bundle);
        const before = old && byPath(old);
        return [bundle.rootName, before ? {
            nodes: compare(current, before, fields),
            referenceOnly: Object.keys(before).filter(path => !Object.hasOwn(current, path)),
        } : 'missing'];
    }));
    const meshes = {};
    for (const [id, file] of Object.entries(index.meshBySrc)) {
        const oldFile = referenceIndex.meshBySrc[id];
        meshes[id] = !oldFile ? 'missing' : changedFields(
            await readJson(join(stage, file)),
            await readJson(join(assets, oldFile)),
            ['vertexCount', ...attributes, 'subMeshes'],
        );
    }
    const hover = Object.fromEntries(referenceHover.m_FloatCurves.map(({ path, attribute, curve }) => [
        path + ':' + attribute, { keys: curve.m_Curve.map(key => ({
            time: Math.fround(key.time),
            value: Math.fround(key.value.Value),
            inSlope: Math.fround(key.inSlope.Value),
            outSlope: Math.fround(key.outSlope.Value),
            weightedMode: key.weightedMode,
            inWeight: Math.fround(key.inWeight.Value),
            outWeight: Math.fround(key.outWeight.Value),
        })) },
    ]));
    const nativeHover = Object.fromEntries(scene.hoverTracks.map(track => [track.path + ':material.' + track.property, track]));
    await writeJson(join(stage, 'reference-comparison.json'), {
        bundles, meshes,
        materials: compare(materials, referenceMaterials, ['shader', 'keywords', 'floats', 'colors', 'textures']),
        hover: compare(nativeHover, hover, ['keys']),
    });
}

function validateMesh(mesh, indexWidth) {
    const { name, vertexCount, indices, subMeshes } = mesh;
    assert(typeof name === 'string' && Number.isSafeInteger(vertexCount) && vertexCount > 0, 'Invalid mesh header');
    assert(indices.length > 0 && indices.length % 3 === 0, name + ': invalid triangle index count');
    assert(subMeshes.length > 0, name + ': no submeshes');
    let end = 0;
    for (const part of subMeshes) {
        const { firstByte, indexCount, firstVertex, vertexCount: count } = part;
        assert([firstByte, indexCount, firstVertex, count].every(n => Number.isSafeInteger(n) && n >= 0) &&
            firstByte === end * indexWidth && indexCount % 3 === 0 && end + indexCount <= indices.length &&
            firstVertex + count <= vertexCount, name + ': invalid submesh range');
        const limit = end + indexCount;
        for (; end < limit; end++) {
            assert(Number.isSafeInteger(indices[end]) && indices[end] >= firstVertex &&
                indices[end] < firstVertex + count, name + ': index outside submesh vertex range at ' + end);
        }
    }
    assert.equal(end, indices.length, name + ': submeshes must cover all indices');
    let packedBytes = indices.length * 4;
    for (const attribute of attributes.slice(0, -1)) {
        const data = mesh[attribute];
        if (data == null && attribute !== 'vertices') continue;
        const dimensions = attribute.startsWith('uv') ? [1, 2, 3, 4] : [3];
        assert(data && dimensions.includes(data.length / vertexCount) &&
            data.every(value => Number.isFinite(Math.fround(value))), name + ': invalid ' + attribute);
        packedBytes += data.length * 4;
    }
    return packedBytes;
}

const decodePng = String.raw`
import json
from pathlib import Path
import struct
import sys
from io import BytesIO
from PIL import Image

mode, width, height, source, destination, source_png, source_webp = sys.argv[1:]
size = (int(width), int(height))
payload = Path(source).read_bytes()
native = Image.frombytes("RGBA", size, payload) if mode == "RGBA32" else Image.open(BytesIO(payload)).convert("RGBA")
if native.size != size:
    raise ValueError(f"decoded texture is {native.size}, expected {size}")
# Unity's first stored row is v=0. PNG rows are top-down and Three's image upload uses flipY.
flipped = native.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
flipped.save(destination, format="PNG")
raw_pixels = native.tobytes()
with Image.open(destination) as png:
    exported_pixels = png.tobytes()
    if png.mode != "RGBA" or png.size != size or exported_pixels != flipped.tobytes():
        raise ValueError("PNG did not round-trip to identical RGBA")

def comparison(path):
    if not Path(path).is_file():
        return {"present": False, "identical": False}
    with Image.open(path) as image:
        reference = image.convert("RGBA")
    if reference.size != size:
        return {"present": True, "identical": False, "referenceSize": list(reference.size)}
    data = reference.tobytes()
    total = size[0] * size[1]
    def equal_pixels(pixels):
        if pixels == data:
            return total
        return sum(a == b for a, b in zip(struct.iter_unpack("<I", pixels), struct.iter_unpack("<I", data)))
    return {
        "present": True,
        "identical": exported_pixels == data,
        "pixels": total,
        "equalPixelsAsDecoded": equal_pixels(raw_pixels),
        "equalPixelsYFlipped": equal_pixels(exported_pixels),
    }

print(json.dumps({"webmap3d": comparison(source_png), "dialWebp": comparison(source_webp)}))
`;

async function exportPackage(stage) {
    const meshes = new Map();
    const materials = new Map();
    const textures = new Map();
    const planeCabFiles = new Set();
    const bundles = [];
    const usedMaterials = new Set();
    const neutralTracks = new Map();
    let packedMeshBytes = 0;
    let manifestHash, hoverTracks, levels, initialMaterials;

    await withContext(config, async context => {
        const resolver = await context.resolver();
        const resolveRef = async (owner, pointer, classId) => {
            const ref = await resolver.resolve(owner, pointer);
            assert(ref?.info.classId === classId, objectKey(owner) + ': missing or unexpected target for ' + pointer.pathId);
            return ref;
        };

        async function addTexture(ref) {
            const name = await ref.file.peekName(ref.info);
            assert(name && /^[a-zA-Z0-9_.-]+$/.test(name), 'Invalid texture filename for ' + objectKey(ref));
            const previous = textures.get(name);
            assert(!previous || objectKey(previous) === objectKey(ref), 'Distinct textures share the name ' + name);
            textures.set(name, ref);
            return name;
        }

        const materialSources = new Map();
        async function readMaterial(ref) {
            const key = objectKey(ref);
            if (materialSources.has(key)) return materialSources.get(key);
            const record = parseMaterial(await resolver.read(ref));
            const shaderRef = await resolveRef(ref, record.shader, UnityClass.Shader);
            const unityShader = (await loadShaderSummary(resolver, shaderRef)).name;
            const slots = {};
            for (const [property, { texture, scale, offset }] of Object.entries(record.textures)) {
                if (!texture) continue;
                const tex = await addTexture(await resolveRef(ref, texture, UnityClass.Texture2D));
                slots[property] = { tex, scale, offset };
            }
            const { name, keywords, floats, colors } = record;
            const definition = { shader: unityShader, keywords, floats, colors, textures: slots };
            assert(!materials.has(name), 'Distinct materials share the name ' + name);
            materials.set(name, definition);
            const result = { name, definition, buildingTex: record.textures._BuildingTex };
            materialSources.set(key, result);
            return result;
        }

        async function readMesh(component) {
            const pointer = asPPtr((await component.read()).m_Mesh);
            const id = asString(pointer.pathId);
            if (id === '0') return undefined;
            const external = component.ref.file.file.externals[pointer.fileId - 1]?.pathName;
            if (id === builtInPlane && external?.toLowerCase() === 'library/unity default resources') {
                planeCabFiles.add(external);
                return { kind: 'plane', sourcePathId: id, assetName: 'Plane' };
            }
            const ref = await resolveRef(component.ref, pointer, UnityClass.Mesh);
            const key = objectKey(ref);
            if (meshes.has(id)) {
                const previous = meshes.get(id);
                assert.equal(previous.key, key, 'Mesh path ID collision at ' + id);
                return previous.sceneRef;
            }

            const { name, vertexCount, positions, normals, uvs, indices, submeshes } = await loadMesh(resolver, ref);
            const indexWidth = indices.BYTES_PER_ELEMENT;
            const indexed = Array.from(indices);
            const subMeshes = submeshes.map(({ firstIndex, indexCount, topology, baseVertex, firstVertex, vertexCount }) => {
                assert.equal(topology, 0, name + ': expected triangle topology');
                for (let i = firstIndex; i < firstIndex + indexCount; i++) indexed[i] += baseVertex;
                return { firstByte: firstIndex * indexWidth, indexCount, firstVertex, vertexCount };
            });
            const mesh = { name, vertexCount, vertices: Array.from(positions), normals: normals && Array.from(normals) };
            for (const [i, channel] of uvs.entries()) {
                if (!channel) continue;
                assert(i <= 7 && [1, 2, 3, 4].includes(channel.dimension), name + ': unsupported UV size in channel ' + i);
                mesh['uv' + i] = Array.from(channel.data);
            }
            assert(mesh.uv0 && mesh.normals, name + ': missing UV0 or normals');
            Object.assign(mesh, { indices: indexed, subMeshes });

            const sceneRef = { kind: 'asset', sourcePathId: id, assetName: name };
            const file = 'meshes/' + id + '_' + name.replaceAll(/[^a-zA-Z0-9_.-]/g, '_') + '.json';
            packedMeshBytes += validateMesh(mesh, indexWidth);
            // JSON.stringify normally erases the sign bit of zero.
            const serialized = JSON.stringify(mesh, (_, value) => Object.is(value, -0) ? '__NEGATIVE_ZERO__' : value)
                .replaceAll('"__NEGATIVE_ZERO__"', '-0');
            assert.deepEqual(JSON.parse(serialized), mesh, name + ': mesh dump changed decoded values');
            await writeFile(join(stage, file), serialized + '\n');
            meshes.set(id, { key, sceneRef, file });
            return sceneRef;
        }

        async function readBundle(asset, level, paths) {
            const root = await resolveObjectArg(context, resolver, prefabDirectory + asset, UnityClass.GameObject, {});
            const bundle = {
                cab: root.file.node.path,
                assetBundle: basename(resolver.manifest.bundleName(root.bundleIndex), '.ab'),
                rootName: basename(asset, '.prefab'),
                rootPathId: null,
                nodes: [],
            };
            await walkPrefab(resolver, root, {
                enter(node, parent) {
                    const path = parent ? parent + '/' + node.name : node.name;
                    return !paths || paths.some(target => target === path || target.startsWith(path + '/')) ? path : PRUNE;
                },
                async visit(node) {
                    const pathId = asString(node.transform.ref.info.pathId);
                    const row = {
                        pathId,
                        parentPathId: asString(node.parent?.transform.ref.info.pathId ?? 0n),
                        name: node.name,
                        active: node.active,
                        layer: numberField(node.data, 'm_Layer'),
                        localPosition: node.saved.position,
                        localRotation: node.saved.rotation,
                        localScale: node.saved.scale,
                    };
                    assert(!bundle.nodes.some(row => row.pathId === pathId), asset + ': duplicate transform ID ' + pathId);
                    assert(node.isRoot || bundle.nodes.some(parent => parent.pathId === row.parentPathId),
                        asset + ': transform parent missing for ' + node.name);
                    assert([row.localPosition, row.localRotation, row.localScale].every((v, i) =>
                        v.length === [3, 4, 3][i] && v.every(Number.isFinite)) &&
                        Math.abs(Math.hypot(...row.localRotation) - 1) < 1e-5, asset + ': invalid TRS for ' + node.name);
                    if (node.isRoot) {
                        assert.equal(node.name, bundle.rootName, 'Unexpected prefab root for ' + asset);
                        bundle.rootPathId = pathId;
                    }

                    for (const component of node.ofClass(UnityClass.MonoBehaviour)) {
                        const fields = await component.read();
                        if (Object.hasOwn(fields, 'minimapOutlineTex')) {
                            const script = await resolveRef(component.ref, asPPtr(fields.m_Script), monoScriptClassId);
                            assert.equal(await script.file.peekName(script.info), 'UIRegionBuildingTexManager');
                            assert(!row.minimapOutlineTex, node.name + ': multiple texture managers');
                            row.minimapOutlineTex = await addTexture(
                                await resolveRef(component.ref, asPPtr(fields.minimapOutlineTex), UnityClass.Texture2D));
                        }
                        if (node.isRoot && bundle.rootName === 'Region02' && Object.hasOwn(fields, '_cfg')) {
                            const script = await resolveRef(component.ref, asPPtr(fields.m_Script), monoScriptClassId);
                            assert.equal(await script.file.peekName(script.info), 'RegionMapSetting');
                            row.regionMapSetting = fields;
                        }
                        if (node.isRoot && bundle.rootName.endsWith('_building') && Object.hasOwn(fields, '_animationOut')) {
                            assert(!neutralTracks.has(bundle.rootName), asset + ': multiple _animationOut bindings');
                            const ref = await resolveRef(component.ref, asPPtr(fields._animationOut), UnityClass.AnimationClip);
                            const clip = await resolver.read(ref);
                            const tracks = clip.m_FloatCurves.flatMap(({ path, attribute, curve }) => {
                                if (!attribute.startsWith('material.')) return [];
                                const value = curve.m_Curve.at(-1)?.value;
                                assert(Number.isFinite(value), asset + ': invalid _animationOut endpoint for ' + path + ' ' + attribute);
                                return [[path, attribute.slice('material.'.length), value]];
                            });
                            assert(tracks.length, asset + ': _animationOut has no material curves');
                            neutralTracks.set(bundle.rootName, tracks);
                        }
                    }

                    const [filter] = node.ofClass(UnityClass.MeshFilter);
                    const [renderer] = node.ofClass(UnityClass.MeshRenderer);
                    if (filter) {
                        const mesh = await readMesh(filter);
                        if (mesh) row.mesh = mesh;
                    }
                    if (renderer) {
                        const fields = await renderer.read();
                        const keys = [];
                        for (const pointer of fields.m_Materials) {
                            const { name, definition, buildingTex } = await readMaterial(
                                await resolveRef(renderer.ref, asPPtr(pointer), UnityClass.Material));
                            let key = name;
                            if (row.minimapOutlineTex) {
                                assert(level && buildingTex, node.name + ': missing level or _BuildingTex slot');
                                const variantName = name.replace(/^M_(?:Region02_)?/, 'M_Region02_')
                                    .replace(/_lv\d+(?=_|$)/, '');
                                key = variantName + '_' + level + '_mask';
                                const override = { tex: row.minimapOutlineTex, scale: buildingTex.scale, offset: buildingTex.offset };
                                const variant = { ...definition, sourceMaterial: name,
                                    textures: { ...definition.textures, _BuildingTex: override } };
                                if (materials.has(key)) assert.deepEqual(materials.get(key), variant, 'Conflicting material ' + key);
                                materials.set(key, variant);
                            }
                            usedMaterials.add(key);
                            keys.push(key);
                        }
                        row.renderer = {
                            enabled: booleanField(fields, 'm_Enabled'),
                            rendererPriority: numberField(fields, 'm_RendererPriority'),
                            sortingLayerID: numberField(fields, 'm_SortingLayerID'),
                            sortingOrder: numberField(fields, 'm_SortingOrder'),
                            sortingFudge: numberField(fields, 'm_RendererSortingFudge'),
                            materials: keys,
                        };
                    }
                    bundle.nodes.push(row);
                },
            }, '');
            assert(bundle.rootPathId, 'No root for ' + asset);
            if (bundle.rootName.endsWith('_building'))
                assert(neutralTracks.has(bundle.rootName), asset + ': missing _animationOut clip');
            bundles.push(bundle);
            return bundle;
        }

        const panel = await readBundle('RegionMap3DPanel.prefab', undefined, panelPaths);
        for (const path of panelPaths) {
            let parentPathId = '0';
            for (const name of path.split('/')) {
                const node = panel.nodes.find(node => node.name === name && node.parentPathId === parentPathId);
                assert(node, 'Missing panel node at ' + path);
                parentPathId = node.pathId;
            }
        }

        const region = await readBundle('Region3D/Region02.prefab');
        manifestHash = resolver.manifest.contentHash;
        const { _cfg: { _keyData: ids, _valueData: settings } } = region.nodes[0].regionMapSetting;
        assert.equal(ids.length, settings.length, 'RegionMapSetting has uneven key/value arrays');
        assert.equal(new Set(ids).size, ids.length, 'Duplicate RegionMapSetting level ID');

        const tables = await Promise.all([context.world.pathHash(), context.world.initPathHash()]);
        const levelPaths = new Set(tables.flatMap(table => [...table.entries(
            path => /\/Region3D\/Level3D\/map02_[^/]+[.]prefab$/i.test(path),
        )].filter(([hash]) => resolver.manifest.findAssets(hash).length).map(([, path]) => basename(path))));
        levels = Object.fromEntries(ids.map((id, i) => {
            const { _model, _ground, _ui, uiRect } = settings[i];
            return [id, { building: _model, ground: _ground, ui: _ui, uiRect }];
        }));
        // Include complete level sets found in the manifest even before their RegionMapSetting is populated.
        for (const file of levelPaths) {
            const match = /^(map02_lv\d+|map02_indie_dg\d+)_(building|ground|ui)[.]prefab$/.exec(file);
            assert(match, 'Unrecognized Wuling diorama prefab ' + file);
            const [, stem, slot] = match;
            const id = stem.replace(/^map02_(?=indie_)/, '');
            const slots = levels[id] ??= {};
            assert(!slots[slot] || slots[slot] === file, id + ': conflicting ' + slot + ' prefab');
            slots[slot] = file;
        }
        for (const [id, slots] of Object.entries(levels)) {
            assert(slots.building && slots.ui, id + ': incomplete diorama prefab set');
            for (const slot of ['building', 'ground', 'ui']) {
                const prefab = slots[slot];
                if (!prefab) continue;
                assert(levelPaths.has(prefab), 'Diorama prefab missing in manifest: ' + prefab);
                const bundle = await readBundle('Region3D/Level3D/' + prefab, id.replace(/^map02_/, ''));
                assert(slot === 'ui' || bundle.nodes.some(node => node.mesh && node.renderer), prefab + ': missing rendered geometry');
                slots[slot] = bundle.rootName;
            }
        }
        await readBundle('Region3D/Spaceship.prefab');

        const readClip = async (name) => {
            const ref = await resolveObjectArg(context, resolver,
                'Assets/Beyond/DynamicAssets/Gameplay/UI/Animations/Map/' + name + '.anim', UnityClass.AnimationClip, {});
            return resolver.read(ref);
        };
        const hover = await readClip('regionmap3d_map_hover');
        hoverTracks = hover.m_FloatCurves.map(({ path, attribute, curve }) => {
            const property = /^material\.(_Alpha|_Lightness)$/.exec(attribute)?.[1];
            const keys = curve.m_Curve;
            assert(property && keys.length === 2 && keys[0].time === 0 && keys[1].time > 0 &&
                keys.every(key => key.inSlope === 0 && key.outSlope === 0 && key.weightedMode === 0 &&
                    Number.isFinite(key.value)), 'Unexpected hover curve at ' + path);
            return { path, property, keys };
        });
        const intro = await readClip('regionmap3d_region02_in');
        // Bake the material endpoints the game applies as it opens the view. Keep the serialized
        // material values in materials.json so the source and runtime adjustments are auditable.
        initialMaterials = intro.m_FloatCurves.flatMap(({ path, attribute, curve }) => {
            const property = /^material\.(_Alpha|_TintColorAlpha)$/.exec(attribute)?.[1];
            const key = curve.m_Curve.at(-1);
            return property && key && Number.isFinite(key.value)
                ? [{ path, property, value: key.value }]
                : [];
        });

        const textureRecords = new Map();
        const textureInput = join(stage, '.texture-input');
        for (const [name, ref] of textures) {
            const texture = await loadTexture(resolver, ref);
            const { width, height, format, srgb, sampler: { filterMode, wrapU, wrapV } } = texture;
            assert(texture.depth === 1 && texture.layers === 1 && texture.faces === 1, name + ': expected a 2D texture');
            const file = 'textures/' + name + '.png';
            const input = format.name === 'RGBA32' ? texture.levels[0] : writeDds(texture, { mip: 0 });
            await writeFile(textureInput, input);
            const result = spawnSync('python3', ['-c', decodePng, format.name, width, height, textureInput, join(stage, file),
                join(reference, 'assets', file), join(webpDirectory, name + '.webp')], { encoding: 'utf8' });
            if (result.error) throw result.error;
            assert.equal(result.status, 0, name + ': Pillow decode failed\n' + result.stderr);
            textureRecords.set(name, {
                file, width, height, mipCount: texture.levels.length, format: format.name, formatId: format.value, srgb, sampler: { filterMode, wrapU, wrapV },
                rowOrder: 'Y-flipped from Unity storage', ...JSON.parse(result.stdout),
            });
        }
        await rm(textureInput);
        await writeJson(join(stage, 'textures.json'), sorted(textureRecords));
    });

    assert(planeCabFiles.size, 'Missing built-in Plane reference');
    const meshFiles = [...meshes].filter(([, { file }]) => file);
    const textureNames = [...textures.keys()].sort();
    const index = {
        meshBySrc: sorted(meshFiles.map(([id, { file }]) => [id, file])),
        animations: [],
        textures: textureNames,
        missingTextures: [],
    };
    const scene = {
        format: 'Endfield RegionMap3D exact Transform/Mesh/Renderer graph v1',
        source: 'Endfield local VFS',
        worldMap: 'map001',
        coordinateSystem: 'Unity local TRS. The region model uses XZ horizontally and Y for elevation.',
        manifestHash,
        levels,
        hoverTracks,
        neutralTracks: sorted(neutralTracks),
        initialMaterials,
        sharedMeshRules: { [builtInPlane]: 'Unity built-in Plane (10x10, XZ)' },
        assetUsage: {
            materials: [...usedMaterials].sort(),
            assetMeshes: meshFiles.map(([, { sceneRef }]) => sceneRef.assetName).sort(),
            bundleRoots: bundles.map(({ rootName }) => rootName).sort(),
        },
        bundles,
    };

    await Promise.all([
        writeJson(join(stage, 'index.json'), index),
        writeJson(join(stage, 'scene.json'), scene),
        writeJson(join(stage, 'materials.json'), sorted(materials)),
    ]);
    await compareReference(scene, sorted(materials), index, stage);
    return {
        bundles: bundles.length,
        nodes: bundles.reduce((sum, { nodes }) => sum + nodes.length, 0),
        assetMeshes: meshFiles.length,
        materials: materials.size,
        textures: textures.size,
        packedMeshBytes,

    };
}

// Stage beside the destination so the final rename stays on one filesystem.
const outputDirectory = dirname(destination);
await mkdir(outputDirectory, { recursive: true });
const temporary = await mkdtemp(join(outputDirectory, '.region02-export-'));
const stage = join(temporary, 'export');
const previous = join(temporary, 'previous');
let keepPrevious = false;
try {
    await mkdir(stage);
    await Promise.all(['meshes', 'textures'].map(name => mkdir(join(stage, name))));
    const counts = await exportPackage(stage);
    let hadPrevious = true;
    try {
        await rename(destination, previous);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        hadPrevious = false;
    }
    try {
        await rename(stage, destination);
    } catch (error) {
        keepPrevious = hadPrevious;
        if (hadPrevious) {
            await rename(previous, destination);
            keepPrevious = false;
        }
        throw error;
    }
    console.log(json({ destination, ...counts }, 2));
} finally {
    if (!keepPrevious) await rm(temporary, { recursive: true, force: true });
}
