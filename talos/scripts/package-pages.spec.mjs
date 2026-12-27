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
const fixture = async (t, { channel = 'prod', intel = false } = {}) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-satellite-pages-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'source'), output = path.join(root, 'pages');
    const files = {
        '.atlos-build.json': JSON.stringify({ target: 'org', channel, apps: ['main', 'user-hub', 'layers', ...(intel ? ['intel'] : [])] }),
        'index.html': '<html>map entry</html>', 'assets/main.js': 'main',
        'satellite/index.html': '<html>map entry</html>', 'satellite/Dijiang/1/1_1.webp': 'tile',
        'layer/index.html': '<html>layers</html>', 'layer/assets/main.js': 'layers',
        'layer/regions/index.json': '{}', 'layer/regions/map02_lv002-bab0fd1a4339.bin': 'mesh',
        'layer/dial/fedcba9876543210/assets/scene.json': '{}',
        'me/index.html': '<html>user hub</html>', 'me/assets/main.js': 'hub',
        ...(intel ? { 'intel/index.html': '<html>intel</html>', 'intel/assets/main.js': 'intel' } : {}),
        'sitemap.xml': 'sitemap', 'robots.txt': 'robots', 'llms.txt': 'llms', 'seo/points/r2/Ab12345.html': 'point',
    };
    for (const [file, contents] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(source, file)), { recursive: true });
        await fs.writeFile(path.join(source, file), contents);
    }
    return { source, output, run: (...args) => exec(process.execPath, [script, '--channel', channel, ...(intel ? [] : ['--skip-intel']), '--dist-dir', source, '--output-dir', output, ...args]) };
};

test('packages the satellite SPA entry without bringing tile resources into Pages', async (t) => {
    const { output, run } = await fixture(t);
    await run();
    assert.equal(await fs.readFile(path.join(output, 'satellite/index.html'), 'utf8'),
        await fs.readFile(path.join(output, 'index.html'), 'utf8'));
    assert.deepEqual(await fs.readdir(path.join(output, 'satellite')), ['index.html']);
    assert.ok(await fs.stat(path.join(output, 'me/index.html')));
    assert.match(await fs.readFile(path.join(output, 'me/assets/404.html'), 'utf8'), /<title>Not found<\/title>/);
    assert.match(await fs.readFile(path.join(output, '_headers'), 'utf8'), /^\/me\/assets\/404\.html\n(?:[^\n]+\n)*? {2}Cache-Control: no-store$/m);
    await assert.rejects(fs.stat(path.join(output, '404.html')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(output, 'intel/assets/404.html')), { code: 'ENOENT' });
    assert.match(await fs.readFile(path.join(output, 'llms.txt'), 'utf8'), /\[Home\]/);
    assert.match(await fs.readFile(path.join(output, '_headers'), 'utf8'), /^\/llms\.txt\n {2}Cache-Control: no-cache, no-store, must-revalidate$/m);
    assert.equal(await fs.readFile(path.join(output, 'layer/index.html'), 'utf8'), '<html>layers</html>');
    assert.ok(await fs.stat(path.join(output, 'layer/assets/main.js')));
    assert.match(await fs.readFile(path.join(output, 'layer/assets/404.html'), 'utf8'), /<title>Not found<\/title>/);
    assert.match(await fs.readFile(path.join(output, '_headers'), 'utf8'), /^\/layer\/assets\/\*\n {2}Vary: Accept-Encoding$/m);
    assert.deepEqual(await fs.readdir(path.join(output, 'layer/regions')), ['index.json']);
    await assert.rejects(fs.stat(path.join(output, 'layer/dial/fedcba9876543210')), { code: 'ENOENT' });
    const redirects = await fs.readFile(path.join(output, '_redirects'), 'utf8');
    assert.match(redirects, /^\/layer \/layer\/ 302$/m);
    assert.doesNotMatch(redirects, /^\/r\//m);
    const routes = JSON.parse(await fs.readFile(path.join(output, '_routes.json'), 'utf8'));
    assert.equal(routes.version, 1);
    assert.ok(routes.include.includes('/'));
    assert.ok(routes.include.includes('/layer/'));
    assert.ok(!routes.include.includes('/.well-known/apple-app-site-association'));
    assert.equal(routes.include.some((route) => route.startsWith('/assets')), false);
});

test('a missing iOS association in an opted-in artifact preserves the prior package', async (t) => {
    const { source, output, run } = await fixture(t);
    await run();
    const receipt = path.join(source, '.atlos-build.json');
    const info = JSON.parse(await fs.readFile(receipt, 'utf8'));
    await fs.writeFile(receipt, JSON.stringify({ ...info, appLinks: true }));
    await fs.writeFile(path.join(source, 'index.html'), 'unpublished');
    await assert.rejects(run(), /apple-app-site-association/);
    assert.equal(await fs.readFile(path.join(output, 'index.html'), 'utf8'), '<html>map entry</html>');
});

test('packages app navigation for beta and retires legacy discovery files', async (t) => {
    const { source, output, run } = await fixture(t, { channel: 'beta', intel: true });
    await fs.writeFile(path.join(source, 'sitemap-points-1.xml'), 'legacy sitemap');
    await run();
    const headers = await fs.readFile(path.join(output, '_headers'), 'utf8');
    assert.match(headers, /^\/\*\n {2}X-Robots-Tag: noindex$/m);
    assert.equal(await fs.readFile(path.join(output, 'robots.txt'), 'utf8'), 'User-agent: *\nAllow: /\n');
    for (const file of ['sitemap.xml', 'sitemap-points-1.xml', 'llms.txt'])
        await assert.rejects(fs.stat(path.join(output, file)), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, '.atlos-pages.json'), 'utf8')), { target: 'org', channel: 'beta' });
    const redirects = await fs.readFile(path.join(output, '_redirects'), 'utf8');
    assert.match(redirects, /^\/intel\/assets\/\* \/intel\/assets\/:splat 200\n\/intel\/\* \/intel\/ 200$/m);
    assert.equal(await fs.readFile(path.join(output, 'intel/assets/main.js'), 'utf8'), 'intel');
    assert.match(await fs.readFile(path.join(output, 'intel/assets/404.html'), 'utf8'), /<title>Not found<\/title>/);
});

test('drops Intel from discovery documents when packaging a full artifact with --skip-intel', async (t) => {
    const { source, output, run } = await fixture(t, { intel: true });
    const fullSitemap = '<urlset><url><loc>https://opendfieldmap.org/intel/</loc></url></urlset>';
    await fs.writeFile(path.join(source, 'sitemap.xml'), fullSitemap);
    await run('--skip-intel');
    await assert.rejects(fs.stat(path.join(output, 'intel/index.html')), { code: 'ENOENT' });
    assert.doesNotMatch(await fs.readFile(path.join(output, '_redirects'), 'utf8'), /\/intel/);
    assert.match(await fs.readFile(path.join(output, 'sitemap.xml'), 'utf8'), /<loc>https:\/\/opendfieldmap\.org\/<\/loc>/);
    assert.doesNotMatch(await fs.readFile(path.join(output, 'sitemap.xml'), 'utf8'), /\/intel\//);
    assert.doesNotMatch(await fs.readFile(path.join(output, 'llms.txt'), 'utf8'), /\/intel\//);
    assert.doesNotMatch(await fs.readFile(path.join(output, 'sitemap.xml'), 'utf8'), /\/r\/VL\//);
    assert.doesNotMatch(await fs.readFile(path.join(output, 'llms.txt'), 'utf8'), /\/r\/WL\//);
    assert.doesNotMatch(await fs.readFile(path.join(output, '_headers'), 'utf8'), /X-Robots-Tag/i);
    assert.equal(await fs.readFile(path.join(source, 'sitemap.xml'), 'utf8'), fullSitemap);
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

test('repacks an older release without llms.txt and keeps its Diorama runtime', async (t) => {
    const { source, output, run } = await fixture(t, { intel: true });
    await fs.rm(path.join(source, 'llms.txt'));
    const directory = 'layer/dial/0123456789abcdef';
    await fs.mkdir(path.join(source, directory, 'js'), { recursive: true });
    await fs.writeFile(path.join(source, directory, 'index.html'), '<script src="./js/atlos.js"></script>');
    await fs.writeFile(path.join(source, directory, 'js/atlos.js'), '// runtime');
    await run();
    assert.ok(await fs.stat(path.join(output, directory, 'index.html')));
    assert.ok(await fs.stat(path.join(output, directory, 'js/atlos.js')));
    await assert.rejects(fs.stat(path.join(output, 'llms.txt')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(output, 'region-cards.json')), { code: 'ENOENT' });
});

test('packages the region catalog already attached to the site artifact', async (t) => {
    const { source, output, run } = await fixture(t);
    const catalog = { channel: 'prod', catalogs: { en: [], zh: [] }, regionPages: [] };
    await fs.writeFile(path.join(source, 'region-cards.json'), JSON.stringify(catalog));
    await run();
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, 'region-cards.json'), 'utf8')), catalog);
});

test('retains subregion pages and rejects a missing destination before replacing Pages output', async (t) => {
    const { source, output, run } = await fixture(t);
    const regions = [{ code: 'WL', name: 'Wuling', subregions: [{ id: 'OD', name: 'Old Dam' }] }];
    const catalog = { channel: 'prod', catalogs: { en: regions, zh: regions }, regionPages: ['WL', 'WL/OD'] };
    await fs.writeFile(path.join(source, 'region-cards.json'), JSON.stringify(catalog));
    for (const code of catalog.regionPages) {
        await fs.mkdir(path.join(source, 'r', code), { recursive: true });
        await fs.writeFile(path.join(source, 'r', code, 'index.html'), code);
    }
    await run();
    await fs.rm(path.join(source, 'r/WL/OD/index.html'));
    await assert.rejects(run(), /\/r\/WL\/OD\//);
    assert.equal(await fs.readFile(path.join(output, 'r/WL/OD/index.html'), 'utf8'), 'WL/OD');
});

test('copies indexable region pages and refuses a sitemap that names a missing one', async (t) => {
    const { source, output, run } = await fixture(t);
    for (const code of ['VL', 'WL', 'DJ', 'ES']) {
        await fs.mkdir(path.join(source, 'r', code), { recursive: true });
        await fs.writeFile(path.join(source, 'r', code, 'index.html'), `<html>${code}</html>`);
    }
    await fs.writeFile(path.join(source, 'sitemap.xml'), '<urlset><url><loc>https://opendfieldmap.org/r/VL/</loc></url></urlset>');
    await run();
    assert.equal(await fs.readFile(path.join(output, 'r/WL/index.html'), 'utf8'), '<html>WL</html>');
    assert.match(await fs.readFile(path.join(output, '_redirects'), 'utf8'), /^\/r\/WL \/r\/WL\/ 301$/m);
    await fs.rm(path.join(source, 'r/ES/index.html'));
    await assert.rejects(run(), /\/r\/ES\//);
    assert.equal(await fs.readFile(path.join(output, 'r/ES/index.html'), 'utf8'), '<html>ES</html>');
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

test('recursive Pages app copies do not publish Finder metadata', async (t) => {
    const { source, output, run } = await fixture(t, { intel: true });
    const files = ['.DS_Store', 'intel/assets/.DS_Store', 'me/.DS_Store', 'layer/regions/.DS_Store'];
    for (const file of files) await fs.writeFile(path.join(source, file), 'finder');
    await run();
    assert.ok((await fs.readdir(output, { recursive: true })).every((entry) => path.basename(entry) !== '.DS_Store'));
    for (const file of files) assert.equal(await fs.readFile(path.join(source, file), 'utf8'), 'finder');
    for (const dir of ['intel', 'me', 'layer']) await fs.access(path.join(output, dir, 'assets/main.js'));
});
