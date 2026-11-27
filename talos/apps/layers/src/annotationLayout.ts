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

export function depthOpacity(depth: number, near: number, far: number, minimum: number): number {
    const relative = Math.max(0, Math.min(1, (depth - near) / Math.max(0.03, far - near)));
    return minimum + (1 - minimum) * (1 - relative) ** 3.5;
}
