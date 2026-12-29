import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
    layersDataDir,
    layersDataFile,
    optionalLayersPath,
    readLayersSources,
    requireLayersPath,
} from '../scripts/config/local-sources.mjs';

test('LAYERS_DATA_DIR overrides default data directory and resolves tilde', () => {
    const defaultDir = layersDataDir({});
    assert.equal(defaultDir, resolve(import.meta.dirname, '../data'));
    assert.equal(layersDataFile('rock-models.json', {}), join(defaultDir, 'rock-models.json'));

    const customDir = layersDataDir({ LAYERS_DATA_DIR: '~/layers-custom-data' });
    assert.equal(customDir, resolve(homedir(), 'layers-custom-data'));
    assert.equal(layersDataFile('sources.json', { LAYERS_DATA_DIR: '~/layers-custom-data' }),
        join(customDir, 'sources.json'));
});

test('resolves paths with CLI > env > sources.json > fallback precedence and expands relative/tilde paths', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'atlos-layers-sources-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    writeFileSync(join(dir, 'sources.json'), JSON.stringify({
        sourceData: '../game/source-data',
        dialSource: '~/sample-dial',
        exports: '   ',
    }));

    const baseEnv = { LAYERS_DATA_DIR: dir };
    assert.equal(optionalLayersPath('sourceData', { env: baseEnv }), resolve(dir, '../game/source-data'));
    assert.equal(optionalLayersPath('dialSource', { env: baseEnv }), resolve(homedir(), 'sample-dial'));
    assert.equal(optionalLayersPath('exports', { env: baseEnv, fallback: 'fallback/exports' }), resolve('fallback/exports'));
    assert.equal(optionalLayersPath('exports', { env: baseEnv }), null);

    // Env overrides sources.json; empty/whitespace env falls back to sources.json.
    assert.equal(
        optionalLayersPath('sourceData', { env: { ...baseEnv, LAYERS_SOURCE_DATA: 'env/source' } }),
        resolve('env/source'),
    );
    assert.equal(
        optionalLayersPath('sourceData', { env: { ...baseEnv, LAYERS_SOURCE_DATA: '   ' } }),
        resolve(dir, '../game/source-data'),
    );

    // CLI overrides both env and sources.json; tilde expands cleanly.
    assert.equal(
        optionalLayersPath('sourceData', {
            cli: '~/cli-source',
            env: { ...baseEnv, LAYERS_SOURCE_DATA: 'env/source' },
        }),
        resolve(homedir(), 'cli-source'),
    );
});

test('requireLayersPath and readLayersSources report actionable configuration errors', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'atlos-layers-sources-err-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    assert.throws(
        () => requireLayersPath('sourceData', { env: { LAYERS_DATA_DIR: dir } }),
        /Missing Layers path "sourceData": set LAYERS_SOURCE_DATA or copy data\/sources\.template\.json to data\/sources\.json and set "sourceData"/,
    );

    writeFileSync(join(dir, 'sources.json'), JSON.stringify(['not', 'an', 'object']));
    assert.throws(
        () => readLayersSources({ LAYERS_DATA_DIR: dir }),
        /Invalid Layers sources config at .*sources\.json: expected a JSON object/,
    );
});
