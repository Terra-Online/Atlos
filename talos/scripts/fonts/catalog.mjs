import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import {
    literalText,
    root,
    regions,
    tierCharacters,
    uiCharacters,
    worldCharacters,
} from './catalog-data.mjs';
import { partsForText } from './requirements.mjs';

const execFileAsync = promisify(execFile);

export { literalText, root, regions, tierCharacters, uiCharacters };

export function checkBaseCoverage(manifests, base) {
    for (const [region, manifest] of Object.entries(manifests))
        for (const face of Object.keys(manifest.faces)) {
            const extra = partsForText(manifest, face, base[region])
                .filter((part) => part !== 'base');
            if (extra.length)
                throw new Error(`${region}/${face}: UI glyphs outside base in ${extra.join(', ')}. Run pnpm data fonts with fonts_original.`);
        }
}

const optional = (promise) => promise.catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
});

const sha256File = async (file) =>
    createHash('sha256').update(await fs.readFile(file)).digest('hex');

async function collectSourceMeta(originalsDir) {
    const entries = [];
    const walk = async (dir, prefix = '') => {
        const items = await fs.readdir(dir, { withFileTypes: true });
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            if (item.name === '.DS_Store') continue;
            const rel = prefix ? `${prefix}/${item.name}` : item.name;
            const full = path.join(dir, item.name);
            if (item.isDirectory()) await walk(full, rel);
            else if (item.isFile()) {
                const stat = await fs.stat(full);
                entries.push([rel, stat.size, Math.trunc(stat.mtimeMs)]);
            }
        }
    };
    await walk(originalsDir);
    return entries;
}

const isDead = (pid) => {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return error.code === 'ESRCH';
    }
};

async function withSyncLock(lockDir, run, timeoutMs) {
    const ownerFile = path.join(lockDir, 'owner.json');
    const deadline = Date.now() + timeoutMs;
    while (true) {
        try {
            await fs.mkdir(lockDir);
            break;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
        const owner = await optional(fs.readFile(ownerFile, 'utf8'));
        let pid;
        try {
            pid = JSON.parse(owner)?.pid;
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
        const stale = Number.isInteger(pid) && pid > 0
            ? isDead(pid)
            : Date.now() - (await optional(fs.stat(lockDir)))?.mtimeMs > 5_000;
        if (stale) {
            await fs.rm(lockDir, { recursive: true, force: true });
            continue;
        }
        if (Date.now() >= deadline)
            throw new Error(`Timed out waiting for font sync lock: ${lockDir}`);
        await delay(40);
    }
    try {
        await fs.writeFile(ownerFile, JSON.stringify({ pid: process.pid }));
        return await run(lockDir);
    } finally {
        await fs.rm(lockDir, { recursive: true, force: true });
    }
}

async function readToolchainVersion(projectRoot) {
    const { stdout } = await execFileAsync(
        'python3',
        ['-c', 'import fontTools, brotli; print(fontTools.__version__, brotli.__version__)'],
        { cwd: projectRoot },
    );
    return stdout.trim();
}

export async function syncFonts({
    projectRoot = root,
    runGenerate,
    toolchain,
    lockTimeoutMs = 120_000,
    verifyOnBuild = false,
    world = false,
} = {}) {
    projectRoot = path.resolve(projectRoot);
    const { checkFonts, readFonts } = await import('./vite-plugin.mjs');
    const directory = path.join(projectRoot, world ? '.cache/world-fonts/v1' : '.cache/font-shards/v1');
    const marker = path.join(directory, '.tiers.json');
    const indexFile = path.join(directory, 'index.json');
    const originalsDir = path.join(projectRoot, 'src/assets/fonts_original');
    const layoutPath =
        (await optional(fs.stat(path.join(projectRoot, 'scripts/fonts/layout-v1.json'))))
            ? path.join(projectRoot, 'scripts/fonts/layout-v1.json')
            : path.join(root, 'scripts/fonts/layout-v1.json');
    const generatorPath =
        (await optional(fs.stat(path.join(projectRoot, 'scripts/fonts/generate.py'))))
            ? path.join(projectRoot, 'scripts/fonts/generate.py')
            : path.join(root, 'scripts/fonts/generate.py');

    const [tiers, layoutHash, generatorHash, originals] = await Promise.all([
        world
            ? worldCharacters(projectRoot).then((base) => ({ base, labels: {}, reading: {} }))
            : tierCharacters(projectRoot),
        sha256File(layoutPath),
        sha256File(generatorPath),
        optional(fs.stat(originalsDir)),
    ]);
    const hasOriginals = Boolean(originals?.isDirectory());
    const [sourceMeta, toolchainVersion] = hasOriginals
        ? await Promise.all([
              collectSourceMeta(originalsDir),
              toolchain !== undefined ? Promise.resolve(toolchain) : readToolchainVersion(projectRoot),
          ])
        : [null, null];

    const snapshot = (currentIndex) =>
        JSON.stringify({
            tiers,
            layoutHash,
            generatorHash,
            sourceMeta,
            toolchain: toolchainVersion,
            index: currentIndex,
        });

    const verify = async (checkBytes = true) => {
        const checked = await (checkBytes ? checkFonts : readFonts)(projectRoot, directory);
        if (!checkBytes)
            await Promise.all([...checked.files].map((file) => fs.access(path.join(directory, file))));
        checkBaseCoverage(checked.manifests, tiers.base);
        return checked;
    };
    if (!hasOriginals) return { regenerated: false, ...await verify(!verifyOnBuild) };

    await fs.mkdir(directory, { recursive: true });
    return withSyncLock(path.join(directory, '.sync.lock'), async (lockDir) => {
        const [saved, index] = await Promise.all([
            optional(fs.readFile(marker, 'utf8')),
            optional(fs.readFile(indexFile, 'utf8')),
        ]);
        if (index && saved === snapshot(index)) {
            try {
                return { regenerated: false, ...await verify(!verifyOnBuild) };
            } catch (error) {
                if (error.code !== 'ENOENT' && !/^Modified (font manifest|immutable font resource):/.test(error.message))
                    throw error;
            }
        }

        const inputFile = path.join(lockDir, 'tiers.json');
        const generatedIndexFile = path.join(lockDir, 'index.json');
        await fs.writeFile(inputFile, JSON.stringify(tiers));
        if (runGenerate) {
            await runGenerate({
                projectRoot,
                directory,
                tiers,
                inputFile,
                indexOutFile: generatedIndexFile,
            });
        } else {
            const seedVersion = toolchainVersion.replace(' ', '_');
            const seed = path.join(projectRoot, 'originData/font-shard-seeds/v1', seedVersion);
            const hasSeed = /^[\w.+!-]+_[\w.+!-]+$/.test(seedVersion)
                && (await fs.stat(seed).catch(() => null))?.isDirectory();
            const { stdout, stderr } = await execFileAsync(
                'python3',
                [
                    generatorPath,
                    '--root', projectRoot,
                    '--layout', layoutPath,
                    '--output', directory,
                    '--tiers', inputFile,
                    '--index-out', generatedIndexFile,
                    ...(world ? ['--limit', '1'] : hasSeed ? ['--seed', seed] : []),
                ],
                { cwd: projectRoot },
            );
            process.stdout.write(stdout);
            process.stderr.write(stderr);
        }
        const [generatedIndex, checked] = await Promise.all([
            fs.readFile(generatedIndexFile, 'utf8'),
            verify(),
        ]);
        const currentIndex = await fs.readFile(indexFile, 'utf8');
        const checkedIndex = JSON.stringify(checked.index);
        if (
            checkedIndex !== JSON.stringify(JSON.parse(generatedIndex)) ||
            checkedIndex !== JSON.stringify(JSON.parse(currentIndex))
        ) {
            throw new Error('Font index changed during validation. Retry pnpm data fonts.');
        }
        const completed = path.join(lockDir, 'snapshot.json');
        await fs.writeFile(completed, snapshot(currentIndex));
        await fs.rename(completed, marker);
        return { regenerated: true, ...checked };
    }, lockTimeoutMs);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const { values } = parseArgs({
        options: {
            'print-tiers': { type: 'boolean' },
            'verify-on-build': { type: 'boolean' },
            root: { type: 'string' },
        },
    });
    const projectRoot = values.root ? path.resolve(values.root) : root;
    if (values['print-tiers'])
        console.log(JSON.stringify(await tierCharacters(projectRoot)));
    else if (process.env.ATLOS_SOURCE_ONLY !== '1') {
        const verifyOnBuild = !!values['verify-on-build'];
        const { regenerated } = await syncFonts({ projectRoot, verifyOnBuild });
        console.log(
            `${verifyOnBuild ? 'Font manifests verified' : 'Font shards verified'}; ${regenerated ? 'catalog tiers synchronized' : 'generation skipped'} (CN/HK/JP UI in base).`,
        );
    }
}
