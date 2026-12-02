import { bezierPoint, readLevelSplines, splineCurves } from '../../../../.cache/noclip/packages/formats/src/endfield/level-splines.ts';
import { existsSync, readFileSync } from 'node:fs';
import { layersDataFile } from '../config/local-sources.mjs';

const rockModelsPath = layersDataFile('rock-models.json');
const defaultRockModels = existsSync(rockModelsPath)
    ? JSON.parse(readFileSync(rockModelsPath, 'utf8'))
    : null;

const bits = new DataView(new ArrayBuffer(4));
const float = (value) => {
    bits.setInt32(0, value);
    return bits.getFloat32(0);
};
const vector = ({ x, y, z }) => [x, y, z];
const round = (value) => Math.round(value * 1000) / 1000;
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const finitePoint = (point) => point?.length === 3 && point.every(Number.isFinite);
const validTrack = (points) => points.length > 1 && points.every(finitePoint) &&
    points.some((point) => distance(point, points[0]) > 0.01);
const props = (rows) => new Map((rows ?? []).map(({ key, value }) =>
    [key, (value.valueArray ?? []).map(({ valueBit64 }) => valueBit64)]));
export const platformKind = (name) => /^int_platform_(?:rdtp|automove_)lotus$/.test(name) ? 'lotus' :
    /^int_(?:movingplat_rock|platform_automove_rock)_/.test(name) ? 'rock' :
    /^(?:int_movingPlat_client_only|int_platform_(?:automove|waypoint)_wltech)$/.test(name) ? 'board' : null;
export const isWaterLift = (name) => /^int_platform_waterdrone(?:_02)?$/.test(name);

export function waterLiftStops(files) {
    const lifts = [];
    for (const file of files) for (const row of file.interactives ?? []) {
        if (!isWaterLift(row.entityDataIdKey)) continue;
        const splineId = props(row.componentProperties?.[107]).get('spline_id')?.[0];
        const record = file.splines?.find((spline) => spline.splineId === splineId);
        if (!record || record.closed || record.knots.length < 2) continue;
        const [spline] = readLevelSplines({ splines: [record] });
        const curves = splineCurves(spline, false);
        const positions = [curves[0][0], curves.at(-1)[3]];
        if (validTrack(positions)) lifts.push({ id: String(row.levelLogicId), positions: positions.sort((a, b) => a[1] - b[1]) });
    }
    return lifts;
}

function localGeometry(positions, indices, origin) {
    return { vertices: positions.map((value, i) => round(value - origin[i % 3])), indices };
}

function splineTrack(row, file) {
    const params = props(row.componentProperties?.[89]);
    const get = (key) => params.get(key)?.[0];
    const record = file.splines?.find(({ splineId }) => splineId === get('spline_id'));
    if (!record?.knots?.length || record.knots.length < 2) return;
    const [spline] = readLevelSplines({ splines: [record] });
    const start = get('curve_start_index') ?? 0;
    const explicitTarget = get('curve_target_index');
    const target = explicitTarget ?? spline.knots.length - 1;
    if (start < 0 || target < 0 || Math.max(start, target) >= spline.knots.length) return;
    const wraps = start === target || (spline.closed && explicitTarget === undefined && spline.knots.length > 2);
    const curves = splineCurves(spline, spline.closed || wraps);
    const ordered = wraps ? [...curves.slice(start), ...curves.slice(0, start)] :
        curves.slice(Math.min(start, target), Math.max(start, target));
    const points = [];
    for (const curve of ordered) {
        const length = curve.slice(1).reduce((sum, point, i) => sum + distance(point, curve[i]), 0);
        const steps = Math.min(40, Math.max(4, Math.ceil(length / 1.5)));
        for (let i = 0; i < steps; i++) points.push(bezierPoint(curve, i / steps));
    }
    if (!ordered.length) return;
    points.push(ordered.at(-1)[3]);
    if (!wraps && start > target) points.reverse();
    const path = points.map((point) => point.map(round));
    if (!validTrack(path)) return;
    const speed = float(get('speed') ?? 0);
    // Placements can inherit curve parameters not present in the LevelData dump.
    // Use a preview speed/mode in that case; the path still samples the authored spline.
    const mode = get('curve_move_mode');
    return { path, rate: speed > 0 ? speed : 3, mode: mode === 0 ? 'once' : mode === 1 || wraps ? 'loop' : 'return',
        splineId: spline.id, turns: get('curve_move_direction') === 1,
        approximate: !(speed > 0) || mode === undefined || Boolean(get('use_curve_control_speed')) };
}

function poseGeometry(moving, origin) {
    const vertices = [];
    const indices = [];
    for (const [i, { vertices: polygon }] of (moving?.surfaces ?? []).entries()) {
        if (!moving.surfacePoses[i]?.some(({ fromPose, toPose }) => fromPose === 0 && toPose === 0)) continue;
        const start = vertices.length / 3;
        vertices.push(...polygon.flat());
        for (let i = 1; i + 1 < polygon.length; i++) indices.push(start, start + i, start + i + 1);
    }
    if (indices.length) return localGeometry(vertices, indices, origin);
}

function fixedRock(row, moving, body) {
    const positions = props(row.properties).get('position_list') ?? [];
    const path = [];
    for (let i = 0; i + 2 < positions.length; i += 3) {
        const point = positions.slice(i, i + 3).map((value) => round(float(value)));
        if (!path.length || distance(point, path.at(-1)) > 0.01) path.push(point);
    }
    if (!validTrack(path)) return;
    const speed = float(props(row.componentProperties?.[159]).get('speed')?.[0] ?? 0);
    const geometry = body ? { body } : poseGeometry(moving, path[0]);
    if (geometry) return { path, rate: speed > 0 ? speed : 3, mode: 'once', ...geometry };
}

function automaticPrefab(template) {
    const suffix = /^int_platform_automove_rock_01(_[12])?$/.exec(template);
    return suffix && 'int_platform_automove_rock_01_postmodel' + (suffix[1] ?? '') + '.prefab';
}

export function collectMechanisms(level, traversal, files, floorAt, models = defaultRockModels) {
    if (!traversal) return [];
    const statics = new Map((traversal.staticSupports ?? []).filter((row) => row.level === level).map((row) => [row.id, row]));
    const moving = new Map(traversal.movingSupports.filter((row) => row.level === level).map((row) => [row.id, row]));
    const hasRockModels = Boolean(models?.source?.buildGuid && traversal.source.buildGuid === models.source.buildGuid);
    const variantScales = new Map();
    if (hasRockModels) for (const { template, parts } of statics.values()) {
        const prefab = automaticPrefab(template);
        const model = prefab && parts?.find(({ path }) => path.endsWith('/' + prefab))?.model;
        if (model) variantScales.set(template, model.scale);
    }
    const mechanisms = [];
    for (const [id, model] of moving) {
        const { circular } = model;
        if (!circular || model.family !== 'waterwheel' || !(circular.radius > 0) ||
            !finitePoint(circular.center) || !finitePoint(circular.axis)) continue;
        const animation = statics.get(id)?.parts?.flatMap((part) => part.motion ?? []).find((clip) => clip.loops && clip.duration > 0);
        const travel = model.transfers[0];
        const rate = travel?.speed ?? 0;
        const period = animation?.duration ?? (rate > 0 ? 2 * Math.PI * circular.radius / rate : 0);
        const up = travel?.from.map((value, i) => value - circular.center[i]);
        const next = travel?.to.map((value, i) => value - circular.center[i]);
        const sign = up && next && Math.sign(circular.axis.reduce((dot, value, i) =>
            dot + value * (up[(i + 1) % 3] * next[(i + 2) % 3] - up[(i + 2) % 3] * next[(i + 1) % 3]), 0));
        if (!(period > 0) || !sign) continue;
        const floors = [...new Set([circular.center, ...model.transfers.map(({ from }) => from)].map(floorAt))];
        mechanisms.push({ id, kind: 'wheel', center: circular.center, axis: circular.axis,
            radius: circular.radius, halfWidth: circular.halfWidth, period, sign, floors });
    }
    for (const file of files) for (const row of file.interactives ?? []) {
        const id = String(row.levelLogicId);
        const kind = platformKind(row.entityDataIdKey);
        if (!kind) continue;
        const support = statics.get(id);
        const prefab = automaticPrefab(row.entityDataIdKey);
        const matchingSupport = !prefab || support?.parts?.some(({ path }) => path.endsWith('/' + prefab)) ? support : undefined;
        const scale = prefab ? variantScales.get(row.entityDataIdKey) :
            (kind === 'board' || row.entityDataIdKey === 'int_movingplat_rock_01') && vector(row.scale);
        const body = hasRockModels && scale ? {
            model: kind === 'board' ? 'board' : prefab ? 'automatic' : 'manual', scale, rotation: vector(row.rotation),
        } : undefined;
        const movingSupport = moving.get(id);
        const spline = (body || matchingSupport?.indices.length || (kind === 'board' && movingSupport)) && splineTrack(row, file);
        const geometry = spline && (body ? { body } : matchingSupport?.indices.length
            ? localGeometry(matchingSupport.positions, matchingSupport.indices, vector(row.position))
            : poseGeometry(movingSupport, spline.path[0]));
        const track = spline && geometry ? { ...spline, ...geometry } :
            kind === 'rock' ? fixedRock(row, movingSupport, body) : undefined;
        if (!track) continue;
        mechanisms.push({ id, kind, ...track, floors: [...new Set(track.path.map(floorAt))] });
    }
    return mechanisms;
}

export function presentRockModels(mechanisms, models = defaultRockModels) {
    if (!models?.models) return {};
    return Object.fromEntries(mechanisms.flatMap(({ body }) =>
        body && models.models[body.model] ? [[body.model, models.models[body.model]]] : []));
}
