import fs from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
    apps,
    targets,
    receipt,
    verifyArtifact,
    resourceConfig,
} from './release-artifact.mjs';
import { isSharedAsset, matchesSharedDigest, sharedDirectory } from './lib/shared-assets.mjs';
import { pagesConfig } from './pages-config.mjs';
import { collectTileHashes, isExcludedClipDir, tileDigests } from './tile-index.js';
import { copyFiles, stageFiles } from './lib/stage-files.mjs';

export const appReceipt = '.atlos-app.json';
const snapshotReceipt = '.atlos-snapshot.json';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const hashFile = async (file) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
};

const listFiles = async (directory, ignoreReceipts = true) => {
    const names = [];
    const visit = async (relative) => {
        for (const item of (
            await fs.readdir(path.join(directory, relative), {
                withFileTypes: true,
            })
        ).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
            const name = path.posix.join(relative, item.name);
            if (item.isSymbolicLink())
                throw new Error(
                    `Symlinks are not allowed in release artifacts: ${name}`,
                );
            if (item.name === '.DS_Store' || (ignoreReceipts && [snapshotReceipt, appReceipt].includes(item.name)))
                continue;
            if (item.isDirectory()) await visit(name);
            else if (item.isFile()) names.push(name);
            else throw new Error(`Unsupported release artifact: ${name}`);
        }
    };
    await visit('');
    return names;
};

export const hashFiles = async (directory) => {
    const names = await listFiles(directory);
    const files = Object.fromEntries(names.map(name => [name, null]));
    const pending = names.values();
    await Promise.all(Array.from({ length: 8 }, async () => {
        for (const name of pending) {
            const file = path.join(directory, name);
            files[name] = (await fs.stat(file)).size > 4 * 1024 * 1024
                ? await hashFile(file) : sha256(await fs.readFile(file));
        }
    }));
    return files;
};
export const digest = (files) =>
    sha256(
        JSON.stringify(
            Object.entries(files).sort(([a], [b]) => a.localeCompare(b, 'en')),
        ),
    );

export function tileDigest(files) {
    const keys = Object.keys(files);
    for (const source of ['clips', 'satellite']) {
        if (!keys.some(file => file.startsWith(source + '/')))
            throw new Error(`Missing ${source} tiles. Check Atlos-assets before building.`);
    }
    return digest(files);
}

export async function sourceTiles(root, expected) {
    const files = {};
    await collectTileHashes(path.join(root, 'public'), isExcludedClipDir, path.join(root, '.cache/tile-digests'), files);
    if (tileDigest(files) !== expected)
        throw new Error('Tile inputs differ from the build. Restore the matching Atlos-assets or rebuild.');
    return files;
}

// Pin the first publication of each tile set in the publishing checkout.
// Later candidates and app snapshots can outlive the build worktree.
async function openTileLayer(root, expected) {
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid build tile digest.');
    const parent = path.join(root, '.release-work/tiles');
    const dir = path.join(parent, expected);
    await fs.mkdir(parent, { recursive: true });
    if (await fs.realpath(parent) !== path.join(await fs.realpath(root), '.release-work/tiles'))
        throw new Error('Tile layer directories must not be symlinks.');
    const read = async directory => {
        if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Expected a tile directory.');
        const names = await listFiles(directory, false);
        const cache = path.join(root, '.cache/tile-digests', `layer-${expected}.json`);
        const entries = await tileDigests(directory, names, cache);
        const files = Object.fromEntries(names.map(name => [name, entries[name][1]]));
        if (tileDigest(files) !== expected) throw new Error(`Modified tile layer: ${directory}`);
        return files;
    };
    try { return { dir, files: await read(dir) }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    const keys = Object.keys(await sourceTiles(root, expected));
    const work = await fs.mkdtemp(path.join(parent, '.stage-'));
    try {
        const directories = new Set(keys.map(file => path.dirname(file)));
        for (const sub of directories) await fs.mkdir(path.join(work, sub), { recursive: true });
        await copyFiles(keys.map(file => [path.join(root, 'public', file), path.join(work, file)]));
        const files = await read(work);
        try { await fs.rename(work, dir); }
        catch (error) {
            if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
            // A concurrent release of the other site installed this set first.
            return { dir, files: await read(dir) };
        }
        return { dir, files };
    } finally {
        await fs.rm(work, { recursive: true, force: true });
    }
}

export function releaseTiles(runner, info) {
    if (!info.tileDigest) return;
    // A dual-target deploy can share the same immutable bytes and verification.
    runner.tileLayers ??= new Map();
    if (!runner.tileLayers.has(info.tileDigest))
        runner.tileLayers.set(info.tileDigest, openTileLayer(runner.root, info.tileDigest));
    return runner.tileLayers.get(info.tileDigest);
}

// Cloudflare Pages may rewrite HTML at the edge (for example, removing
// preconnect hints or injecting its hidden challenge marker). Those changes
// do not alter the app entrypoint or its asset references, so ignore only the
// known edge-owned nodes before comparing the published document.
export const normalizeLiveHtml = (source) =>
    source
        .replace(
            /<a\b[^>]*\/cdn-cgi\/content\?[^>]*>[\s\S]*?<\/a>/gi,
            '',
        )
        .replace(
            /<!-- Cloudflare Pages Analytics -->[\s\S]*?<!-- Cloudflare Pages Analytics -->/gi,
            '',
        )
        .replace(/<link\b[^>]*\brel=["']preconnect["'][^>]*>/gi, '');

// The CN CDN compacts whitespace between tags and wraps fewer attribute lines.
// Keep quoted attributes, inline code, and preformatted content byte-exact.
const normalizeLayersHtml = (source) =>
    normalizeLiveHtml(source).replace(
        /<(script|style|textarea|pre)\b[^>]*>[\s\S]*?<\/\1>|<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>|(?<=>)[ \t]*(?:\r?\n[ \t]*)+(?=<)/gi,
        (match, rawTextTag) => {
            if (rawTextTag) return match;
            if (!match.startsWith('<')) return '\n';
            return match.replace(/"[^"]*"|'[^']*'|\s+/g, (part) =>
                part.startsWith('"') || part.startsWith("'") ? part : ' ');
        },
    );
const json = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = (file, value) =>
    fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
const snapshotPath = async (runner, target, channel, create = false) => {
    const parent = path.join(
        runner.root,
        '.release-work',
        `${target}-${channel}`,
    );
    if (create) await fs.mkdir(parent, { recursive: true });
    if (
        (await fs.realpath(parent)) !==
        path.join(
            await fs.realpath(runner.root),
            '.release-work',
            `${target}-${channel}`,
        )
    )
        throw new Error('Release snapshot directories must not be symlinks.');
    const published = path.join(parent, 'published');
    if (
        await fs.lstat(published).then(
            (entry) => entry.isSymbolicLink(),
            () => false,
        )
    )
        throw new Error('Release snapshot directories must not be symlinks.');
    return published;
};

export const siteUrl = async (runner, options, target) => {
    if (target === 'org')
        return `https://${pagesConfig[options.channel].customDomain}`;
    const config = await json(path.join(runner.root, 'config/config.json'));
    return (
        config.web.build.deployChannels?.[options.channel]?.siteUrl ||
        'https://opendfieldmap.cn'
    );
};

// Resolve build-time references against the same URL layout used by the browser.
// Runtime-computed URLs are covered separately by the shared-resource comparison.
export const verifyReferences = async (dir, info, origin, tiles) => {
    const files = await hashFiles(dir);
    if (info.tileDigest) {
        if (!tiles || Object.keys(files).some(file => /^(clips|satellite)\/(?!_index\/|index\.html$)/.test(file)))
            throw new Error('Split builds require a separate tile layer and no embedded imagery.');
        Object.assign(files, tiles);
    }
    for (const [file, hash] of Object.entries(files)) {
        if (file.startsWith(sharedDirectory + '/') &&
            !matchesSharedDigest(file, hash))
            throw new Error(`Invalid shared asset content: ${file}`);
    }
    const host = new URL(
        `${info.resources.assetsHost.replace(/\/$/, '')}/`,
        origin,
    );
    const assetPath = (url) => {
        if (
            url.origin === host.origin &&
            url.pathname.startsWith(host.pathname)
        )
            return decodeURIComponent(url.pathname.slice(host.pathname.length));
        if (url.origin === new URL(origin).origin)
            return decodeURIComponent(url.pathname.replace(/^\//, ''));
        return null;
    };
    const pending = info.apps.map((name) =>
        path.posix.join(apps[name], 'index.html'),
    );
    const visited = new Set();
    while (pending.length) {
        const file = pending.pop();
        if (visited.has(file) || !/\.(?:html|css|js)$/.test(file)) continue;
        visited.add(file);
        // Point-share documents intentionally use OG media generated outside dist.
        // The app entrypoints and their bundled modules must be self-consistent.
        const source = await fs.readFile(path.join(dir, file), 'utf8');
        const base = file.startsWith('assets/')
            ? new URL(file, host)
            : new URL(file, `${origin}/`);
        const references = [];
        if (file.endsWith('.html')) {
            if (
                !/<script\b[^>]*\bsrc=["'][^"']+\.js(?:\?[^"']*)?["']/i.test(
                    source,
                )
            )
                throw new Error(`Missing app entry module: ${file}`);
            for (const tag of source.matchAll(
                /<(?:script|link|img|source)\b[^>]*>/gi,
            )) {
                if (
                    /^<link/i.test(tag[0]) &&
                    !/\brel=["'](?:stylesheet|modulepreload|preload|icon|apple-touch-icon|manifest)["']/i.test(
                        tag[0],
                    )
                )
                    continue;
                for (const match of tag[0].matchAll(
                    /\b(?:src|href)=["']([^"']+)["']/gi,
                ))
                    references.push(match[1]);
            }
        } else if (file.endsWith('.css')) {
            for (const match of source.matchAll(
                /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"'\s)]*))\s*\)|@import\s*["']([^"']+)/g,
            ))
                references.push(
                    match[1] || match[2] || match[3] || match[4] || '',
                );
        } else {
            // The Layers loader appends filenames to the catalog URL embedded in each bundle.
            for (const match of source.matchAll(/["']([^"'\s]*\/layer\/regions\/[a-f0-9]{16}\/)["']/g))
                references.push(match[1] + 'index.json');
            for (const match of source.matchAll(
                /["']((?:\.{1,2}\/|\/|assets\/|https?:\/\/)[^\s"'<>]*\.(?:js|css|woff2?|ttf|otf|png|webp|svg|jpe?g|gif|wasm))(?:\?[^"']*)?["']/g,
            )) {
                // import.meta.glob keeps source filenames as object keys; the
                // rewritten URL values, rather than those keys, are requested.
                if (!/^\s*:/.test(source.slice(match.index + match[0].length)))
                    references.push(match[1]);
            }
        }
        for (const reference of references) {
            if (!reference || /^(?:data:|blob:|#)/.test(reference)) continue;
            // Vite's mapDeps paths are relative to the app's HTML, whereas
            // module imports use the importing module as their base.
            const resolved =
                file.endsWith('.js') && reference.startsWith('assets/')
                    ? new URL(
                          reference,
                          file.startsWith('assets/')
                              ? host
                              : new URL(`${file.split('/')[0]}/`, `${origin}/`),
                      )
                    : new URL(reference, base);
            const local = assetPath(resolved);
            if (local !== null && !Object.hasOwn(files, local))
                throw new Error(
                    `Missing referenced asset: ${file} -> ${reference}`,
                );
            if (local !== null) pending.push(local);
        }
    }
    return files;
};

// Entrypoint-only recovery skips storage uploads. Check the regional CDN before
// making a document that depends on new shared bytes visible.
export async function verifyPublishedSharedAssets(runner, files, info, origin) {
    const host = new URL(info.resources.assetsHost.replace(/\/?$/, '/'), origin);
    const shared = Object.keys(files).filter(isSharedAsset);
    for (let offset = 0; offset < shared.length; offset += 12) {
        await Promise.all(shared.slice(offset, offset + 12).map(async (file) => {
            const url = new URL(file, host);
            const response = await runner.fetch(url, {
                headers: { Origin: origin },
                redirect: 'error',
                signal: AbortSignal.timeout(20000),
            });
            if (!response.ok || sha256(Buffer.from(await response.arrayBuffer())) !== files[file])
                throw new Error(`Missing or modified shared CDN asset: ${url}. Publish resources first.`);
        }));
    }
}

export const verifyLive = async (runner, dir, info, origin) => {
    const assets = new Map();
    for (const name of info.apps) {
        const file = path.posix.join(apps[name], 'index.html');
        const url = new URL(apps[name] ? `/${apps[name]}/` : '/', origin);
        url.searchParams.set('_atlos_release', randomUUID());
        const response = await runner.fetch(url, {
            headers: { 'Cache-Control': 'no-cache' },
            redirect: 'error',
            signal: AbortSignal.timeout(20000),
        });
        const html = Buffer.from(await response.arrayBuffer());
        const expected = await fs.readFile(path.join(dir, file), 'utf8');
        const normalize = name === 'layers' ? normalizeLayersHtml : normalizeLiveHtml;
        if (
            !response.ok ||
            !response.headers.get('content-type')?.includes('text/html') ||
            sha256(normalize(html.toString())) !== sha256(normalize(expected))
        )
            throw new Error(
                `Live entrypoint differs from the release snapshot: ${url.pathname}. Complete a full publish before publishing an app.`,
            );
        for (const tag of html
            .toString()
            .matchAll(/<(?:script|link)\b[^>]*>/gi)) {
            if (
                /^<link/i.test(tag[0]) &&
                !/\brel=["'](?:stylesheet|modulepreload)["']/i.test(tag[0])
            )
                continue;
            const reference = tag[0].match(
                /\b(?:src|href)=["']([^"']+)["']/i,
            )?.[1];
            if (!reference) continue;
            const assetUrl = new URL(reference, url);
            const host = new URL(
                `${info.resources.assetsHost.replace(/\/$/, '')}/`,
                origin,
            );
            let local;
            if (
                assetUrl.origin === host.origin &&
                assetUrl.pathname.startsWith(host.pathname)
            )
                local = decodeURIComponent(
                    assetUrl.pathname.slice(host.pathname.length),
                );
            else if (assetUrl.origin === new URL(origin).origin)
                local = decodeURIComponent(assetUrl.pathname.slice(1));
            else continue;
            if (assets.has(assetUrl.href)) continue;
            const canRedirect = info.target === 'cn' && name === 'layers' &&
                assetUrl.origin === url.origin && assetUrl.pathname.startsWith('/layer/assets/');
            assets.set(assetUrl.href, { assetUrl, canRedirect, host, local });
        }
    }
    // Reject a mismatched entry before fetching bundles. The apps share URLs,
    // so verify each unique dependency once, with bounded parallel requests.
    const queue = [...assets.values()];
    for (let offset = 0; offset < queue.length; offset += 8) {
        await Promise.all(queue.slice(offset, offset + 8).map(async ({ assetUrl, canRedirect, host, local }) => {
            const init = {
                headers: { 'Cache-Control': 'no-cache' },
                redirect: 'error',
                signal: AbortSignal.timeout(20000),
            };
            let result = await runner.fetch(assetUrl, canRedirect ? { ...init, redirect: 'manual' } : init);
            if (canRedirect && result.status >= 300 && result.status < 400) {
                const expected = new URL(assetUrl.pathname.slice(1) + assetUrl.search, host);
                if (result.headers.get('location') !== expected.href)
                    throw new Error(`Unexpected Layers CDN redirect: ${assetUrl.href}`);
                result = await runner.fetch(expected, init);
            }
            const type = result.headers.get('content-type') || '';
            if (
                !result.ok ||
                !(local.endsWith('.css')
                    ? type.includes('text/css')
                    : /javascript|ecmascript/.test(type)) ||
                sha256(Buffer.from(await result.arrayBuffer())) !==
                    (await hashFile(path.join(dir, local)))
            )
                throw new Error(
                    `Live asset is missing or differs from the release snapshot: ${assetUrl.href}`,
                );
        }));
    }
};

// The app receipt names only this build's dependencies. A standalone output
// directory may also contain shared files from earlier builds or other apps.
async function copySharedAssets(source, destination, files) {
    for (const [key, hash] of Object.entries(files)) {
        if (!matchesSharedDigest(key, hash))
            throw new Error(`Invalid shared asset key: ${key}`);
        const original = path.join(source, key);
        if (await hashFile(original) !== hash)
            throw new Error(`Modified shared asset: ${key}`);
        const output = path.join(destination, key);
        await fs.mkdir(path.dirname(output), { recursive: true });
        try {
            await fs.copyFile(original, output, constants.COPYFILE_EXCL);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (await hashFile(output) !== hash)
                throw new Error(`Immutable shared asset collision: ${key}`);
        }
    }
}

export async function collectAppSharedAssets(dir, name) {
    const appDir = path.join(dir, apps[name]);
    const shared = path.join(appDir, sharedDirectory);
    const files = {};
    try {
        for (const [file, hash] of Object.entries(await hashFiles(shared)))
            files[`${sharedDirectory}/${file}`] = hash;
    } catch (error) {
        if (error.code === 'ENOENT' && error.path === shared) return files;
        throw error;
    }
    await copySharedAssets(appDir, dir, files);
    await fs.rm(shared, { recursive: true });
    return files;
}

export const recordApp = async (dir, info, name) => {
    const appDir = path.join(dir, apps[name]);
    await writeJson(path.join(appDir, appReceipt), {
        ...info,
        app: name,
        files: await hashFiles(appDir),
    });
};

export const composeApp = async (runner, options, target, source, state) => {
    if (state?.status !== 'ready')
        throw new Error(
            'No successful full release baseline. Complete a full publish first.',
        );
    const saved = await localSnapshot(runner, target, options.channel);
    if (!saved) {
        throw new Error(
            'Published snapshot is missing on this host. Complete a full publish first.',
        );
    }
    const baseline = saved.directory;
    const info = await verifyArtifact(baseline, options, target);
    const tiles = await releaseTiles(runner, info);
    const baselineFiles = Object.assign(await hashFiles(baseline), tiles?.files);
    if (saved.id !== state.id || digest(baselineFiles) !== state.digest)
        throw new Error(
            'Published snapshot is stale or modified. Complete a full publish first.',
        );
    const resources = await resourceConfig(
        runner.root,
        runner.env,
        options,
        target,
    );
    if (JSON.stringify(resources) !== JSON.stringify(info.resources))
        throw new Error(
            'Baseline resource destination changed. Complete a full publish first.',
        );
    const appDir = path.join(source, apps[options.app]);
    const app = await json(path.join(appDir, appReceipt));
    if (
        app.app !== options.app ||
        app.target !== target ||
        app.channel !== options.channel ||
        app.sourceOnly ||
        JSON.stringify(app.resources) !== JSON.stringify(resources) ||
        digest(await hashFiles(appDir)) !== digest(app.files)
    )
        throw new Error(
            'App artifact is modified or has a different target/channel/resource destination. Rebuild the app.',
        );
    // These files are requested dynamically through the shared resource helper;
    // updating them requires a full release so the main site's contract stays intact.
    for (const [local, published] of [
        ['src/assets/images/emoji', 'assets/images/emoji'],
        ['src/assets/images/marker', 'assets/images/marker'],
        ['src/assets/images/item', 'assets/images/item'],
        ['src/assets/images/category', 'assets/images/category'],
        ['public/files/text', 'files/text'],
    ]) {
        const localDir = path.join(runner.root, local);
        if (
            !(await fs.stat(localDir).then(
                () => true,
                () => false,
            ))
        )
            continue;
        for (const [file, hash] of Object.entries(await hashFiles(localDir))) {
            if (baselineFiles[`${published}/${file}`] !== hash)
                throw new Error(
                    `Shared resource changed: ${published}/${file}. Complete a full publish first.`,
                );
        }
    }
    const shardDir = path.join(appDir, 'assets/fonts/shards');
    if (await fs.access(shardDir).then(() => true, () => false)) {
        for (const [file, hash] of Object.entries(await hashFiles(shardDir)))
            if (baselineFiles[`assets/fonts/shards/${file}`] !== hash)
                throw new Error(`Shared font changed: ${file}. Complete a full publish first.`);
    }
    const origin = await siteUrl(runner, options, target);
    await verifyLive(runner, baseline, info, origin);
    const work = path.join(
        runner.root,
        'dist',
        'releases',
        `${target}-${options.channel}-${randomUUID()}`,
    );
    await stageFiles(baseline, work);
    await fs.rm(path.join(work, snapshotReceipt), { force: true });
    const destination = path.join(work, apps[options.app]);
    // Keep old hashed chunks so already-open app sessions can finish loading them.
    // Reject collisions instead of changing bytes underneath an immutable URL.
    const previousAssets = await hashFiles(path.join(destination, 'assets'));
    const nextAssets = await hashFiles(path.join(appDir, 'assets'));
    for (const [file, hash] of Object.entries(nextAssets))
        if (previousAssets[file] && previousAssets[file] !== hash)
            throw new Error(`Immutable app asset collision: ${file}`);
    await fs.cp(appDir, destination, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
    });
    await fs.rm(path.join(destination, appReceipt), { force: true });
    await copySharedAssets(source, work, app.sharedAssets || {});
    const versions =
        info.appVersions ||
        Object.fromEntries(
            info.apps.map((name) => [
                name,
                {
                    source: info.source,
                    sourceDirty: info.sourceDirty,
                    builtAt: info.builtAt,
                },
            ]),
        );
    versions[options.app] = {
        source: app.source,
        sourceDirty: app.sourceDirty,
        builtAt: app.builtAt,
        sharedAssets: Object.keys(app.sharedAssets || {}),
    };
    await writeJson(path.join(work, receipt), {
        ...info,
        appVersions: versions,
    });
    // The publisher verifies the complete result and computes its inventory
    // once, after all entrypoint changes and before any remote write.
    return work;
};

export async function localSnapshot(runner, target, channel) {
    try {
        const published = await snapshotPath(runner, target, channel);
        const saved = await json(path.join(published, snapshotReceipt));
        // Older copies recorded only an id. A full inventory can now
        // describe either the default dist or a separate copy.
        const directory = saved.files && !saved.copied
            ? path.join(runner.root, 'dist', targets[target])
            : published;
        // A later build may already have replaced the default dist. Trust
        // its source for an older inventory only if the receipt still matches.
        if (!saved.source && saved.files?.[receipt]) {
            const bytes = await fs.readFile(path.join(directory, receipt)).catch(() => null);
            if (bytes && sha256(bytes) === saved.files[receipt]) {
                const { source, sourceDirty, appVersions } = JSON.parse(bytes);
                return { ...saved, directory, source, sourceDirty, appVersions };
            }
        }
        return { ...saved, directory };
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
}

// Only trust a local inventory tied to the last successful remote publication.
// Old snapshots and standalone app releases lack a full object inventory.
export async function previousInventory(runner, options, target, state) {
    if (state?.status !== 'ready' || options.reconcile || options.app) return;
    const saved = await localSnapshot(runner, target, options.channel);
    if (saved?.files && saved.id === state.id && saved.policy === state.policy &&
        saved.policy === runner.uploadPolicy && digest(saved.files) === state.digest) return saved.files;
}

export const saveSnapshot = async (runner, options, target, dir, id, files, info, tiles) => {
    const destination = await snapshotPath(runner, target, options.channel, true);
    const temporary = `${destination}-${randomUUID()}`;
    // The regular dist is already a complete site. Only materialize an independent
    // copy for composed apps and externally supplied, potentially temporary builds.
    const regular = !options.app && dir === path.join(runner.root, 'dist', targets[target]);
    const fingerprint = digest(files);
    if (regular) {
        await fs.mkdir(temporary);
    } else {
        await stageFiles(dir, temporary);
        if (digest(Object.assign(await hashFiles(temporary), tiles)) !== fingerprint)
            throw new Error('Release artifact changed while saving its snapshot. Complete a full publish again.');
    }
    await writeJson(path.join(temporary, snapshotReceipt), {
        id, source: info.source, sourceDirty: info.sourceDirty, appVersions: info.appVersions,
        ...(!regular && { copied: true }),
        ...(!options.app && { files, policy: runner.uploadPolicy }),
    });
    if (
        await fs.stat(destination).then(
            () => true,
            () => false,
        )
    )
        await fs.access(path.join(destination, snapshotReceipt));
    await fs.rm(destination, { recursive: true, force: true });
    await fs.rename(temporary, destination);
    return { status: 'ready', id, digest: fingerprint, policy: runner.uploadPolicy };
};
