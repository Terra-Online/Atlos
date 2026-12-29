import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import postcss from 'postcss';
import { checkBaseCoverage, literalText, syncFonts, tierCharacters, uiCharacters } from './catalog.mjs';
import { partsForText, requirements } from './requirements.mjs';
import { checkFonts, regionFontStyles, worldFonts } from './vite-plugin.mjs';

test('ICU extraction collects literal branches without argument/selector identifiers', () => {
    const text = literalText(
        '{count, plural, one {一份} other {#份}}，{name} {kind, select, yes {开启} other {关闭}}',
        'zh-CN',
    );
    assert.match(text, /一份/);
    assert.match(text, /0123456789份/);
    assert.match(text, /开启关闭/);
    assert.doesNotMatch(text, /count|name|kind|other|yes/);
});

test('region variables preserve family precedence and face definitions', async () => {
    const result = await postcss([regionFontStyles()]).process(
        `@font-face{font-family:'Novecento Medium';src:url(m.woff2)}
        @font-face{font-family:'HMSans';src:url(h.woff2)}
        .a{font-family:'Novecento Medium','HMSans_EN',HMSans,'UD_ShinGo Regular',sans-serif}
        .b{font-family:"UD_ShinGo Bold","Novecento Bold"}
        .c{font-family:"Novecento DemiBold",sans-serif}
        .d{font-family:"Novecento Bold",sans-serif}`,
        { from: undefined },
    );
    assert.match(result.css, /@font-face\{font-family:'Novecento Medium'/);
    assert.match(result.css, /@font-face\{font-family:'HMSans'/);
    assert.deepEqual(
        result.root.nodes.filter((node) => node.type === 'rule').map((rule) => rule.first.value),
        [
            `var(--font-novecento-medium, 'Novecento Medium'),'HMSans_EN',var(--font-h, "OEM-pending-h"),var(--font-r, "OEM-pending-r"),sans-serif`,
            `var(--font-b, "OEM-pending-b"),"Novecento Bold"`,
            `var(--font-novecento-heading, "Novecento DemiBold"),sans-serif`,
            `var(--font-novecento-heading, "Novecento Bold"),sans-serif`,
        ],
    );
});

test('checkFonts ignores the tier snapshot and rejects corrupted shards and incomplete manifests', async (t) => {
    const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'atlos-font-contract-'),
    );
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const output = path.join(directory, '.cache/font-shards/v1');
    await fs.mkdir(output, { recursive: true });
    const write = async (stem, ext, content) => {
        const name = `${stem}-${hash20(content)}.${ext}`;
        await fs.writeFile(path.join(output, name), content);
        return name;
    };
    const shard = await write('font', 'woff2', 'original');
    const index = {};
    const makeManifest = (region, faces) =>
        JSON.stringify({
            version: 'v1',
            region,
            packing: { target: 1024, minimum: 512, maximum: 1536 },
            maps: ['U+4E00'],
            faces: Object.fromEntries(
                faces.map((face) => [
                    face,
                    { base: { file: shard, map: 0, range: 0, bytes: 8 } },
                ]),
            ),
        });
    for (const region of ['CN', 'HK', 'JP'])
        index[region] = await write(
            region,
            'json',
            makeManifest(
                region,
                region === 'JP'
                    ? ['b', 'db', 'm', 'r']
                    : ['b', 'db', 'm', 'r', 'h'],
            ),
        );
    await fs.writeFile(path.join(output, 'index.json'), JSON.stringify(index));
    await fs.writeFile(path.join(output, '.tiers.json'), '{}');
    const checked = await checkFonts(directory);
    assert.equal(checked.files.has('.tiers.json'), false);
    await fs.writeFile(path.join(output, shard), 'corrupted');
    await assert.rejects(
        checkFonts(directory),
        /Modified immutable font resource/,
    );
    await fs.writeFile(path.join(output, shard), 'original');
    index.CN = await write('CN', 'json', makeManifest('CN', ['r']));
    await fs.writeFile(path.join(output, 'index.json'), JSON.stringify(index));
    await assert.rejects(
        checkFonts(directory),
        /Incomplete font manifest/,
    );
});

test('new catalog characters select existing packs and respect real cmap holes', () => {
    const manifest = { maps: ['U+4E00', 'U+4E8C,U+9F98'], faces: { r: {
        base: { map: 0 }, remainder: { map: 1 },
    } } };
    const before = JSON.stringify(manifest);
    assert.deepEqual(partsForText(manifest, 'r', '一'), ['base']);
    assert.deepEqual(partsForText(manifest, 'r', '一二龘'), ['base', 'remainder']);
    assert.deepEqual(partsForText(manifest, 'r', '三'), []);
    assert.equal(JSON.stringify(manifest), before);
});

test('current catalogs provide disjoint tiers and every app selects only base for UI', async () => {
    const tiers = await tierCharacters();
    assert.deepEqual(tiers.base, await uiCharacters());
    assert.match(tiers.base.CN, /添/);
    assert.match(tiers.base.JP, /庭/);
    const manifests = {};
    for (const region of ['CN', 'HK', 'JP']) {
        const tierSets = Object.values(tiers).map((values) => [...values[region]]);
        assert.equal(new Set(tierSets.flat()).size, tierSets.flat().length);
        const maps = tierSets.map((chars) => chars.map((char) =>
            `U+${char.codePointAt(0).toString(16)}`,
        ).join(','));
        const faces = region === 'JP' ? ['b', 'db', 'm', 'r'] : ['b', 'db', 'm', 'r', 'h'];
        manifests[region] = { maps, faces: Object.fromEntries(faces.map((face) => [
            face, { base: { map: 0 }, labels: { map: 1 }, reading: { map: 2 } },
        ])) };
    }
    checkBaseCoverage(manifests, tiers.base);
    for (const app of ['main', 'intel', 'user-hub', 'world']) {
        const presets = await requirements(manifests, app);
        for (const preset of Object.values(presets)) {
            assert.deepEqual(Object.keys(preset).sort(), ['shell', 'ui']);
            for (const parts of [preset.ui, preset.shell])
                for (const keys of Object.values(parts)) assert.deepEqual(keys, ['base']);
        }
    }
    manifests.CN.maps.push('U+6DFB');
    manifests.CN.faces.r.full7 = { map: 3 };
    assert.throws(() => checkBaseCoverage(manifests, tiers.base), /CN\/r: UI glyphs outside base in full7/);
});

const execFileAsync = promisify(execFile);

const hash20 = (content) => createHash('sha256').update(content).digest('hex').slice(0, 20);

async function fontSyncFixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-font-sync-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const write = async (rel, content) => {
        const target = path.join(dir, rel);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, content);
        return target;
    };
    const chars = { CN: '一', HK: '一', JP: '一' };
    for (const locale of ['zh-CN', 'zh-HK', 'ja-JP']) {
        await write(`src/locale/data/ui/${locale}.json`, JSON.stringify({ ok: '一' }));
        await write(`apps/world/src/locale/data/ui/${locale}.json`, '{}');
        await write(`apps/intel/src/locale/data/ui/${locale}.json`, '{}');
        await write(`apps/user-hub/src/locale/data/ui/${locale}.json`, '{}');
    }
    for (const locale of ['zh-CN', 'zh-TW', 'ja-JP']) {
        await write(`src/locale/data/game/${locale}.json`, '{}');
        await write(`src/locale/data/region/${locale}.json`, '{}');
        await write(`apps/intel/src/locale/data/game/${locale}.json`, '{}');
        await write(`public/files/text/${locale}/doc.json`, '""');
    }
    await write('scripts/fonts/layout-v1.json', JSON.stringify({ version: 'v1', reading: chars }));
    await write('scripts/fonts/generate.py', '# generator v1\n');
    await write('src/assets/fonts_original/source.ttf', 'font-bytes-v1');

    const buildFixture = async ({ directory, indexOutFile }) => {
        const bytes = 'fixture-font';
        const shardName = `font-${hash20(bytes)}.woff2`;
        await fs.writeFile(path.join(directory, shardName), bytes);
        const index = {};
        for (const region of ['CN', 'HK', 'JP']) {
            const faces = region === 'JP' ? ['b', 'db', 'm', 'r'] : ['b', 'db', 'm', 'r', 'h'];
            const manifestBytes = JSON.stringify({
                version: 'v1',
                region,
                packing: { target: 1024, minimum: 512, maximum: 1536 },
                maps: ['U+20-7E,U+4E00'],
                faces: Object.fromEntries(
                    faces.map((face) => [face, { base: { file: shardName, map: 0, bytes: bytes.length } }]),
                ),
            });
            const name = `${region}-${hash20(manifestBytes)}.json`;
            await fs.writeFile(path.join(directory, name), manifestBytes);
            index[region] = name;
        }
        const rawIndex = JSON.stringify(index, null, 2) + '\n';
        await fs.writeFile(path.join(directory, 'index.json'), rawIndex);
        await fs.writeFile(indexOutFile, rawIndex);
        return shardName;
    };
    const options = { projectRoot: dir, toolchain: '4.60.1 1.0.9' };
    const directory = path.join(dir, '.cache/font-shards/v1');
    return { dir, directory, options, write, buildFixture };
}

test('syncFonts skips warm generation, invalidates changed inputs, and heals missing or corrupt shards', async (t) => {
    const { options, directory, write, buildFixture } = await fontSyncFixture(t);
    let shard;
    let calls = 0;
    const runGenerate = async (args) => {
        calls++;
        shard = await buildFixture(args);
    };
    const sync = (toolchain = options.toolchain) => syncFonts({ ...options, toolchain, runGenerate });

    assert.equal((await sync()).regenerated, true);
    assert.equal((await sync()).regenerated, false);
    assert.equal(calls, 1);

    await write('scripts/fonts/generate.py', '# generator v2\n');
    assert.equal((await sync()).regenerated, true);
    const newToolchain = '4.61.0 1.0.9';
    assert.equal((await sync(newToolchain)).regenerated, true);

    const shardPath = path.join(directory, shard);
    await fs.unlink(shardPath);
    assert.equal((await sync(newToolchain)).regenerated, true);
    assert.equal(await fs.readFile(shardPath, 'utf8'), 'fixture-font');
    assert.equal(calls, 4);

    await fs.writeFile(shardPath, 'corrupted-bytes');
    assert.equal((await sync(newToolchain)).regenerated, true);
    assert.equal(await fs.readFile(shardPath, 'utf8'), 'fixture-font');
    assert.equal(calls, 5);
});

test('syncFonts rejects a generator index mismatch before writing the tier snapshot', async (t) => {
    const { options, directory, buildFixture } = await fontSyncFixture(t);
    await assert.rejects(syncFonts({
        ...options,
        runGenerate: async (args) => {
            await buildFixture(args);
            await fs.writeFile(args.indexOutFile, '{}');
        },
    }), /Font index changed during validation/);
    await assert.rejects(fs.access(path.join(directory, '.tiers.json')), { code: 'ENOENT' });
});

test('concurrent syncFonts calls generate once', async (t) => {
    const { options, buildFixture } = await fontSyncFixture(t);
    let calls = 0;
    const sync = () => syncFonts({
        ...options,
        runGenerate: async (args) => {
            calls++;
            await delay(100);
            await buildFixture(args);
        },
    });
    const results = await Promise.all([sync(), sync()]);
    assert.equal(calls, 1);
    assert.deepEqual(results.map(({ regenerated }) => regenerated).sort(), [false, true]);
});

test('catalog tier printing and the default generator use the supplied project root and matching private seed', async (t) => {
    const { dir, directory, options, write, buildFixture } = await fontSyncFixture(t);
    const catalog = fileURLToPath(new URL('./catalog.mjs', import.meta.url));
    const { stdout } = await execFileAsync(process.execPath, [catalog, '--print-tiers', '--root', dir]);
    assert.deepEqual(JSON.parse(stdout), await tierCharacters(dir));

    await fs.mkdir(directory, { recursive: true });
    await buildFixture({ directory, indexOutFile: path.join(directory, 'fixture-index.json') });
    await write('scripts/fonts/generate.py', `
import json
import shutil
import sys
from pathlib import Path

args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
root = Path.cwd()
assert root == Path(${JSON.stringify(await fs.realpath(dir))})
assert Path(args['--root']).resolve() == root
assert Path(args['--layout']).resolve() == root / 'scripts/fonts/layout-v1.json'
output = Path(args['--output'])
assert output.resolve() == root / '.cache/font-shards/v1'
assert json.loads(Path(args['--tiers']).read_text())['base']['CN'].endswith('一')
seed = args.get('--seed')
if seed:
    assert Path(seed).resolve() == root / 'originData/font-shard-seeds/v1/4.60.1_1.0.9'
    assert (Path(seed) / '.CN-b.json').read_text() == 'seed-index'
(output / 'seed-used').write_text(seed or '')
shutil.copyfile(output / 'fixture-index.json', args['--index-out'])
`);
    const seed = await write('originData/font-shard-seeds/v1/4.60.1_1.0.9/.CN-b.json', 'seed-index');
    assert.equal((await syncFonts(options)).regenerated, true);
    assert.equal(await fs.readFile(path.join(directory, 'seed-used'), 'utf8'), path.dirname(seed));

    await fs.writeFile(seed, 'changed-private-seed');
    assert.equal((await syncFonts(options)).regenerated, false);
    assert.equal((await syncFonts({ ...options, toolchain: '4.56.0 1.1.0' })).regenerated, true);
    assert.equal(await fs.readFile(path.join(directory, 'seed-used'), 'utf8'), '');

    await fs.rm(path.join(dir, 'src/assets/fonts_original'), { recursive: true });
    assert.equal((await syncFonts(options)).regenerated, false);
    await fs.rm(directory, { recursive: true });
    await assert.rejects(syncFonts(options), /Font shards are missing/);
});

test('inherited body stacks rebind at explicit owners without layout inspection', async () => {
    const result = await postcss([regionFontStyles()]).process(
        "body{margin:0;font-family:'Latin',HMSans,sans-serif}", { from: undefined },
    );
    const owner = result.root.nodes.find((node) => node.selector === ':where([data-font-owner])');
    assert.equal(owner.nodes.length, 1);
    assert.equal(owner.nodes[0].prop, 'font-family');
    assert.equal(owner.nodes[0].value, `'Latin',var(--font-h, "OEM-pending-h"),sans-serif`);
});

test('only World omits legacy encodings when a WOFF2 face comes first', async () => {
    const css = `@font-face{src:url(a.woff2) format("woff2"),url(a.woff) format("woff"),url(a.ttf) format("truetype")}
@font-face{src:url(b.otf) format("opentype")}`;
    const render = (app) => postcss([regionFontStyles(app)]).process(css, { from: undefined });
    assert.equal((await render('main')).css, css);
    assert.equal(
        (await render('world')).css,
        `@font-face{src:url(a.woff2) format("woff2")}
@font-face{src:url(b.otf) format("opentype")}`,
    );
});

test('World publishes closed, content-named font manifests for UI and map text', () => {
    const source = {
        region: 'JP',
        maps: ['U+4E09', 'U+4E00', 'U+4E8C', 'U+4E8C-4E8D'],
        faces: { m: {
            base: { map: 1, file: 'ui.woff2' },
            reading: { map: 0, file: 'book.woff2' },
            full7: { map: 2, range: 3, file: 'new-label.woff2' },
        } },
    };
    const original = structuredClone(source);
    const { generated, files, index } = worldFonts(
        { manifests: { JP: source } },
        { base: { JP: '一' }, labels: { JP: '二' } },
    );
    const bytes = generated.get(index.JP);
    assert.equal(index.JP, `JP-${hash20(bytes)}.json`);
    const result = JSON.parse(bytes);
    assert.deepEqual(partsForText(result, 'm', '一二三'), ['base', 'full7']);
    assert.equal(result.maps[result.faces.m.full7.range], 'U+4E8C-4E8D');
    assert.equal(result.maps.length, 3);
    assert.deepEqual(files, new Set(['ui.woff2', 'new-label.woff2', index.JP]));
    assert.deepEqual(source, original);
});

test('World isolates its shell and localized region names from the shared font cache', async (t) => {
    const { options, directory, write, buildFixture } = await fontSyncFixture(t);
    await write('apps/world/src/locale/data/ui/zh-HK.json', JSON.stringify({ world: { camera: '鏡頭' } }));
    await write('src/locale/data/ui/zh-HK.json', JSON.stringify({
        language: { title: '語言' }, sidebar: '倉庫',
    }));
    await write('src/locale/data/region/zh-TW.json', JSON.stringify({
        r: { main: '帝江', sub: { zone: { name: '舊水壩', short: '壩', description: '註解' } } },
    }));
    const shared = await syncFonts({ ...options, runGenerate: buildFixture });
    const standalone = () => syncFonts({
        ...options, world: true,
        runGenerate: async (args) => {
            for (const char of '鏡頭語言帝江舊水壩-°') assert.ok(args.tiers.base.HK.includes(char));
            assert.doesNotMatch(args.tiers.base.HK, /[倉庫註解]/);
            await buildFixture(args);
        },
    });
    assert.notEqual((await standalone()).directory, directory);
    assert.equal((await standalone()).regenerated, false);
    const after = await syncFonts({ ...options, runGenerate: buildFixture });
    assert.equal(after.regenerated, false);
    assert.deepEqual(shared.index, after.index);
});
