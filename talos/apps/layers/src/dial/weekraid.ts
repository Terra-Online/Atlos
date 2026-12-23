import type { BuiltScene, MaterialFactory } from './runtimeTypes';
import type { WorldRegion } from '../model/world';
import * as THREE from 'three';
import styles from '../styles/tokens.module.scss';

const { clamp, lerp, smoothstep } = THREE.MathUtils;
const modelScale = 15;
const textureSize = 512;
const crossX = 38;
interface Frame { x: number; z: number; width: number; depth: number }
const portrait = (aspect: number) => 1 - smoothstep(aspect, .62, .91);

// Rasterize the upper surface in XZ. A shared projection keeps the landform,
// contour heights and outline mask aligned even where relief overlaps itself.
function sampleRelief(geometry: THREE.BufferGeometry, frame: Frame, size: number) {
    const { x, z, width, depth } = frame;
    const samples = new Float32Array(size * size).fill(NaN);
    const positions = geometry.getAttribute('position');
    const indices = geometry.index!.array;
    const sx = (size - 1) / width, sz = (size - 1) / depth;
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        const ax = (positions.getX(a) - x) * sx, az = (positions.getZ(a) - z) * sz;
        const bx = (positions.getX(b) - x) * sx, bz = (positions.getZ(b) - z) * sz;
        const cx = (positions.getX(c) - x) * sx, cz = (positions.getZ(c) - z) * sz;
        const dx1 = bx - ax, dz1 = bz - az, dx2 = cx - ax, dz2 = cz - az;
        const determinant = dx1 * dz2 - dz1 * dx2;
        if (Math.abs(determinant) < 1e-7) continue;
        const ay = positions.getY(a), dy1 = positions.getY(b) - ay, dy2 = positions.getY(c) - ay;
        const startX = Math.max(0, Math.ceil(Math.min(ax, bx, cx)));
        const endX = Math.min(size - 1, Math.floor(Math.max(ax, bx, cx)));
        const startZ = Math.max(0, Math.ceil(Math.min(az, bz, cz)));
        const endZ = Math.min(size - 1, Math.floor(Math.max(az, bz, cz)));
        for (let row = startZ; row <= endZ; row++) {
            for (let col = startX; col <= endX; col++) {
                const px = col - ax, pz = row - az;
                const u = (px * dz2 - pz * dx2) / determinant;
                const v = (dx1 * pz - dz1 * px) / determinant;
                if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
                const at = row * size + col, h = ay + u * dy1 + v * dy2;
                if (!Number.isFinite(samples[at]) || h > samples[at]) samples[at] = h;
            }
        }
    }
    return samples;
}

function extendRelief(samples: Float32Array, size: number, passes: number) {
    let heights = samples.slice(), next = new Float32Array(samples.length);
    const queue = new Uint32Array(samples.length);
    let count = 0;
    for (let i = 0; i < heights.length; i++) {
        if (Number.isFinite(heights[i])) queue[count++] = i;
    }
    if (!count) return heights.fill(0);
    const visit = (i: number, h: number) => {
        if (Number.isFinite(heights[i])) return;
        heights[i] = h;
        queue[count++] = i;
    };
    for (let i = 0; i < count; i++) {
        const at = queue[i], h = heights[at], col = at % size;
        if (col > 0) visit(at - 1, h);
        if (col < size - 1) visit(at + 1, h);
        if (at >= size) visit(at - size, h);
        if (at < heights.length - size) visit(at + size, h);
    }
    // Diffuse the joins between the extended heights while preserving the measured relief.
    for (let pass = 0; pass < passes; pass++) {
        for (let i = 0; i < heights.length; i++) {
            const h = heights[i], col = i % size;
            const west = col > 0 ? heights[i - 1] : h;
            const east = col < size - 1 ? heights[i + 1] : h;
            const north = i >= size ? heights[i - size] : h;
            const south = i < heights.length - size ? heights[i + size] : h;
            const relaxed = (h * 2 + west + east + north + south) / 6;
            next[i] = Number.isFinite(samples[i]) ? lerp(relaxed, samples[i], .45) : relaxed;
        }
        [heights, next] = [next, heights];
    }
    return heights;
}

function grid(frame: Frame, size: number, height: (i: number, x: number, z: number) => number) {
    const { x, z, width, depth } = frame;
    const geometry = new THREE.PlaneGeometry(width, depth, size - 1, size - 1);
    geometry.rotateX(-Math.PI / 2);
    geometry.translate(x + width / 2, 0, z + depth / 2);
    const vertices = geometry.getAttribute('position');
    for (let i = 0; i < vertices.count; i++) {
        vertices.setY(i, height(i, vertices.getX(i), vertices.getZ(i)));
    }
    return geometry;
}

function contourGeometry(relief: THREE.BufferGeometry) {
    const size = 161;
    const frame = { x: -150, z: -150, width: 300, depth: 300 };
    const samples = sampleRelief(relief, frame, size);
    const heights = extendRelief(samples, size, 16);
    const { min, max } = relief.boundingBox!;
    const contour = grid(frame, size, (i, x, z) => {
        const outside = Math.hypot(Math.max(min.x - x, 0, x - max.x), Math.max(min.z - z, 0, z - max.z));
        const warpedX = x + 15 * Math.sin(z * .027) + 8 * Math.sin((z + x) * .051);
        const warpedZ = z + 12 * Math.cos(x * .034);
        const divide = Math.sin(warpedX * .046 + warpedZ * .019);
        const ridge = 17 * divide ** 2 * (.7 + .3 * Math.sin(warpedZ * .053));
        const hills = 13 * Math.sin(warpedZ * .043 - warpedX * .028) + 4 * Math.cos((x + z) * .094);
        const surrounding = min.y + 4 + ridge + hills;
        const reliefHeight = Math.min(heights[i] - 3.2, Number.isFinite(samples[i]) ? samples[i] - 1.4 : Infinity);
        return lerp(reliefHeight, surrounding, smoothstep(outside, 3, 64));
    });
    contour.computeVertexNormals();
    const normals = contour.getAttribute('normal');
    const uv = contour.getAttribute('uv');
    const uv1 = new Float32Array(normals.count * 2);
    for (let i = 0; i < normals.count; i++) {
        uv.setXY(i, normals.getX(i), normals.getY(i));
        uv1[2 * i] = -normals.getZ(i);
    }
    contour.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
    return contour;
}

// Two chamfer passes give a signed distance to the mask boundary, including holes.
function distanceField(samples: Float32Array, inside: boolean) {
    const size = textureSize;
    const distance = Float32Array.from(samples, (h) => Number.isFinite(h) === inside ? 0 : Infinity);
    for (const step of [1, -1]) {
        const start = step === 1 ? 0 : size - 1;
        for (let row = start; row >= 0 && row < size; row += step) {
            for (let col = start; col >= 0 && col < size; col += step) {
                const i = row * size + col, previous = i - step * size;
                const left = col - step >= 0 && col - step < size;
                const right = col + step >= 0 && col + step < size;
                let d = distance[i];
                if (left) d = Math.min(d, distance[i - step] + 1);
                if (row !== start) {
                    d = Math.min(d, distance[previous] + 1);
                    if (left) d = Math.min(d, distance[previous - step] + Math.SQRT2);
                    if (right) d = Math.min(d, distance[previous + step] + Math.SQRT2);
                }
                distance[i] = d;
            }
        }
    }
    return distance;
}

function footprint(relief: THREE.BufferGeometry) {
    const { min, max } = relief.boundingBox!;
    const pad = 5;
    const frame = { x: min.x - pad, z: min.z - pad, width: max.x - min.x + 2 * pad, depth: max.z - min.z + 2 * pad };
    const size = textureSize;
    const samples = sampleRelief(relief, frame, size);
    const outside = distanceField(samples, true), inside = distanceField(samples, false);
    const pixels = new Uint8Array(size * size * 4);
    for (let i = 0; i < samples.length; i++) {
        const d = outside[i] - inside[i];
        const edge = Math.max(0, Math.abs(d) - .5);
        pixels[i * 4] = Math.round(255 * (1 - smoothstep(edge, .62, 1.65)));
        pixels[i * 4 + 1] = Math.round(255 * smoothstep(d, 1.25, 2.5) * (1 - smoothstep(d, 3.1, 4.25)));
        pixels[i * 4 + 2] = Math.round(255 * Math.exp(-.5 * (edge / 8.5) ** 2));
        pixels[i * 4 + 3] = 255;
    }
    const texture = new THREE.DataTexture(pixels, size, size);
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;

    // Drape the XZ plane over the basin so the edges follow each ledge in perspective.
    const resolution = 193;
    const heights = extendRelief(sampleRelief(relief, frame, resolution), resolution, 2);
    const surface = grid(frame, resolution, (i) => heights[i] - .23);
    const uv = surface.getAttribute('uv');
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
    return { surface, texture, frame, outside, heights, resolution };
}

function glowMaterial(texture: THREE.Texture, color: THREE.Vector3, alpha: number, outline = false) {
    return new THREE.ShaderMaterial({
        defines: outline ? { OUTLINE: 1 } : {},
        uniforms: { mask: { value: texture }, tint: { value: color }, _Alpha: { value: alpha } },
        vertexShader: /* glsl */`
            varying vec2 vUv;
            void main() {
                vUv = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: /* glsl */`
            uniform sampler2D mask;
            uniform vec3 tint;
            uniform float _Alpha;
            varying vec2 vUv;
            void main() {
                vec3 shape = texture2D(mask, vUv).rgb;
                #ifdef OUTLINE
                vec3 rgb = shape.r * vec3(1.0, .973, .973) + shape.g * vec3(1.0, .969, 0.0) * .72;
                #else
                vec3 rgb = shape.b * tint;
                #endif
                gl_FragColor = vec4(rgb * _Alpha, 0.0);
            }
        `,
        side: THREE.DoubleSide, transparent: true, depthTest: false, depthWrite: false,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    });
}

function aberration({ frame, outside, heights, resolution }: ReturnType<typeof footprint>, rotation: THREE.Quaternion) {
    const size = textureSize;
    const positions: number[] = [], indices: number[] = [];
    let seed = 73;
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const point = new THREE.Vector3();
    for (let i = 0; i < 6000 && indices.length < 32 * 6; i++) {
        const col = Math.floor(random() * size), row = Math.floor(random() * size);
        const distance = outside[row * size + col];
        if (distance < 5 || distance > 22) continue;
        const u = col / (size - 1), v = row / (size - 1);
        const x = frame.x + u * frame.width, z = frame.z + v * frame.depth;
        // Keep the particles in small pockets around the rift instead of tracing its entire outline.
        if (Math.sin(x * .21 + z * .28) + Math.cos(z * .18) < .7) continue;
        const h = heights[Math.round(v * (resolution - 1)) * resolution + Math.round(u * (resolution - 1))];
        const y = h + lerp(.2, 2, random());
        const half = lerp(.075, .2, random());
        const at = positions.length / 3;
        for (const [dx, dy] of [[-half, -half], [half, -half], [-half, half], [half, half]]) {
            point.set(dx, dy, 0).applyQuaternion(rotation);
            positions.push(x + point.x, y + point.y, z + point.z);
        }
        indices.push(at, at + 1, at + 2, at + 1, at + 3, at + 2);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    return new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        color: styles.weekraidParticle, transparent: true, opacity: .72, depthWrite: false, side: THREE.DoubleSide,
    }));
}

export function mountWeekraid(built: BuiltScene, definitions: Record<string, unknown>, createMaterial: MaterialFactory) {
    const { panel, stats } = built;
    const zoomRoot = stats.byName.get('ZoomRoot')?.[0];
    const material = (name: string) => createMaterial(name, definitions[name], {});
    for (const name of ['M_countor_map02', 'M_building', 'M_DecoCross']) {
        if (!definitions[name]) throw new Error(`webmap3d is missing ${name}`);
    }
    if (!zoomRoot) throw new Error('webmap3d is missing ZoomRoot');
    const root = new THREE.Group();
    root.name = 'WeekraidDiorama';
    root.scale.setScalar(modelScale);
    zoomRoot.add(root);
    for (const vfx of stats.byName.get('MapVfx') ?? []) vfx.visible = false;
    const dot = panel.getObjectByName('MapBgDotPlane');
    if (dot instanceof THREE.Mesh) (dot.material as THREE.Material).depthTest = false;

    const facePanel = zoomRoot.quaternion.clone().invert();
    const crossMaterial = material('M_DecoCross');
    const crossGeometry = new THREE.PlaneGeometry(1, 1);
    for (const [col, x] of [-crossX, crossX].entries()) {
        for (const [row, z] of [-32, 0, 32].entries()) {
            const cross = new THREE.Mesh(crossGeometry, crossMaterial);
            cross.name = `DecoCross0${col * 3 + row + 1}`;
            cross.position.set(x, 0, z);
            cross.quaternion.copy(facePanel);
            cross.scale.setScalar(1.5);
            cross.renderOrder = 7;
            root.add(cross);
        }
    }
    const mount = (geometry: THREE.BufferGeometry, mat: THREE.ShaderMaterial, name: string, order: number) => {
        const mesh = new THREE.Mesh(geometry, mat);
        mesh.name = name;
        mesh.renderOrder = order;
        root.add(mesh);
        return mesh;
    };
    const buildings: { mat: THREE.ShaderMaterial; lightness: number }[] = [];
    let hoverGlow: ReturnType<typeof mount> | undefined, from = 0, current = 0, target = 0, started = 0;
    const applyHover = () => {
        if (hoverGlow) hoverGlow.material.uniforms._Alpha.value = current * .85;
        for (const { mat, lightness } of buildings) mat.uniforms._Lightness.value = lightness * (1 + .4 * current);
    };
    return {
        root,
        fitSize: (aspect: number) => Math.max(750, (crossX + lerp(4, 16, portrait(aspect))) * modelScale / aspect),
        viewportOffset: (aspect: number) => .115 * portrait(aspect),
        anchor: () => new THREE.Vector3(0, 7, -32),
        project({ min, max }: WorldRegion['bounds']) {
            const cx = (max[0] + min[0]) / 2, cy = (max[1] + min[1]) / 2, cz = (max[2] + min[2]) / 2;
            const horizontal = 65 / Math.max(max[0] - min[0], max[2] - min[2], 1);
            return (out: Float32Array | number[], i: number, x: number, y: number, z: number) => {
                out[i] = (x - cx) * horizontal;
                out[i + 1] = (y - cy) * horizontal * 1.08;
                out[i + 2] = (cz - z) * horizontal;
            };
        },
        addArea(relief: THREE.BufferGeometry, tower?: THREE.BufferGeometry) {
            relief.computeBoundingBox();
            const terrain = material('M_countor_map02');
            terrain.depthWrite = false;
            terrain.uniforms._HeightInterval.value = 1.35;
            terrain.uniforms._TerrainNormalSmoothness.value = 1;
            const mountain = mount(contourGeometry(relief), terrain, 'WeekraidContourTerrain', 0);

            const mask = footprint(relief);
            const particles = aberration(mask, facePanel);
            particles.name = 'WeekraidErosion';
            particles.renderOrder = 4;
            root.add(particles);
            const warm = new THREE.Vector3(1, .85, .51);
            mount(mask.surface, glowMaterial(mask.texture, warm, .10), 'WeekraidBaseGlow', 5);
            mount(mask.surface, glowMaterial(mask.texture, warm, .58, true), 'WeekraidOutlines', 6);

            const building = (geometry: THREE.BufferGeometry, name: string, order: number, alpha: number, lightness: number) => {
                const mat = material('M_building');
                mat.side = THREE.DoubleSide;
                mat.uniforms._Alpha.value = alpha;
                buildings.push({ mat, lightness });
                return mount(geometry, mat, name, order);
            };
            const platform = building(relief, 'WeekraidPlatform', 19, .35, 1);
            const model = tower && building(tower, 'WeekraidLandmark', 20, .54, 1.18);
            if (model) {
                // The nested rings need a depth buffer to keep their overlapping shells legible.
                const mat = model.material;
                mat.side = THREE.FrontSide;
                mat.depthWrite = true;
                (mat.uniforms._InnerColor.value as THREE.Vector4).set(.75, .79, .82, 1);
                (mat.uniforms._OuterColor.value as THREE.Vector4).set(.52, .57, .61, 1);
            }
            hoverGlow = mount(mask.surface, glowMaterial(mask.texture, warm.clone().multiplyScalar(.22), 0), 'WeekraidHoverGlow', 21);
            applyHover();
            return { mountain, platform, model };
        },
        setHover(active: boolean, now: number) {
            from = current;
            target = Number(active);
            started = now;
        },
        updateHover(now: number) {
            if (current === target) return false;
            const t = clamp((now - started) / 167, 0, 1);
            current = lerp(from, target, t * t * (3 - 2 * t));
            applyHover();
            return true;
        },
    };
}
