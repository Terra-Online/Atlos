import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Vector3 } from 'three';
import { landmarkFitPoints } from '../scripts/region/landmark-framing.mjs';
import { separatePortalLabels } from '../src/components/portal/portalArrow.ts';
import { fitRegionCamera, type FramingLayout, type Rect } from '../src/scene/region/regionFraming.ts';
import { regionCameraAxes } from '../src/scene/region/regionComposition.ts';
import type { Position, Region } from '../src/model/region.ts';

const world = ([x, y, z]: Position) => new Vector3(x, y * 1.6, -z);
const makeRegion = (level: string, points: Position[], landmark: Position[] = [], portal?: Position): Region => ({
    level,
    batches: [{ positions: new Float32Array(points.flat()) }],
    landmark: { fitPoints: landmark },
    portals: portal ? [{ id: 'portal', position: portal }] : [],
} as unknown as Region);
const layout = (width: number, height: number, occluders: Rect[] = []): FramingLayout => ({
    width, height, occluders, portals: new Map(),
});
const project = (area: Region, viewport: FramingLayout, fit: ReturnType<typeof fitRegionCamera>, point: Position) => {
    const { right, down } = regionCameraAxes(area.level);
    const delta = world(point).sub(fit.target);
    const scale = viewport.height / fit.height;
    return { x: viewport.width / 2 + delta.dot(right) * scale, y: viewport.height / 2 + delta.dot(down) * scale };
};

test('WL9 retains its reference scale and offsets the framing in screen coordinates', () => {
    const neutral = makeRegion('neutral', [[-150, 0, 100], [150, 80, -100], [100, 12, 50]]);
    const level = { ...neutral, level: 'map02_lv009' };
    const view = layout(1440, 900);
    const baseline = fitRegionCamera(neutral, view, world);
    const composed = fitRegionCamera(level, view, world);
    assert.equal(composed.height, baseline.height);
    const at = project(level, view, composed, [0, 0, 0]);
    const before = project(neutral, view, baseline, [0, 0, 0]);
    assert(Math.abs(at.x - before.x + .0238 * view.width) < 1e-8);
    assert(Math.abs(at.y - before.y + .0349 * view.height) < 1e-8);
});

test('Power Plateau moves down without sliding left to clear its peripheral terrain', () => {
    const level = 'map01_lv007';
    const { right, down } = regionCameraAxes(level);
    const terrain = [[-600, -300], [600, -300], [600, 300], [-600, 300]].map(([x, y]): Position => {
        const point = right.clone().multiplyScalar(x).addScaledVector(down, y);
        return [point.x, point.y / 1.6, -point.z];
    });
    const portal: Position = [0, 0, 0];
    const area = makeRegion(level, terrain, [], portal);
    const view = layout(1400, 900, [{ left: 1050, top: 720, right: 1384, bottom: 884 }]);
    const fit = fitRegionCamera(area, view, world);
    const corner = project(area, view, fit, terrain[2]);
    assert(corner.x > 1050 && corner.y > 720, 'the legend may cover the terrain corner');
    assert.deepEqual(fit, fitRegionCamera(area, layout(view.width, view.height), world));
    const anchor = project(area, view, fit, portal);
    const blockedPortal = layout(1400, 900, [{ left: anchor.x - 80, top: anchor.y - 40,
        right: anchor.x + 80, bottom: anchor.y + 60 }]);
    assert.notDeepEqual(fitRegionCamera(area, blockedPortal, world).target, fit.target);
});

test('fits tall landmark extents and the entire off-mesh portal beside a HUD card', () => {
    const landmark: Position = [40, 260, -21];
    const portal: Position = [320, 5, 75];
    const area = makeRegion('fixture', [[-100, 0, -100], [100, 25, 100], [50, 0, -50]], [landmark], portal);
    const obstacle = { left: 215, bottom: 664, top: 505, right: 384 };
    const view = layout(390, 690, [obstacle]);
    const label = { left: -70, right: 70, top: -20, bottom: 45 };
    view.portals.set('portal', label);
    const fit = fitRegionCamera(area, view, world);
    const peak = project(area, view, fit, landmark);
    const anchor = project(area, view, fit, portal);
    assert(peak.y >= 12);
    const box = { left: anchor.x + label.left, top: anchor.y + label.top,
        right: anchor.x + label.right, bottom: anchor.y + label.bottom };
    assert(box.left >= 0 && box.top >= 0 && box.right <= view.width && box.bottom <= view.height);
    assert(box.right <= obstacle.left || box.left >= obstacle.right || box.bottom <= obstacle.top || box.top >= obstacle.bottom);
    // Preview and Mesh Overview use different scene origins.
    const offset = new Vector3(1840, -430, 531);
    const shifted = fitRegionCamera(area, view, (point) => world(point).add(offset));
    assert.equal(shifted.height, fit.height);
    assert(shifted.target.distanceTo(fit.target.clone().add(offset)) < 1e-9);
});

test('dense terrain keeps distant silhouette and depth extrema between interior vertices', () => {
    const level = 'map02_lv010';
    const { depth } = regionCameraAxes(level);
    const peak: Position = [depth.x * 900, depth.y * 900 / 1.6, -depth.z * 900];
    const edge: Position = [270, 30, -340];
    const corners: Position[] = [[-40, 0, -40], [-40, 0, 40], [40, 0, -40], [40, 0, 40]];
    const sparse = makeRegion(level, [...corners, peak, edge]);
    const interior = new Array<Position>(169).fill([0, 0, 0]);
    const dense = makeRegion(level, [...corners, ...interior, peak, ...interior, edge, ...interior]);
    const view = layout(1280, 800, [{ left: 946, top: 614, right: 1264, bottom: 784 }]);
    assert.deepEqual(fitRegionCamera(dense, view, world), fitRegionCamera(sparse, view, world));
});

test('landmark supports come from drawn triangles and include the plane intersection', () => {
    const landmark = {
        positions: new Float32Array([0, 10, 0, -10, -10, 0, 10, -10, 0, 1000, 1000, 1000]),
        indices: new Uint16Array([0, 1, 2]),
        rotors: [],
    };
    const supports = landmarkFitPoints('fixture', landmark, 0, 1.6);
    assert(supports.some(([x, y, z]) => x === -5 && y === 0 && z === 0));
    assert(supports.some(([x, y, z]) => x === 5 && y === 0 && z === 0));
    assert(supports.every(([x, y]) => Math.abs(x) <= 5 && y >= 0 && y <= 10));
});

test('nearby phone portals keep their own target and use a different label row', () => {
    const entries = [
        { label: { left: 100, right: 230, top: 252.31, bottom: 272.6 }, arrow: { left: 145, right: 185, top: 224, bottom: 246 } },
        { label: { left: 121, right: 255, top: 253.87, bottom: 274.16 }, arrow: { left: 166, right: 206, top: 231, bottom: 247 } },
        { label: { left: 287, right: 381, top: 260, bottom: 280.29 }, arrow: { left: 290, right: 330, top: 230, bottom: 254 } },
    ];
    const shifts = separatePortalLabels(entries, [{ left: 120, right: 280, top: 283, bottom: 600 }], 390, 844);
    assert.deepEqual(shifts[0], { x: 0, y: 0 });
    assert(shifts[1].y < 0, 'the nearby panel rules out a lower label row');
    assert(entries[1].label.bottom + shifts[1].y < entries[0].arrow.top);
    assert.deepEqual(shifts[2], { x: 0, y: 0 }, 'a clear label stays beside its arrow');
});

test('compact framing expands the horizontal fit while retaining the vertical limit', () => {
    const level = 'fixture';
    const { right, down } = regionCameraAxes(level);
    const point = (x: number, y: number): Position => {
        const vector = right.clone().multiplyScalar(x).addScaledVector(down, y);
        return [vector.x, vector.y / 1.6, -vector.z];
    };
    const view = { ...layout(400, 900), compact: true };
    const wide = makeRegion(level, [point(-400, -20), point(400, -20), point(400, 20), point(-400, 20)]);
    const wideFit = fitRegionCamera(wide, view, world);
    const left = project(wide, view, wideFit, point(-400, 0)).x;
    const rightEdge = project(wide, view, wideFit, point(400, 0)).x;
    assert(Math.abs(rightEdge - left - view.width * .88 * 1.5) < 1e-4);
    assert(Math.abs(left + rightEdge - view.width) < 1e-4);

    const tall = makeRegion(level, [point(-20, -400), point(20, -400), point(20, 400), point(-20, 400)]);
    const tallFit = fitRegionCamera(tall, view, world);
    const top = project(tall, view, tallFit, point(0, -400)).y;
    const bottom = project(tall, view, tallFit, point(0, 400)).y;
    assert(Math.abs(bottom - top - view.height * .88) < 1e-4);
});

test('compact layout keeps its scale and center near peripheral controls in both orientations', () => {
    // Keep the right edge on screen so a small shift can uncover the map beside the card.
    const area = makeRegion('fixture', [[-120, -225, 0], [120, -225, 0], [120, 225, 0], [-120, 225, 0]]);
    for (const [width, height] of [[390, 844], [844, 390]]) {
        const compact = { ...layout(width, height), compact: true };
        const bare = fitRegionCamera(area, compact, world);
        const rail = { left: 0, right: width * .16, top: height * .25, bottom: height * .65 };
        const peripheral = fitRegionCamera(area, { ...compact, occluders: [rail] }, world);
        assert.equal(peripheral.height, bare.height);
        assert.deepEqual(peripheral.target.toArray(), bare.target.toArray());
        const card = { left: width * .54, right: width, top: 0, bottom: height };
        const covered = fitRegionCamera(area, { ...compact, occluders: [card] }, world);
        assert.equal(covered.height, bare.height);
        const { x } = project(area, compact, covered, [0, 0, 0]);
        const initial = project(area, compact, bare, [0, 0, 0]);
        assert(x < initial.x && initial.x - x <= width * .05 + 1e-8);
    }
});

test('Wuling outdoor composition permits cropped landmark tops and keeps compact portal anchors on screen', () => {
    for (const level of ['map02_lv002', 'map02_lv004', 'map02_lv010']) {
        const { right, down } = regionCameraAxes(level);
        const point = (x: number, y: number): Position => {
            const vector = right.clone().multiplyScalar(x).addScaledVector(down, y);
            return [vector.x, vector.y / 1.6, -vector.z];
        };
        const terrain = [point(-250, -100), point(250, -100), point(250, 100), point(-250, 100)];
        const landmark = point(0, -900);
        const portal = point(-248, 0);
        const area = makeRegion(level, terrain, [landmark], portal);
        const withoutLandmark = makeRegion(level, terrain, [], portal);
        for (const view of [layout(1512, 949), { ...layout(390, 844), compact: true }, { ...layout(844, 390), compact: true }]) {
            const fit = fitRegionCamera(area, view, world);
            const bare = fitRegionCamera(withoutLandmark, view, world);
            assert.equal(fit.height, bare.height);
            assert(project(area, view, fit, landmark).y < 0);
            const anchor = project(area, view, fit, portal);
            assert(anchor.x >= (view.compact ? 18 : 44) - 1e-8);
            assert(anchor.y > 18 && anchor.y < view.height - 18);
            if (view.compact) {
                const left = project(area, view, fit, terrain[0]).x;
                const right = project(area, view, fit, terrain[1]).x;
                // Compact defaults used .88 of the span before these profiles.
                assert(right - left > view.width * .88);
            }
        }
    }
});

test('a fixed portal arrow under the phone rail retains a reachable label', () => {
    const [shift] = separatePortalLabels([{
        label: { left: -34.5, right: 81.5, top: 411, bottom: 431 },
        arrow: { left: 0, right: 47, top: 385, bottom: 409 },
    }], [{ left: 9, right: 69, top: 204, bottom: 533 }], 390, 844);
    assert.deepEqual(shift, { x: 107.5, y: 0 });
});

test('a long portal label at the edge of a wider mobile composition can sit below the rail', () => {
    const [shift] = separatePortalLabels([{
        label: { left: -85, right: 121, top: 507, bottom: 528 },
        arrow: { left: -6, right: 42, top: 479, bottom: 504 },
    }], [{ left: 9, right: 69, top: 204, bottom: 533 }], 390, 844, true);
    assert.deepEqual(shift, { x: 89, y: 30 });
});

test('an edge portal label can clear a side rail on a narrower phone', () => {
    const [shift] = separatePortalLabels([{
        label: { left: -39, right: 75, top: 358, bottom: 379 },
        arrow: { left: -6, right: 42, top: 330, bottom: 354 },
    }], [{ left: 9, right: 69, top: 160, bottom: 488 }], 320, 667, true);
    assert.deepEqual(shift, { x: 112, y: 0 });
});
