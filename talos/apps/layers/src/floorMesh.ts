import { BufferAttribute, BufferGeometry, Color, DoubleSide, MeshStandardMaterial, Vector3 } from 'three';
import { elevationColor } from './elevation.ts';
import type { Region } from './region';

export const heightScale = 1.6;
// The main map uses Unity +Z as north. Three.js looks down from +Z,
// so display Unity +Z as -Z and keep Unity +X on the right.
export const worldZDirection = -1;

export function createFloorGeometry(batch: Region['batches'][number], origin: Vector3, elevation: Region['elevation']): BufferGeometry {
    const positions = new Float32Array(batch.positions.length);
    const colors = new Float32Array(positions.length);
    const color = new Color();
    for (let i = 0; i < positions.length; i += 3) {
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
    const triangles = batch.indices.slice();
    // Reflecting Z also reflects the triangle winding. Restore upward normals.
    for (let i = 0; i < triangles.length; i += 3) {
        [triangles[i + 1], triangles[i + 2]] = [triangles[i + 2], triangles[i + 1]];
    }
    geometry.setIndex(new BufferAttribute(triangles, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    return geometry;
}

export function createFloorMaterial(originY: number): MeshStandardMaterial {
    const material = new MeshStandardMaterial({
        vertexColors: true, side: DoubleSide, roughness: 0.96, metalness: 0, forceSinglePass: true,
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
                diffuseColor.rgb *= 1.0 - 0.22 * contour * smoothstep(0.06, 0.34, heightGradient)
                    * (1.0 - smoothstep(3.0, 8.0, heightGradient));
            `);
    };
    return material;
}
