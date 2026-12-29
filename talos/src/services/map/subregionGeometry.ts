import type { IMapSubregionAreaData } from '@/data/map';

/** Leaflet CRS.Simple pixel coordinates at the authored zoom (north is negative Y). */
export const projectMapLocation = (location: { lat: number; lng: number } | [number, number, number?], zoom: number) => {
    const [lat, lng] = Array.isArray(location) ? location : [location.lat, location.lng];
    const scale = 2 ** zoom;
    return { x: lng * scale, y: -lat * scale };
};

const ringContains = (ring: number[][], point: { x: number; y: number }): boolean => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ax, ay] = ring[j];
        const [bx, by] = ring[i];
        const cross = (point.x - ax) * (by - ay) - (point.y - ay) * (bx - ax);
        if (Math.abs(cross) <= 1e-7
            && point.x >= Math.min(ax, bx) - 1e-7 && point.x <= Math.max(ax, bx) + 1e-7
            && point.y >= Math.min(ay, by) - 1e-7 && point.y <= Math.max(ay, by) + 1e-7) return true;
        if ((ay > point.y) !== (by > point.y)
            && point.x < (bx - ax) * (point.y - ay) / (by - ay) + ax) inside = !inside;
    }
    return inside;
};

/** Match OEM-SDK: first ring is the exterior, remaining rings are holes. */
export const containsSubregionPixel = (
    area: IMapSubregionAreaData,
    point: { x: number; y: number },
): boolean => {
    if (area.polygon?.length) {
        return ringContains(area.polygon[0], point)
            && !area.polygon.slice(1).some((ring) => ringContains(ring, point));
    }
    if (!area.bounds || area.bounds.length < 2) return false;
    const [[ax, ay], [bx, by]] = area.bounds;
    return point.x >= Math.min(ax, bx) && point.x <= Math.max(ax, bx)
        && point.y >= Math.min(ay, by) && point.y <= Math.max(ay, by);
};
