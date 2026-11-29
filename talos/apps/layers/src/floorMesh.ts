import { Box3, BufferAttribute, BufferGeometry, Color, DoubleSide, Matrix4, MeshDepthMaterial, MeshStandardMaterial, NoBlending, RGBADepthPacking, Vector2, Vector3, type WebGLProgramParametersWithUniforms } from 'three';
import { elevationColor } from './elevation.ts';
import type { Region } from './region';

export const heightScale = 1.6;
// The main map uses Unity +Z as north. Three.js looks down from +Z,
// so display Unity +Z as -Z and keep Unity +X on the right.
export const worldZDirection = -1;
export const cameraDirection = new Vector3(0.73, 0.59, 1).normalize();

const rimDepth = 1.25;
const rimsByBatch = new WeakMap<Region['batches'][number], number[]>();
const fitPoints = new WeakMap<BufferGeometry, readonly Vector3[]>();
const fitIndices = new WeakMap<Region['batches'][number], ReadonlySet<number>>();
type FitCell = { bounds: Box3; offsets: Uint32Array };
type FitGroup = { bounds: Box3; cells: FitCell[] };
const fitGroups = new WeakMap<BufferGeometry, FitGroup[]>();
const viewRight = new Vector3(0, 1, 0).cross(cameraDirection).normalize();
const viewUp = cameraDirection.clone().cross(viewRight);
const defaultAxes = [viewRight, viewUp, cameraDirection];
// Each direction contributes both extrema. Include the default camera basis for exact reset and entrance fits.
const fitDirections = [
    new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1),
    new Vector3(1, 1, 0), new Vector3(1, -1, 0), new Vector3(1, 0, 1), new Vector3(1, 0, -1),
    new Vector3(0, 1, 1), new Vector3(0, 1, -1),
    new Vector3(1, 1, 1), new Vector3(1, 1, -1), new Vector3(1, -1, 1), new Vector3(1, -1, -1),
    ...defaultAxes,
];

function getFitIndices(batch: Region['batches'][number], positions: Float32Array) {
    const indices = fitIndices.get(batch);
    if (indices) return indices;
    const extremes = new Set<number>();
    // Scene and preview copies differ only by translation, which preserves the supporting vertices.
    for (const { x, y, z } of fitDirections) {
        let min = Infinity, max = -Infinity, first = 0, last = 0;
        for (let i = 0; i < positions.length; i += 3) {
            const projection = x * positions[i] + y * positions[i + 1] + z * positions[i + 2];
            if (projection < min) { min = projection; first = i; }
            if (projection > max) { max = projection; last = i; }
        }
        extremes.add(first);
        extremes.add(last);
    }
    fitIndices.set(batch, extremes);
    return extremes;
}

export function getFloorFitPoints(geometry: BufferGeometry) {
    return fitPoints.get(geometry);
}

function cacheFitCells(geometry: BufferGeometry, positions: Float32Array, { min, max }: Box3) {
    const groupSize = 4;
    const divisions = groupSize ** 2;
    const scale = (extent: number) => (divisions - 1e-6) / (extent || 1);
    const sx = scale(max.x - min.x), sy = scale(max.y - min.y), sz = scale(max.z - min.z);
    const cells: ({ bounds: Box3; offsets: number[] } | undefined)[] = new Array(divisions ** 3);
    const point = new Vector3();
    for (let i = 0; i < positions.length; i += 3) {
        const { x, y, z } = point.fromArray(positions, i);
        const bx = Math.floor((x - min.x) * sx), by = Math.floor((y - min.y) * sy), bz = Math.floor((z - min.z) * sz);
        const cell = cells[bx + divisions * (by + divisions * bz)] ??= { bounds: new Box3(), offsets: [] };
        cell.bounds.expandByPoint(point);
        cell.offsets.push(i);
    }
    const groups: (FitGroup | undefined)[] = new Array(groupSize ** 3);
    cells.forEach((cell, i) => {
        if (!cell) return;
        const x = Math.floor(i % divisions / groupSize);
        const y = Math.floor(Math.floor(i / divisions) % divisions / groupSize);
        const z = Math.floor(i / (divisions * divisions * groupSize));
        const group = groups[x + groupSize * (y + groupSize * z)] ??= { bounds: new Box3(), cells: [] };
        group.bounds.union(cell.bounds);
        group.cells.push({ bounds: cell.bounds, offsets: new Uint32Array(cell.offsets) });
    });
    fitGroups.set(geometry, groups.filter((group) => group !== undefined));
}

function canExtendFit({ min: lo, max: hi }: Box3, x: number, y: number, z: number, min: number, max: number) {
    return x * (x < 0 ? hi.x : lo.x) + y * (y < 0 ? hi.y : lo.y) + z * (z < 0 ? hi.z : lo.z) < min ||
        x * (x < 0 ? lo.x : hi.x) + y * (y < 0 ? lo.y : hi.y) + z * (z < 0 ? lo.z : hi.z) > max;
}

export function refineFloorFitBounds(geometry: BufferGeometry, projected: Box3, { elements }: Matrix4) {
    const groups = fitGroups.get(geometry);
    if (!groups) return;
    const positions = geometry.getAttribute('position').array;
    for (let axis = 0; axis < 3; axis++) {
        const x = elements[axis], y = elements[axis + 4], z = elements[axis + 8];
        const basis = defaultAxes[axis];
        if (Math.abs(x - basis.x) + Math.abs(y - basis.y) + Math.abs(z - basis.z) < 1e-12) continue;
        const offset = elements[axis + 12];
        let min = projected.min.getComponent(axis) - offset, max = projected.max.getComponent(axis) - offset;
        // The sampled hull is exact in the default view. At other angles only inspect cells
        // that can extend the current bounds, so a slope between two sample directions stays in frame.
        for (const group of groups) {
            if (!canExtendFit(group.bounds, x, y, z, min, max)) continue;
            for (const { bounds, offsets } of group.cells) {
                if (!canExtendFit(bounds, x, y, z, min, max)) continue;
                for (let j = 0; j < offsets.length; j++) {
                    const i = offsets[j];
                    const value = x * positions[i] + y * positions[i + 1] + z * positions[i + 2];
                    min = Math.min(min, value);
                    max = Math.max(max, value);
                }
            }
        }
        projected.min.setComponent(axis, min + offset);
        projected.max.setComponent(axis, max + offset);
    }
}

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
        // The source half-edge reverses the reflected top edge, so these separate rim normals face out.
        triangles.set([vertex, vertex + 1, vertex + 2, vertex + 1, vertex + 3, vertex + 2], batch.indices.length + i * 3);
    }
    geometry.setIndex(new BufferAttribute(triangles, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    if (positions.length) {
        fitPoints.set(geometry, Array.from(getFitIndices(batch, positions), (i) => new Vector3().fromArray(positions, i)));
        cacheFitCells(geometry, positions, geometry.boundingBox!);
    }
    return geometry;
}

function addElevation(shader: WebGLProgramParametersWithUniforms, originY: number) {
    shader.uniforms.elevationOrigin = { value: originY };
    shader.vertexShader = 'uniform float elevationOrigin; varying float vElevation;\n' + shader.vertexShader
        .replace('#include <begin_vertex>', `#include <begin_vertex>
            vElevation = position.y / ${heightScale.toFixed(2)} + elevationOrigin;`);
    shader.fragmentShader = 'varying float vElevation;\n' + shader.fragmentShader;
}

function clipElevation(shader: WebGLProgramParametersWithUniforms, band: Vector2, keepOutside = false) {
    shader.uniforms.floorSliceBand = { value: band };
    const outside = 'vElevation < floorSliceBand.x || vElevation > floorSliceBand.y';
    shader.fragmentShader = 'uniform vec2 floorSliceBand;\n' + shader.fragmentShader.replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>\nif (${keepOutside ? `!(${outside})` : outside}) discard;`,
    );
}

export function createFloorMaterial(originY: number, transparent = false,
    slice?: { band: Vector2; keepOutside?: boolean }): MeshStandardMaterial {
    const material = new MeshStandardMaterial({
        // Open decks and steep slopes can expose backs to the camera and key light.
        vertexColors: true, side: DoubleSide, roughness: 0.86, metalness: 0, forceSinglePass: true,
        transparent, depthWrite: !transparent,
    });
    // Three already disables blending for opaque materials. Setting it explicitly lets all floor passes share
    // the shader that honors opacity, while keeping the opaque render queue and depth writes.
    if (!transparent) material.blending = NoBlending;
    material.customProgramCacheKey = () => !slice ? 'layers-floor-contours' :
        slice.keepOutside ? 'layers-floor-slice-outside' : 'layers-floor-slice-inside';
    material.onBeforeCompile = (shader) => {
        addElevation(shader, originY);
        if (slice) clipElevation(shader, slice.band, slice.keepOutside);
        // Draw antialiased contours only where height changes across the surface.
        // A level deck stays solid even if it lies exactly on a contour.
        shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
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

export function createFloorSliceMaterials(originY: number) {
    const band = new Vector2();
    const opaque = createFloorMaterial(originY, false, { band });
    const fading = createFloorMaterial(originY, true, { band });
    const muted = createFloorMaterial(originY, true, { band, keepOutside: true });
    const shadow = new MeshDepthMaterial({ depthPacking: RGBADepthPacking, side: DoubleSide });
    shadow.customProgramCacheKey = () => 'layers-floor-slice-shadow';
    shadow.onBeforeCompile = (shader) => {
        addElevation(shader, originY);
        clipElevation(shader, band);
    };
    return { band, opaque, muted, fading, shadow, dispose() {
        for (const material of [opaque, muted, fading, shadow]) material.dispose();
    } };
}
