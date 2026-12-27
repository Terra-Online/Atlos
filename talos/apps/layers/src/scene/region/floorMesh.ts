import { Box3, BufferAttribute, BufferGeometry, Color, DoubleSide, Matrix4, MeshDepthMaterial, MeshStandardMaterial, NoBlending, RGBADepthPacking, Sphere, Vector2, Vector3, type WebGLProgramParametersWithUniforms } from 'three';
import { elevationColor } from '../../model/elevation.ts';
import { elevationGap, heightScale } from './layerCameraFrame.ts';
import { defaultCameraDirection } from './regionComposition.ts';
import type { Position, Region } from '../../model/region';
import type { LayerCamera, LayerView } from '@/store/viewState';

export { heightScale } from './layerCameraFrame.ts';
// The main map uses Unity +Z as north. Three.js looks down from +Z,
// so display Unity +Z as -Z and keep Unity +X on the right.
export const worldZDirection = -1;
export { defaultCameraDirection } from './regionComposition.ts';
export const cameraDirection = defaultCameraDirection();

export function projectLayerPoint([x, y, z]: Position, origin: Vector3) {
    return new Vector3(x - origin.x, (y - origin.y) * heightScale, (z - origin.z) * worldZDirection);
}

export function unprojectLayerPoint({ x, y, z }: Vector3, origin: Vector3): Position {
    return [x + origin.x, y / heightScale + origin.y, z / worldZDirection + origin.z];
}

type ElevationGap = NonNullable<ReturnType<typeof elevationGap>>;
export { elevationGap } from './layerCameraFrame.ts';

function displayElevation(y: number, { start, end, displayHeight }: ElevationGap) {
    if (y <= start) return y;
    if (y >= end) return y - (end - start - displayHeight);
    return start + (y - start) * displayHeight / (end - start);
}

function gameElevation(y: number, { start, end, displayHeight }: ElevationGap) {
    if (y <= start) return y;
    if (y >= start + displayHeight) return y + (end - start - displayHeight);
    return start + (y - start) * (end - start) / displayHeight;
}

export function createLayerFrame(bounds: Box3, level: string) {
    const gap = elevationGap(level);
    const origin = bounds.getCenter(new Vector3());
    const displayOrigin = gap ? (displayElevation(bounds.min.y, gap) + displayElevation(bounds.max.y, gap)) / 2 : origin.y;
    if (gap) origin.y = gameElevation(displayOrigin, gap);
    const worldY = (y: number) => ((gap ? displayElevation(y, gap) : y) - displayOrigin) * heightScale;
    const gameY = (y: number) => {
        const displayY = y / heightScale + displayOrigin;
        return gap ? gameElevation(displayY, gap) : displayY;
    };
    const world = (point: Position) => {
        const result = projectLayerPoint(point, origin);
        if (gap) result.y = worldY(point[1]);
        return result;
    };
    const game = (point: Vector3): Position => {
        const result = unprojectLayerPoint(point, origin);
        if (gap) result[1] = gameY(point.y);
        return result;
    };
    return { origin, gap, worldY, gameY, world, game };
}

type Terrain = Pick<Region, 'batches' | 'level'>;
const boundsCache = new WeakMap<Terrain, Box3>();
export function regionBounds(region: Terrain): Box3 {
    let bounds = boundsCache.get(region);
    if (!bounds) {
        bounds = new Box3();
        for (const { positions } of region.batches) bounds.union(new Box3().setFromArray(positions));
        boundsCache.set(region, bounds);
    }
    return bounds;
}

export function resolveCameraFrame(region: Terrain, view: LayerView): LayerView {
    const gap = elevationGap(region.level);
    if (!gap || view.cameraFrameVersion !== undefined) return view;
    const bounds = regionBounds(region);
    const size = bounds.getSize(new Vector3());
    const displayY = (y: number) => displayElevation(y, gap) * heightScale;
    // Both versions framed the map at twice the scene span from the target.
    // Allow for scripted views and handoffs that used a different orbit radius.
    const legacyRadius = 2 * Math.max(size.x, size.z, size.y * heightScale);
    const currentRadius = 2 * Math.max(size.x, size.z, displayY(bounds.max.y) - displayY(bounds.min.y));
    const looksLegacy = ({ eye, target }: LayerCamera) => {
        const dx = eye[0] - target[0], dz = eye[2] - target[2];
        const currentDistance = Math.hypot(dx, displayY(eye[1]) - displayY(target[1]), dz);
        const legacyDistance = Math.hypot(dx, (eye[1] - target[1]) * heightScale, dz);
        return currentDistance > 2 * currentRadius &&
            legacyDistance >= legacyRadius / 2 && legacyDistance <= 2 * legacyRadius;
    };
    // Rekeying alone left the original frame unknown. Keep the pose where the
    // projections overlap or where the main camera and saved overview disagree.
    const legacy = looksLegacy(view) && (!view.overview || looksLegacy(view.overview));
    return { ...view, cameraFrameVersion: legacy ? 0 : gap.cameraFrameVersion };
}

const rimDepth = 1.25;
const rimsByBatch = new WeakMap<Region['batches'][number], Uint32Array>();
const fitIndices = new WeakMap<Region['batches'][number], ReadonlySet<number>>();
const compressedFitIndices = new WeakMap<Region['batches'][number], ReadonlySet<number>>();
type FitCell = { bounds: Box3; offsets: Uint32Array };
type FitGroup = { bounds: Box3; cells: FitCell[] };
const fitSources = new WeakMap<BufferGeometry, {
    batch: Region['batches'][number];
    positions: Float32Array;
    points?: readonly Vector3[];
    groups?: FitGroup[];
}>();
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

function getFitIndices(batch: Region['batches'][number], positions: Float32Array, surface: number, compressed: boolean) {
    const cache = compressed ? compressedFitIndices : fitIndices;
    const indices = cache.get(batch);
    if (indices) return indices;
    const extremes = new Set<number>();
    // Scene and preview copies differ only by translation, which preserves the supporting vertices.
    for (const { x, y, z } of fitDirections) {
        let min = Infinity, max = -Infinity, first = 0, last = 0;
        // Rim tops duplicate earlier surface vertices and cannot win a strict comparison.
        for (let start = 0, end = surface; start < positions.length; start = end + 6, end += 12) {
            for (let i = start; i < end; i += 3) {
                const projection = x * positions[i] + y * positions[i + 1] + z * positions[i + 2];
                if (projection < min) { min = projection; first = i; }
                if (projection > max) { max = projection; last = i; }
            }
        }
        extremes.add(first);
        extremes.add(last);
    }
    cache.set(batch, extremes);
    return extremes;
}

export function getFloorFitPoints(geometry: BufferGeometry) {
    const source = fitSources.get(geometry);
    if (!source) return;
    // Region entrance uses its own hull. Only individual floor focus needs these projections.
    const { batch, positions } = source;
    return source.points ??= Array.from(getFitIndices(batch, positions, batch.positions.length, geometry.hasAttribute('gameElevation')),
        (i) => new Vector3().fromArray(positions, i));
}

function groupFitCells(positions: Float32Array, surface: number, { min, max }: Box3) {
    const groupSize = 4;
    const divisions = groupSize ** 2;
    const scale = (extent: number) => (divisions - 1e-6) / (extent || 1);
    const sx = scale(max.x - min.x), sy = scale(max.y - min.y), sz = scale(max.z - min.z);
    const cells = new Array<{ bounds: Box3; offsets: number[] } | undefined>(divisions ** 3);
    const point = new Vector3();
    for (let start = 0, end = surface; start < positions.length; start = end + 6, end += 12) {
        for (let i = start; i < end; i += 3) {
            const { x, y, z } = point.fromArray(positions, i);
            const bx = Math.floor((x - min.x) * sx), by = Math.floor((y - min.y) * sy), bz = Math.floor((z - min.z) * sz);
            const cell = cells[bx + divisions * (by + divisions * bz)] ??= { bounds: new Box3(), offsets: [] };
            cell.bounds.expandByPoint(point);
            cell.offsets.push(i);
        }
    }
    const groups = new Array<FitGroup | undefined>(groupSize ** 3);
    cells.forEach((cell, i) => {
        if (!cell) return;
        const x = Math.floor(i % divisions / groupSize);
        const y = Math.floor(Math.floor(i / divisions) % divisions / groupSize);
        const z = Math.floor(i / (divisions * divisions * groupSize));
        const group = groups[x + groupSize * (y + groupSize * z)] ??= { bounds: new Box3(), cells: [] };
        group.bounds.union(cell.bounds);
        group.cells.push({ bounds: cell.bounds, offsets: new Uint32Array(cell.offsets) });
    });
    return groups.filter((group) => group !== undefined);
}

function canExtendFit({ min: lo, max: hi }: Box3, x: number, y: number, z: number, min: number, max: number) {
    return x * (x < 0 ? hi.x : lo.x) + y * (y < 0 ? hi.y : lo.y) + z * (z < 0 ? hi.z : lo.z) < min ||
        x * (x < 0 ? lo.x : hi.x) + y * (y < 0 ? lo.y : hi.y) + z * (z < 0 ? lo.z : hi.z) > max;
}

export function refineFloorFitBounds(geometry: BufferGeometry, projected: Box3, { elements }: Matrix4) {
    const source = fitSources.get(geometry);
    if (!source) return;
    const { positions, batch } = source;
    for (let axis = 0; axis < 3; axis++) {
        const x = elements[axis], y = elements[axis + 4], z = elements[axis + 8];
        const basis = defaultAxes[axis];
        if (Math.abs(x - basis.x) + Math.abs(y - basis.y) + Math.abs(z - basis.z) < 1e-12) continue;
        const groups = source.groups ??= groupFitCells(positions, batch.positions.length, geometry.boundingBox!);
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

function rimEdges(batch: Region['batches'][number]): Uint32Array {
    const cached = rimsByBatch.get(batch);
    if (cached) return cached;
    const { positions, indices } = batch;
    const capacity = 2 ** Math.ceil(Math.log2(Math.max(1, indices.length / 2)));
    // Buckets chain one-based edge IDs. The low bit of each link marks a single occurrence.
    // Keep repeated edges in the chain so a third face cannot make them exposed again.
    const heads = new Uint32Array(capacity);
    const links = new Uint32Array(indices.length);
    const nextEdgeVertex = (edge: number) => edge % 3 === 2 ? edge - 2 : edge + 1;
    let count = 0;
    edges: for (let edge = 0; edge < indices.length; edge++) {
        const a = indices[edge], b = indices[nextEdgeVertex(edge)];
        const i = a * 3, j = b * 3;
        const dx = positions[i] - positions[j], dy = positions[i + 1] - positions[j + 1];
        const dz = positions[i + 2] - positions[j + 2];
        // Leave short navigation slivers alone. Only give the larger exposed edges a rim.
        if (dx * dx + dy * dy + dz * dz < 1) continue;
        const hi = Math.max(a, b);
        const bucket = ((Math.min(a, b) + hi * 3) ^ (hi >>> 5)) & (capacity - 1);
        for (let n = heads[bucket]; n; n = links[n - 1] >>> 1) {
            const first = n - 1;
            const a0 = indices[first], b0 = indices[nextEdgeVertex(first)];
            if ((a0 !== a || b0 !== b) && (a0 !== b || b0 !== a)) continue;
            count -= links[first] & 1;
            links[first] &= ~1;
            continue edges;
        }
        links[edge] = (heads[bucket] << 1) | 1;
        heads[bucket] = edge + 1;
        count++;
    }
    const rims = new Uint32Array(count * 2);
    let offset = 0;
    for (let edge = 0; edge < indices.length; edge++) {
        if (!(links[edge] & 1)) continue;
        rims[offset++] = indices[edge];
        rims[offset++] = indices[nextEdgeVertex(edge)];
    }
    rimsByBatch.set(batch, rims);
    return rims;
}

export function indexedNormals(positions: Float32Array, indices: Uint16Array | Uint32Array) {
    const normals = new Float32Array(positions.length);
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
        const cbx = positions[c] - positions[b], cby = positions[c + 1] - positions[b + 1], cbz = positions[c + 2] - positions[b + 2];
        const abx = positions[a] - positions[b], aby = positions[a + 1] - positions[b + 1], abz = positions[a + 2] - positions[b + 2];
        const x = cby * abz - cbz * aby, y = cbz * abx - cbx * abz, z = cbx * aby - cby * abx;
        // Three reads all three vertex normals before writing back the rounded sums.
        const ax = normals[a] + x, ay = normals[a + 1] + y, az = normals[a + 2] + z;
        const bx = normals[b] + x, by = normals[b + 1] + y, bz = normals[b + 2] + z;
        const cx = normals[c] + x, cy = normals[c + 1] + y, cz = normals[c + 2] + z;
        normals[a] = ax; normals[a + 1] = ay; normals[a + 2] = az;
        normals[b] = bx; normals[b + 1] = by; normals[b + 2] = bz;
        normals[c] = cx; normals[c + 1] = cy; normals[c + 2] = cz;
    }
    for (let i = 0; i < normals.length; i += 3) {
        const x = normals[i], y = normals[i + 1], z = normals[i + 2];
        const inverse = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
        normals[i] = x * inverse;
        normals[i + 1] = y * inverse;
        normals[i + 2] = z * inverse;
    }
    return normals;
}

export function setMeshBounds(geometry: BufferGeometry, positions: Float32Array) {
    // Both bounds use the same center. Avoid another full pass over BufferAttributes.
    geometry.boundingBox = new Box3().setFromArray(positions);
    const center = geometry.boundingBox.getCenter(new Vector3());
    let square = 0;
    for (let i = 0; i < positions.length; i += 3) {
        const dx = positions[i] - center.x, dy = positions[i + 1] - center.y, dz = positions[i + 2] - center.z;
        square = Math.max(square, dx * dx + dy * dy + dz * dz);
    }
    geometry.boundingSphere = new Sphere(center, Math.sqrt(square));
}

export function createFloorGeometry(batch: Region['batches'][number],
    coordinates: Vector3 | ReturnType<typeof createLayerFrame>, elevation: Region['elevation']): BufferGeometry {
    const origin = coordinates instanceof Vector3 ? coordinates : coordinates.origin;
    const frame = coordinates instanceof Vector3 || !coordinates.gap ? undefined : coordinates;
    const surface = batch.positions.length;
    const rims = rimEdges(batch);
    const positions = new Float32Array(surface + rims.length * 6);
    const colors = new Float32Array(positions.length);
    const elevations = frame ? new Float32Array(positions.length / 3) : undefined;
    const color = new Color();
    for (let i = 0; i < surface; i += 3) {
        const y = batch.positions[i + 1];
        positions[i] = batch.positions[i] - origin.x;
        positions[i + 1] = frame ? frame.worldY(y) : (y - origin.y) * heightScale;
        if (elevations) elevations[i / 3] = y;
        positions[i + 2] = (batch.positions[i + 2] - origin.z) * worldZDirection;
        elevationColor((y - elevation[0]) / (elevation[1] - elevation[0]), color);
        if (!batch.id) color.multiplyScalar(0.9);
        color.toArray(colors, i);
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(positions, 3));
    geometry.setAttribute('color', new BufferAttribute(colors, 3));
    if (elevations) geometry.setAttribute('gameElevation', new BufferAttribute(elevations, 1));
    const IndexArray = positions.length / 3 <= 0xffff ? Uint16Array : Uint32Array;
    const triangles = new IndexArray(batch.indices.length + rims.length * 3);
    // Reflecting Z also reflects the triangle winding. Restore upward normals.
    for (let i = 0; i < batch.indices.length; i += 3) {
        triangles[i] = batch.indices[i];
        triangles[i + 1] = batch.indices[i + 2];
        triangles[i + 2] = batch.indices[i + 1];
    }
    for (let i = 0; i < rims.length; i += 2) {
        const start = surface + i * 6;
        const vertex = start / 3;
        for (let corner = 0; corner < 2; corner++) {
            const source = rims[i + corner] * 3;
            const top = start + corner * 3;
            const bottom = top + 6;
            for (let axis = 0; axis < 3; axis++) {
                positions[top + axis] = positions[bottom + axis] = positions[source + axis];
                colors[top + axis] = colors[source + axis] * 0.72;
                colors[bottom + axis] = colors[source + axis] * 0.43;
            }
            positions[bottom + 1] -= rimDepth;
            if (elevations && frame) {
                elevations[top / 3] = elevations[source / 3];
                elevations[bottom / 3] = frame.gameY(positions[bottom + 1]);
            }
        }
        // The source half-edge reverses the reflected top edge, so these separate rim normals face out.
        const k = batch.indices.length + i * 3;
        triangles[k] = vertex;
        triangles[k + 1] = triangles[k + 3] = vertex + 1;
        triangles[k + 2] = triangles[k + 5] = vertex + 2;
        triangles[k + 4] = vertex + 3;
    }
    geometry.setIndex(new BufferAttribute(triangles, 1));
    geometry.setAttribute('normal', new BufferAttribute(indexedNormals(positions, triangles), 3));
    setMeshBounds(geometry, positions);
    if (positions.length) fitSources.set(geometry, { batch, positions });
    return geometry;
}

// Compressed floor geometry carries the original elevation as a vertex attribute.
function addElevation(shader: WebGLProgramParametersWithUniforms, originY: number | undefined) {
    const declaration = originY === undefined ? 'attribute float gameElevation;' : 'uniform float elevationOrigin;';
    const elevation = originY === undefined ? 'gameElevation' : `position.y / ${heightScale.toFixed(2)} + elevationOrigin`;
    if (originY !== undefined) shader.uniforms.elevationOrigin = { value: originY };
    shader.vertexShader = declaration + ' varying float vElevation;\n' + shader.vertexShader
        .replace('#include <begin_vertex>', `#include <begin_vertex>\nvElevation = ${elevation};`);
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

// Suppress contours on level decks and when adjacent lines would alias.
const contourGLSL = `
    float elevationContour(float interval) {
        float gradient = fwidth(vElevation);
        float distanceToContour = abs(fract(vElevation / interval + 0.5) - 0.5) * interval;
        return (1.0 - smoothstep(0.0, clamp(gradient, 0.22, 1.25), distanceToContour))
            * smoothstep(0.06, 0.34, gradient) * (1.0 - smoothstep(3.0, 8.0, gradient));
    }
`;

function addContours(shader: WebGLProgramParametersWithUniforms, shading: string) {
    const marker = 'varying float vElevation;';
    shader.fragmentShader = shader.fragmentShader
        .replace(marker, marker + contourGLSL)
        .replace('#include <color_fragment>', '#include <color_fragment>\n' + shading);
}

function addDitherFade(shader: WebGLProgramParametersWithUniforms, opacity: { value: number }) {
    shader.uniforms.fadeOpacity = opacity;
    shader.fragmentShader = `uniform float fadeOpacity;
        int bayer2(ivec2 p) { return ((p.x ^ p.y) << 1) | p.y; }
    ` + shader.fragmentShader.replace('#include <clipping_planes_fragment>', `
        #include <clipping_planes_fragment>
        if (fadeOpacity < 0.999) {
            ivec2 p = ivec2(gl_FragCoord.xy) & 3;
            int rank = 4 * bayer2(p & 1) + bayer2(p >> 1);
            if (fadeOpacity < (float(rank) + 0.5) / 16.0) discard;
        }
    `);
}

export function createFloorMaterial(originY: number | undefined, transparent = false,
    slice?: { band: Vector2; keepOutside?: boolean }, fade?: { value: number },
    heatmap?: { key: string; shade: (shader: WebGLProgramParametersWithUniforms) => void }): MeshStandardMaterial {
    const material = new MeshStandardMaterial({
        // Open decks and steep slopes can expose backs to the camera and key light.
        vertexColors: true, side: DoubleSide, roughness: 0.86, metalness: 0, forceSinglePass: true,
        transparent, depthWrite: !transparent,
    });
    // Three already disables blending for opaque materials. Setting it explicitly lets all floor passes share
    // the shader that honors opacity, while keeping the opaque render queue and depth writes.
    if (!transparent) material.blending = NoBlending;
    const variant = !slice ? 'layers-floor-contours' : slice.keepOutside ? 'layers-floor-slice-outside' : 'layers-floor-slice-inside';
    material.customProgramCacheKey = () => variant + (fade ? '-fade' : '') + (originY === undefined ? '-game-elevation' : '')
        + (heatmap ? `-${heatmap.key}` : '');
    material.onBeforeCompile = (shader) => {
        addElevation(shader, originY);
        if (slice) clipElevation(shader, slice.band, slice.keepOutside);
        if (fade) addDitherFade(shader, fade);
        addContours(shader, 'diffuseColor.rgb *= 1.0 - 0.30 * elevationContour(12.0);');
        heatmap?.shade(shader);
    };
    return material;
}

export function createFadingFloorMaterial(originY: number | undefined, opacity = 1, band?: Vector2,
    heatmap?: Parameters<typeof createFloorMaterial>[4]) {
    const fadeOpacity = { value: opacity };
    const material = createFloorMaterial(originY, false, band && { band }, fadeOpacity, heatmap);
    return { material, setOpacity: (opacity: number) => { fadeOpacity.value = opacity; } };
}

export function createWorldTerrainMaterial(originY: number) {
    const material = new MeshStandardMaterial({
        vertexColors: true, side: DoubleSide, roughness: .86, forceSinglePass: true, blending: NoBlending,
    });
    const uniforms = { hover: { value: 0 }, dim: { value: 0 }, themeMix: { value: 0 }, fadeOpacity: { value: 1 } };
    material.customProgramCacheKey = () => 'layers-terrain-contours';
    material.onBeforeCompile = (shader) => {
        addElevation(shader, originY);
        addDitherFade(shader, uniforms.fadeOpacity);
        Object.assign(shader.uniforms, uniforms);
        shader.fragmentShader = 'uniform float hover, dim, themeMix;\n' + shader.fragmentShader;
        addContours(shader, `
            float lines = max(0.24 * elevationContour(12.0), 0.42 * elevationContour(60.0));
            diffuseColor.rgb *= 1.0 - lines * mix(1.0, 0.7, themeMix);
        `);
        shader.fragmentShader = shader.fragmentShader.replace('#include <lights_physical_fragment>', `
            vec3 reliefNormal = transformNormalByInverseViewMatrix(normal, viewMatrix);
            diffuseColor.rgb *= (1.0 - 0.14 * (1.0 - abs(reliefNormal.y))) * (1.0 - 0.28 * dim);
            totalEmissiveRadiance += vec3(0.34, 0.19, 0.05) * hover * mix(0.75, 1.05, themeMix);
            #include <lights_physical_fragment>
        `);
    };
    return {
        material, uniforms,
        setOpacity(opacity: number) { uniforms.fadeOpacity.value = opacity; },
    };
}

export type WorldTerrainMaterial = ReturnType<typeof createWorldTerrainMaterial>;

export function createFloorSliceMaterials(originY: number | undefined) {
    const band = new Vector2();
    const { material: opaque, setOpacity } = createFadingFloorMaterial(originY, 1, band);
    const muted = createFloorMaterial(originY, true, { band, keepOutside: true });
    const shadow = new MeshDepthMaterial({ depthPacking: RGBADepthPacking, side: DoubleSide });
    shadow.customProgramCacheKey = () => 'layers-floor-slice-shadow' + (originY === undefined ? '-game-elevation' : '');
    shadow.onBeforeCompile = (shader) => {
        addElevation(shader, originY);
        clipElevation(shader, band);
    };
    return { band, opaque, muted, shadow, setOpacity, dispose() {
        for (const material of [opaque, muted, shadow]) material.dispose();
    } };
}
