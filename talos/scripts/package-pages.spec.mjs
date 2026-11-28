import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./package-pages.mjs', import.meta.url));
const fixture = async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-satellite-pages-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'source'), output = path.join(root, 'pages');
    const files = {
        '.atlos-build.json': JSON.stringify({ target: 'org', channel: 'prod', apps: ['main', 'user-hub', 'layers'] }),
        'index.html': '<html>map entry</html>', 'assets/main.js': 'main',
        'satellite/index.html': '<html>map entry</html>', 'satellite/Dijiang/1/1_1.webp': 'tile',
        'layer/index.html': '<html>layers</html>', 'layer/assets/main.js': 'layers',
        'layer/regions/index.json': '{}', 'layer/regions/map02_lv002-bab0fd1a4339.bin': 'mesh',
        'layer/dial/fedcba9876543210/assets/scene.json': '{}',
        'me/index.html': '<html>user hub</html>', 'me/assets/main.js': 'hub',
        'sitemap.xml': 'sitemap', 'robots.txt': 'robots', 'seo/points/r2/Ab12345.html': 'point',
    };
    for (const [file, contents] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(source, file)), { recursive: true });
        await fs.writeFile(path.join(source, file), contents);
    }
    return { source, output, run: () => exec(process.execPath, [script, '--skip-intel', '--dist-dir', source, '--output-dir', output]) };
};

test('packages the satellite SPA entry without bringing tile resources into Pages', async (t) => {
    const { output, run } = await fixture(t);
    await run();
    assert.equal(await fs.readFile(path.join(output, 'satellite/index.html'), 'utf8'),
        await fs.readFile(path.join(output, 'index.html'), 'utf8'));
    assert.deepEqual(await fs.readdir(path.join(output, 'satellite')), ['index.html']);
    assert.ok(await fs.stat(path.join(output, 'me/index.html')));
    assert.equal(await fs.readFile(path.join(output, 'layer/index.html'), 'utf8'), '<html>layers</html>');
    assert.ok(await fs.stat(path.join(output, 'layer/assets/main.js')));
    assert.deepEqual(await fs.readdir(path.join(output, 'layer/regions')), ['index.json']);
    await assert.rejects(fs.stat(path.join(output, 'layer/dial/fedcba9876543210')), { code: 'ENOENT' });
    assert.match(await fs.readFile(path.join(output, '_redirects'), 'utf8'), /^\/layer \/layer\/ 302$/m);
});

test('rejects an unversioned packed catalog before publishing over legacy manifests', async (t) => {
    const { source, run } = await fixture(t);
    await fs.writeFile(path.join(source, 'layer/regions/level.json'), JSON.stringify({ batches: [{ indexType: 'u16' }] }));
    await assert.rejects(run(), /Unversioned Layers manifest contains Uint16/);
});

test('routes legacy clients to the retained R2 catalog when JS pins a new catalog', async (t) => {
    const { source, output, run } = await fixture(t);
    const cdn = 'https://cdn.example.test/channel';
    const receipt = path.join(source, '.atlos-build.json');
    const info = JSON.parse(await fs.readFile(receipt, 'utf8'));
    await fs.writeFile(receipt, JSON.stringify({ ...info, resources: { assetsHost: cdn } }));
    const regions = path.join(source, 'layer/regions');
    const version = path.join(regions, 'ab0123456789cdef');
    await fs.mkdir(version);
    await fs.rename(path.join(regions, 'index.json'), path.join(version, 'index.json'));
    await run();
    assert.equal((await fs.readFile(path.join(output, '_redirects'), 'utf8')).split('\n')
        .includes(`/layer/regions/* ${cdn}/layer/regions/:splat 302`), true);
    await assert.rejects(fs.stat(path.join(output, 'layer/regions')), { code: 'ENOENT' });
});

test('keeps the same-origin Diorama document and runtime when repackaging an older release', async (t) => {
    const { source, output, run } = await fixture(t);
    const directory = 'layer/dial/0123456789abcdef';
    await fs.mkdir(path.join(source, directory, 'js'), { recursive: true });
    await fs.writeFile(path.join(source, directory, 'index.html'), '<script src="./js/atlos.js"></script>');
    await fs.writeFile(path.join(source, directory, 'js/atlos.js'), '// runtime');
    await run();
    assert.ok(await fs.stat(path.join(output, directory, 'index.html')));
    assert.ok(await fs.stat(path.join(output, directory, 'js/atlos.js')));
});

test('rejects a missing satellite entry before replacing an existing package', async (t) => {
    const { source, output, run } = await fixture(t);
    await fs.rm(path.join(source, 'satellite/index.html'));
    await fs.mkdir(output);
    await fs.writeFile(path.join(output, '.atlos-pages.json'), '{}');
    await fs.writeFile(path.join(output, 'keep.txt'), 'previous package');
    await assert.rejects(run(), /satellite/);
    assert.equal(await fs.readFile(path.join(output, 'keep.txt'), 'utf8'), 'previous package');
});
