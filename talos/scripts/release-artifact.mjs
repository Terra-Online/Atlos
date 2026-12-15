import fs from 'node:fs/promises';
import path from 'node:path';
import { readRegionArtifact } from './seo/region-artifact.mjs';
import { verifyArchiveImages } from './lib/archive-images.mjs';
import { joinCdnPath, resolveDeployPrefix } from './release-channel.js';

export const targets = { cn: 'oss', org: 'r2' };
export const apps = { main: '', intel: 'intel', 'user-hub': 'me', layers: 'layer' };
export const receipt = '.atlos-build.json';

const isWithin = (parent, child) => {
    const relative = path.relative(parent, child);
    return (
        relative === '' ||
        (relative !== '..' &&
            !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative))
    );
};
const realPath = async (file) => {
    try {
        return await fs.realpath(file);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return path.join(
            await realPath(path.dirname(file)),
            path.basename(file),
        );
    }
};

// Vite and Pages empty their destination. Inside the checkout, only dedicated
// output trees may be emptied; external paths must be empty or an existing artifact.
export const verifyOutput = async (root, directory, kind = 'build', ownedRoot = directory) => {
    const project = await realPath(root);
    const output = await realPath(directory);
    const allowed = path.join(
        project,
        kind === 'pages' ? '.pages-dist' : 'dist',
    );
    if (
        isWithin(output, project) ||
        (isWithin(project, output) &&
            (!isWithin(allowed, output) || output === allowed))
    ) {
        throw new Error(
            `Unsafe ${kind} output: ${directory}. Use a dedicated directory under ${allowed}.`,
        );
    }
    if (!isWithin(project, output)) {
        let entries;
        try {
            entries = await fs.readdir(output);
        } catch (error) {
            if (error.code === 'ENOENT') return;
            throw error;
        }
        const marker = kind === 'pages' ? '.atlos-pages.json' : receipt;
        // Nested app outputs belong to the verified artifact root, unless a
        // symlink resolves outside it. Check the real paths before trusting it.
        const owner = await realPath(ownedRoot);
        const owned = isWithin(owner, output) &&
            await fs.access(path.join(owner, marker)).then(() => true, () => false);
        if (entries.length && !entries.includes(marker) && !owned)
            throw new Error(
                `Refusing to empty an unrelated directory: ${directory}`,
            );
    }
};

export const resourceConfig = async (root, env, options, target) => {
    const storage = targets[target];
    const config = JSON.parse(
        await fs.readFile(
            path.join(
                root,
                'config',
                storage === 'r2' ? 'config.r2.json' : 'config.json',
            ),
            'utf8',
        ),
    );
    const build = config.web.build;
    const settings = {
        basePrefix: build[storage]?.prefix,
        target: storage,
        deployChannels: build.deployChannels,
    };
    const { prefix } = resolveDeployPrefix({
        ...settings,
        channel: options.channel,
        env,
    });
    if (options.channel === 'beta') {
        const production = resolveDeployPrefix({
            ...settings,
            channel: 'prod',
            env: {},
        }).prefix;
        const overriddenProduction = resolveDeployPrefix({
            ...settings,
            channel: 'prod',
            env: { ...env, DEPLOY_PREFIX: '' },
        }).prefix;
        if (prefix === production || prefix === overriddenProduction)
            throw new Error(
                'Beta resources resolve to the production prefix. Check channel configuration and DEPLOY_* overrides.',
            );
    }
    return {
        prefix,
        assetsHost: joinCdnPath(build.cdn, prefix),
        bucket: build[storage]?.bucket || '',
        endpoint: build[storage]?.endpoint || build[storage]?.region || '',
    };
};

export const verifyArtifact = async (dir, options, target) => {
    const info = JSON.parse(await fs.readFile(path.join(dir, receipt), 'utf8'));
    if (info.sourceOnly && !options.sourceOnly)
        throw new Error(
            'Source-only CI artifacts cannot be published. Rebuild with local assets.',
        );
    if (info.target !== target || info.channel !== options.channel)
        throw new Error(
            `Artifact target/channel mismatch in ${dir}. Rebuild for ${target}/${options.channel}.`,
        );
    const requiredApps = Object.keys(apps).filter(
        (name) => !options.skipIntel || name !== 'intel',
    );
    for (const name of requiredApps) {
        if (!info.apps?.includes(name))
            throw new Error(
                `Artifact is missing ${name}. Build the full site first.`,
            );
        await fs.access(path.join(dir, apps[name], 'index.html'));
        const assets = await fs.readdir(path.join(dir, apps[name], 'assets'));
        if (!assets.some((file) => file !== '.DS_Store')) throw new Error(`Empty ${name} assets in ${dir}`);
    }
    for (const source of ['clips', 'satellite']) {
        const manifest = path.join(dir, source, '_index/manifest.v1.json');
        const raw = await fs.readFile(manifest, 'utf8').catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (raw === null) continue;
        const { tileFiles } = JSON.parse(raw);
        if (tileFiles?.some((file) => file.split('/').includes('.DS_Store')))
            throw new Error(`Finder metadata in ${source} tile index. Rebuild the artifact before publishing.`);
    }
    if (!info.sourceOnly) {
        const regionDir = path.join(dir, 'layer/regions');
        const entries = await fs.readdir(regionDir, { withFileTypes: true });
        const versions = entries.filter((entry) => entry.isDirectory() && /^[a-f0-9]{16}$/.test(entry.name));
        // Old bundles infer Uint32 unconditionally when reading the unversioned URLs.
        for (const entry of entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))) {
            const json = await fs.readFile(path.join(regionDir, entry.name), 'utf8');
            if (/"indexType"\s*:\s*"u16"/.test(json))
                throw new Error('Unversioned Layers manifest contains Uint16 indices. Rebuild before publishing.');
        }
        if (versions.length) {
            for (const entry of versions) await fs.access(path.join(regionDir, entry.name, 'index.json'));
        } else await fs.access(path.join(regionDir, 'index.json'));
    }
    if (options.channel === 'prod') await fs.access(path.join(dir, 'sitemap.xml'));
    await readRegionArtifact(dir, options.channel);
    await fs.access(path.join(dir, 'robots.txt'));
    const points = await fs.readdir(
        path.join(dir, 'seo/points', targets[target]),
    );
    if (!points.some((file) => /^[0-9A-Za-z]{7}\.html$/.test(file)))
        throw new Error(`No SEO point pages in ${dir}`);
    // Recovery can publish complete artifacts built before archive illustrations were converted.
    if (info.archiveWebp) await verifyArchiveImages(dir);
    return info;
};
