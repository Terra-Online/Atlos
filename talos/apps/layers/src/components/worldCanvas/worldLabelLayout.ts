import type { WorldLabel } from '../../scene/world/worldScene';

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

interface Placement {
    label: WorldLabel;
    bounds: Bounds;
    onScreen: boolean;
    fits: boolean;
    zIndex: number;
}

export function layoutWorldLabels(labels: readonly WorldLabel[], measurements: ReadonlyMap<string, Measurement>,
    width: number, height: number) {
    const ordered = [...labels].sort((a, b) => b.priority - a.priority);
    const occupied: Bounds[] = [];
    const placements: Placement[] = [];
    for (const label of ordered) {
        const measurement = measurements.get(label.subregion);
        if (!measurement) continue;
        const { width: w, height: h, occluded } = measurement;
        const { x, y, inDepthRange, visible } = label;
        const bounds = { left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2 };
        const { left, right, top, bottom } = bounds;
        const onScreen = label.opacity > 0 && inDepthRange && w > 0 && h > 0 && width > 0 && height > 0 &&
            left < width && right > 0 && top < height && bottom > 0;
        // Keep a label through tiny overlaps and require more space to bring it back.
        const overlap = occluded === undefined ? 0 : occluded ? -6 : 2;
        const fits = onScreen && visible && left >= 8 && right <= width - 8 && !occupied.some((other) =>
            Math.min(right, other.right) - Math.max(left, other.left) > overlap &&
            Math.min(bottom, other.bottom) - Math.max(top, other.top) > overlap);
        if (fits) occupied.push(bounds);
        placements.push({ label, bounds, onScreen, fits, zIndex: fits ? ordered.length - placements.length : 0 });
    }
    return placements;
}

export function pickWorldLabel(placements: readonly Placement[], x: number, y: number) {
    // Layout emits front to back. Fading labels are excluded as soon as they lose their slot.
    return placements.find(({ fits, bounds: { left, right, top, bottom } }) =>
        fits && x >= left && x < right && y >= top && y < bottom)?.label.subregion;
}
