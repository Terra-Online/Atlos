import type { WorldLabel } from './worldScene';

interface Bounds {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

interface Measurement {
    width: number;
    height: number;
    occluded?: boolean;
}

export function layoutWorldLabels(labels: readonly WorldLabel[], measurements: ReadonlyMap<string, Measurement>,
    width: number, height: number) {
    const ordered = [...labels].sort((a, b) => b.priority - a.priority);
    const occupied: Bounds[] = [];
    const placements: { label: WorldLabel; onScreen: boolean; fits: boolean; zIndex: number }[] = [];
    for (const label of ordered) {
        const measurement = measurements.get(label.subregion);
        if (!measurement) continue;
        const { width: w, height: h, occluded } = measurement;
        const { x, y, inDepthRange, visible } = label;
        const bounds = { left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2 };
        const { left, right, top, bottom } = bounds;
        const onScreen = inDepthRange && w > 0 && h > 0 && width > 0 && height > 0 &&
            left < width && right > 0 && top < height && bottom > 0;
        // Keep a label through tiny overlaps and require more space to bring it back.
        const overlap = occluded === undefined ? 0 : occluded ? -6 : 2;
        const fits = onScreen && visible && left >= 8 && right <= width - 8 && !occupied.some((other) =>
            Math.min(right, other.right) - Math.max(left, other.left) > overlap &&
            Math.min(bottom, other.bottom) - Math.max(top, other.top) > overlap);
        if (fits) occupied.push(bounds);
        placements.push({ label, onScreen, fits, zIndex: fits ? ordered.length - placements.length : 0 });
    }
    return placements;
}
