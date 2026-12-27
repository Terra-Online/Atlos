import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { digest, hashFiles } from './release-snapshot.mjs';
import { pagesConfig } from './pages-config.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Keep only a small journal. Asset bytes and credentials never belong to it.
// Both site pipelines share this file. Synchronous atomic replacement prevents
// a late write from one pipeline undoing the other's completed step.
export async function openProgress(runner, options) {
    const { root, env } = runner;
    const { command, target, channel, skipOg, skipIntel, keepRemoteObjects, reconcile } = options;
    const directory = path.join(root, '.release-work');
    fs.mkdirSync(directory, { recursive: true });
    if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Unsafe release work directory.');
    const file = path.join(directory, `${command}-${target}-${channel}.pending.json`);
    const worker = {};
    if (target === 'all') {
        for (const dir of ['oem-relink/src', 'oem-relink/assets']) {
            const source = path.join(root, dir);
            if (fs.existsSync(source)) worker[dir] = digest(await hashFiles(source));
        }
        for (const name of ['oem-relink/wrangler.toml', 'oem-relink/package.json',
            'src/services/routing/regionRoutes.js', 'src/services/routing/pointToken.ts',
            'src/locale/data/ui/en-US.json']) {
            const source = path.join(root, name);
            if (fs.existsSync(source)) worker[name] = fs.readFileSync(source, 'utf8');
        }
    }
    const key = hash({ command, target, channel, skipOg, skipIntel, keepRemoteObjects, reconcile,
        worker, policy: runner.uploadPolicy, pages: pagesConfig[channel],
        og: env.SEO_OG_OUTPUT_DIR, host: env.ATLOS_CN_SSH_HOST, remoteDir: env.ATLOS_CN_REMOTE_DIR });
    if (options.resume && !fs.existsSync(file)) throw new Error('No pending release for this command, target and channel.');
    const pending = options.resume ? JSON.parse(fs.readFileSync(file, 'utf8')) : { key, sites: {} };
    if (pending.key !== key) throw new Error('Release options or Worker inputs changed. Start a fresh deployment.');
    function save() {
        const temp = file + '.' + randomUUID();
        fs.writeFileSync(temp, JSON.stringify(pending), { mode: 0o600 });
        fs.renameSync(temp, file);
    }
    // Leave the preceding retry intact until a new release actually starts.
    // Builds and artifact checks can fail before any site has a checkpoint.
    return {
        sites: pending.sites,
        record(site, step) {
            pending.sites[site] = step;
            save();
            console.log(`[release] ${site}: ${step.stage}`);
        },
        finish() { fs.unlinkSync(file); },
    };
}

// Invalidate incremental reuse when wire formats or default alias policy change.
export function uploadPolicy(env, options) {
    return hash([env.SEO_UPLOAD_POINT_ALIASES ?? 'default', options.keepRemoteObjects, ...[
        './lib/cdn-object-policy.mjs', './publish-oss.js', './publish-R2.js',
    ].map(file => fs.readFileSync(new URL(file, import.meta.url), 'utf8'))]);
}

export async function writeChanges(root, current, previous) {
    if (!previous) return '';
    const changed = Object.keys(current).filter(file => current[file] !== previous[file]);
    const removed = Object.keys(previous).filter(file => !Object.hasOwn(current, file));
    const reconcile = ['clips', 'satellite'].filter(source =>
        removed.some(file => file.startsWith(source + '/')));
    const file = path.join(root, '.release-work', randomUUID() + '.changes.json');
    await fs.promises.writeFile(file, JSON.stringify({ changed, reconcile }), { mode: 0o600 });
    console.log(`[release] ${changed.length} changed files of ${Object.keys(current).length}`);
    return file;
}
