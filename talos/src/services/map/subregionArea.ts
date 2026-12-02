import type L from 'leaflet';
import { REGION_DICT, SUBREGION_DICT, type IMapSubregionAreaData } from '@/data/map';

import { containsSubregionPixel, projectMapLocation } from './subregionGeometry';

export { containsSubregionPixel } from './subregionGeometry';

/** Subregion selection frames the midpoint of the authored CRS.Simple bounds. */
export function getSubregionView(regionId: string, subregionId: string | null) {
    const region = REGION_DICT[regionId];
    if (!subregionId || !region?.subregions.includes(subregionId)) return undefined;
    const bounds = SUBREGION_DICT[subregionId]?.bounds;
    if (!bounds || bounds.length < 2) return undefined;
    const [[x1, y1], [x2, y2]] = bounds;
    const scale = 2 ** region.coordZoom;
    return { lat: -(y1 + y2) / (2 * scale), lng: (x1 + x2) / (2 * scale), zoom: 1 };
}

const boundaryClearance = (area: IMapSubregionAreaData, point: { x: number; y: number }): number => {
    const rings = area.polygon?.length ? area.polygon : [];
    if (!rings.length && area.bounds) {
        const [[ax, ay], [bx, by]] = area.bounds;
        return Math.min(Math.abs(point.x - ax), Math.abs(point.x - bx),
            Math.abs(point.y - ay), Math.abs(point.y - by)) ** 2;
    }
    let distance = Infinity;
    for (const ring of rings) {
        ring.forEach(([ax, ay], index) => {
            const [bx, by] = ring[(index + 1) % ring.length];
            const dx = bx - ax, dy = by - ay;
            const length = dx * dx + dy * dy;
            const t = length ? Math.max(0, Math.min(1, ((point.x - ax) * dx + (point.y - ay) * dy) / length)) : 0;
            distance = Math.min(distance, (point.x - ax - t * dx) ** 2 + (point.y - ay - t * dy) ** 2);
        });
    }
    return distance;
};

export const resolveSubregionAtLocation = (
    map: Pick<L.Map, 'project'> | undefined,
    regionId: string,
    location: L.LatLngExpression,
): string | null => {
    const region = REGION_DICT[regionId];
    if (!region) return null;
    const pixel = map ? map.project(location, region.coordZoom) : projectMapLocation(location, region.coordZoom);
    const areas = region.subregions.map((id) => SUBREGION_DICT[id]).filter(Boolean);
    const polygons = areas.filter((area) => area.polygon?.length);
    // Do not fall back to bounding boxes when precise geometry exists but misses.
    const candidates = (polygons.length ? polygons : areas)
        .filter((area) => containsSubregionPixel(area, pixel))
        .map((area) => ({ id: area.id, distance: boundaryClearance(area, pixel), wins: 0, margin: 0 }));
    for (let i = 0; i < candidates.length; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
            const left = candidates[i], right = candidates[j];
            const delta = left.distance - right.distance;
            if (Math.abs(delta) <= 1e-9) continue;
            if (delta > 0) left.wins++;
            else right.wins++;
            left.margin += delta;
            right.margin -= delta;
        }
    }
    candidates.sort((a, b) => b.wins - a.wins || b.margin - a.margin
        || b.distance - a.distance || a.id.localeCompare(b.id));
    return candidates[0]?.id ?? null;
};
