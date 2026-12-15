import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { apps, targets } from '../release-artifact.mjs';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const virtualStore = 'node_modules/.pnpm';

const appDirs = Object.keys(apps).filter((app) => app !== 'main').map((app) => 'apps/' + app);
const sourceDirs = ['src', 'public', 'config', 'scripts', 'vendor', 'patches', 'integrations', 'locale',
    'oem-relink', 'oem-search', ...appDirs];
const packageDirs = ['node_modules', ...sourceDirs.map((dir) => dir + '/node_modules')];
const generated = new Set([
    'src/data/marker/stats.json', 'src/data/marker/lookup.json', 'src/data/marker/diff.generated.json',
]);

// A local stat signature includes change time and inode, so restoring mtime or
// replacing a file with another of the same size cannot preserve its signature.
function treeSignature(root, paths, kind) {
    const hash = createHash('sha256');
    const visited = new Set();
    const walk = (file, key) => {
        if (visited.has(file)) return;
        visited.add(file);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
        hash.update(key + '\0');
        if (!stat) { hash.update('missing\0'); return; }
        if (stat.isSymbolicLink()) {
            if (kind === 'artifact') throw new Error('Build output contains a symbolic link');
            const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
            let actual;
            try { actual = fs.realpathSync.native(target); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            const relative = path.relative(root, actual || target);
            if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
                throw new Error('Build inputs link outside the checkout');
            hash.update('link:' + target + '\0' + relative + '\0');
            // pnpm links workspace packages back into source trees scanned after preparation.
            const installed = relative.startsWith('node_modules/') &&
                !relative.split(path.sep).some((part) => part === '.vite' || part === '.vite-temp');
            if (kind === 'packages' && (sourceDirs.includes(relative) || installed)) return;
            walk(actual || target, relative);
        } else if (stat.isDirectory()) {
            hash.update('dir:' + stat.mode + '\0');
            const packageRoot = path.basename(file) === 'node_modules';
            if (kind === 'packages' && key === virtualStore) return;
            for (const name of fs.readdirSync(file).sort()) {
                if (name === '.DS_Store') continue;
                if (kind !== 'artifact' && (
                    (packageRoot && ['.vite', '.vite-temp'].includes(name)) ||
                    (name === 'dist' && appDirs.includes(key))
                )) continue;
                if (kind === 'sources' && name === 'node_modules' && sourceDirs.includes(key)) continue;
                walk(path.join(file, name), key ? key + '/' + name : name);
            }
        } else if (kind === 'sources' && (generated.has(key) || key.startsWith('scripts/logs/marker-version-new/'))) {
            hash.update(fs.readFileSync(file));
        } else if (stat.isFile()) {
            hash.update(`${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`);
        } else throw new Error('Unsupported build input or artifact: ' + file);
    };
    for (const name of paths) walk(path.resolve(root, name), kind === 'artifact' ? '' : name);
    return hash.digest('hex');
}

if (!isMainThread && workerData?.type === 'atlos-tree-signature') {
    parentPort.postMessage(treeSignature(workerData.root, workerData.paths, workerData.kind));
}

function scan(root, paths, kind) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), {
            workerData: { type: 'atlos-tree-signature', root, paths, kind }, execArgv: [],
        });
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => { if (code) reject(new Error(`Build input scan exited with ${code}`)); });
    });
}

// A failed scan disables reuse. Preparation and artifact verification still run
// through the regular release entry points.
const unavailable = (error) => {
    console.warn('[build] artifact cache unavailable:', error.message);
    return undefined;
};

export function localBuildCache(runner, options, target, dir) {
    const { root, env } = runner;
    if (options.command !== 'build' || options.app || runner.dryRun || options.sourceOnly ||
        Object.keys(env).some((key) => key.startsWith('SEO_')) ||
        env.BUNDLE_REPORT_DIR || env.BENCH_STARTUP_PROBE || env.NODE_OPTIONS || env.NODE_PATH ||
        env.SASS_PATH || env.ESBUILD_BINARY_PATH || env.BROWSERSLIST_CONFIG || env.BROWSERSLIST_STATS ||
        env.INSPECT === '1' || !fs.existsSync(path.join(root, 'node_modules'))) return;
    const cacheDir = path.join(root, '.cache/local-builds');
    const filename = path.join(cacheDir, createHash('sha256').update(dir).digest('hex') + '.json');
    let saved;
    try { saved = JSON.parse(fs.readFileSync(filename, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return unavailable(error); }

    const packages = async () => {
        let entries;
        try { entries = fs.readdirSync(path.join(root, virtualStore)).sort(); }
        catch (error) { if (error.code !== 'ENOENT') throw error; entries = []; }
        // Installed pnpm packages dominate the scan. Walk disjoint physical
        // directories, including the links themselves when resolving a workspace.
        const groups = [packageDirs];
        const size = Math.ceil(entries.length / 3);
        for (let i = 0; i < entries.length; i += size)
            groups.push(entries.slice(i, i + size).map((name) => virtualStore + '/' + name));
        return Promise.all(groups.map((paths) => scan(root, paths, 'packages')));
    };
    const sources = () => {
        const files = fs.readdirSync(root, { withFileTypes: true })
            .filter((entry) => !entry.isDirectory()).map((entry) => entry.name).sort();
        return scan(root, [...files, ...sourceDirs, '../seo-og/regions', '.cache/font-shards/v1'], 'sources');
    };
    // Forced point generation still reads the previous token set when pruning
    // obsolete public pages, then rewrites this state as a build side effect.
    const seoState = async () => {
        const locale = target === 'cn' ? 'zh-CN' : 'en-US';
        const file = path.join(root, '.cache/seo', `pages-${targets[target]}-${locale}.json`);
        try { return createHash('sha256').update(await fs.promises.readFile(file)).digest('hex'); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };
    const identity = (signature, dependencies) => {
        const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
        return createHash('sha256').update(JSON.stringify([
            2, target, options.channel, options.skipIntel, process.execPath, process.versions,
            git(['rev-parse', 'HEAD']), Boolean(git(['status', '--porcelain'])),
            new Date().toISOString().slice(0, 10), Object.entries(env).sort(), signature, dependencies,
        ])).digest('hex');
    };
    // The slowest independent walk is the installed package tree. Start it
    // while the task runner prepares data and checks the installed fonts.
    const initialPackages = packages().catch(unavailable);
    return async () => {
        try {
            const [source, dependencies, output, seo] = await Promise.all([
                sources(), initialPackages, saved?.artifact && scan(root, [dir], 'artifact').catch(unavailable), seoState(),
            ]);
            if (!dependencies) return;
            const key = identity(source, dependencies);
            return {
                matches: Boolean(output && saved?.identity === key && saved.artifact === output && saved.seo === seo),
                async record(staged) {
                    // Fingerprint the private build before installing it. A concurrent
                    // build cannot cause its output to be recorded under our inputs.
                    const [after, deps, artifact] = await Promise.all([
                        sources(), packages(), scan(root, [staged], 'artifact'),
                    ]);
                    if (identity(after, deps) !== key)
                        throw new Error('Build inputs changed during compilation. Rerun the build.');
                    try {
                        if (await seoState() !== seo) return;
                        await fs.promises.mkdir(cacheDir, { recursive: true });
                        const temp = filename + '.' + randomUUID();
                        try {
                            await fs.promises.writeFile(temp, JSON.stringify({ identity: key, artifact, seo }));
                            await fs.promises.rename(temp, filename);
                        } finally { await fs.promises.rm(temp, { force: true }); }
                    } catch (error) { unavailable(error); }
                },
            };
        } catch (error) { unavailable(error); }
    };
}
