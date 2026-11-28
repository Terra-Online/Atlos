import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bezierPoint, readLevelSplines, splineCurves } from '../.cache/noclip/packages/formats/src/endfield/level-splines.ts';
import { butterflySegments, segmentPositions } from '../src/data/marker/behavior/butterfly.ts';

const sourceArg = process.argv[2] ?? process.env.LAYERS_SOURCE_DATA;
if (!sourceArg) throw new Error('Usage: node scripts/prepare-butterfly-spatial.mjs <game-data-dir> (or set LAYERS_SOURCE_DATA)');
const source = resolve(sourceArg);
const directory = join(import.meta.dirname, '../src/data/marker/behavior/data');
const read = async (file) => JSON.parse(await readFile(file, 'utf8'));
const files = await read(join(directory, 'index.json'));
const modes = Object.fromEntries(Object.entries(files.layout.stageModes).map(([mode, code]) => [code, mode]));
const catalogs = new Map();
const xyz = ({ x, y, z }) => [x, y, z];
const round = (point) => point.map((value) => Math.round(value * 10000) / 10000);
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const horizontal = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const property = (props, key) => props?.find((prop) => prop.key === key)?.value?.valueArray?.[0]?.valueBit64;

async function catalog(level) {
    if (catalogs.has(level)) return catalogs.get(level);
    const load = async (kind) => {
        const path = join(source, 'Json', kind, level);
        return Promise.all((await readdir(path)).filter((name) => name.endsWith('.json')).sort()
            .map((name) => read(join(path, name))));
    };
    const [data, scripts] = await Promise.all([load('LevelData'), load('LevelScriptData')]);
    const actors = new Map(), splines = new Map(), guides = new Map();
    for (const file of data) {
        for (const actor of file.interactives ?? []) actors.set(String(actor.levelLogicId), actor);
        for (const spline of file.splines ?? []) splines.set(spline.splineId, spline);
    }
    for (const script of scripts) for (const module of Object.values(script.modules ?? {})) {
        const leader = module.leaderButterflyEntityPtr?.logicId;
        const stages = module.smallButterflyScatterInfoList;
        if (!leader || !stages?.length) continue;
        const ordered = [...stages].sort((a, b) => a.curveMoveIndex - b.curveMoveIndex);
        const points = ordered.map((stage) => stage.smallButterflyEntityList
            .map(({ slotId }) => script.interactives?.[slotId]?.position).filter(Boolean).map(xyz));
        const candidates = guides.get(String(leader)) ?? [];
        candidates.push(points);
        guides.set(String(leader), candidates);
    }
    const result = { actors, splines, guides };
    catalogs.set(level, result);
    return result;
}

function flight(actor, splines) {
    const config = Object.values(actor.componentProperties ?? {}).find((props) => property(props, 'spline_id'));
    const entry = splines.get(property(config, 'spline_id'));
    if (!entry || entry.knots.length < 2) return;
    const [spline] = readLevelSplines({ splines: [entry] });
    const start = property(config, 'curve_start_index') ?? 0;
    const end = property(config, 'curve_target_index') ?? spline.knots.length - 1;
    if (Math.min(start, end) < 0 || Math.max(start, end) >= spline.knots.length) return;
    const curves = splineCurves(spline, spline.closed);
    const ordered = start === end && spline.closed ? [...curves.slice(start), ...curves.slice(0, start)]
        : curves.slice(Math.min(start, end), Math.max(start, end));
    if (!ordered.length) return;
    const points = [];
    for (const curve of ordered) {
        const length = curve.slice(1).reduce((sum, point, i) => sum + distance(point, curve[i]), 0);
        const steps = Math.min(40, Math.max(4, Math.ceil(length / 1.5)));
        for (let i = 0; i < steps; i++) points.push(round(bezierPoint(curve, i / steps)));
    }
    points.push(round(ordered.at(-1)[3]));
    return start > end ? points.reverse() : points;
}

function scatter(stages, positionAt, points) {
    if (stages.length !== points.length) return;
    const result = [];
    for (const [index, stage] of stages.entries()) {
        const expected = stage.orderedPoints.map(positionAt);
        if (!expected.length || expected.some((point) => !point)) return;
        const clusters = expected.map(() => []);
        // Keep every distinct XYZ slot at a planar location, including
        // butterflies vertically stacked at the same X/Z.
        for (const point of points[index]) {
            let best = 0;
            for (let i = 1; i < expected.length; i++) {
                if (horizontal(point, expected[i]) < horizontal(point, expected[best])) best = i;
            }
            if (horizontal(point, expected[best]) > 0.05) return;
            const cluster = clusters[best];
            if (!cluster.some((previous) => distance(previous, point) < 0.005)) cluster.push(round(point));
        }
        if (clusters.some((cluster) => !cluster.length)) return;
        for (const [i, cluster] of clusters.entries()) {
            if (cluster.length < 2) continue;
            // Walk adjacent heights once, entering from the end nearest the
            // original route point instead of doubling back through the stack.
            cluster.sort((a, b) => a[1] - b[1]);
            const height = expected[i][1];
            if (Math.abs(height - cluster[0][1]) > Math.abs(height - cluster.at(-1)[1])) cluster.reverse();
        }
        if (stage.mode === 'multiline') {
            let offset = 0;
            result.push([stage.lineGroups.map((line) => {
                const group = clusters.slice(offset, offset + line.length).flat();
                offset += line.length;
                return group;
            })]);
        } else if (stage.mode === 'branch') {
            const members = clusters.flat();
            const center = members[0].map((_, axis) => members.reduce((sum, point) => sum + point[axis], 0) / members.length);
            result.push([members, round(center)]);
        } else result.push([clusters.flat()]);
    }
    return result;
}

const output = [];
let count = 0;
for (const name of files.files) {
    const file = join(directory, name);
    const records = await read(file);
    let changed = false;
    for (const row of records) {
        if (row[0] !== files.layout.records.butterflyPath) continue;
        const [, id, leader, target, encoded, spatial] = row;
        const [level, segments] = spatial;
        const stages = encoded.map(([code, points, center]) => {
            const mode = modes[code];
            return mode === 'multiline' ? { mode, lineGroups: points, orderedPoints: points.flat() }
                : { mode, orderedPoints: points, center };
        });
        const positionAt = segmentPositions(butterflySegments(leader, stages, target), segments);
        const { actors, splines, guides } = await catalog(level);
        const curve = actors.has(id) && flight(actors.get(id), splines);
        const groups = positionAt && guides.get(id)?.map((points) => scatter(stages, positionAt, points)).find(Boolean);
        if (!curve || !groups) throw new Error(`Missing matching butterfly spline or scatter data for ${level}/${id}`);
        row[5] = [level, segments, [curve, groups]];
        changed = true;
        count++;
    }
    if (changed) output.push([file, JSON.stringify(records) + '\n']);
}
for (const [file, json] of output) {
    await writeFile(file + '.next', json);
    await rename(file + '.next', file);
}
console.log(`Prepared ${count} native butterfly routes in ${output.length} sidecar files.`);
