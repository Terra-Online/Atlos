import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { finishTasks } from '../task-runner.mjs';

const sharedInputs = [
    'pnpm-lock.yaml',
    'scripts/marker-data.mjs',
    'src/data/marker/overrides.js',
    'src/data/marker/data/*.json',
    'src/data/marker/manual/overrides.json',
    'src/data/marker/type.json',
    'src/data/map/region.json',
    'src/locale/data/game/',
    'public/files/text/',
];
const tasks = {
    'search-index': {
        inputs: ['scripts/build-search-index.mjs', 'scripts/lib/generated-text.mjs', 'src/pages/search/docFields.mjs'],
        outputs: ['public/search/docs/index.json', 'public/search/docs/v2/'],
    },
    'relink-preview': {
        inputs: [
            'scripts/build-relink-preview.mjs',
            'scripts/lib/generated-text.mjs',
            'scripts/build-seo-pages.mjs',
            'scripts/release-channel.js',
            'scripts/task-runner.mjs',
            'scripts/seo/',
            '../seo-og/regions/',
            'src/services/routing/regionRoutes.js',
            'config/config.json',
            'config/config.r2.json',
            'src/data/map/label/labels.json',
            'src/data/map/tiles.js',
            'src/data/map/satelliteCoverage.json',
            'src/data/marker/deduplication.js',
            'src/lib/i18n/ruby.js',
            'src/locale/data/region/',
            'src/data/map/subregionData/',
            'src/services/routing/pointToken.ts',
        ],
        outputs: [
            'oem-relink/src/seo-preview-shards.generated.ts',
            'oem-relink/src/region-catalog.generated.ts',
        ],
    },
};

const missing = (error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
};
const hash = (value) => createHash('sha256').update(value).digest('hex');

async function digest(root, input) {
    const flat = input.endsWith('/*.json');
    if (!flat && !input.endsWith('/')) {
        const bytes = await fs.readFile(path.join(root, input)).catch(missing);
        return bytes === null ? null : hash(bytes);
    }
    const directory = path.join(root, flat ? input.slice(0, -7) : input);
    const entries = await fs.readdir(directory, {
        recursive: !flat, withFileTypes: true,
    }).catch(missing);
    if (entries === null) return null;
    const files = entries
        .filter((entry) => !entry.isDirectory() && entry.name !== '.DS_Store' && (!flat || entry.name.endsWith('.json')))
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
        .sort();
    const hashes = [];
    for (let i = 0; i < files.length; i += 32) {
        const batch = await Promise.all(files.slice(i, i + 32).map(async (file) => [
            file, hash(await fs.readFile(path.join(directory, file))),
        ]));
        hashes.push(...batch);
    }
    return hash(JSON.stringify(hashes));
}

// A receipt is reusable only when both source content and every output match.
// Direct generator commands remain available to force generation.
export async function prepareDerivedData(runner, run) {
    // The region card catalog reads satelliteCoverage, including when deciding
    // whether to reuse an earlier build. Search has no dependency on tiles.
    const { root, env } = runner;
    const coverage = run('tile-coverage');
    const directory = path.join(root, '.cache/prepare-data');
    const options = Object.entries(env).filter(([key]) =>
        /^(?:SEO_|DEPLOY_|LC_|LANG$|ATLOS_SOURCE_ONLY$|NODE_ENV$)/.test(key)).sort(([a], [b]) => a.localeCompare(b));
    const snapshot = () => {
        const pending = new Map();
        return (inputs) => Promise.all(inputs.map((input) => {
            if (!pending.has(input)) pending.set(input, digest(root, input));
            return pending.get(input);
        }));
    };
    const before = snapshot();
    await finishTasks(Object.entries(tasks).map(async ([name, { inputs, outputs }]) => {
        if (name === 'relink-preview') await coverage;
        if (runner.dryRun) return run(name);
        const receipt = path.join(directory, name + '.json');
        const sources = [...sharedInputs, ...inputs];
        const identity = (values) => hash(JSON.stringify([process.versions, options, sources, values]));
        const [values, saved] = await Promise.all([before(sources), fs.readFile(receipt, 'utf8').catch(missing)]);
        const key = identity(values);
        const serialize = (values) => JSON.stringify([key, values]);
        if (saved) {
            const live = await before(outputs);
            if (live.every(Boolean) && saved === serialize(live)) {
                console.log(`[prepare] reused ${name}`);
                return;
            }
        }
        await run(name);
        const after = snapshot();
        const [current, generated] = await Promise.all([after(sources), after(outputs)]);
        if (identity(current) !== key || !generated.every(Boolean)) return;
        await fs.mkdir(directory, { recursive: true });
        const pending = receipt + '.' + randomUUID();
        try {
            await fs.writeFile(pending, serialize(generated));
            await fs.rename(pending, receipt);
        } finally {
            await fs.rm(pending, { force: true });
        }
    }));
}
