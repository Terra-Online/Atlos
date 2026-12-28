import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { apps, receipt, targets } from '../release-artifact.mjs';
import { isSharedAsset, sharedDirectory } from './shared-assets.mjs';
import { stageFiles } from './stage-files.mjs';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const virtualStore = 'node_modules/.pnpm';

const appDirs = Object.keys(apps).filter((app) => app !== 'main').map((app) => 'apps/' + app);
const sourceDirs = ['src', 'public', 'config', 'scripts', 'vendor', 'patches', 'integrations', 'locale',
    'oem-relink', 'oem-search', ...appDirs];
const packageDirs = ['node_modules', ...sourceDirs.map((dir) => dir + '/node_modules')];
const generated = new Set([
    'src/data/marker/stats.json', 'src/data/marker/lookup.json',
]);

// Both map entries import the planar renderer and Layers. The app locale
// catalogs feed the shared font generator. Unclassified inputs affect all apps.
function sourceScope(key) {
    if (/^(?:src\/pages|apps\/layers|public\/(?:clips|satellite))(?:\/|$)/.test(key) ||
        key === 'src/main.tsx' || key === 'index.html') return 'map';
    const app = /^apps\/(intel|user-hub)(?:\/|$)/.exec(key)?.[1];
    return app && !key.startsWith(`apps/${app}/src/locale/`) ? app : 'shared';
}

// A local stat signature includes change time and inode, so restoring mtime or
// replacing a file with another of the same size cannot preserve its signature.
function treeSignature(root, paths, kind) {
    const hashes = {};
    const visited = new Set();
    const walk = (file, key) => {
        if (visited.has(file)) return;
        visited.add(file);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
        // Both publishers replace these indexes before upload. Still walk
        // them to reject symlinks, but only tile changes invalidate bundles.
        const index = kind === 'artifact' && /^(clips|satellite)\/_index(\/|$)/.test(key);
        const scope = kind === 'sources' ? sourceScope(key) : index ? 'indexes' : 'shared';
        const hash = hashes[scope] ??= createHash('sha256');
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
            if (kind === 'sources' && scope !== sourceScope(relative))
                throw new Error('Build inputs link across apps');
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
    const result = Object.fromEntries(Object.entries(hashes).map(([name, hash]) => [name, hash.digest('hex')]));
    return kind === 'sources' ? result : result.shared;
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

// Restore the Vite outputs before composition. Shared images were moved to
// the site root, so each app needs its own original set, including overlaps.
async function restoreApp(previous, output, name, shared) {
    const exclude = name === 'main' ? [receipt, sharedDirectory, ...Object.values(apps).filter(Boolean)] : [];
    await stageFiles(path.join(previous, apps[name]), path.join(output, apps[name]), exclude);
    const destination = path.join(output, apps[name], sharedDirectory);
    if (shared.length) await fs.promises.mkdir(destination, { recursive: true });
    for (const file of shared) {
        const key = sharedDirectory + '/' + file;
        if (!isSharedAsset(key)) throw new Error('Invalid cached shared asset: ' + key);
        await fs.promises.copyFile(path.join(previous, key), path.join(destination, file), fs.constants.COPYFILE_FICLONE);
    }
}

export function localBuildCache(runner, options, target, dir) {
    const { root, env } = runner;
    if (!['build', 'deploy'].includes(options.command) || options.app || options.resume || runner.dryRun || options.sourceOnly ||
        Object.keys(env).some((key) => key.startsWith('SEO_')) ||
        env.BUNDLE_REPORT_DIR || env.BENCH_STARTUP_PROBE || env.NODE_OPTIONS || env.NODE_PATH ||
        env.SASS_PATH || env.ESBUILD_BINARY_PATH || env.BROWSERSLIST_CONFIG || env.BROWSERSLIST_STATS ||
        env.INSPECT === '1' || !fs.existsSync(path.join(root, 'node_modules'))) return;
    const cacheDir = path.join(root, '.cache/local-builds');
    const filename = path.join(cacheDir, `${target}-${options.channel}.json`);
    let saved;
    try { saved = JSON.parse(fs.readFileSync(filename, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return unavailable(error); }
    // Selective releases use a new output directory for each candidate.
    if (typeof saved?.dir !== 'string' || (saved.dir !== dir &&
        (!path.resolve(saved.dir).startsWith(path.join(root, 'dist') + path.sep) ||
         dir.startsWith(saved.dir + path.sep) || saved.dir.startsWith(dir + path.sep)))) saved = undefined;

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
    // The SEO generator rewrites this state, including on a cold build.
    const seoState = async () => {
        const locale = target === 'cn' ? 'zh-CN' : 'en-US';
        const file = path.join(root, '.cache/seo', `pages-${targets[target]}-${locale}.json`);
        try { return createHash('sha256').update(await fs.promises.readFile(file)).digest('hex'); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const identity = (signature, dependencies) => {
        const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
        // A different AI invocation or pnpm script does not change the bundle.
        const environment = Object.entries(env).filter(([key]) =>
            !/^(?:CODEX_|BROWSER_USE_|npm_lifecycle_|_$|OLDPWD$|SHLVL$)/.test(key)).sort();
        const base = hash([target, options.channel, options.skipIntel, options.splitTiles, process.execPath, process.versions,
            environment, signature.shared, dependencies]);
        const inputs = Object.fromEntries(Object.keys(apps).map(name =>
            [name, hash([base, signature[name === 'main' || name === 'layers' ? 'map' : name]])]));
        // A new revision can reuse bundles but must get a new build receipt.
        const key = hash([inputs, git(['rev-parse', 'HEAD']), Boolean(git(['status', '--porcelain']))]);
        return { key, inputs };
    };
    // The slowest independent walk is the installed package tree. Start it
    // while the task runner prepares data and checks the installed fonts.
    const initialPackages = packages().catch(unavailable);
    return async () => {
        try {
            const [source, dependencies, output, seo] = await Promise.all([
                sources(), initialPackages, saved?.artifact && scan(root, [saved.dir], 'artifact').catch(unavailable), seoState(),
            ]);
            if (!dependencies) return;
            const { key, inputs } = identity(source, dependencies);
            const intact = output && saved.artifact === hash([output, saved.shared, saved.tileDigest]) && saved.seo === seo;
            let reused = false;
            const shared = {};
            return {
                matches: Boolean(intact && saved.dir === dir && saved.identity === key),
                async restore(name, destination) {
                    if (!intact || saved.inputs?.[name] !== inputs[name] || !Array.isArray(saved.shared?.[name])) return false;
                    await restoreApp(saved.dir, destination, name, saved.shared[name]);
                    if (name === 'main') runner.tileDigest = saved.tileDigest;
                    reused = true;
                    console.log(`[build] ${target}: reused ${name}`);
                    return true;
                },
                async capture(site, names) {
                    for (const name of names) {
                        const files = await fs.promises.readdir(path.join(site, apps[name], sharedDirectory))
                            .catch(error => { if (error.code !== 'ENOENT') throw error; return []; });
                        shared[name] = files.filter(file => file !== '.DS_Store');
                    }
                },
                async record(staged) {
                    // Fingerprint the private build before installing it. A concurrent
                    // build cannot cause its output to be recorded under our inputs.
                    const [after, deps, artifact, previous] = await Promise.all([
                        sources(), packages(), scan(root, [staged], 'artifact'),
                        reused && scan(root, [saved.dir], 'artifact'),
                    ]);
                    if (reused && previous !== output)
                        throw new Error('Previous artifact changed during reuse. Rerun the build.');
                    if (identity(after, deps).key !== key)
                        throw new Error('Build inputs changed during compilation. Rerun the build.');
                    try {
                        const state = await seoState();
                        await fs.promises.mkdir(cacheDir, { recursive: true });
                        const temp = filename + '.' + randomUUID();
                        try {
                            const { tileDigest } = runner;
                            const data = { dir, identity: key, inputs, shared, tileDigest,
                                artifact: hash([artifact, shared, tileDigest]), seo: state };
                            await fs.promises.writeFile(temp, JSON.stringify(data));
                            await fs.promises.rename(temp, filename);
                        } finally { await fs.promises.rm(temp, { force: true }); }
                    } catch (error) { unavailable(error); }
                },
            };
        } catch (error) { unavailable(error); }
    };
}
