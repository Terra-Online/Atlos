import { inverseTransformPoint, transformPoint, trsMatrix, unityEulerQuaternion } from '../../../../.cache/noclip/packages/formats/src/unity/transform.ts';

// Centerline samples from the state=1 colliders of the three drawbridge view states.
const lowered = {
    78: [[0, .405, .5], [0, 3.381, 14.5]],
    90: [[0, .356, .5], [0, .356, 15]],
    102: [[0, .317, .5], [0, -2.659, 14.5]],
};
const vector = ({ x, y, z }) => [x, y, z];
const magic = /^int_bridge_wuling_(12|18|24|94)m(?:_\d+)?$/;
const rainbowEffect = /P_fxint_l_map02_lv011_rainbowbridge_(15|25|35)m_801\.prefab$/;
const rainbowMounts = { 15: [.16, 8.70], 25: [.16, 14.25], 35: [.22, 19.40] };
export const isBridgePlacement = ({ entityDataIdKey }) => entityDataIdKey === 'int_telescopic' || magic.test(entityDataIdKey);

function place({ position, rotation, scale }, points) {
    const matrix = trsMatrix(position, unityEulerQuaternion(rotation), scale);
    return points.map((point) => transformPoint(matrix, point));
}

function magicDeck(model, length) {
    // The activated deck starts at local Z=0 and is centered at X=3.14.
    return place(model, [[3.14, .13, 0], [3.14, .13, length]]);
}

function deckSamples({ positions, indices }) {
    const samples = [];
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
        const ab = [0, 1, 2].map((axis) => positions[b + axis] - positions[a + axis]);
        const ac = [0, 1, 2].map((axis) => positions[c + axis] - positions[a + axis]);
        const nx = ab[1] * ac[2] - ab[2] * ac[1];
        const ny = ab[2] * ac[0] - ab[0] * ac[2];
        const nz = ab[0] * ac[1] - ab[1] * ac[0];
        if (ny < .005 || ny < .85 * Math.hypot(nx, ny, nz)) continue;
        const vertices = [a, b, c].map((index) => positions.slice(index, index + 3));
        const point = [0, 1, 2].map((axis) => vertices.reduce((sum, p) => sum + p[axis], 0) / 3);
        samples.push({ point, area: ny, vertices });
    }
    return samples;
}

// Slice the upward-facing triangles along their principal direction and use
// nearby deck samples for the centerline's lateral offset and altitude.
function centerline(supports) {
    const samples = supports.flatMap(deckSamples);
    const weight = samples.reduce((total, { area }) => total + area, 0);
    if (!weight) return [];
    const cx = samples.reduce((sum, { point, area }) => sum + point[0] * area, 0) / weight;
    const cz = samples.reduce((sum, { point, area }) => sum + point[2] * area, 0) / weight;
    let xx = 0, xz = 0, zz = 0;
    for (const { point: [x, , z], area } of samples) {
        xx += (x - cx) ** 2 * area;
        zz += (z - cz) ** 2 * area;
        xz += (x - cx) * (z - cz) * area;
    }
    const angle = Math.atan2(2 * xz, xx - zz) / 2;
    const ax = Math.cos(angle), az = Math.sin(angle);
    const along = ([x, , z]) => (x - cx) * ax + (z - cz) * az;
    let low = Infinity, high = -Infinity;
    for (const { vertices } of samples) for (const p of vertices) {
        low = Math.min(low, along(p));
        high = Math.max(high, along(p));
    }
    if (high - low < 2) return [];
    const steps = Math.max(1, Math.min(14, Math.ceil((high - low) / 8)));
    const positions = [];
    for (let i = 0; i <= steps; i++) {
        const at = low + .25 + (high - low - .5) * i / steps;
        let lateral = 0, height = 0, total = 0;
        for (const { point, area, vertices } of samples) {
            const span = vertices.map(along);
            const gap = Math.max(Math.min(...span) - at, at - Math.max(...span), 0);
            if (gap > 4) continue;
            const w = area / (1 + gap ** 2);
            lateral += ((point[2] - cz) * ax - (point[0] - cx) * az) * w;
            height += point[1] * w;
            total += w;
        }
        if (total) positions.push([cx + ax * at - az * lateral / total, height / total, cz + az * at + ax * lateral / total]);
    }
    return positions;
}

function isBridge(support, record) {
    if (record?.category === 'bridge-deck') return true;
    if (support.pose.startsWith('waterPipe:')) return false;
    const name = (support.template ?? record?.template ?? '').split('/').at(-1);
    return /bridge/i.test(name) && !/^p_fx/i.test(name);
}

export function bridgeLinks(level, traversal, interactives) {
    const supports = traversal?.staticSupports ?? [];
    const records = new Map((traversal?.structuralObjects ?? []).map((record) => [record.id, record]));
    const represented = new Set(supports.map(({ id }) => id));
    const stones = [];
    const links = [];
    const add = (id, positions, kind = 'bridge') => {
        if (positions.length < 2 || !positions.every((point) => point.every(Number.isFinite))) return;
        links.push({ id, kind, positions: positions.map(([x, y, z]) => [x, y + .16, z]) });
    };
    for (const support of supports) {
        const record = records.get(support.id);
        if (support.level !== level || !isBridge(support, record)) continue;
        if (support.pose === 'connected-effect-deck' && record?.category === 'bridge-deck') {
            const effect = support.parts?.find(({ path }) => rainbowEffect.test(path));
            if (effect) {
                const [, length] = rainbowEffect.exec(effect.path);
                const [mountY, mountZ] = rainbowMounts[length];
                const { position, rotation, scale } = effect.model;
                const matrix = trsMatrix(position, unityEulerQuaternion(rotation), scale);
                // Revision-2 connected-effect-deck samples omit the prefab's Bridge child mount.
                const points = centerline([support]).map((point) => {
                    const [x, y, z] = inverseTransformPoint(matrix, point);
                    return transformPoint(matrix, [z, y + mountY, mountZ - x]);
                });
                add(support.id, points, 'rainbowBridge');
                continue;
            }
        }
        if (/^int_stoneBridge/i.test(support.template ?? '')) {
            stones.push(support);
            continue;
        }
        const draw = support.pose.match(/^int_bridge_wuling_(78|90|102)_postmodel:state 0/);
        const part = support.parts?.find(({ path }) => /int_bridge_wuling_(12|18|24|94)m_postmodel\.prefab$/i.test(path));
        if (draw) add(support.id, place(support.parts[0].model, lowered[draw[1]]));
        else if (part) add(support.id, magicDeck(part.model, Number(part.path.match(/_(\d+)m_postmodel/i)[1])));
        else add(support.id, centerline([support]));
    }
    if (stones.length) add(stones[0].id, centerline(stones));

    // Include placements not covered by outdoor collider exports. Telescopic
    // prefab extensions use 4 m pieces. The placement can override the default of three.
    const placed = new Set();
    for (const row of interactives) {
        const key = row.entityDataIdKey;
        const id = String(row.levelLogicId);
        if (placed.has(id)) continue;
        placed.add(id);
        const record = records.get(id);
        if (represented.has(id) || represented.has(record?.representedBy)) continue;
        const model = { position: vector(row.position), rotation: vector(row.rotation), scale: vector(row.scale) };
        if (key === 'int_telescopic') {
            const pieces = Number(row.properties?.find(({ key }) => key === 'pieces')?.value.valueArray[0]?.valueBit64 ?? 3);
            if (Number.isInteger(pieces) && pieces > 0 && pieces <= 64)
                add(id, place(model, [[0, 0, 0], [0, 0, pieces * 4]]));
        } else {
            add(id, magicDeck(model, Number(magic.exec(key)[1])));
        }
    }
    return links;
}
