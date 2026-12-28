import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { blit, darken } from './seo/raster.mjs';
import { selectTileZoom } from './seo/tiles.mjs';
import { buildCompressedTileCoverage, collectTileHashes, tileRevisions } from './tile-index.js';

test('tile revisions isolate 8x8 blocks, floors, zooms, regions, sources and lighting', async (t) => {
    const { mkdir, mkdtemp, rm, writeFile, utimes } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { dirname, join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'atlos-tile-versions-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const write = async (key, contents) => {
        const file = join(dir, key);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, contents);
    };
    await write('clips/Wuling/1/2_3.webp', 'one');
    await write('clips/Wuling/1/7_7.webp', 'neighbor');
    await write('clips/Wuling/1/8_7.webp', 'east');
    await write('clips/Wuling/1/2_8.webp', 'south');
    await write('clips/Wuling/1/2_3_b1.webp', 'floor');
    await write('clips/Wuling/2/2_3.webp', 'zoom');
    await write('clips/Jinlong/1/2_3.webp', 'excluded');
    await write('clips/Valley/1/2_3.webp', 'two');
    await write('satellite/Wuling/1/2_3.webp', 'three');
    const exclude = region => region === 'Jinlong';
    const cache = join(dir, 'digests');
    const versions = () => collectTileHashes(dir, exclude, cache);
    const fixedTime = new Date('2024-01-01');
    const tile = join(dir, 'clips/Wuling/1/2_3.webp');
    await utimes(tile, fixedTime, fixedTime);
    const original = await versions();
    assert.deepEqual(original, await collectTileHashes(dir, exclude));
    assert.deepEqual(await versions(), original);
    const base = 'Wuling/1//0_0';
    assert.match(original.clips[base], /^[A-Za-z0-9_-]{11}$/);
    assert.deepEqual(Object.keys(original.clips).sort(), [
        'Valley', 'Valley/1//0_0', 'Wuling', base, 'Wuling/1//0_1', 'Wuling/1//1_0', 'Wuling/1/_b1/0_0', 'Wuling/2//0_0',
    ]);
    await write('clips/Wuling/1/2_3.webp', 'one');
    await utimes(tile, fixedTime, fixedTime);
    await write('clips/_index/manifest.v1.json', 'regenerated');
    await write('clips/.DS_Store', 'Finder metadata');
    await write('satellite/Wuling/1/.DS_Store', 'Finder metadata');
    assert.deepEqual(await versions(), original);

    // Same key and image size, different bytes.
    await write('clips/Wuling/1/2_3.webp', 'new');
    await utimes(tile, fixedTime, fixedTime);
    const changed = await versions();
    assert.notEqual(changed.clips[base], original.clips[base]);
    assert.deepEqual(changed, await collectTileHashes(dir, exclude));
    await writeFile(join(cache, 'clips.json'), '{');
    assert.deepEqual(await versions(), changed);
    assert.notEqual(changed.clips.Wuling, original.clips.Wuling);
    const compact = tileRevisions(original, original);
    assert.deepEqual(compact.clips, { Valley: original.clips.Valley, Wuling: original.clips.Wuling });
    assert.deepEqual(tileRevisions(changed, original), {
        ...compact, clips: { ...compact.clips, [base]: changed.clips[base] },
    });
    assert.equal(tileRevisions(changed, {}).clips.Wuling, changed.clips.Wuling);
    await write('satellite/Valley_4/light/4/-1_2.webp', 'day');
    await write('satellite/Valley_4/night/4/-1_2.webp', 'night');
    await write('satellite/Valley_4/night/4/0_2.webp', 'east');
    const themed = await versions();
    const night = 'Valley_4/4/night/-1_0';
    assert.ok(themed.satellite['Valley_4/4/light/-1_0']);
    assert.ok(themed.satellite['Valley_4/4/night/0_0']);
    assert.ok(themed.satellite[night]);
    const added = 'satellite/Valley_4/night/4/-8_2.webp';
    await write(added, 'night');
    const expanded = await versions();
    assert.notEqual(expanded.satellite[night], themed.satellite[night]);
    const unchanged = tileRevisions(themed, themed).satellite;
    assert.deepEqual(tileRevisions(expanded, themed).satellite, { ...unchanged, [night]: expanded.satellite[night] });
    await rm(join(dir, added));
    assert.deepEqual(await versions(), themed);
    await write('satellite/Valley_4/night/4/-1_2.webp', 'fixed');
    const fixed = await versions();
    assert.notEqual(fixed.satellite[night], themed.satellite[night]);
    assert.deepEqual(tileRevisions(fixed, themed).satellite, { ...unchanged, [night]: fixed.satellite[night] });
    assert.deepEqual(tileRevisions(themed, expanded).satellite, {
        ...tileRevisions(expanded, expanded).satellite, [night]: themed.satellite[night],
    });
});

test('a large redraw falls back to the content digest of that region only', () => {
    const base = { clips: { A: 'original', B: 'other' } };
    const clips = { A: 'redraw', B: 'repaired', 'B/1//0_0': 'single' };
    for (let i = 0; i < 65; i++) clips['A/2//' + i + '_0'] = 'changed';
    assert.deepEqual(tileRevisions({ clips }, base), {
        clips: { A: 'redraw', B: 'other', 'B/1//0_0': 'single' },
    });
});

test('indexes independent light and night coverage alongside single-set satellite regions', () => {
    assert.deepEqual(buildCompressedTileCoverage([
        'Valley_4/light/4/-1_2.webp', 'Valley_4/light/4/0_2.webp',
        'Valley_4/night/4/0_2.webp', 'Dijiang/3/1_2.webp',
    ]), {
        Valley_4: { 4: { light: { 2: [-1, 0] }, night: { 2: [0, 0] } } },
        Dijiang: { 3: { '': { 2: [1, 1] } } },
    });
});

test('OG uses Dijiang native level three independently of its level-two coordinate basis', async () => {
    const regions = JSON.parse(await readFile(new URL('../src/data/map/region.json', import.meta.url), 'utf8'));
    const coverage = JSON.parse(await readFile(new URL('../src/data/map/tileCoverage.json', import.meta.url), 'utf8'));
    assert.equal(regions.Dijiang.coordZoom, 2);
    assert.equal(selectTileZoom({ zooms: coverage.regions.Dijiang }), 3);
});

test('OG chooses a populated common surface/floor level without inventing a capped level', () => {
    const rows = { '-1': [-2, 0] };
    const coverage = { zooms: { '0': { '': rows }, '2': { '': rows, _b1: rows },
        '3': { '': rows, _b1: {} }, '4': { '': rows } } };
    assert.equal(selectTileZoom(coverage), 3);
    assert.equal(selectTileZoom(coverage, '_b1'), 2);
    assert.equal(selectTileZoom(coverage, '_l1'), 3);
    delete coverage.zooms['3'];
    assert.equal(selectTileZoom(coverage), 2);
    assert.throws(() => selectTileZoom({ zooms: { '0': { '': rows }, '1': { _b1: rows } } }, '_b1'),
        /No common OG tile level/);
});


test('OG clips RGB tiles and blends RGBA artwork onto the masked map', () => {
    const frame = Buffer.alloc(3 * 2 * 3, 200);
    blit(frame, 3, 2, {
        input: Buffer.from([1, 2, 3, 100, 50, 0, 0, 50, 100]),
        raw: { width: 3, height: 1, channels: 3 }, left: -1, top: 1,
    });
    darken(frame, Buffer.from([0, 0, 0, 0, 102, 255]));
    blit(frame, 3, 2, {
        input: Buffer.from([255, 255, 255, 0, 255, 0, 255, 128, 20, 30, 40, 255]),
        raw: { width: 3, height: 1, channels: 4 }, left: 1, top: 1,
    });
    assert.deepEqual([...frame], [200, 200, 200, 200, 200, 200, 200, 200, 200,
        100, 50, 0, 0, 30, 60, 128, 0, 128]);
});

test('worker frames preserve clipped, shaded RGBA pixels in fast and compact JPEGs', async t => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { default: sharp } = await import('sharp');
    const { renderBatches, share } = await import('./seo/frame-pool.mjs');
    const { nativeRenderer } = await import('./seo/native.mjs');
    const dir = await mkdtemp(path.join(tmpdir(), 'og-worker-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const width = 58, height = 43, tileSize = 48;
    const background = Buffer.alloc(width * height * 3, 139);
    const mask = Buffer.from(Array.from({ length: width * height }, (_, i) => (i % width) + Math.floor(i / width)));
    const rgba = Buffer.from(Array.from({ length: 64 * 64 * 4 }, (_, i) => (i * 19 + Math.floor(i / 29)) % 256));
    const source = await sharp(rgba, { raw: { width: 64, height: 64, channels: 4 } }).webp().toBuffer();
    const scaled = await sharp(source).resize(tileSize, tileSize).raw().toBuffer();
    const tile = { input: Buffer.from(scaled), raw: { width: tileSize, height: tileSize, channels: 4 }, left: -5, top: 2 };
    for (let i = 0; i < tile.input.length; i++) if (i % 4 !== 3) tile.input[i] >>= 1;
    const sprite = { input: rgba, raw: { width: 64, height: 64, channels: 4 }, left: 31, top: -11 };
    const frame = Buffer.from(background);
    blit(frame, width, height, tile);
    blit(frame, width, height, { ...tile, input: scaled, left: 9, top: -27 });
    darken(frame, mask);
    blit(frame, width, height, sprite);
    const reference = await sharp(frame, { raw: { width, height, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
    const decoded = await sharp(reference).raw().toBuffer();
    for (const nativePath of new Set([null, await nativeRenderer()])) {
        for (const compact of [false, true]) {
            const file = path.join(dir, 'point.jpg');
            const options = { width, height, tileSize, nativePath, background: share(background), mask: share(mask), compact };
            const job = { file, tiles: [{ file: 'tile.webp', source: share(source), dim: true, left: -5, top: 2 },
                { file: 'tile.webp', source: share(source), dim: false, left: 9, top: -27 }],
                overlays: [{ ...sprite, input: share(sprite.input) }] };
            let completed = 0, digest;
            await renderBatches([job], 1, options, point => point, (_point, hash) => { completed++; digest = hash; });
            assert.equal(completed, 1);
            const bytes = await readFile(file);
            assert.ok(bytes.length <= reference.length);
            assert.deepEqual(await sharp(bytes).raw().toBuffer(), decoded);
            if (!compact) {
                const { createHash } = await import('node:crypto');
                assert.equal(digest, createHash('sha256').update(bytes).digest('hex'));
                if (nativePath) {
                    const stale = { file, digest: 'stale' };
                    const good = { file, digest };
                    const retry = await renderBatches([stale, good], 1, { width, height, nativePath, repack: true },
                        point => point, point => assert.equal(point, good));
                    assert.deepEqual(retry, [stale]);
                    assert.deepEqual(await sharp(file).raw().toBuffer(), decoded);
                    assert.ok((await readFile(file)).length <= bytes.length);
                }
            }
        }
    }
});
