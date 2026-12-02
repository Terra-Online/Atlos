interface MarkerBounds {
    left: number;
    top: number;
    size: number;
}

export function markerBounds(x: number, y: number, noFrame: boolean, out: MarkerBounds = { left: 0, top: 0, size: 0 }) {
    // Match the centered frameless and bottom-anchored framed hit targets.
    const size = noFrame ? 50 : 32;
    out.left = x - size / 2;
    out.top = y - (noFrame ? size / 2 : size);
    out.size = size;
    return out;
}

/** Measure overlap against markers already placed closer to the viewer. */
export function createMarkerOcclusion() {
    const cellSize = 50;
    const fadeStart = 0.45, fadeEnd = 0.9;
    type Occluder = { bounds: MarkerBounds; alpha: number };
    const rows = new Map<number, Map<number, Occluder[]>>();
    const usedBuckets: Occluder[][] = [];
    const slots: Occluder[] = [];
    let count = 0;
    const add = (bounds: MarkerBounds, pinned: boolean, alpha: number): number => {
        const { left, top, size } = bounds;
        const right = left + size;
        const bottom = top + size;
        const marker = slots[count] ?? (slots[count] = { bounds, alpha });
        count += 1;
        marker.bounds = bounds;
        const firstColumn = Math.floor(left / cellSize), lastColumn = Math.floor(right / cellSize);
        let coverage = 0;
        for (let row = Math.floor(top / cellSize); row <= Math.floor(bottom / cellSize); row += 1) {
            let columns = rows.get(row);
            if (!columns) rows.set(row, columns = new Map<number, Occluder[]>());
            for (let column = firstColumn; column <= lastColumn; column += 1) {
                let bucket = columns.get(column);
                if (!bucket) columns.set(column, bucket = []);
                if (!bucket.length) usedBuckets.push(bucket);
                if (!pinned && coverage < fadeEnd) {
                    for (let i = 0; i < bucket.length; i += 1) {
                        const { bounds: other, alpha: otherAlpha } = bucket[i];
                        const width = Math.min(right, other.left + other.size) - Math.max(left, other.left);
                        const height = Math.min(bottom, other.top + other.size) - Math.max(top, other.top);
                        if (width <= 0 || height <= 0) continue;
                        const minSize = Math.min(size, other.size);
                        coverage = Math.max(coverage, width * height / (minSize * minSize) * otherAlpha);
                        if (coverage >= fadeEnd) break;
                    }
                }
                bucket.push(marker);
            }
        }
        const fade = Math.max(0, Math.min(1, (coverage - fadeStart) / (fadeEnd - fadeStart)));
        const visibility = 1 - 0.36 * fade * fade * (3 - 2 * fade);
        marker.alpha = alpha * visibility;
        return visibility;
    };
    const occlude = (x: number, y: number, noFrame: boolean, pinned: boolean, alpha: number) =>
        add(markerBounds(x, y, noFrame), pinned, alpha);
    occlude.add = add;
    occlude.clear = () => {
        for (const bucket of usedBuckets) bucket.length = 0;
        usedBuckets.length = 0;
        count = 0;
    };
    return occlude;
}
