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
    const positions = new Float32Array(surface + rims.length * 6);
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
    const triangles = new Uint32Array(batch.indices.length + rims.length * 3);
    triangles.set(batch.indices);
    // Reflecting Z also reflects the triangle winding. Restore upward normals.
    for (let i = 0; i < batch.indices.length; i += 3) {
        [triangles[i + 1], triangles[i + 2]] = [triangles[i + 2], triangles[i + 1]];
    }
    for (let i = 0; i < rims.length; i += 2) {
        const start = surface + i * 6;
        const vertex = start / 3;
        for (let corner = 0; corner < 4; corner += 1) {
            const source = rims[i + (corner % 2)] * 3;
            const target = start + corner * 3;
            const underside = corner >= 2;
            const shade = underside ? 0.43 : 0.72;
            for (let axis = 0; axis < 3; axis += 1) {
                positions[target + axis] = positions[source + axis];
                colors[target + axis] = colors[source + axis] * shade;
            }
            if (underside) positions[target + 1] -= rimDepth;
        }
        // Separate the side normals from the top so platform edges stay sharp.
        triangles.set([vertex, vertex + 1, vertex + 2, vertex + 1, vertex + 3, vertex + 2], batch.indices.length + i * 3);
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
