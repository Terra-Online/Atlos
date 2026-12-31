import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const input = path.join(root, 'integrations/noclip');
export const directory = path.join(root, '.cache/noclip');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Both pin layouts can hold local game data. Only replace generated source.
const localData = new Set(['out', '.research', '.cache/install', 'apps/noclip/viewer/out']);
const entryAt = (name) => lstatSync(name, { throwIfNoEntry: false });

export async function sourceDigest(base) {
    const hash = createHash('sha256');
    const visit = async (relative = '') => {
        const entries = await fs.readdir(path.join(base, relative), { withFileTypes: true });
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
            if (['node_modules', '.generated.json', 'dist'].includes(entry.name)) continue;
            const name = path.join(relative, entry.name);
            if (localData.has(name.split(path.sep).join('/'))) continue;
            if (entry.isDirectory()) await visit(name);
            else if (entry.isFile()) hash.update(name + '\0').update(await fs.readFile(path.join(base, name)));
            else if (entry.isSymbolicLink()) hash.update(name + '\0symlink\0' + await fs.readlink(path.join(base, name)));
            else throw new Error('Unexpected source entry: ' + name);
        }
    };
    await visit();
    return hash.digest('hex');
}

/** Both the viewer and offline data builds consume the same pinned archive and ordered patches. */
export async function recipe(extra = []) {
    const manifestBytes = await fs.readFile(path.join(input, 'source.json'));
    const manifest = JSON.parse(manifestBytes);
    const archive = await fs.readFile(path.join(input, manifest.archive));
    if (digest(archive) !== manifest.sha256) throw new Error('noclip upstream archive checksum differs');
    const names = [...manifest.patches, ...extra];
    const patches = await Promise.all(names.map((name) => fs.readFile(path.join(input, name))));
    const identity = digest(Buffer.concat([manifestBytes, ...patches]));
    return {
        identity,
        manifest,
        unpack(staging) {
            execFileSync('tar', ['-xzf', path.join(input, manifest.archive), '-C', staging]);
            for (const name of names) {
                execFileSync('git', ['apply', '--unsafe-paths', '--directory=' + staging, path.join(input, name)], { cwd: '/tmp' });
            }
        },
    };
}

/** The cache is generated source, never an independent checkout or a place to edit. */
export async function prepare() {
    const { identity, manifest, unpack } = await recipe();
    const receipt = path.join(directory, '.generated.json');
    try {
        const saved = JSON.parse(await fs.readFile(receipt, 'utf8'));
        if (saved.sourceDigest && saved.sourceDigest !== await sourceDigest(directory)) {
            throw new Error('Generated noclip source was edited; move changes into integrations/noclip patches before preparing');
        }
        if (saved.identity === identity && saved.sourceDigest) return saved;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    await fs.mkdir(path.dirname(directory), { recursive: true });
    const staging = await fs.mkdtemp(directory + '-prepare-');
    const moved = [];
    try {
        unpack(staging);
        const saved = { identity, upstream: manifest.commit, packageVersion: manifest.packageVersion, sourceDigest: await sourceDigest(staging) };
        await fs.writeFile(path.join(staging, '.generated.json'), JSON.stringify(saved, null, 2) + '\n');
        const previous = staging + '-previous';
        const existing = entryAt(directory);
        if (!existing) {
            await fs.rename(staging, directory);
            return saved;
        }
        if (!existing.isDirectory() || !entryAt(receipt)?.isFile())
            throw new Error('Refusing to replace an unmarked noclip directory');
        await fs.rename(directory, previous);
        try {
            for (const relative of localData) {
                const source = path.join(previous, relative);
                if (!entryAt(source)) continue;
                const target = path.join(staging, relative);
                if (entryAt(target)) throw new Error('Archive contains local noclip data: ' + relative);
                await fs.mkdir(path.dirname(target), { recursive: true });
                await fs.rename(source, target);
                moved.push([source, target]);
            }
            await fs.rename(staging, directory);
        } catch (error) {
            for (const [source, target] of moved.reverse()) await fs.rename(target, source);
            await fs.rename(previous, directory);
            moved.length = 0;
            throw error;
        }
        await fs.rm(previous, { recursive: true });
        return saved;
    } finally {
        // If restoring a local directory failed, keep it recoverable in staging.
        if (!moved.length) await fs.rm(staging, { recursive: true, force: true });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    if (process.argv[2] !== 'prepare') throw new Error('Use noclip.mjs prepare');
    console.log(JSON.stringify(await prepare(), null, 2));
}
