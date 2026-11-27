import { BufferAttribute, BufferGeometry, Color, DoubleSide, MeshStandardMaterial, Vector3 } from 'three';
import { elevationColor } from './elevation.ts';
import type { Region } from './region';

export const heightScale = 1.6;
// The main map uses Unity +Z as north. Three.js looks down from +Z,
// so display Unity +Z as -Z and keep Unity +X on the right.
export const worldZDirection = -1;

const rimDepth = 1.25;
const rimsByBatch = new WeakMap<Region['batches'][number], number[]>();

function rimEdges(batch: Region['batches'][number]): number[] {
    const cached = rimsByBatch.get(batch);
    if (cached) return cached;
    const { positions, indices } = batch;
    if (batch.rims) {
        const edges: number[] = [];
        for (let offset = 0; offset < indices.length; offset += 1) {
            if ((batch.rims[offset >>> 3] & (1 << (offset & 7))) === 0) continue;
            const triangle = offset - offset % 3;
            edges.push(indices[offset], indices[triangle + (offset + 1) % 3]);
        }
        rimsByBatch.set(batch, edges);
        return edges;
    }
    const count = positions.length / 3;
    const edges = new Map<number, number>();
    const mark = (a: number, b: number) => {
        const i = a * 3, j = b * 3;
        const dx = positions[i] - positions[j], dy = positions[i + 1] - positions[j + 1];
        const dz = positions[i + 2] - positions[j + 2];
        // Leave short navigation slivers alone. Only give the larger exposed edges a rim.
        if (dx * dx + dy * dy + dz * dz < 1) return;
        const key = Math.min(a, b) * count + Math.max(a, b);
        edges.set(key, edges.has(key) ? -1 : a * count + b);
    };
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        mark(a, b);
        mark(b, c);
        mark(c, a);
    }
    const rims: number[] = [];
    for (const edge of edges.values()) {
        if (edge >= 0) rims.push(Math.floor(edge / count), edge % count);
    }
    rimsByBatch.set(batch, rims);
    return rims;
}

export function createFloorGeometry(batch: Region['batches'][number], origin: Vector3, elevation: Region['elevation']): BufferGeometry {
    const surface = batch.positions.length;
    const rims = rimEdges(batch);
    const rimVertices = new Map<number, { index: number; degree: number }>();
    for (const vertex of rims) {
        const current = rimVertices.get(vertex);
        if (current) current.degree += 1;
        else rimVertices.set(vertex, { index: surface / 3 + rimVertices.size * 2, degree: 1 });
    }
    const positions = new Float32Array(surface + rimVertices.size * 6);
    const colors = new Float32Array(positions.length);
    const color = new Color();
    for (let i = 0; i < surface; i += 3) {
        const y = batch.positions[i + 1];
        positions[i] = batch.positions[i] - origin.x;
        positions[i + 1] = (y - origin.y) * heightScale;
        positions[i + 2] = (batch.positions[i + 2] - origin.z) * worldZDirection;
        elevationColor((y - elevation[0]) / (elevation[1] - elevation[0]), color);
        if (!batch.id) color.multiplyScalar(0.9);
        color.toArray(colors, i);
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(positions, 3));
    geometry.setAttribute('color', new BufferAttribute(colors, 3));
    const hidden = batch.hiddenFaces;
    let surfaceIndices = batch.indices.length;
    if (hidden) for (let face = 0; face < batch.indices.length / 3; face += 1) {
        if (hidden[face >>> 3] & (1 << (face & 7))) surfaceIndices -= 3;
    }
    const triangles = new Uint32Array(surfaceIndices + rims.length * 3);
    // Reflecting Z also reflects the triangle winding. Restore upward normals.
    let next = 0;
    for (let i = 0; i < batch.indices.length; i += 3) {
        const face = i / 3;
        if (hidden && (hidden[face >>> 3] & (1 << (face & 7)))) continue;
        triangles[next++] = batch.indices[i];
        triangles[next++] = batch.indices[i + 2];
        triangles[next++] = batch.indices[i + 1];
    }
    // Share vertices along the skirt for smoother normals, while keeping the top separate.
    for (const [vertex, { index, degree }] of rimVertices) {
        const source = vertex * 3, target = index * 3;
        for (let axis = 0; axis < 3; axis += 1) {
            positions[target + axis] = positions[target + 3 + axis] = positions[source + axis];
            colors[target + axis] = colors[source + axis] * 0.72;
            colors[target + 3 + axis] = colors[source + axis] * 0.43;
        }
        positions[target + 4] -= degree === 1 ? rimDepth * 0.35 : rimDepth;
    }
    for (let i = 0; i < rims.length; i += 2) {
        const a = rimVertices.get(rims[i])!.index;
        const b = rimVertices.get(rims[i + 1])!.index;
        triangles.set([a, b, a + 1, b, b + 1, a + 1], surfaceIndices + i * 3);
    }
    geometry.setIndex(new BufferAttribute(triangles, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    return geometry;
}

export function createFloorMaterial(originY: number): MeshStandardMaterial {
    const material = new MeshStandardMaterial({
        vertexColors: true, side: DoubleSide, roughness: 0.86, metalness: 0, forceSinglePass: true,
    });
    material.onBeforeCompile = (shader) => {
        shader.uniforms.elevationOrigin = { value: originY };
        shader.vertexShader = 'uniform float elevationOrigin; varying float vElevation;\n' + shader.vertexShader
            .replace('#include <begin_vertex>', `#include <begin_vertex>
                vElevation = position.y / ${heightScale.toFixed(2)} + elevationOrigin;`);
        // Draw antialiased contours only where height changes across the surface.
        // A level deck stays solid even if it lies exactly on a contour.
        shader.fragmentShader = 'varying float vElevation;\n' + shader.fragmentShader
            .replace('#include <color_fragment>', `#include <color_fragment>
                float heightGradient = fwidth(vElevation);
                float distanceToContour = abs(fract(vElevation / 12.0 + 0.5) - 0.5) * 12.0;
                float contourWidth = max(0.22, min(heightGradient, 1.25));
                float contour = 1.0 - smoothstep(0.0, contourWidth, distanceToContour);
                diffuseColor.rgb *= 1.0 - 0.30 * contour * smoothstep(0.06, 0.34, heightGradient)
                    * (1.0 - smoothstep(3.0, 8.0, heightGradient));
            `);
    };
    return material;
}
