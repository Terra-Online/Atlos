import { BufferGeometry, Color, Float32BufferAttribute, Mesh, ShaderMaterial, Vector3 } from 'three';
import { visibleConnections, type Connection, type Position } from './region.ts';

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

export function createBridgeLayer(connections: Connection[], world: (position: Position) => Vector3,
    tierById: ReadonlyMap<number, number>, color: string, kind: 'bridge' | 'rainbowBridge' = 'bridge') {
    const links = connections.filter((link) => link.kind === kind);
    if (!links.length) return;
    const paths = new Map(links.map((link) => [link, link.positions.map(world)]));
    const byFloor = new Map([null, ...new Set(tierById.values())].map((floor) => [floor,
        createBridgeGeometry(visibleConnections(links, floor, tierById).map((link) => paths.get(link)!)),
    ]));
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
                if (sideFace > 0.5) {
                    vec3 sideInk = mix(ink * 0.65, edgeInk * mix(0.72, 0.74, night), rainbow);
                    gl_FragColor = vec4(sideInk, opacity * 0.96);
                } else {
                    float phase = (deck.x - deck.y) / 1.45;
                    float pixel = max(fwidth(phase), 0.001);
                    float stripe = 1.0 - smoothstep(0.22 - pixel * 0.5, 0.22 + pixel * 0.5,
                        abs(fract(phase) - 0.5));
                    stripe = mix(stripe, 0.44, smoothstep(0.25, 0.8, pixel));
                    float edge = min(min(deck.y, deckWidth - deck.y), min(deck.x, lengthAlong - deck.x));
                    float feather = min(fwidth(edge) * 0.5, 0.24);
                    float border = 1.0 - smoothstep(0.25 - feather, 0.251 + feather, edge);
                    vec3 topInk = mix(deckInk, edgeInk, border * rainbow);
                    gl_FragColor = vec4(topInk, opacity * max(border, mix(0.12, 0.87, stripe)));
                }
                #include <colorspace_fragment>
            }
        `,
    });
    const mesh = new Mesh(byFloor.get(null)!, material);
    let active = byFloor.get(null);
    let sliced: { links: Connection[]; geometry: BufferGeometry } | undefined;
    const clearSlice = () => { sliced?.geometry.dispose(); sliced = undefined; };
    const updateVisibility = () => {
        mesh.visible = material.uniforms.opacity.value > 0 && (active?.index?.count ?? 0) > 0;
    };
    updateVisibility();
    return {
        mesh,
        focus(floor: number | null, matches?: (link: Connection) => boolean) {
            if (!matches) {
                clearSlice();
                active = byFloor.get(floor);
            } else {
                const visible = links.filter(matches);
                if (!sliced || visible.length !== sliced.links.length || !visible.every((link, i) => link === sliced!.links[i])) {
                    clearSlice();
                    sliced = { links: visible, geometry: createBridgeGeometry(visible.map((link) => paths.get(link)!)) };
                }
                active = sliced.geometry;
            }
            if (active) mesh.geometry = active;
            updateVisibility();
        },
        fade(opacity: number) {
            material.uniforms.opacity.value = opacity;
            updateVisibility();
        },
        setColor(color: string) {
            material.uniforms.ink.value.set(color);
        },
        dispose() {
            clearSlice();
            for (const geometry of byFloor.values()) geometry.dispose();
            material.dispose();
        },
    };
}
