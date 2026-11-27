import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PackedPackage } from '../../.cache/noclip/packages/extractor/src/pack/read-package.ts';
import { DrawRole, SPIN_FLOATS } from '../../.cache/noclip/packages/package-format/src/instances.ts';
import {
    decodeGeometryBlob, GEOMETRY_VERTEX_FORMATS, GeometryFlags, GeometryStreamFlags,
    GeometryVertexFormat, VertexAttribute,
} from '../../.cache/noclip/packages/package-format/src/geometry.ts';
import { MeshoptDecoder } from '../../.cache/noclip/packages/extractor/node_modules/meshoptimizer/meshopt_decoder.mjs';

const supportedMaterials = new Set(['lit', 'erosion', 'erosion-dynamic', 'dithered']);

function decode(raw) {
    const geometry = decodeGeometryBlob(raw);
    const stream = geometry.streams.find((entry) => entry.attribute === VertexAttribute.Position);
    if (!stream || (stream.format !== GeometryVertexFormat.Float32x4 && stream.format !== GeometryVertexFormat.Unorm16x4)) {
        throw new Error('Unsupported landmark vertex format');
    }
    const stride = GEOMETRY_VERTEX_FORMATS[stream.format].size;
    const bytes = new Uint8Array(geometry.vertexCount * stride);
    MeshoptDecoder.decodeVertexBuffer(bytes, geometry.vertexCount, stride, stream.data);
    const indexSize = geometry.flags & GeometryFlags.IndexU32 ? 4 : 2;
    const indexBytes = new Uint8Array(geometry.indexCount * indexSize);
    MeshoptDecoder.decodeIndexBuffer(indexBytes, geometry.indexCount, indexSize, geometry.indices);
    return {
        position: stream,
        vertices: stream.format === GeometryVertexFormat.Float32x4 ? new Float32Array(bytes.buffer) : new Uint16Array(bytes.buffer),
        indices: indexSize === 4 ? new Uint32Array(indexBytes.buffer) : new Uint16Array(indexBytes.buffer),
        submeshes: geometry.submeshes,
    };
}

function determinant(m) {
    return m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8])
        + m[2] * (m[4] * m[9] - m[5] * m[8]);
}

function appendDraw(output, geometry, draw, origin, transform) {
    const { position, vertices, indices, submeshes } = geometry;
    const { baseVertex, firstIndex, indexCount, vertexCount } = submeshes[draw.submesh];
    const start = output.positions.length / 3;
    const scale = position.format === GeometryVertexFormat.Unorm16x4 ? 1 / 65535 : 1;
    const dequantize = (position.flags & GeometryStreamFlags.Dequantize) !== 0;
    for (let vertex = baseVertex; vertex < baseVertex + vertexCount; vertex++) {
        const p = [0, 1, 2].map((i) => {
            const value = vertices[vertex * 4 + i] * scale;
            return dequantize ? position.offset[i] + value * position.scale[i] : value;
        });
        for (let axis = 0; axis < 3; axis++) {
            const m = axis * 4;
            output.positions.push(origin[axis] + transform[m + 3] +
                transform[m] * p[0] + transform[m + 1] * p[1] + transform[m + 2] * p[2]);
        }
    }
    const mirrored = determinant(transform) < 0;
    for (let i = firstIndex; i < firstIndex + indexCount; i += 3) {
        output.indices.push(start + indices[i], start + indices[i + (mirrored ? 2 : 1)],
            start + indices[i + (mirrored ? 1 : 2)]);
    }
}

function spinAt(block, row) {
    const index = block.spins.rows.indexOf(row);
    if (index < 0) return;
    const at = index * SPIN_FLOATS;
    return Array.from(block.spins.values.subarray(at, at + SPIN_FLOATS),
        (value, axis) => axis < 3 ? value + block.origin[axis] : value);
}

export async function loadLandmarks(releaseDir) {
    // The instance coordinates and blob indices are bound to one package generation.
    const selection = JSON.parse(await readFile(new URL('./landmarks.json', import.meta.url), 'utf8'));
    await MeshoptDecoder.ready;
    const landmarks = new Map();
    for (const [scene, { generation, levels }] of Object.entries(selection)) {
        await using pack = await PackedPackage.open(join(releaseDir, 'packages', scene));
        if (pack.manifest.generation !== generation) throw new Error('Unverified landmark placements for ' + scene);
        const [chains, materials, geometries] = await Promise.all([pack.chains(), pack.materials(), pack.geometries()]);
        const blocks = new Map(), meshes = new Map();
        const readBlock = async (id) => {
            if (!blocks.has(id)) blocks.set(id, await pack.readInstanceBlock(id));
            return blocks.get(id);
        };
        const appendRow = async (output, block, row, { pivot, blendedMaterials = [], submeshes } = {}) => {
            const draws = chains[block.chains[row]]?.draws.filter((draw) => {
                const material = materials.entries[draw.material];
                const geometry = geometries.entry(draw.geometry);
                return draw.role === DrawRole.Lit && draw.particles === null && geometry.status === 'ready' &&
                    !geometry.animationFrames && material?.status === 'ready' &&
                    (material.renderQueue < 3000 || blendedMaterials.includes(draw.material)) &&
                    supportedMaterials.has(material.surface.kind) && (!submeshes || submeshes.includes(draw.submesh));
            }) ?? [];
            if (!draws.length) return false;
            const minimumLod = pivot ? 3 : 2;
            const lod = Math.min(...draws.filter(({ lod }) => lod >= minimumLod).map(({ lod }) => lod));
            const chosen = Number.isFinite(lod) ? lod : Math.max(...draws.map(({ lod }) => lod));
            const transform = block.transforms.subarray(row * 12, row * 12 + 12);
            const origin = pivot ? block.origin.map((value, axis) => value - pivot[axis]) : block.origin;
            for (const draw of draws) {
                if (draw.lod !== chosen) continue;
                const geometry = geometries.blob(draw.geometry);
                if (!meshes.has(geometry)) meshes.set(geometry, decode(await pack.readBlob(geometry)));
                appendDraw(output, meshes.get(geometry), draw, origin, transform);
            }
            return true;
        };
        for (const [level, references] of Object.entries(levels)) {
            const output = { positions: [], indices: [], rotors: [] };
            for (const { id, blob, row, spinBlocks, blendedMaterials, submeshes } of references) {
                const block = await readBlock(blob);
                if (!spinBlocks) {
                    if (!await appendRow(output, block, row, { blendedMaterials, submeshes })) {
                        throw new Error(`No visible landmark mesh for ${level}/${id}`);
                    }
                    continue;
                }
                const spin = spinAt(block, row);
                if (!spin || !spin.every(Number.isFinite) || !spin[6]) throw new Error(`Missing landmark spin for ${level}/${id}`);
                const pivot = spin.slice(0, 3);
                const rotor = { positions: [], indices: [], pivot, axis: spin.slice(3, 6), speed: spin[6] };
                // Components on both sides of the wheel can be in different instance blobs.
                for (const id of [blob, ...spinBlocks]) {
                    const part = await readBlock(id);
                    for (const candidate of part.spins.rows) {
                        if (spinAt(part, candidate).every((value, axis) => Math.abs(value - spin[axis]) < 1e-3)) {
                            await appendRow(rotor, part, candidate, { pivot });
                        }
                    }
                }
                if (!rotor.indices.length) throw new Error(`No visible rotor mesh for ${level}/${id}`);
                output.rotors.push(rotor);
            }
            if (output.indices.length || output.rotors.length) landmarks.set(level, output);
        }
    }
    return landmarks;
}
