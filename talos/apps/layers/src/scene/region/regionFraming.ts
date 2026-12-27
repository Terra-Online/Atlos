import { Box3, Vector3 } from 'three';
import type { Position, Region } from '../../model/region.ts';
import { framingNormals, regionCameraAxes, regionComposition } from './regionComposition.ts';

export interface Rect { left: number; top: number; right: number; bottom: number }
interface Point { x: number; y: number }
export interface FramingLayout {
    width: number;
    height: number;
    compact?: boolean;
    occluders: Rect[];
    portals: Map<string, Rect>;
}

type Project = (position: Position) => Vector3;
type Portal = Pick<Region['portals'][number], 'id' | 'position'>;
type Geometry = { outline: Point[]; bounds: Rect; reference: Rect; portals: { id: string; at: Point }[]; depth: number; span: number };

// Cache the projection independent of the scene's origin and world-board translation.
const geometries = new WeakMap<Region, Geometry>();

export function prepareRegionFraming(region: Region, world: Project) {
    projectedGeometry(region, world, world([0, 0, 0]), regionComposition(region.level)?.terrainOnly === true);
}

function projectedGeometry(region: Region, world: Project, origin: Vector3, terrainOnly: boolean) {
    const cached = geometries.get(region);
    if (cached) return cached;
    const axes = regionCameraAxes(region.level);
    const bounds3D = new Box3();
    const support = framingNormals.map(() => -Infinity);
    let lowDepth = Infinity, highDepth = -Infinity;
    function include(point: Vector3, includeOutline = true) {
        const depth = point.dot(axes.depth);
        lowDepth = Math.min(lowDepth, depth);
        highDepth = Math.max(highDepth, depth);
        if (!includeOutline) return;
        const x = point.dot(axes.right), y = point.dot(axes.down);
        for (let i = 0; i < framingNormals.length; i++) {
            const normal = framingNormals[i];
            support[i] = Math.max(support[i], x * normal.x + y * normal.y);
        }
    }
    const toPlane = ({ id, position }: Portal) => {
        const point = world(position).sub(origin);
        return { id, at: { x: point.dot(axes.right), y: point.dot(axes.down) } };
    };
    const rect = (): Rect => ({ left: -support[8], right: support[0], top: -support[12], bottom: support[4] });
    function projectionBound({ min, max }: Box3, axis: Vector3, upper: boolean) {
        return axis.x * ((axis.x > 0) === upper ? max.x : min.x) +
            axis.y * ((axis.y > 0) === upper ? max.y : min.y) +
            axis.z * ((axis.z > 0) === upper ? max.z : min.z);
    }
    function canExtend(block: Box3) {
        if (projectionBound(block, axes.depth, false) < lowDepth || projectionBound(block, axes.depth, true) > highDepth) return true;
        const left = projectionBound(block, axes.right, false), right = projectionBound(block, axes.right, true);
        const top = projectionBound(block, axes.down, false), bottom = projectionBound(block, axes.down, true);
        for (let i = 0; i < framingNormals.length; i++) {
            const { x, y } = framingNormals[i];
            if (x * (x > 0 ? right : left) + y * (y > 0 ? bottom : top) > support[i]) return true;
        }
        return false;
    }
    // Layer transforms act independently and monotonically on each axis, including
    // compressed elevations. Their two opposite corners therefore bound each block.
    const block = new Box3();
    const stride = 64 * 3;
    for (const { positions } of region.batches) {
        const includeVertex = (i: number) => include(world([positions[i], positions[i + 1], positions[i + 2]]).sub(origin));
        // Seed the outline across the batch, then skip only blocks contained in every support plane.
        for (let i = 0; i < positions.length; i += stride) includeVertex(i);
        for (let start = 0; start < positions.length; start += stride) {
            const end = Math.min(start + stride, positions.length);
            block.setFromArray(positions.subarray(start, end));
            const a = world(block.min.toArray()).sub(origin);
            const b = world(block.max.toArray()).sub(origin);
            block.makeEmpty().expandByPoint(a).expandByPoint(b);
            bounds3D.union(block);
            if (!canExtend(block)) continue;
            for (let i = start + 3; i < end; i += 3) includeVertex(i);
        }
    }
    const portals = region.portals.map(toPlane);
    const reference = rect();
    for (const { at } of portals) {
        reference.left = Math.min(reference.left, at.x);
        reference.right = Math.max(reference.right, at.x);
        reference.top = Math.min(reference.top, at.y);
        reference.bottom = Math.max(reference.bottom, at.y);
    }
    for (const position of region.landmark?.fitPoints ?? []) {
        if (Array.isArray(position) && position.length === 3 && position.every(Number.isFinite)) {
            include(world(position).sub(origin), !terrainOnly);
        }
    }
    // Clip the bounding rectangle by each supporting half-plane, retaining a
    // conservative outline even when consecutive support constraints are redundant.
    const bounds = rect();
    let outline = [
        { x: bounds.left, y: bounds.top }, { x: bounds.right, y: bounds.top },
        { x: bounds.right, y: bounds.bottom }, { x: bounds.left, y: bounds.bottom },
    ];
    for (let i = 0; i < framingNormals.length; i++) {
        const normal = framingNormals[i];
        const distance = (p: Point) => p.x * normal.x + p.y * normal.y - support[i];
        outline = outline.flatMap((a, index) => {
            const b = outline[(index + 1) % outline.length];
            const da = distance(a), db = distance(b);
            const inside = da <= 1e-8;
            const result = inside ? [a] : [];
            if (inside !== (db <= 1e-8)) {
                const t = da / (da - db);
                result.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
            }
            return result;
        });
    }
    const size = bounds3D.getSize(new Vector3());
    const fit = { outline, bounds, reference, portals, depth: (lowDepth + highDepth) / 2, span: Math.max(size.x, size.y, size.z, 1) };
    geometries.set(region, fit);
    return fit;
}

const center = (rect: Rect) => ({ x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 });
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const scaled = (rect: Rect, scale: number): Rect => ({ left: rect.left * scale, top: rect.top * scale,
    right: rect.right * scale, bottom: rect.bottom * scale });

function horizontalSpan(outline: Point[], top: number, bottom: number) {
    let left = Infinity, right = -Infinity;
    const include = (x: number) => { left = Math.min(left, x); right = Math.max(right, x); };
    for (let i = 0; i < outline.length; i++) {
        const a = outline[i], b = outline[(i + 1) % outline.length];
        if (a.y >= top && a.y <= bottom) include(a.x);
        for (const y of [top, bottom]) {
            if ((a.y < y) !== (b.y < y)) include(a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y));
        }
    }
    return { left, right };
}

function centeredPlacement(bounds: Rect, pivot: Point, zoom: number, { width, height, occluders }: FramingLayout, anchors?: Rect) {
    const inset = Math.min(18, width * .1, height * .1);
    const scale = anchors ? Math.min(zoom, (width - 2 * inset) / Math.max(1, anchors.right - anchors.left),
        (height - 2 * inset) / Math.max(1, anchors.bottom - anchors.top)) : zoom;
    const constrainX = (x: number) => anchors ? clamp(x, inset - anchors.left * scale, width - inset - anchors.right * scale) : x;
    const constrainY = (y: number) => anchors ? clamp(y, inset - anchors.top * scale, height - inset - anchors.bottom * scale) : y;
    const centerX = constrainX(width / 2 - pivot.x * scale);
    const centerY = constrainY(height / 2 - pivot.y * scale);
    const map = scaled(bounds, scale);
    const area = Math.max(1, (map.right - map.left) * (map.bottom - map.top));
    const panels = occluders.filter((hud) => hud.right - hud.left >= width * .24 &&
        hud.bottom - hud.top >= height * .22);
    const coverage = (x: number, y: number) => panels.reduce((sum, hud) => {
        const wide = Math.min(map.right + x, hud.right) - Math.max(map.left + x, hud.left);
        const tall = Math.min(map.bottom + y, hud.bottom) - Math.max(map.top + y, hud.top);
        return sum + Math.max(0, wide) * Math.max(0, tall) / area;
    }, 0);

    // Phone controls can touch the perimeter. Shift a little only when a
    // visible panel covers a meaningful portion of the map at its usual scale.
    let best = { x: centerX, y: centerY, scale };
    const covered = coverage(centerX, centerY);
    if (covered < .12) return best;
    let score = covered - .025;
    for (const dx of [-.05, -.025, 0, .025, .05]) {
        for (const dy of [-.05, -.025, 0, .025, .05]) {
            const x = constrainX(centerX + dx * width), y = constrainY(centerY + dy * height);
            const next = coverage(x, y) + .20 * Math.hypot(dx, dy);
            if (next < score) {
                best = { x, y, scale };
                score = next;
            }
        }
    }
    return best;
}

const portalDefault = { left: -44, right: 44, top: -20, bottom: 44 };

export function fitRegionCamera(region: Region, layout: FramingLayout, world: Project, arrival?: Position) {
    const { width, height, portals, occluders, compact } = layout;
    const border = Math.min(12, width * .03, height * .03);
    const origin = world([0, 0, 0]);
    const axes = regionCameraAxes(region.level);
    const composition = regionComposition(region.level);
    const geometry = projectedGeometry(region, world, origin, composition?.terrainOnly === true);
    const { outline, bounds, reference } = geometry;
    const full = {
        left: Math.min(bounds.left, reference.left), right: Math.max(bounds.right, reference.right),
        top: Math.min(bounds.top, reference.top), bottom: Math.max(bounds.bottom, reference.bottom),
    };
    const [widthFill, heightFill] = compact ? composition?.compactFill ?? [.88, .88] : composition?.desktopFill ?? [.82, .82];
    // Give compact framing 25% more room on either side so peripheral terrain can crop.
    const fitWidth = compact ? width * 1.5 : width;
    const zoom = Math.min(fitWidth * widthFill / Math.max(1, full.right - full.left),
        height * heightFill / Math.max(1, full.bottom - full.top));
    const bias = compact ? undefined : composition?.offset;
    const pivot = center(bias ? reference : full);
    if (arrival && !bias && !compact) {
        const vector = world(arrival).sub(origin);
        const x = (width / zoom - (full.right - full.left)) * .20;
        const y = (height / zoom - (full.bottom - full.top)) * .20;
        pivot.x += clamp(vector.dot(axes.right) - pivot.x, -x, x);
        pivot.y += clamp(vector.dot(axes.down) - pivot.y, -y, y);
    }
    const preferred = { x: width * (.5 + (bias?.[0] ?? 0)), y: height * (.5 + (bias?.[1] ?? 0)) };

    function place(scale: number, blocked: Rect[]) {
        const ground = scaled(bounds, scale);
        const points = outline.map(({ x, y }) => ({ x: x * scale, y: y * scale }));
        const labels = geometry.portals.map(({ id, at }) => {
            const rect = portals.get(id) ?? portalDefault;
            return { left: rect.left + at.x * scale, right: rect.right + at.x * scale,
                top: rect.top + at.y * scale, bottom: rect.bottom + at.y * scale };
        });
        const fitted = [ground, ...labels];
        const minX = Math.max(...fitted.map(({ left }) => border - left));
        const maxX = Math.min(...fitted.map(({ right }) => width - border - right));
        const minY = Math.max(...fitted.map(({ top }) => border - top));
        const maxY = Math.min(...fitted.map(({ bottom }) => height - border - bottom));
        if (minX > maxX || minY > maxY) return;
        const desiredX = preferred.x - pivot.x * scale;
        const desiredY = preferred.y - pivot.y * scale;
        const targetY = clamp(desiredY, minY, maxY);
        let best: (Point & { distance: number }) | undefined;

        const tryY = (y: number) => {
            const vertical = ((y - desiredY) / height) ** 2;
            if (best && vertical > best.distance) return;
            const excluded: [number, number][] = [];
            for (const { left, right, top, bottom } of blocked) {
                if (!composition?.allowTerrainUnderHud && top < ground.bottom + y && bottom > ground.top + y) {
                    const span = horizontalSpan(points, top - y, bottom - y);
                    if (span.left <= span.right) excluded.push([left - span.right, right - span.left]);
                }
                for (const label of labels) {
                    if (top < label.bottom + y && bottom > label.top + y) excluded.push([left - label.right, right - label.left]);
                }
            }
            let x = clamp(desiredX, minX, maxX);
            const available = (candidate: number) => candidate >= minX && candidate <= maxX &&
                !excluded.some(([left, right]) => candidate > left && candidate < right);
            if (!available(x)) {
                const candidates = excluded.flat().filter(available);
                if (!candidates.length) return;
                x = candidates.reduce((nearest, now) => Math.abs(now - desiredX) < Math.abs(nearest - desiredX) ? now : nearest);
            }
            const distance = vertical + ((x - desiredX) / width) ** 2;
            if (!best || distance < best.distance) best = { x, y, distance };
        };

        tryY(targetY);
        if (best?.distance === 0) return { ...best, scale };
        tryY(minY);
        tryY(maxY);
        for (const obstacle of blocked) {
            for (const item of fitted) {
                tryY(clamp(obstacle.top - item.bottom, minY, maxY));
                tryY(clamp(obstacle.bottom - item.top, minY, maxY));
            }
        }
        // Sweep the remaining Y range so a map can tuck next to a corner
        // card without giving up the whole vertical or horizontal strip.
        const step = Math.max(2, height / 200);
        for (let y = minY + step; y < maxY; y += step) tryY(y);
        return best && { ...best, scale };
    }

    function fit(blocked: Rect[], minScale: number) {
        const ideal = place(zoom, blocked);
        if (ideal) return ideal;
        let result = place(minScale, blocked);
        if (!result) return;
        let lo = minScale, hi = zoom;
        for (let i = 0; i < 9; i++) {
            const scale = (lo + hi) / 2;
            const candidate = place(scale, blocked);
            if (candidate) { lo = scale; result = candidate; }
            else hi = scale;
        }
        return result;
    }

    // Compact portal labels can slide away from HUD, but their anchors need to
    // remain on screen even when the profile lets terrain crop at the edges.
    const anchorBounds = compact && composition?.compactFill && geometry.portals.length
        ? geometry.portals.reduce<Rect>((rect, { at }) => ({
            left: Math.min(rect.left, at.x), right: Math.max(rect.right, at.x),
            top: Math.min(rect.top, at.y), bottom: Math.max(rect.bottom, at.y),
        }), { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity }) : undefined;
    const placement = compact ? centeredPlacement(bounds, pivot, zoom, layout, anchorBounds) :
        fit(occluders, zoom * .12) ?? fit([], zoom * .05) ??
        { x: width / 2 - pivot.x * zoom, y: height / 2 - pivot.y * zoom, scale: zoom };
    const target = origin
        .addScaledVector(axes.right, (width / 2 - placement.x) / placement.scale)
        .addScaledVector(axes.down, (height / 2 - placement.y) / placement.scale)
        .addScaledVector(axes.depth, geometry.depth);
    return { target, eye: target.clone().addScaledVector(axes.depth, geometry.span * 2), height: height / placement.scale };
}
