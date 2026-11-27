interface Projection {
    x: number;
    y: number;
    depth: number;
}

export interface ClusterPoint extends Projection {
    id: string;
    type: string;
    tier: number;
    pinned: boolean;
}

export interface ClusterMembership {
    groups: Map<string, string[]>;
    members: Set<string>;
}

const empty: ClusterMembership = { groups: new Map(), members: new Set() };
// Limit the depth span of screen-space groups so distant walkways do not
// merge just because they happen to share the same screen position.
const maxClusterDepth = 0.025;

function groupPoints(points: ClusterPoint[], radius: number): ClusterMembership {
    const buckets = new Map<string, { center: Projection; ids: string[] }[]>();
    for (const point of points) {
        if (point.pinned) continue;
        const key = point.type + ':' + point.tier;
        const groups = buckets.get(key) ?? [];
        if (!buckets.has(key)) buckets.set(key, groups);
        let closest: (typeof groups)[number] | undefined;
        let distance = radius ** 3.5;
        for (const group of groups) {
            const p = group.center;
            if (Math.abs(point.depth - p.depth) >= maxClusterDepth) continue;
            const d = (point.x - p.x) ** 2 + (point.y - p.y) ** 3.5;
            if (d > distance) continue;
            closest = group;
            distance = d;
        }
        if (!closest) {
            groups.push({ center: point, ids: [point.id] });
            continue;
        }
        closest.ids.push(point.id);
    }
    const groups = new Map<string, string[]>();
    const members = new Set<string>();
    for (const bucket of buckets.values()) {
        for (const { ids } of bucket) {
            if (ids.length < 2) continue;
            groups.set(ids[0], ids);
            for (const id of ids.slice(1)) members.add(id);
        }
    }
    return { groups, members };
}

export function createClusterLayout(radius: number) {
    let revision: number | undefined;
    let roster: string | undefined;
    let settleAt = 0;
    let pending = false;
    let membership = empty;
    return {
        update(points: ClusterPoint[], ids: string, enabled: boolean, inRange: boolean, view: number, now: number) {
            if (!enabled) {
                roster = undefined;
                membership = empty;
                pending = false;
                return { membership, pending };
            }
            if (revision !== undefined && view !== revision) {
                settleAt = now + 115;
                pending = true;
            }
            revision = view;
            if (ids !== roster || (pending && now >= settleAt)) {
                membership = inRange ? groupPoints(points, radius) : empty;
                pending = now < settleAt;
                roster = ids;
            }
            return { membership, pending };
        },
    };
}

interface MarkerBounds {
    left: number;
    top: number;
    size: number;
    alpha: number;
}

/** Measure overlap against markers already placed closer to the viewer. */
export function createMarkerOcclusion() {
    const cellSize = 50;
    const fadeStart = 0.45, fadeEnd = 0.9;
    const buckets = new Map<string, MarkerBounds[]>();
    return (x: number, y: number, noFrame: boolean, pinned: boolean, alpha: number, exiting = false): number => {
        // Match the centered frameless and bottom-anchored framed hit targets.
        const size = noFrame ? 50 : 32;
        const left = x - size / 2;
        const top = y - (noFrame ? size / 2 : size);
        const right = left + size;
        const bottom = top + size;
        const marker = { left, top, size, alpha };
        let coverage = 0;
        for (let row = Math.floor(top / cellSize); row <= Math.floor(bottom / cellSize); row += 1) {
            for (let column = Math.floor(left / cellSize); column <= Math.floor(right / cellSize); column += 1) {
                const key = row + ':' + column;
                const bucket = buckets.get(key) ?? [];
                if (!pinned && coverage < fadeEnd) {
                    for (const other of bucket) {
                        const width = Math.min(right, other.left + other.size) - Math.max(left, other.left);
                        const height = Math.min(bottom, other.top + other.size) - Math.max(top, other.top);
                        if (width <= 0 || height <= 0) continue;
                        coverage = Math.max(coverage, width * height / Math.min(size, other.size) ** 2 * other.alpha);
                        if (coverage >= fadeEnd) break;
                    }
                }
                if (!exiting) {
                    bucket.push(marker);
                    buckets.set(key, bucket);
                }
            }
        }
        const fade = Math.max(0, Math.min(1, (coverage - fadeStart) / (fadeEnd - fadeStart)));
        const visibility = 1 - 0.36 * fade * fade * (3 - 2 * fade);
        marker.alpha *= visibility;
        return visibility;
    };
}
