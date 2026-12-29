import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PackedPackage } from '../../../../.cache/noclip/packages/extractor/src/pack/read-package.ts';
import { DrawRole, SPIN_FLOATS } from '../../../../.cache/noclip/packages/package-format/src/instances.ts';
import {
    decodeGeometryBlob, GEOMETRY_VERTEX_FORMATS, GeometryFlags, GeometryStreamFlags,
    GeometryVertexFormat, VertexAttribute,
} from '../../../../.cache/noclip/packages/package-format/src/geometry.ts';
import { MeshoptDecoder } from '../../../../.cache/noclip/packages/extractor/node_modules/meshoptimizer/meshopt_decoder.mjs';

const supportedMaterials = new Set(['lit', 'erosion', 'erosion-dynamic', 'dithered']);

function decodeVertices(geometry, stream) {
    const stride = GEOMETRY_VERTEX_FORMATS[stream.format].size;
    const bytes = new Uint8Array(geometry.vertexCount * stride);
    MeshoptDecoder.decodeVertexBuffer(bytes, geometry.vertexCount, stride, stream.data);
    return bytes.buffer;
}

function decode(raw, verticalRotor, restPose) {
    const geometry = decodeGeometryBlob(raw);
    const stream = geometry.streams.find((entry) => entry.attribute === VertexAttribute.Position);
    if (!stream || (stream.format !== GeometryVertexFormat.Float32x4 && stream.format !== GeometryVertexFormat.Unorm16x4)) {
        throw new Error('Unsupported landmark vertex format');
    }
    const vertices = decodeVertices(geometry, stream);
    const indexSize = geometry.flags & GeometryFlags.IndexU32 ? 4 : 2;
    const indexBytes = new Uint8Array(geometry.indexCount * indexSize);
    MeshoptDecoder.decodeIndexBuffer(indexBytes, geometry.indexCount, indexSize, geometry.indices);
    return {
        position: stream,
        vertices: stream.format === GeometryVertexFormat.Float32x4 ? new Float32Array(vertices) : new Uint16Array(vertices),
        indices: indexSize === 4 ? new Uint32Array(indexBytes.buffer) : new Uint16Array(indexBytes.buffer),
        submeshes: geometry.submeshes,
        rotation: !restPose && geometry.animation
            ? (verticalRotor ? verticalRotation(geometry) : wheelRotation(geometry.animation)) : undefined,
    };
}

function verticalRotation(geometry) {
    const { boneCount, frameCount, frameRate, matrices } = geometry.animation;
    const weightStream = geometry.streams.find((entry) => entry.attribute === VertexAttribute.BlendWeight);
    const boneStream = geometry.streams.find((entry) => entry.attribute === VertexAttribute.BlendIndices);
    if (boneCount < 1 || frameCount < 2 || !(frameRate > 0) ||
        weightStream?.format !== GeometryVertexFormat.Unorm16x4 ||
        (boneStream?.format !== GeometryVertexFormat.Uint8x4 && boneStream?.format !== GeometryVertexFormat.Uint16x4)) {
        throw new Error('Unsupported vertical rotor animation');
    }
    const stride = boneCount * 12;
    const pose = matrices.subarray(0, stride);
    const x = pose[3], z = pose[11];
    if (Math.hypot(x, z) < 1e-3) throw new Error('Vertical rotor has no off-axis reference bone');
    const angles = [];
    for (let frame = 0; frame < frameCount; frame++) {
        const at = frame * stride;
        const nextX = matrices[at + 3], nextZ = matrices[at + 11];
        const angle = Math.atan2(nextX * z - nextZ * x, nextX * x + nextZ * z);
        const c = Math.cos(angle), s = Math.sin(angle);
        // All bone transforms must be the first pose rotated around the same local Y axis.
        for (let bone = 0; bone < stride; bone += 12) {
            for (let column = 0; column < 4; column++) {
                const i = bone + column;
                const tolerance = column === 3 ? 1e-2 : 1e-3;
                if (![c * pose[i] + s * pose[i + 8], pose[i + 4], c * pose[i + 8] - s * pose[i]]
                    .every((value, row) => Math.abs(matrices[at + i + row * 4] - value) < tolerance)) {
                    throw new Error('Vertical rotor animation is not a rigid turn around its local Y axis');
                }
            }
        }
        angles.push(Math.round(angle * 1e6) / 1e6);
    }
    const totalTurn = angles.reduce((sum, angle, frame) => {
        const step = (angles[frame + 1] ?? angles[0]) - angle;
        return sum + Math.atan2(Math.sin(step), Math.cos(step));
    }, 0);
    const bones = decodeVertices(geometry, boneStream);
    return {
        pose,
        speed: totalTurn * frameRate / frameCount,
        motion: { frameRate, angles },
        skin: {
            weights: new Uint16Array(decodeVertices(geometry, weightStream)),
            bones: boneStream.format === GeometryVertexFormat.Uint8x4 ? new Uint8Array(bones) : new Uint16Array(bones),
        },
    };
}

function wheelRotation({ boneCount, frameCount, frameRate, matrices }) {
    if (boneCount !== 1 || frameCount < 2 || !(frameRate > 0)) throw new Error('Unsupported wheel animation');
    const pose = matrices.subarray(0, 12);
    const phase = Math.atan2(pose[4], pose[0]);
    const delta = Math.atan2(matrices[16], matrices[12]) - phase;
    const step = Math.atan2(Math.sin(delta), Math.cos(delta));
    const last = frameCount - 1;
    // Some baked loops hold the same closing pose for one extra frame.
    const holdsClosingPose = pose.every((value, i) => Math.abs(matrices[last * 12 + i] - value) < 1e-4 &&
        Math.abs(matrices[(last - 1) * 12 + i] - value) < 1e-4);
    // Only collapse an authored clip into a rotor if it really is one rigid, constant-speed turn.
    for (let frame = 0; frame < frameCount; frame++) {
        const angle = phase + (holdsClosingPose && frame === last ? frame - 1 : frame) * step;
        const c = Math.cos(angle), s = Math.sin(angle);
        const expected = [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0];
        if (expected.some((value, i) => !(Math.abs(matrices[frame * 12 + i] - value) < 1e-3))) {
            throw new Error('Wheel animation is not a rigid rotation around its local Z axis');
        }
    }
    return { pose, speed: step * frameRate };
}

function rotorTransform(block, row, verticalRotor) {
    const m = block.transforms.subarray(row * 12, row * 12 + 12);
    const i = verticalRotor ? 2 : 0, j = verticalRotor ? 0 : 1;
    const x = [m[i], m[i + 4], m[i + 8]], y = [m[j], m[j + 4], m[j + 8]];
    const length = Math.hypot(...x);
    if (!(length > 0) || Math.abs(length - Math.hypot(...y)) > length * 1e-3 ||
        Math.abs(x[0] * y[0] + x[1] * y[1] + x[2] * y[2]) > length * length * 1e-3) {
        throw new Error('Landmark instance stretches its plane of rotation');
    }
    const axis = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
    const axisLength = Math.hypot(...axis);
    return {
        pivot: block.origin.map((value, i) => value + m[i * 4 + 3]),
        axis: axis.map((value) => value / axisLength),
    };
}

function determinant(m) {
    return m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8])
        + m[2] * (m[4] * m[9] - m[5] * m[8]);
}

function appendDraw(output, geometry, draw, origin, transform) {
    const { position, vertices, indices, submeshes, rotation } = geometry;
    const { baseVertex, firstIndex, indexCount, vertexCount } = submeshes[draw.submesh];
    const start = output.positions.length / 3;
    const scale = position.format === GeometryVertexFormat.Unorm16x4 ? 1 / 65535 : 1;
    const dequantize = (position.flags & GeometryStreamFlags.Dequantize) !== 0;
    for (let vertex = baseVertex; vertex < baseVertex + vertexCount; vertex++) {
        const p = [0, 1, 2].map((i) => {
            const value = vertices[vertex * 4 + i] * scale;
            return dequantize ? position.offset[i] + value * position.scale[i] : value;
        });
        if (rotation?.skin) {
            const { pose, skin: { weights, bones } } = rotation;
            const [x, y, z] = p;
            p.fill(0);
            for (let i = vertex * 4; i < vertex * 4 + 4; i++) {
                if (!weights[i]) continue;
                const weight = weights[i] / 65535;
                for (let axis = 0; axis < 3; axis++) {
                    const m = bones[i] * 12 + axis * 4;
                    p[axis] += weight * (pose[m] * x + pose[m + 1] * y + pose[m + 2] * z + pose[m + 3]);
                }
            }
        } else if (rotation) {
            const { pose } = rotation;
            const [x, y] = p;
            p[0] = pose[0] * x + pose[1] * y;
            p[1] = pose[4] * x + pose[5] * y;
        }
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

async function readLandmarkScene(pack, scene, generation) {
    if (pack.manifest.generation !== generation) throw new Error('Unverified landmark placements for ' + scene);
    const [chains, materials, geometries] = await Promise.all([pack.chains(), pack.materials(), pack.geometries()]);
    const blocks = new Map(), meshes = new Map();
    const readBlock = async (id) => {
        if (!blocks.has(id)) blocks.set(id, await pack.readInstanceBlock(id));
        return blocks.get(id);
    };
    const appendRow = async (output, block, row, {
        pivot, blendedMaterials = [], submeshes, baked = false, verticalRotor = false,
        minimumLod = pivot ? 3 : 2, assembly, restPose = false,
    } = {}) => {
        const draws = chains[block.chains[row]]?.draws.filter((draw) => {
            const material = materials.entries[draw.material];
            const geometry = geometries.entry(draw.geometry);
            return draw.role === DrawRole.Lit && draw.particles === null && geometry.status === 'ready' &&
                Boolean(geometry.animationFrames) === (baked || restPose) && material?.status === 'ready' &&
                (material.renderQueue < 3000 || blendedMaterials.includes(draw.material)) &&
                (supportedMaterials.has(material.surface.kind) ||
                    (material.surface.kind === 'effectStack' && blendedMaterials.includes(draw.material))) &&
                (!submeshes || submeshes.includes(draw.submesh));
        }) ?? [];
        if (!draws.length) return false;
        const lod = Math.min(...draws.filter(({ lod }) => lod >= minimumLod).map(({ lod }) => lod));
        const chosen = Number.isFinite(lod) ? lod : Math.max(...draws.map(({ lod }) => lod));
        let transform = block.transforms.subarray(row * 12, row * 12 + 12);
        let origin = pivot ? block.origin.map((value, axis) => value - pivot[axis]) : block.origin;
        if (assembly?.scale !== undefined) {
            // Scale the complete landmark around a shared world-space anchor.
            const { anchor, scale } = assembly;
            origin = origin.map((value, axis) => anchor[axis] + (value - anchor[axis]) * scale);
            transform = transform.map((value) => value * scale);
        }
        for (const draw of draws) {
            if (draw.lod !== chosen) continue;
            const geometry = geometries.blob(draw.geometry);
            const key = restPose ? `${geometry}:rest` : geometry;
            if (!meshes.has(key)) meshes.set(key, decode(await pack.readBlob(geometry), verticalRotor, restPose));
            const mesh = meshes.get(key);
            if (baked) {
                const speed = mesh.rotation?.speed;
                if (!speed || (output.speed && Math.abs(output.speed - speed) > 1e-4)) {
                    throw new Error(`Incompatible landmark rotation at row ${row}`);
                }
                output.speed ??= speed;
                if (verticalRotor) output.motion = mesh.rotation.motion;
            }
            appendDraw(output, mesh, draw, origin, transform);
        }
        return true;
    };
    return { readBlock, appendRow };
}

export async function loadSelectedAssembly(releaseDir, { scene, generation, blob, instances }) {
    await MeshoptDecoder.ready;
    await using pack = await PackedPackage.open(join(releaseDir, 'packages', scene));
    const { readBlock, appendRow } = await readLandmarkScene(pack, scene, generation);
    const block = await readBlock(blob);
    const output = { positions: [], indices: [] };
    const ids = new Set(), rows = new Set();
    for (const instance of instances) {
        const { blob: instanceBlob, row, id } = instance;
        if (instanceBlob !== blob || !Number.isInteger(row) || row < 0 || row >= block.chains.length ||
            !Number.isSafeInteger(id) || ids.has(id) || rows.has(row) || !await appendRow(output, block, row)) {
            throw new Error(`Invalid assembly binding for ${scene}/${id} at ${instanceBlob}/${row}`);
        }
        ids.add(id);
        rows.add(row);
    }
    return output;
}

export async function loadLandmarks(releaseDir) {
    // The instance coordinates and blob indices are bound to one package generation.
    const selection = JSON.parse(await readFile(new URL('./landmarks.json', import.meta.url), 'utf8'));
    await MeshoptDecoder.ready;
    const landmarks = new Map();
    for (const [scene, { generation, levels }] of Object.entries(selection)) {
        await using pack = await PackedPackage.open(join(releaseDir, 'packages', scene));
        const { readBlock, appendRow } = await readLandmarkScene(pack, scene, generation);
        for (const [level, references] of Object.entries(levels)) {
            const output = { positions: [], indices: [], rotors: [], styles: [] };
            const instances = references.flatMap((reference) => reference.parts
                ? reference.parts.map((part) => ({ ...part, assembly: reference })) : reference);
            for (const reference of instances) {
                const { id, blob, row, spinBlocks, wheelParts, verticalRotor } = reference;
                const block = await readBlock(blob);
                if (wheelParts || verticalRotor) {
                    const rotor = { positions: [], indices: [], ...rotorTransform(block, row, verticalRotor) };
                    const transform = block.transforms.subarray(row * 12, row * 12 + 12);
                    for (const part of [row, ...(wheelParts ?? [])]) {
                        const placement = block.transforms.subarray(part * 12, part * 12 + 12);
                        if (placement.length !== 12 || transform.some((value, i) => Math.abs(value - placement[i]) > 1e-4) ||
                            !await appendRow(rotor, block, part, { pivot: rotor.pivot, baked: true, verticalRotor })) {
                            throw new Error(`Incomplete landmark rotor for ${level}/${id} at row ${part}`);
                        }
                    }
                    output.rotors.push(rotor);
                    continue;
                }
                if (!spinBlocks) {
                    const start = output.indices.length;
                    if (!await appendRow(output, block, row, reference)) {
                        throw new Error(`No visible landmark mesh for ${level}/${id}`);
                    }
                    const style = reference.assembly?.style;
                    if (style) {
                        const count = output.indices.length - start;
                        const previous = output.styles.at(-1);
                        if (previous?.style === style && previous.start + previous.count === start) previous.count += count;
                        else output.styles.push({ start, count, style });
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
