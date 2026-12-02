import { BufferGeometry, Color, DoubleSide, Float32BufferAttribute, Mesh, ShaderMaterial, Vector3, type ColorRepresentation } from 'three';
import type { ElevationSlice } from '../../model/elevationCursor';
import { visibleConnections, type Connection, type Position } from '../../model/region.ts';

const width = 3.2;
const thickness = 0.8;

export function createBridgeGeometry(paths: readonly Vector3[][]) {
    const vertices: number[] = [], coordinates: number[] = [], lengths: number[] = [], indices: number[] = [];
    const sides: number[] = [];
    const quad = (a: number, b: number, c: number, d: number) => indices.push(a, b, c, c, b, d);

    for (const path of paths) {
        const points: Vector3[] = [];
        const offsets = [0];
        const normals: Vector3[] = [];
        for (const point of path) {
            const previous = points[points.length - 1];
            if (previous) {
                const dx = point.x - previous.x, dz = point.z - previous.z;
                const run = Math.hypot(dx, dz);
                if (run < 1e-4) continue;
                normals.push(new Vector3(-dz / run, 0, dx / run));
                offsets.push(offsets[offsets.length - 1] + point.distanceTo(previous));
            }
            points.push(point);
        }
        if (points.length < 2) continue;

        const base = vertices.length / 3;
        const length = offsets[points.length - 1];
        for (const [i, point] of points.entries()) {
            const before = normals[Math.max(0, i - 1)], after = normals[Math.min(i, normals.length - 1)];
            const across = before.clone().add(after);
            if (across.lengthSq() < 1e-6) across.copy(after);
            across.normalize();
            // Limit acute miters so a sharp turn does not spike past the deck.
            across.multiplyScalar(width / 2 / Math.max(0.5, across.dot(after)));
            vertices.push(point.x - across.x, point.y, point.z - across.z,
                point.x + across.x, point.y, point.z + across.z);
            coordinates.push(offsets[i], 0, offsets[i], width);
            lengths.push(length, length);
            sides.push(0, 0);
            if (i === 0) continue;
            const next = base + i * 2;
            quad(next - 2, next - 1, next, next + 1);
        }

        // Duplicate the rim so the top's stripe coordinates stay on the deck.
        const rim = vertices.length / 3;
        for (let i = base * 3; i < rim * 3; i += 3) {
            const [x, y, z] = [vertices[i], vertices[i + 1], vertices[i + 2]];
            vertices.push(x, y, z, x, y - thickness, z);
            coordinates.push(0, 0, 0, 0);
            lengths.push(0, 0);
            sides.push(1, 1);
        }
        for (let i = 1; i < points.length; i++) {
            const start = rim + (i - 1) * 4, end = start + 4;
            quad(start, end, start + 1, end + 1);
            quad(end + 2, start + 2, end + 3, start + 3);
            quad(start + 3, start + 1, end + 3, end + 1);
        }
        quad(rim + 2, rim, rim + 3, rim + 1);
        const end = rim + (points.length - 1) * 4;
        quad(end, end + 2, end + 1, end + 3);
    }

    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
    geometry.setAttribute('uv', new Float32BufferAttribute(coordinates, 2));
    geometry.setAttribute('deckLength', new Float32BufferAttribute(lengths, 1));
    geometry.setAttribute('deckSide', new Float32BufferAttribute(sides, 1));
    geometry.setIndex(indices);
    return geometry;
}

type Slice = Pick<ElevationSlice, 'min' | 'max'>;
type Surface = NonNullable<Connection['surface']>;
type SurfaceLink = Connection & { surface: Surface };
type Triangle = [Position, Position, Position];

// deckSide uses 1 for the solid shell, 2 for a two-sided sheet and 3 for a deck top.
function* surfaceFaces(positions: Position[], { indices, deck }: Surface, depth: number):
    Generator<{ triangle: Triangle; face: 1 | 2 | 3 }, void> {
    const rim = new Map<number, [number, number] | null>();
    const bottom = deck ? positions.map(([x, y, z]): Position => [x, y - depth, z]) : undefined;
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i];
        let b = indices[i + 1], c = indices[i + 2];
        if (!bottom) {
            yield { triangle: [positions[a], positions[b], positions[c]], face: 2 };
            continue;
        }

        // Collider winding can vary across a deck. Orient the slab from its walkable side.
        const [ax, , az] = positions[a], [bx, , bz] = positions[b], [cx, , cz] = positions[c];
        const up = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
        if (up === 0) continue;
        if (up < 0) [b, c] = [c, b];
        yield { triangle: [positions[a], positions[b], positions[c]], face: 3 };
        yield { triangle: [bottom[a], bottom[c], bottom[b]], face: 1 };
        for (const [from, to] of [[a, b], [b, c], [c, a]]) {
            const key = Math.min(from, to) * positions.length + Math.max(from, to);
            rim.set(key, rim.has(key) ? null : [from, to]);
        }
    }
    if (!bottom) return;
    // Only exposed edges get a side wall. Shared diagonals stay inside the slab.
    for (const edge of rim.values()) {
        if (!edge) continue;
        const [a, b] = edge;
        yield { triangle: [positions[a], bottom[a], positions[b]], face: 1 };
        yield { triangle: [positions[b], bottom[a], bottom[b]], face: 1 };
    }
}

function clipAt(points: Position[], y: number, keepAbove: boolean): Position[] {
    const clipped: Position[] = [];
    for (let i = 0; i < points.length; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        const inside = keepAbove ? a[1] >= y : a[1] <= y;
        const nextInside = keepAbove ? b[1] >= y : b[1] <= y;
        if (inside) clipped.push(a);
        if (inside !== nextInside && a[1] !== y && b[1] !== y) {
            const t = (y - a[1]) / (b[1] - a[1]);
            clipped.push([a[0] + (b[0] - a[0]) * t, y, a[2] + (b[2] - a[2]) * t]);
        }
    }
    return clipped;
}

function clipSurfaceTriangle(triangle: Triangle, slice: Slice): Position[] | undefined {
    const [a, b, c] = triangle;
    const low = Math.min(a[1], b[1], c[1]), high = Math.max(a[1], b[1], c[1]);
    if (low > slice.max || high < slice.min) return;
    // A flat face on a boundary survives, but point or edge contact with a sloped face has no area.
    if (low !== high && Math.max(low, slice.min) >= Math.min(high, slice.max)) return;
    const abX = b[0] - a[0], abY = b[1] - a[1], abZ = b[2] - a[2];
    const acX = c[0] - a[0], acY = c[1] - a[1], acZ = c[2] - a[2];
    if (abY * acZ === abZ * acY && abZ * acX === abX * acZ && abX * acY === abY * acX) return;

    if (low >= slice.min && high <= slice.max) return triangle;
    const points = clipAt(clipAt(triangle, slice.min, true), slice.max, false);
    return points.length >= 3 ? points : undefined;
}

export function surfaceIntersectsSlice(positions: Position[], surface: Surface, slice: Slice, heightScale: number) {
    for (const { triangle } of surfaceFaces(positions, surface, thickness / heightScale)) {
        if (clipSurfaceTriangle(triangle, slice)) return true;
    }
    return false;
}

function createSurfaceGeometry(links: SurfaceLink[], world: (position: Position) => Vector3,
    heightScale: number, slice?: Slice) {
    const vertices: number[] = [], coordinates: number[] = [], sides: number[] = [];
    const normal = new Vector3(), edge = new Vector3();
    const origin = world([0, 0, 0]);
    const mirrored = world([1, 0, 0]).sub(origin).cross(world([0, 0, 1]).sub(origin)).y > 0;
    for (const { positions, surface } of links) {
        const rendered = new Map<Position, Vector3>();
        const render = (point: Position) => {
            let result = rendered.get(point);
            if (!result) rendered.set(point, result = world(point));
            return result;
        };
        for (const { triangle, face } of surfaceFaces(positions, surface, thickness / heightScale)) {
            const clipped = slice ? clipSurfaceTriangle(triangle, slice) : triangle;
            if (!clipped) continue;
            // Keep a triangle's projection through clipping and use one metric origin per plane.
            const [a, b, c] = triangle.map(render);
            const points = clipped === triangle ? [a, b, c] : clipped.map(render);
            normal.subVectors(b, a).cross(edge.subVectors(c, a));
            const nx = Math.abs(normal.x), ny = Math.abs(normal.y), nz = Math.abs(normal.z);
            const horizontal = ny >= nx && ny >= nz;
            const acrossX = !horizontal && nx >= nz;
            const reverse = mirrored && face !== 2;
            for (let j = 1; j + 1 < points.length; j++) {
                const [second, third] = reverse ? [points[j + 1], points[j]] : [points[j], points[j + 1]];
                for (const { x, y, z } of [points[0], second, third]) {
                    vertices.push(x, y, z);
                    coordinates.push(acrossX ? z : x, horizontal ? z : y);
                    sides.push(face);
                }
            }
        }
    }
    const count = vertices.length / 3;
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
    geometry.setAttribute('uv', new Float32BufferAttribute(coordinates, 2));
    geometry.setAttribute('deckLength', new Float32BufferAttribute(new Float32Array(count), 1));
    geometry.setAttribute('deckSide', new Float32BufferAttribute(sides, 1));
    return geometry;
}

export function createBridgeLayer(connections: Connection[], world: (position: Position) => Vector3,
    tierById: ReadonlyMap<number, number>, color: ColorRepresentation, kind: 'bridge' | 'rainbowBridge' = 'bridge', heightScale = 1) {
    const links = connections.filter((link) => link.kind === kind);
    if (!links.length) return;
    const ribbons = links.filter((link) => !link.surface);
    const surfaces = links.filter((link): link is SurfaceLink => !!link.surface);
    const paths = new Map(ribbons.map((link) => [link, link.positions.map(world)]));
    const floors = [null, ...new Set(tierById.values())];
    const byFloor = new Map(floors.map((floor) => [floor,
        createBridgeGeometry(visibleConnections(ribbons, floor, tierById).map((link) => paths.get(link)!)),
    ]));
    const surfacesByFloor = new Map(floors.flatMap((floor) => surfaces.length ? [[floor,
        createSurfaceGeometry(visibleConnections(surfaces, floor, tierById), world, heightScale),
    ] as const] : []));
    const material = new ShaderMaterial({
        uniforms: {
            ink: { value: new Color(color) }, opacity: { value: 1 }, deckWidth: { value: width },
            rainbow: { value: kind === 'rainbowBridge' ? 1 : 0 },
        },
        transparent: true, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
        vertexShader: /* glsl */ `
            attribute float deckLength;
            attribute float deckSide;
            varying vec2 deck;
            varying float lengthAlong;
            varying float sideFace;
            varying vec2 tintXZ;
            void main() {
                deck = uv;
                lengthAlong = deckLength;
                sideFace = deckSide;
                tintXZ = position.xz;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: /* glsl */ `
            uniform vec3 ink;
            uniform float opacity;
            uniform float deckWidth;
            uniform float rainbow;
            varying vec2 deck;
            varying float lengthAlong;
            varying float sideFace;
            varying vec2 tintXZ;
            void main() {
                bool solidFace = sideFace > 0.5 && sideFace < 1.5;
                // Ink rooms still use both faces. The closed deck draws only its exterior.
                if (!gl_FrontFacing && (solidFace || sideFace > 2.5)) discard;
                float phaseTint = 0.042 * tintXZ.x + 0.030 * tintXZ.y
                    + 0.10 * sin(0.072 * tintXZ.y);
                vec3 hue = 0.5 + 0.5 * cos(6.2831853 *
                    (phaseTint + vec3(0.0, 0.666667, 0.333333)));
                float night = smoothstep(0.12, 0.55, dot(ink, vec3(0.2126, 0.7152, 0.0722)));
                vec3 stripeTint = mix(vec3(0.08) + 0.32 * hue,
                    vec3(0.38) + 0.54 * hue, night);
                vec3 edgeTint = mix(vec3(0.06) + 0.38 * hue,
                    vec3(0.32) + 0.62 * hue, night);
                vec3 deckInk = mix(ink, stripeTint, 0.58 * rainbow);
                vec3 edgeInk = mix(ink, edgeTint, 0.68 * rainbow);
                if (solidFace) {
                    vec3 sideInk = mix(ink * 0.65, edgeInk * mix(0.72, 0.74, night), rainbow);
                    gl_FragColor = vec4(sideInk, opacity * 0.96);
                } else {
                    float phase = (deck.x - deck.y) / 1.45;
                    float pixel = max(fwidth(phase), 0.001);
                    float stripe = 1.0 - smoothstep(0.22 - pixel * 0.5, 0.22 + pixel * 0.5,
                        abs(fract(phase) - 0.5));
                    stripe = mix(stripe, 0.44, smoothstep(0.25, 0.8, pixel));
                    float stripeOpacity = mix(0.12, 0.87, stripe);
                    if (sideFace > 1.5) {
                        gl_FragColor = vec4(ink, opacity * stripeOpacity);
                    } else {
                        float edge = min(min(deck.y, deckWidth - deck.y), min(deck.x, lengthAlong - deck.x));
                        float feather = min(fwidth(edge) * 0.5, 0.24);
                        float border = 1.0 - smoothstep(0.25 - feather, 0.251 + feather, edge);
                        vec3 topInk = mix(deckInk, edgeInk, border * rainbow);
                        gl_FragColor = vec4(topInk, opacity * max(border, stripeOpacity));
                    }
                }
                #include <colorspace_fragment>
            }
        `,
    });
    const mesh = new Mesh(byFloor.get(null)!, material);
    const surfaceMaterial = surfaces.length ? material.clone() : undefined;
    if (surfaceMaterial) {
        surfaceMaterial.uniforms = material.uniforms;
        surfaceMaterial.side = DoubleSide;
        surfaceMaterial.forceSinglePass = true;
    }
    const surfaceMesh = surfaceMaterial && new Mesh(surfacesByFloor.get(null)!, surfaceMaterial);
    let active: BufferGeometry | undefined = mesh.geometry;
    let activeSurface = surfaceMesh?.geometry;
    let sliced: { links: Connection[]; geometry: BufferGeometry } | undefined;
    let slicedSurface: { min: number; max: number; geometry: BufferGeometry } | undefined;
    const clearSlice = () => {
        sliced?.geometry.dispose();
        sliced = undefined;
        slicedSurface?.geometry.dispose();
        slicedSurface = undefined;
    };
    const updateVisibility = () => {
        const enabled = material.uniforms.opacity.value > 0;
        mesh.visible = enabled && (active?.index?.count ?? 0) > 0;
        if (surfaceMesh) surfaceMesh.visible = enabled && (activeSurface?.getAttribute('position').count ?? 0) > 0;
    };
    updateVisibility();
    return {
        mesh,
        surfaceMesh,
        focus(floor: number | null, slice?: Slice, matches?: (link: Connection) => boolean) {
            if (!slice) {
                clearSlice();
                active = byFloor.get(floor);
                activeSurface = surfacesByFloor.get(floor);
            } else {
                const visible = matches ? ribbons.filter(matches) : ribbons;
                if (!sliced || visible.length !== sliced.links.length || !visible.every((link, i) => link === sliced!.links[i])) {
                    sliced?.geometry.dispose();
                    sliced = { links: visible, geometry: createBridgeGeometry(visible.map((link) => paths.get(link)!)) };
                }
                active = sliced.geometry;
                if (surfaceMesh && (slicedSurface?.min !== slice.min || slicedSurface.max !== slice.max)) {
                    slicedSurface?.geometry.dispose();
                    slicedSurface = { ...slice, geometry: createSurfaceGeometry(surfaces, world, heightScale, slice) };
                }
                activeSurface = slicedSurface?.geometry;
            }
            if (active) mesh.geometry = active;
            if (surfaceMesh && activeSurface) surfaceMesh.geometry = activeSurface;
            updateVisibility();
        },
        fade(opacity: number) {
            material.uniforms.opacity.value = opacity;
            updateVisibility();
        },
        setColor(color: ColorRepresentation) {
            material.uniforms.ink.value.set(color);
        },
        dispose() {
            clearSlice();
            for (const geometry of byFloor.values()) geometry.dispose();
            for (const geometry of surfacesByFloor.values()) geometry.dispose();
            surfaceMaterial?.dispose();
            material.dispose();
        },
    };
}
