import { BufferAttribute, BufferGeometry, CanvasTexture, Group, Points, PointsMaterial, Vector3 } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { createBridgeLayer } from './bridgeScene';
import { facilityStyle } from './facilityStyle';
import { connectionKinds, visibleConnections, type Connection, type FacilityKind, type Position } from './region';

function endpointMask(shape: 'triangle' | 'circle') {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#fff';
    context.beginPath();
    if (shape === 'triangle') {
        context.moveTo(16, 2);
        context.lineTo(31, 29);
        context.lineTo(1, 29);
        context.closePath();
    } else {
        context.arc(16, 16, 15, 0, Math.PI * 2);
    }
    context.fill();
    return new CanvasTexture(canvas);
}
// A pad without a fixed target gets a dashed ring at its source.
const padRing = Array.from({ length: 17 }, (_, i) => {
    const angle = i * Math.PI / 8;
    return new Vector3(6 * Math.cos(angle), 0.75, 6 * Math.sin(angle));
});

export function createFacilityLayer(links: Connection[], world: (position: Position) => Vector3,
    tierById: ReadonlyMap<number, number>, heightScale: number, bridgeColor: string) {
    const group = new Group();
    const bridges = createBridgeLayer(links, world, tierById, bridgeColor);
    if (bridges) group.add(bridges.mesh);
    const masks = { triangle: endpointMask('triangle'), circle: endpointMask('circle') };
    const floorTiers = [null, ...new Set(tierById.values())];
    const connections = connectionKinds.filter((kind) => kind !== 'bridge' && links.some((link) => link.kind === kind)).map((kind) => {
        const { color, shape } = facilityStyle[kind];
        const launch = kind === 'jumpMachine' || kind === 'launch';
        const dashed = launch || kind === 'zipline';
        const empty = { lines: new LineSegmentsGeometry(), stops: new BufferGeometry() };
        const lines = new LineSegments2(empty.lines, new LineMaterial({
            color, transparent: true, linewidth: dashed ? 1.5 : 1.3, dashed, dashSize: 4, gapSize: 3,
        }));
        const stops = new Points(empty.stops, new PointsMaterial({
            color, transparent: true, map: shape === 'square' ? null : masks[shape], alphaTest: shape === 'square' ? 0 : 0.15,
            size: shape === 'triangle' ? 8 : shape === 'square' ? 5.5 : 7, sizeAttenuation: false,
        }));
        const source = links.filter((link) => link.kind === kind);
        const buffers = new Map(source.map((link) => {
            const path = link.positions.map(world);
            // Pole pivots can sit slightly below the NavMesh.
            if (kind === 'zipline') for (const point of path) point.y += 0.25 * heightScale;
            const segments: number[] = [];
            let linePath = path;
            if (kind === 'jumpMachine' && path.length === 1) {
                linePath = padRing.map((offset) => path[0].clone().add(offset));
            } else if (launch && path.length === 2) {
                const [start, target] = path;
                const [x, , z] = link.positions[0];
                const apex = link.apex === undefined
                    ? Math.max(start.y, target.y) + 3 * heightScale : world([x, link.apex, z]).y;
                const bend = (Math.sqrt(apex - start.y) + Math.sqrt(apex - target.y)) ** 2;
                linePath = Array.from({ length: 25 }, (_, i) => {
                    const t = i / 24;
                    const point = start.clone().lerp(target, t);
                    point.y += bend * t * (1 - t);
                    return point;
                });
            }
            for (let i = 1; i < linePath.length; i += 1) segments.push(...linePath[i - 1], ...linePath[i]);
            return [link, { segments, points: path }] as const;
        }));
        const byFloor = new Map<number | null, typeof empty>();
        for (const floor of floorTiers) {
            const segments: number[] = [], points: number[] = [];
            const ziplineStops = new Set<string>();
            const arcs: { start: Position; target: Position; apex: number }[] = [];
            const near = (a: Position, b: Position) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= 0.15;
            for (const link of visibleConnections(source, floor, tierById)) {
                const buffer = buffers.get(link)!;
                for (const point of buffer.points) {
                    if (kind === 'zipline') {
                        const key = point.toArray().join(',');
                        if (ziplineStops.has(key)) continue;
                        ziplineStops.add(key);
                    }
                    points.push(...point);
                }
                const { apex, positions } = link;
                if (launch && positions.length === 2 && apex !== undefined) {
                    const [start, target] = positions;
                    // Preserve both launcher records. A reciprocal pair only shares its stroke if its whole arc coincides.
                    if (arcs.some((arc) => Math.abs(arc.apex - apex) <= 0.15 &&
                        ((near(start, arc.start) && near(target, arc.target)) ||
                            (near(start, arc.target) && near(target, arc.start))))) continue;
                    arcs.push({ start, target, apex });
                }
                segments.push(...buffer.segments);
            }
            const lineGeometry = segments.length ? new LineSegmentsGeometry().setPositions(segments) : empty.lines;
            if (segments.length && dashed) {
                lines.geometry = lineGeometry;
                lines.computeLineDistances();
            }
            const stopGeometry = points.length ? new BufferGeometry() : empty.stops;
            if (points.length) {
                stopGeometry.setAttribute('position', new BufferAttribute(new Float32Array(points), 3));
                stopGeometry.computeBoundingSphere();
            }
            byFloor.set(floor, { lines: lineGeometry, stops: stopGeometry });
        }
        group.add(lines, stops);
        return { kind, dashed, lines, stops, empty, byFloor };
    });
    let hidden: ReadonlySet<FacilityKind> = new Set();
    let opacity = 1;
    const syncVisibility = () => {
        bridges?.fade(hidden.has('bridge') ? 0 : opacity);
        for (const { kind, lines, stops, empty } of connections) {
            const enabled = opacity > 0 && !hidden.has(kind);
            lines.visible = enabled && lines.geometry !== empty.lines;
            stops.visible = enabled && stops.geometry !== empty.stops;
        }
    };
    return {
        group,
        focus(floor: number | null) {
            bridges?.focus(floor);
            for (const { lines, stops, empty, byFloor } of connections) {
                const geometry = byFloor.get(floor) ?? empty;
                lines.geometry = geometry.lines;
                stops.geometry = geometry.stops;
            }
            syncVisibility();
        },
        fade(value: number) {
            opacity = value;
            for (const { lines, stops } of connections) {
                for (const material of [lines.material, stops.material]) {
                    // Keep facilities on the same shader variant throughout a flight.
                    material.depthWrite = opacity === 1;
                    material.opacity = opacity;
                }
            }
            syncVisibility();
        },
        setHidden(value: ReadonlySet<FacilityKind>) {
            hidden = value;
            syncVisibility();
        },
        setBridgeColor(color: string) { bridges?.setColor(color); },
        scaleDashes(scale: number) {
            for (const { dashed, lines } of connections) if (dashed) lines.material.dashScale = scale;
        },
        dispose() {
            bridges?.dispose();
            for (const { lines, stops, empty, byFloor } of connections) {
                const geometries = new Set<BufferGeometry>([empty.lines, empty.stops]);
                for (const pair of byFloor.values()) geometries.add(pair.lines).add(pair.stops);
                for (const geometry of geometries) geometry.dispose();
                lines.material.dispose();
                stops.material.dispose();
            }
            for (const texture of Object.values(masks)) texture.dispose();
        },
    };
}
