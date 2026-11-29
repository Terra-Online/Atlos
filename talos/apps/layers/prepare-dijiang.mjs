import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BufferAttribute, BufferGeometry } from 'three';
import selection from './dijiang-exterior.json' with { type: 'json' };
import { loadSelectedAssembly } from './landmark-source.mjs';

const extractor = createRequire(new URL('../../.cache/noclip/packages/extractor/package.json', import.meta.url));
const release = process.env.LAYERS_POINT_RELEASE ? resolve(process.env.LAYERS_POINT_RELEASE) : null;

export async function prepareDijiangHull() {
    if (!release) throw new Error('Missing required environment variable LAYERS_POINT_RELEASE');
    const { MeshoptSimplifier } = await import(pathToFileURL(extractor.resolve('meshoptimizer/simplifier')).href);
    await MeshoptSimplifier.ready;
    const source = await loadSelectedAssembly(release, selection);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < source.positions.length; i++) {
        const axis = i % 3, value = source.positions[i];
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
    }
    console.log('Dijiang exterior source', selection.instances.length, 'parts,',
        source.positions.length / 3, 'vertices,', source.indices.length, 'indices, bounds', { min, max });
    const positions = Float32Array.from(source.positions);
    const remap = MeshoptSimplifier.generatePositionRemap(positions, 3);
    const welded = Uint32Array.from(source.indices, (index) => remap[index]);
    const [simplified] = MeshoptSimplifier.simplifySloppy(welded, positions, 3, null, 90000, .003);
    const [compact, vertexCount] = MeshoptSimplifier.compactMesh(simplified);
    if (vertexCount === 0 || vertexCount > 65536) throw new Error('Dijiang hull does not fit 16-bit indices');

    // Center the compact hull on the original hull's bounds, at a fixed width of 750.
    const center = min.map((value, axis) => (value + max[axis]) / 2);
    const scale = 750 / (max[2] - min[2]);
    const vertices = new Float32Array(vertexCount * 3);
    for (let i = 0; i < compact.length; i++) {
        if (compact[i] === 0xffffffff) continue;
        const n = compact[i] * 3;
        vertices[n] = (center[2] - positions[i * 3 + 2]) * scale;
        vertices[n + 1] = (positions[i * 3 + 1] - center[1]) * scale;
        vertices[n + 2] = (center[0] - positions[i * 3]) * scale;
    }
    const indices = Uint16Array.from(simplified);
    // Swapping X and Z changes handedness. Normals must follow the display winding.
    for (let i = 0; i < indices.length; i += 3) {
        const index = indices[i + 1];
        indices[i + 1] = indices[i + 2];
        indices[i + 2] = index;
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(vertices, 3));
    geometry.setIndex(new BufferAttribute(indices, 1));
    geometry.computeVertexNormals();
    // The hull material samples its stripe in screen space, so the mesh only needs positions, normals and indices.
    const normals = geometry.getAttribute('normal').array;
    console.log('Dijiang Diorama hull', vertexCount, 'vertices,', indices.length, 'indices');
    return { vertices, normals, indices, sourceGeneration: selection.generation };
}
