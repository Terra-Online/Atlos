import { BufferAttribute, BufferGeometry, CanvasTexture, Color, Group, Points, PointsMaterial, Vector3, type ColorRepresentation } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { elevationMatchesConnection, type ElevationSlice } from '../../model/elevationCursor';
import { createBridgeLayer } from './bridgeScene';
import type { VisibilityFade } from '../shared/visibilityFade';
import { jumpArc } from './jumpArc';
import { facilityStyle } from '../../model/facilityStyle';
import { connectionKinds, visibleConnections, type Connection, type Position } from '../../model/region';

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
    tierById: ReadonlyMap<number, number>, heightScale: number, bridgeColor: ColorRepresentation, themeMix = 1) {
    const group = new Group();
    const bridges = (['bridge', 'rainbowBridge'] as const).flatMap((kind) => {
        const layer = createBridgeLayer(links, world, tierById, bridgeColor, kind, heightScale);
        if (!layer) return [];
        group.add(layer.mesh);
        if (layer.surfaceMesh) group.add(layer.surfaceMesh);
        return [{ kind, layer }];
    });
    const masks = { triangle: endpointMask('triangle'), circle: endpointMask('circle') };
    const floorTiers = [null, ...new Set(tierById.values())];
    const connections = connectionKinds
        .filter((kind): kind is keyof typeof facilityStyle =>
            kind !== 'bridge' && kind !== 'rainbowBridge' && links.some((link) => link.kind === kind)).map((kind) => {
        const style = facilityStyle[kind];
        const { color, shape } = style;
        const dayColor = 'dayColor' in style && style.dayColor ? new Color(style.dayColor) : undefined;
        const nightColor = dayColor ? new Color(color) : undefined;
        const ink = dayColor && nightColor ? new Color().lerpColors(dayColor, nightColor, themeMix) : color;
        const launch = kind === 'jumpMachine' || kind === 'launch';
        const dashed = launch || kind === 'zipline';
        const empty = { lines: new LineSegmentsGeometry(), stops: new BufferGeometry() };
        const lines = new LineSegments2(empty.lines, new LineMaterial({
            color: ink, transparent: true, linewidth: dashed ? 1.5 : 1.3, dashed, dashSize: 4, gapSize: 3,
        }));
        const stops = new Points(empty.stops, new PointsMaterial({
            color: ink, transparent: true, map: shape === 'square' ? null : masks[shape], alphaTest: shape === 'square' ? 0 : 0.15,
            size: shape === 'triangle' ? 8 : shape === 'square' ? 5.5 : 7, sizeAttenuation: false,
        }));
        const source = links.filter((link) => link.kind === kind);
        const buffers = new Map(source.map((link) => {
            // Pole pivots can sit slightly below the NavMesh.
            const path = kind === 'zipline' ? link.positions.map(([x, y, z]) => world([x, y + 0.25, z])) : link.positions.map(world);
            const segments: number[] = [];
            let linePath = path;
            if (kind === 'jumpMachine' && path.length === 1) {
                linePath = padRing.map((offset) => path[0].clone().add(offset));
            } else {
                const arc = jumpArc(link);
                if (arc) linePath = Array.from({ length: 25 }, (_, i) => world(arc.point(i / 24)));
            }
            for (let i = 1; i < linePath.length; i += 1) segments.push(...linePath[i - 1], ...linePath[i]);
            return [link, { segments, points: path }] as const;
        }));
        const byFloor = new Map<number | null, typeof empty>();
        const build = (visible: Connection[]) => {
            const segments: number[] = [], points: number[] = [];
            const ziplineStops = new Set<string>();
            const arcs: { start: Position; target: Position; apex: number }[] = [];
            const near = (a: Position, b: Position) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= 0.15;
            for (const link of visible) {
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
            return { lines: lineGeometry, stops: stopGeometry };
        };
        for (const floor of floorTiers) byFloor.set(floor, build(visibleConnections(source, floor, tierById)));
        let sliced: { links: Connection[]; geometry: typeof empty } | undefined;
        const clearSlice = () => {
            if (sliced && sliced.geometry.lines !== empty.lines) sliced.geometry.lines.dispose();
            if (sliced && sliced.geometry.stops !== empty.stops) sliced.geometry.stops.dispose();
            sliced = undefined;
        };
        const selectGeometry = (floor: number | null, slice: ElevationSlice | null) => {
            if (!slice) {
                clearSlice();
                return byFloor.get(floor) ?? empty;
            }
            const visible = source.filter((link) => elevationMatchesConnection(link, slice));
            if (!sliced || visible.length !== sliced.links.length || !visible.every((link, i) => link === sliced!.links[i])) {
                clearSlice();
                sliced = { links: visible, geometry: build(visible) };
            }
            return sliced.geometry;
        };
        group.add(lines, stops);
        return { kind, dashed, lines, stops, maskCutoff: stops.material.alphaTest, dayColor, nightColor, empty, byFloor, clearSlice, selectGeometry };
    });
    let visibility: VisibilityFade['opacity'] | undefined;
    let opacity = 1;
    const syncVisibility = () => {
        for (const { kind, layer } of bridges) layer.fade(opacity * (visibility?.get(kind) ?? 1));
        for (const { kind, lines, stops, maskCutoff, empty } of connections) {
            const alpha = opacity * (visibility?.get(kind) ?? 1);
            for (const material of [lines.material, stops.material]) {
                material.depthWrite = alpha === 1;
                material.opacity = alpha;
            }
            // Keep the endpoint silhouette as the entire sprite fades below its mask cutoff.
            stops.material.alphaTest = alpha > 0 ? maskCutoff * alpha : maskCutoff;
            const enabled = alpha > 0;
            lines.visible = enabled && lines.geometry !== empty.lines;
            stops.visible = enabled && stops.geometry !== empty.stops;
        }
    };
    return {
        group,
        focus(floor: number | null, slice: ElevationSlice | null = null) {
            for (const { layer } of bridges) {
                layer.focus(floor, slice ?? undefined, slice ? (link) => elevationMatchesConnection(link, slice) : undefined);
            }
            for (const { lines, stops, selectGeometry } of connections) {
                const geometry = selectGeometry(floor, slice);
                lines.geometry = geometry.lines;
                stops.geometry = geometry.stops;
            }
            syncVisibility();
        },
        fade(value: number, factors: VisibilityFade['opacity']) {
            opacity = value;
            visibility = factors;
            syncVisibility();
        },
        setBridgeColor(color: ColorRepresentation) {
            for (const { layer } of bridges) layer.setColor(color);
        },
        setThemeMix(mix: number) {
            for (const { lines, stops, dayColor, nightColor } of connections) {
                if (!dayColor || !nightColor) continue;
                lines.material.color.lerpColors(dayColor, nightColor, mix);
                stops.material.color.lerpColors(dayColor, nightColor, mix);
            }
        },
        scaleDashes(scale: number) {
            for (const { dashed, lines } of connections) if (dashed) lines.material.dashScale = scale;
        },
        dispose() {
            for (const { layer } of bridges) layer.dispose();
            for (const { lines, stops, empty, byFloor, clearSlice } of connections) {
                clearSlice();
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
