import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

if (!process.env.LAYERS_DIAL_SOURCE) throw new Error('Missing required environment variable LAYERS_DIAL_SOURCE');
const source = resolve(process.env.LAYERS_DIAL_SOURCE);
const output = join(import.meta.dirname, 'public/dial');
const html = await readFile(join(source, 'index.html'), 'utf8');
const entry = html.match(/<script type="module" src="(\.\/js\/main\.js[^"]*)"><\/script>/);
if (!entry || !html.includes('</head>')) throw new Error('Unexpected webmap3d entry HTML');
const main = await readFile(join(source, 'js/main.js'), 'utf8');
if (!main.includes('\ninit().catch(')) throw new Error('Unexpected webmap3d entry module');
const bridge = await readFile(join(import.meta.dirname, 'dial/bridge.js'), 'utf8');
await mkdir(output, { recursive: true });
await Promise.all(['assets', 'js', 'vendor'].map((name) => cp(join(source, name), join(output, name), { recursive: true })));
await writeFile(join(output, 'js/main.js'),
    main.replace('\ninit().catch(', '\nconst atlosReady = init().catch(')
        .replace('function applyCameraCenter() {', 'let atlosLimit = () => {};\nfunction applyCameraCenter() {\n  atlosLimit(state);')
        .replace('function resize() {', 'function resize() {\n  applyCameraCenter();') +
    '\nexport function bindAtlosLimit(limit) { atlosLimit = limit; }\n' +
    'export { atlosReady, camera, state, picking, resize, applyCameraCenter, parallax };\n');
await writeFile(join(output, 'js/atlos.js'), bridge.replace('./main.js', entry[1].replace('./js/', './')));
await Promise.all(['valley-terrain.js', 'valley-fog.js'].map((name) =>
    cp(join(import.meta.dirname, 'dial', name), join(output, 'js', name))));
await writeFile(join(output, 'index.html'), html
    .replace('</head>', '<style>#hud, #ctrl, #loading { display: none; } #app { touch-action: none; }</style>\n</head>')
    .replace(entry[0], '<script type="module" src="./js/atlos.js"></script>'));

const valley = process.env.LAYERS_VALLEY_SOURCE ? resolve(process.env.LAYERS_VALLEY_SOURCE) : null;
const readValley = (name) => readFile(join(valley, 'region01-' + name + '.json'), 'utf8').then(JSON.parse);
const terrain = valley ? await readValley('terrain') : undefined;
if (terrain) {
    const [meta, anchors] = await Promise.all([readValley('terrain-meta'), readValley('ground-anchors')]);
    const attributes = ['vertices', 'normals', 'uv0', 'uv1', 'indices'];
    const counts = attributes.map((key) => terrain[key].length);
    const bytes = Buffer.concat(attributes.map((key) => Buffer.from((key === 'indices'
        ? new Uint32Array(terrain[key]) : new Float32Array(terrain[key])).buffer)));
    const binary = 'region01-' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.bin';
    await writeFile(join(output, 'assets', binary), bytes);
    const mount = meta.panel.find(({ names }) => names.at(-1) === 'Region01').stack.slice(1);
    const mountain = meta.hierarchy.find(({ names }) => names.at(-1) === 'S_regionMap_mountain').stack;
    const ground = meta.hierarchy.find(({ names }) => names.at(-1) === 'BuildingGround').stack.at(-1).position;
    await writeFile(join(output, 'assets/atlos-valley.json'), JSON.stringify({
        binary, counts, subMeshes: terrain.subMeshes, mount, mountain, ground, anchors,
        contour: { ...meta.contour, shader: 'MinimapTerrainRecovered' },
    }));
    console.log('Prepared native Region01 mountain', bytes.length, 'bytes');
} else await writeFile(join(output, 'assets/atlos-valley.json'), 'null');
console.log('Prepared original webmap3d assets in', output);
