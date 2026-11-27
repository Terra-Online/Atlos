interface MarkerBounds {
    left: number;
    top: number;
    size: number;
    alpha: number;
}

export function markerBounds(x: number, y: number, noFrame: boolean) {
    // Match the centered frameless and bottom-anchored framed hit targets.
    const size = noFrame ? 50 : 32;
    return { left: x - size / 2, top: y - (noFrame ? size / 2 : size), size };
}

/** Measure overlap against markers already placed closer to the viewer. */
export function createMarkerOcclusion() {
    const cellSize = 50;
    const fadeStart = 0.45, fadeEnd = 0.9;
    const buckets = new Map<string, MarkerBounds[]>();
    return (x: number, y: number, noFrame: boolean, pinned: boolean, alpha: number): number => {
        const { left, top, size } = markerBounds(x, y, noFrame);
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
                bucket.push(marker);
                buckets.set(key, bucket);
            }
        }
        const fade = Math.max(0, Math.min(1, (coverage - fadeStart) / (fadeEnd - fadeStart)));
        const visibility = 1 - 0.36 * fade * fade * (3 - 2 * fade);
        marker.alpha *= visibility;
        return visibility;
    };
}
