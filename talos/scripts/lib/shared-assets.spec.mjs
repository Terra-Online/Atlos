import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { build } from 'vite';
import { sharedAssetsPlugin } from './shared-assets.mjs';

test('JS, CSS and HTML use one content URL across app names while legacy font paths still resolve', async (t) => {
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'atlos-assets-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const bytes = Buffer.from('fixture font');
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
    const key = `assets/shared/${digest}.woff2`;
    const cdn = 'https://cdn.test/beta';
    for (const name of ['main', 'intel']) {
        await fs.writeFile(path.join(dir, name + '.woff2'), bytes);
        await fs.writeFile(path.join(dir, 'app.js'), `import font from './${name}.woff2?revision=2'; document.title = font;`);
        await fs.writeFile(path.join(dir, 'style.css'), `@font-face { font-family: Test; src: url(./${name}.woff2); }`);
        await fs.writeFile(path.join(dir, 'index.html'), `<link rel="preload" as="font" href="./${name}.woff2" crossorigin>
            <link rel="stylesheet" href="./style.css"><script type="module" src="./app.js"></script>`);
        const result = await build({
            configFile: false, root: dir, base: '/' + name + '/', logLevel: 'silent',
            plugins: [sharedAssetsPlugin(cdn)],
            build: { write: false, assetsInlineLimit: 0, rollupOptions: { output: {
                assetFileNames: info => info.names[0].endsWith('.woff2')
                    ? 'assets/fonts/[name]-[hash][extname]' : 'assets/[name]-[hash][extname]',
            } } },
        });
        const output = result.output;
        assert.deepEqual(Buffer.from(output.find(file => file.fileName === key).source), bytes);
        assert.deepEqual(Buffer.from(output.find(file => file.fileName.startsWith('assets/fonts/' + name + '-')).source), bytes);
        const url = cdn + '/' + key;
        assert.ok(output.find(file => file.fileName === 'index.html').source.includes(url));
        assert.ok(output.find(file => file.fileName.endsWith('.css')).source.includes(url));
        assert.ok(output.find(file => file.type === 'chunk').code.includes(url + '?revision=2'));
    }
});
