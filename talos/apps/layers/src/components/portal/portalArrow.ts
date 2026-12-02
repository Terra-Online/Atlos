import type { Matrix4 } from 'three';
import type { Rect } from '../../scene/region/regionFraming.ts';
import { worldZDirection } from '../../scene/region/floorMesh.ts';

export const portalArrowSize = { width: 48, height: 24 };
export const createPortalProjection = () => ({ matrix: [1, 0, 0, 1, 0, 0], height: portalArrowSize.height });

/** Project the arrow's horizontal world axes onto the camera plane, in CSS coordinates. */
export function projectPortalArrow(bearing: [number, number], view: Matrix4, out = createPortalProjection()) {
    // V2 manifests encode [-sin(angle), cos(angle)]. A zero game angle faces +X.
    const x = bearing[1], z = -bearing[0];
    const { elements } = view;
    const forwardZ = z * worldZDirection;
    const acrossZ = -x * worldZDirection;
    const forwardX = elements[0] * x + elements[8] * forwardZ;
    const forwardY = -(elements[1] * x + elements[9] * forwardZ);
    const acrossX = elements[0] * z + elements[8] * acrossZ;
    const acrossY = -(elements[1] * z + elements[9] * acrossZ);
    out.height = Math.max(portalArrowSize.height,
        portalArrowSize.width * Math.abs(forwardY) + portalArrowSize.height * Math.abs(acrossY));
    out.matrix[0] = forwardX;
    out.matrix[1] = forwardY;
    out.matrix[2] = acrossX;
    out.matrix[3] = acrossY;
    return out;
}

/** Stagger nearby labels on narrow screens without moving the entrance arrows. */
export function separatePortalLabels(labels: ReadonlyArray<{ label: Rect; arrow: Rect }>, hud: Rect[], width: number, height: number,
    allowEdgePlacement = false) {
    const occupied = [...hud, ...labels.map(({ arrow }) => arrow)];
    const gap = 4;
    const outside = ({ left, right, top, bottom }: Rect) => left < gap || right > width - gap || top < gap || bottom > height - gap;
    const order = labels.map((entry, index) => ({ ...entry, index }))
        .sort((a, b) => Number(outside(b.label)) - Number(outside(a.label)));
    const shifts: { x: number; y: number }[] = [];
    for (const { label, arrow, index } of order) {
        const anchorX = (arrow.left + arrow.right) / 2, anchorY = (arrow.top + arrow.bottom) / 2;
        const covered = hud.some((box) => anchorX >= box.left && anchorX <= box.right && anchorY >= box.top && anchorY <= box.bottom);
        const atEdge = allowEdgePlacement && outside(label);
        // Keep a reachable label beside a side rail even when it covers the arrow.
        const railClearance = atEdge ? Math.min(180, width * .36) : Math.min(112, width * .30);
        const horizontalLimit = covered ? railClearance : Math.min(80, (label.right - label.left) * .72);
        const verticalLimit = (outside(label) ? 5 : 4) * (label.bottom - label.top);
        const columns = [0, ...occupied.flatMap(({ left, right }) => [right + gap - label.left, left - gap - label.right])];
        // Moving to the viewport edge can leave room to clear the rail vertically.
        if (atEdge) columns.push(gap - label.left, width - gap - label.right);
        let best = { x: 0, y: 0, cost: Infinity };
        for (const x of columns) {
            const costX = 1.35 * x * x;
            if (costX >= best.cost || Math.abs(x) > horizontalLimit || label.left + x < 4 || label.right + x > width - 4) continue;
            const rows = occupied.filter(({ left, right }) =>
                left - gap + .01 < label.right + x && right + gap - .01 > label.left + x);
            const offsets = [0, ...rows.flatMap(({ top, bottom }) => [bottom + gap - label.top, top - gap - label.bottom])];
            for (const y of offsets) {
                const cost = costX + y * y;
                if (cost >= best.cost || Math.abs(y) > verticalLimit || label.top + y < 4 || label.bottom + y > height - 4 ||
                    rows.some(({ top, bottom }) => label.top + y < bottom + gap - .01 && label.bottom + y > top - gap + .01)) continue;
                best = { x, y, cost };
            }
        }
        const { x, y } = best;
        occupied.push({ left: label.left + x, right: label.right + x, top: label.top + y, bottom: label.bottom + y });
        shifts[index] = { x, y };
    }
    return shifts;
}
