// Rebuild the World overlay from the same authored scenes that Layers draws.
// The Layers checkout and local game tables are authoring inputs only.
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';

const { values } = parseArgs({
    options: {
        talos: { type: 'string', default: resolve(import.meta.dirname, '..') },
        data: { type: 'string' },
        out: { type: 'string', default: resolve(import.meta.dirname, '../apps/world/src/guides/data') },
    },
});
if (!values.data) throw new Error('Pass --data <AKEDataMining/data> and --talos <talos with Layers>');
const root = resolve(values.talos);
const regions = join(root, 'apps/layers/public/regions');
const read = async (file) => JSON.parse((await readFile(file, 'utf8')).replace(/^\/\/.*\n/, ''));
const round = (n) => Math.round(n * 10000) / 10000;
function point(p) {
    if (!Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite))
        throw new Error('Missing world-space position');
    return p.map(round);
}

// The map's compact unlock rows retain only XY. Resolve their original
// Chest -> BubbleList references just as the behavior exporter does.
async function unlocks(level, wanted) {
    const json = join(values.data, 'Json');
    const directory = join(json, 'LevelData', level);
    const result = new Map();
    for (const file of (await readdir(directory)).filter((f) => f.endsWith('.json'))) {
        const data = await read(join(directory, file));
        for (const [id, brief] of Object.entries(data.levelScriptBriefDataDict ?? {})) {
            const property = (name) => brief.properties?.find((p) => p.key === name)
                ?.value?.valueArray?.map((v) => v.valueBit64);
            const slots = property('BubbleList');
            if (!slots) continue;
            const chest = String(property('Chest')?.[0]);
            if (!wanted.has(chest)) continue;
            const script = await read(join(json, 'LevelScriptData', level, id + '.json'));
            if (slots.length !== 3 || new Set(slots).size !== 3 || result.has(chest))
                throw new Error('Ambiguous key group for ' + chest);
            result.set(chest, slots.map((slot) => {
                const item = script.interactives[slot];
                if (item?.entityDataIdKey !== 'int_trchest_bubble')
                    throw new Error('Invalid bubble slot for ' + chest);
                const { x, y, z } = item.position;
                return { pos: point([x, y, z]) };
            }));
        }
    }
    return result;
}

const server = await createServer({
    root,
    configFile: false,
    envFile: false,
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
    optimizeDeps: { noDiscovery: true, include: [] },
});
try {
    const { loadBehaviorForSubregion, findBehaviorForMarker, behaviorGeometry } =
        await server.ssrLoadModule('/src/data/marker/behavior/index.ts');
    const { createSpatialBehaviorScene } =
        await server.ssrLoadModule('/apps/layers/src/scene/elements/behaviorScene.ts');
    const { emptyBehaviorScene, renderRecord, behaviorTimelineScale } =
        await server.ssrLoadModule('/src/services/map/behaviorScene.ts');
    const { files } = await read(join(root, 'src/data/marker/behavior/data/index.json'));
    const { regions: levels } = await read(join(regions, 'index.json'));
    const scenes = (await readdir(regions))
        .filter((name) => name !== 'index.json' && name.endsWith('.json'))
        .map((name) => name.slice(0, -5));
    const output = new Map();
    const ids = new Set();
    for (const file of files) {
        const subregion = file.replace(/\.json$/, '');
        const records = await loadBehaviorForSubregion(subregion);
        const anchors = new Set(records.flatMap((r) =>
            r.kind === 'relation' ? [r.anchorId, r.targetId] : [r.anchorId]));
        const locked = new Set(records.filter((r) => r.kind === 'unlock-group').map((r) => r.anchorId));
        const keys = locked.size ? await unlocks(levels[subregion], locked) : new Map();
        const areas = new Map();
        for (const id of anchors) {
            const matches = await findBehaviorForMarker(subregion, id);
            const trajectory = matches.find((r) => r.kind === 'trajectory');
            const chest = matches.find((r) => r.kind === 'unlock-group');
            // Independent interiors can share a map subregion with an outdoor level.
            const level = trajectory
                ? scenes.find((name) => behaviorGeometry(trajectory, name))
                : levels[subregion];
            if (!level || ids.has(id)) throw new Error('Missing or ambiguous level for ' + id);
            if (!areas.has(level)) areas.set(level, await read(join(regions, level + '.json')));
            const area = areas.get(level);
            const position = (key) => area.points[key]?.position;
            if (!position(id)) throw new Error('Unknown ' + level + ' marker ' + id);
            let scene;
            if (chest) {
                const helpers = keys.get(id);
                if (!helpers || helpers.length !== chest.helpers.length) throw new Error('Missing keys for ' + id);
                scene = emptyBehaviorScene();
                renderRecord(scene, { ...chest, anchorPos: position(id), helpers }, id);
            } else if (trajectory) {
                // Measuring a vertical trajectory in map XY would discard it as a zero-length path.
                scene = emptyBehaviorScene();
                renderRecord(scene, { ...trajectory, points: behaviorGeometry(trajectory, level).points }, id);
            } else {
                scene = createSpatialBehaviorScene(matches, id, level, position, area.connections);
            }
            if (!scene.lines.length) throw new Error('No usable lines for ' + id);
            const scale = behaviorTimelineScale(scene.timelineDuration);
            const lines = scene.lines.map(({ colorRole, points, weight, opacity, dash, flow, delay, duration }) => ({
                role: colorRole, points: points.map(point), weight, opacity, dash, flow,
                delay: Math.round(delay * scale), duration: Math.round(duration * scale),
            }));
            const nodes = scene.circles.map(({ colorRole, point: pos, radius, fillOpacity, weight }) => ({
                role: colorRole, point: point(pos), radius, fill: fillOpacity, weight,
            }));
            // A butterfly and the chest it leads to share an entire path.
            // Their highlighted endpoints still depend on the selected ID.
            if (!output.has(level)) output.set(level, { paths: new Map(), points: {} });
            const { paths, points } = output.get(level);
            const key = JSON.stringify(lines);
            if (!paths.has(key)) paths.set(key, paths.size);
            points[id] = { path: paths.get(key), nodes };
            ids.add(id);
        }
    }
    if (!ids.size) throw new Error('No point guides found');
    await mkdir(values.out, { recursive: true });
    for (const [level, { paths, points }] of output) {
        const data = { paths: Array.from(paths.keys(), (key) => JSON.parse(key)), points };
        await writeFile(join(values.out, level + '.json'), JSON.stringify(data) + '\n');
    }
    await writeFile(join(values.out, 'points.json'), JSON.stringify([...ids].sort()) + '\n');
    console.log('World guides', ids.size, 'points across', output.size, 'levels');
} finally {
    await server.close();
}
