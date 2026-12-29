// Local-only, content-addressed delivery for a verified OEM preview or oem-web release.
// No credentials, uploads, mutable pointers, source rewrites or directory walks.
import { createHash, hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
    mkdir,
    mkdtemp,
    open,
    readFile,
    realpath,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, constants, zstdDecompressSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import {
    regionCatalog,
    regionLayout,
    regionMetadata,
    regionFolder,
} from '../src/services/noclip/regionDelivery.ts';
import { joinCatalogs, selectScene } from './world-scene.mjs';
import { OPENING_PAGE_SIZE, openingPage, packIndex } from '../apps/world/src/services/edition.ts';
import overviewHints from './world-overviews.json' with { type: 'json' };

const packer = new URL('../.cache/noclip/apps/noclip/packer/', import.meta.url);
const load = createRequire(new URL('package.json', packer));
const importer = (command) =>
    import(new URL('src/commands/' + command + '.ts', packer));
const sha = (data) => hash('sha256', data);
const MiB = 1024 * 1024;
const defaultRange = 192 * MiB;
const maxPart = 4 * MiB;
const control = 'public, max-age=31536000, immutable, no-transform';
const binary = 'application/octet-stream';
const compress = (data) =>
    brotliCompressSync(data, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
    });
const json = (value) => Buffer.from(JSON.stringify(value));

// Pack small neighbouring members together, not equal-sized blind cuts through
// sparse textures. A very large member may span bounded, consecutive objects.
// Lengths cover the *entire* logical archive, including header and alignment.
export function partition(size, starts, target = 16 * 1024) {
    if (
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > 0xffffffff ||
        !Number.isSafeInteger(target) ||
        target < 1 ||
        target > maxPart
    )
        throw new Error('Invalid archive or part target');
    const lengths = [];
    let start = 0;
    let previous = 0;
    for (const next of [...starts, size]) {
        if (!Number.isSafeInteger(next) || next <= previous || next > size)
            throw new Error('Invalid member boundary');
        if (
            previous > start &&
            (next - start > target || previous === starts[0])
        ) {
            lengths.push(previous - start);
            start = previous;
        }
        while (next - start > maxPart) {
            lengths.push(maxPart);
            start += maxPart;
        }
        previous = next;
    }
    lengths.push(size - start);
    return lengths;
}

export function rangeParts(size, target = defaultRange) {
    if (
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > 0xffffffff ||
        !Number.isSafeInteger(target) ||
        target < MiB ||
        target > 256 * MiB
    )
        throw new Error('Invalid Range shard: use 1–256 MiB');
    return Array.from({ length: Math.ceil(size / target) }, (_, i) =>
        Math.min(target, size - i * target),
    );
}

async function archivePlan(path, size, starts, target, mode) {
    const stream = (await open(path, 'r')).createReadStream({
        highWaterMark: MiB,
    });
    const digest = createHash('sha256');
    let bytes = 0;
    for await (const chunk of stream) {
        digest.update(chunk);
        bytes += chunk.length;
    }
    if (size !== bytes) throw new Error('Archive changed: ' + path);
    return {
        digest: digest.digest('hex'),
        lengths:
            mode === 'range'
                ? rangeParts(bytes, target)
                : partition(bytes, starts, target),
    };
}

// A recipe avoids duplicating tens of GiB during profiling. Materialization
// verifies every archive again; only public/ is an object-store input.
export async function materialize(input, output, plan) {
    const root = await realpath(input);
    if (plan.mount !== undefined) regionCatalog(plan.mount);
    for (const [digest, { file, lengths, folder: name }] of Object.entries(
        plan.archives,
    )) {
        if (
            !/^[a-f0-9]{64}$/.test(digest) ||
            !Array.isArray(lengths) ||
            !lengths.length ||
            lengths.some(
                (length) =>
                    !Number.isSafeInteger(length) ||
                    length <= 0 ||
                    length > 256 * MiB,
            )
        )
            throw new Error('Invalid archive recipe');
        const path = await localFile(root, file);
        const folder = plan.mount
            ? join(output, 'public', plan.mount, regionFolder(name))
            : join(output, 'public', 'objects', digest);
        await mkdir(folder, { recursive: true });
        const hasher = createHash('sha256');
        const handle = await open(path, 'r');
        let start = 0;
        try {
            for (const [index, length] of lengths.entries()) {
                const chunk = Buffer.allocUnsafe(Math.min(length, 4 * MiB));
                const result = await open(
                    join(
                        folder,
                        plan.mount
                            ? index + '.bin'
                            : start + '-' + length + '.bin',
                    ),
                    'wx',
                );
                try {
                    let at = 0;
                    while (at < length) {
                        const { bytesRead } = await handle.read(
                            chunk,
                            0,
                            Math.min(chunk.length, length - at),
                            start + at,
                        );
                        if (!bytesRead)
                            throw new Error('Truncated archive: ' + file);
                        const data = chunk.subarray(0, bytesRead);
                        hasher.update(data);
                        await result.writeFile(data);
                        at += bytesRead;
                    }
                } finally {
                    await result.close();
                }
                start += length;
            }
            if (
                (await handle.stat()).size !== start ||
                hasher.digest('hex') !== digest
            )
                throw new Error('Source changed while staging: ' + file);
        } finally {
            await handle.close();
        }
    }
}

export async function localFile(root, file) {
    if (!/^[\w./-]+$/.test(file) || file.startsWith('/') || file.includes('..'))
        throw new Error('Unsafe release path');
    const path = await realpath(join(root, file));
    if (!path.startsWith(root + sep) || !(await stat(path)).isFile())
        throw new Error('Expected a release file: ' + file);
    return path;
}

// Resolve the existing ancestor before creating directories. The two arguments
// may reach the same tree through different symlinks (e.g. /var on macOS).
async function stagingPath(root, destination) {
    const output = resolve(destination);
    let ancestor = output;
    for (;;) {
        try {
            const path = join(await realpath(ancestor), relative(ancestor, output));
            if (path === root || path.startsWith(root + sep))
                throw new Error('Use a fresh destination outside the source release');
            return path;
        } catch (error) {
            const parent = dirname(ancestor);
            if (error.code !== 'ENOENT' || parent === ancestor) throw error;
            ancestor = parent;
        }
    }
}

export async function buildDelivery(
    input,
    destination,
    {
        mode = 'range',
        target = mode === 'range' ? defaultRange : 16 * 1024,
        write = false,
        scene: onlyScene,
        mount,
        flattenLayers = false,
        compactMaterials = false,
    } = {},
) {
    if (compactMaterials && (onlyScene !== 'map01' || !flattenLayers))
        throw new Error('Compact materials require --scene map01 and --flatten-layers');
    if (mount !== undefined) {
        regionCatalog(mount);
        if (!onlyScene || !write || mode !== 'range')
            throw new Error(
                'Named editions require --scene, --materialize and range mode',
            );
    }
    if (flattenLayers && (!onlyScene || !write))
        throw new Error('Flattening requires --scene and --materialize');
    if (mode !== 'parts' && mode !== 'range')
        throw new Error('Choose parts or range');
    if (mode === 'range') rangeParts(1, target);
    else partition(1, [], target);
    const root = await realpath(input);
    const output = await stagingPath(root, destination);
    const { run: check } = await importer('oem-check');
    const original = await readFile(await localFile(root, 'index.json'));
    const source = JSON.parse(original);
    if (
        source.release !== basename(root) ||
        !/^[a-f0-9]{16}$/.test(source.release) ||
        source.framing?.version !== 7 ||
        'delivery' in source
    )
        throw new Error('Select the original, pinned v7 release directory');
    await check([root]);
    const { catalog, companions } =
        onlyScene === undefined
            ? { catalog: source, companions: new Map() }
            : await selectScene(source, onlyScene, async (file) =>
                  JSON.parse(
                      await readFile(await localFile(root, file), 'utf8'),
                  ),
              );
    if (mount) checkRegion(mount, companions.get(catalog.navigation));
    await mkdir(dirname(output), { recursive: true });
    await mkdir(output);
    const options = {
        mode,
        target,
        write,
        mount,
        sourceCatalog: sha(original),
    };
    if (!flattenLayers)
        return writeDelivery(root, output, catalog, companions, options);

    // Project first so the web packer never pools assets from excluded scenes.
    // Its archives exist only until the verified Range objects have been written.
    const staging = await mkdtemp(join(output, '.web-'));
    try {
        const { packWeb } = await importer('oem-web');
        const { destination: web } = await packWeb(
            root,
            staging,
            catalog,
            async (path) => companions.get(path),
            true,
            compactMaterials,
        );
        await check([web]);
        const packed = JSON.parse(await readFile(join(web, 'index.json')));
        return await writeDelivery(web, output, packed, new Map(), options);
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

async function readEdition(root, destination, mount, shared) {
    const receipt = JSON.parse(await readFile(join(root, 'receipt.json'), 'utf8'));
    const file = regionCatalog(receipt.mount);
    const region = receipt.mount.split('/')[0];
    if (mount === receipt.mount || (shared ? region === 'Shared' : mount.split('/')[0] !== region))
        throw new Error('Use a fresh edition of the same region');
    const output = await stagingPath(root, destination);
    const verified = await verifyDelivery('/' + file, root);
    if (!verified.materialized || verified.mode !== 'range')
        throw new Error('Repacking requires materialized range data');
    const original = await readFile(join(root, 'public', file));
    if (sha(original) !== verified.catalogSha256) throw new Error('Changed input: ' + file);
    const { delivery, ...catalog } = JSON.parse(brotliDecompressSync(original));
    const { isCatalog } = await import(load.resolve('@endfield/noclip-format/oem'));
    if (!isCatalog(catalog) || !/^[0-9a-f]{16}$/.test(catalog.release) || catalog.release !== verified.release)
        throw new Error('Invalid input release');
    return {
        output,
        from: join(root, 'public', receipt.mount),
        digest: verified.catalogSha256,
        catalog,
        delivery,
    };
}

async function restoreEdition({ catalog, delivery, from }, source, restored, release) {
    const multiple = Object.keys(catalog.packages).length > 1;
    const { isNavigation, matchesNavigation } = await import(load.resolve('@endfield/noclip-format/navigation'));
    let navigation;
    for (const [key, digest] of Object.entries(delivery.files)) {
        const encoded = await readFile(await localFile(from, regionMetadata(key, multiple)));
        if (sha(encoded) !== digest) throw new Error('Changed input: ' + key);
        const path = join(source, key);
        let decoded = brotliDecompressSync(encoded);
        if (key === catalog.navigation) {
            navigation = JSON.parse(decoded);
            if (!isNavigation(navigation) || !matchesNavigation(navigation, catalog))
                throw new Error('Invalid input navigation');
            continue;
        }
        if (key.endsWith('.json') && release !== catalog.release) {
            const data = JSON.parse(decoded);
            if (data.release !== catalog.release) throw new Error('Mismatched partition: ' + key);
            decoded = json({ ...data, release });
        }
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, decoded, { flag: 'wx' });
        if (key.endsWith('.czar')) await writeFile(path + '.br', encoded, { flag: 'wx' });
    }
    if (!navigation) throw new Error('Missing scene navigation');
    for (const [pack, digest] of Object.entries(delivery.layouts)) {
        const encoded = await readFile(await localFile(from, regionLayout(pack, multiple)));
        if (sha(encoded) !== digest) throw new Error('Changed layout: ' + pack);
        for (const [key, row] of Object.entries(JSON.parse(brotliDecompressSync(encoded)))) {
            if (!/^packages\/(?:shared|\w+\/(?:shards|assets|irradiance))\/[\w.-]+\.czar$/.test(key))
                throw new Error('Unexpected archive path: ' + key);
            if (restored.has(key)) {
                if (restored.get(key) !== row.digest) throw new Error('Inconsistent shared archive: ' + key);
                continue;
            }
            const path = join(source, key);
            await mkdir(dirname(path), { recursive: true });
            const folder = regionFolder(row.folder);
            const handle = await open(path, 'wx');
            const hasher = createHash('sha256');
            try {
                for (const [i, length] of row.lengths.entries()) {
                    const part = await localFile(from, folder + '/' + i + '.bin');
                    let bytes = 0;
                    for await (const chunk of createReadStream(part, { highWaterMark: MiB })) {
                        hasher.update(chunk);
                        bytes += chunk.length;
                        await handle.writeFile(chunk);
                    }
                    if (bytes !== length) throw new Error('Changed shard: ' + part);
                }
            } finally {
                await handle.close();
            }
            if (hasher.digest('hex') !== row.digest) throw new Error('Changed archive: ' + key);
            restored.set(key, row.digest);
        }
    }
    return navigation;
}

// Reassemble verified web editions in private staging. Pooling by member hash
// across all scenes gives a shared archive one address and one browser cache key.
export async function repackDelivery(input, destination, mount, cache) {
    regionCatalog(mount);
    const paths = Array.isArray(input) ? input : [input];
    if (paths.length === 0 || (paths.length > 1 && !mount.startsWith('Shared/')))
        throw new Error('Multiple input editions require --mount Shared/vN');
    const inputs = [];
    for (const path of paths)
        inputs.push(await readEdition(await realpath(path), destination, mount, paths.length > 1));
    const sourceCatalog = inputs.length === 1 ? inputs[0].digest : sha(json(inputs.map((part) => part.digest)));
    const catalog = inputs.length === 1
        ? inputs[0].catalog
        : joinCatalogs(inputs.map((part) => part.catalog), sourceCatalog.slice(0, 16));
    const { run: check } = await importer('oem-check');
    const { packWeb } = await importer('oem-web');
    const { output } = inputs[0];
    if (inputs.some((part) => part.output !== output))
        throw new Error('Repack destination changed during verification');
    await mkdir(dirname(output), { recursive: true });
    await mkdir(output);
    const scratch = await mkdtemp(join(output, '.repack-'));
    try {
        const source = join(scratch, catalog.release);
        await mkdir(source);
        await writeFile(join(source, 'index.json'), json(catalog), { flag: 'wx' });
        const restored = new Map();
        const maps = [];
        for (const entry of inputs)
            maps.push(await restoreEdition(entry, source, restored, catalog.release));
        const navigation = {
            ...maps[0],
            release: catalog.release,
            generations: Object.assign({}, ...maps.map((map) => map.generations)),
            routes: maps.flatMap((map) => map.routes),
        };
        checkRegion(mount, navigation);
        await writeFile(join(source, catalog.navigation), json(navigation), { flag: 'wx' });
        await check([source]);
        const read = async (key) => JSON.parse(await readFile(await localFile(source, key), 'utf8'));
        const { destination: web } = await packWeb(source, scratch, catalog, read, false, false, { cache });
        await check([web]);
        // Release the temporary input before materializing up to another
        // whole copy. All input editions remain outside this private scratch.
        await rm(source, { recursive: true });
        const next = JSON.parse(await readFile(join(web, 'index.json'), 'utf8'));
        return await writeDelivery(web, output, next, new Map(), {
            mount, mode: 'range', target: defaultRange, write: true, sourceCatalog,
        });
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}

async function writeDelivery(
    root,
    output,
    catalog,
    companions,
    { mode, target, write, mount, sourceCatalog },
) {
    const { readCore } = await importer('oem');
    const { checkBoot } = await importer('oem-boot');
    const { openArchive } = await import(load.resolve('@mary-ext/czar'));
    const { fromFileHandle } = await import(
        load.resolve('@mary-ext/czar/node')
    );
    const { webArchivePath, AUTHORED_AVIF } = await import(
        load.resolve('@endfield/noclip-format/manifest')
    );
    const { layerKinds } = await import(
        load.resolve('@endfield/noclip-format/colour-layer')
    );
    const multiple = Object.keys(catalog.packages).length > 1;
    const plan = {
        version: mount ? 2 : 1,
        mount,
        release: catalog.release,
        source: catalog.source,
        sourceCatalog,
        cacheControl: control,
        chunkType: binary,
        metadata: {},
        archives: {},
    };
    const files = {};
    const object = async (bytes, type, file) => {
        if (!bytes.length || bytes.length > 100_000_000)
            throw new Error('Metadata size outside CDN limits');
        const digest = sha(bytes);
        const key = mount ? mount + '/' + file : 'objects/' + digest + '.bin';
        if (mount && plan.metadata[key])
            throw new Error('Duplicate region metadata: ' + key);
        if (!plan.metadata[key]) {
            await mkdir(dirname(join(output, 'public', key)), {
                recursive: true,
            });
            await writeFile(join(output, 'public', key), bytes, { flag: 'wx' });
            plan.metadata[key] = { type, encoding: 'br', length: bytes.length };
        }
        return digest;
    };
    const metadata = async (file, expected) => {
        const plain = companions.has(file)
            ? json(companions.get(file))
            : await readFile(await localFile(root, file));
        if (expected && sha(plain) !== expected)
            throw new Error('Package changed: ' + file);
        const body = expected
            ? await readFile(await localFile(root, file + '.br'))
            : compress(plain);
        if (!brotliDecompressSync(body).equals(plain))
            throw new Error('Brotli mismatch: ' + file);
        files[file] = await object(
            body,
            expected ? binary : 'application/json',
            mount && regionMetadata(file, multiple),
        );
    };
    for (const file of [
        ...new Set(
            [...Object.values(catalog.files), catalog.navigation].filter(
                Boolean,
            ),
        ),
    ])
        await metadata(file);

    const layout = {};
    const layouts = {};
    const avifRequired = [];
    let pool = 0;
    for (const [scene, pack] of Object.entries(catalog.packages)) {
        if (
            !/^\w+$/.test(scene) ||
            pack.path !== 'packages/' + scene + '/' ||
            !pack.bootSha256 ||
            !pack.coreSha256
        )
            throw new Error('Unpinned package: ' + scene);
        const dir = join(root, pack.path);
        await metadata(pack.path + 'core.czar', pack.coreSha256);
        await metadata(pack.path + 'boot.czar', pack.bootSha256);
        const core = await readCore(dir);
        if (core.requiredFeatures?.includes(AUTHORED_AVIF))
            avifRequired.push(scene);
        const { info } = await checkBoot(dir, pack.coreSha256, pack.bootSha256);
        const extras = [
            info.layer,
            info.clothPages,
            ...layerKinds.map((kind) => info[kind]),
        ].filter(Boolean);
        const addressTable = {};
        for (const archive of [
            ...core.archives.filter((a) => a.role !== 'core'),
            ...extras,
        ]) {
            const file = relative(
                root,
                resolve(dir, webArchivePath(archive.name)),
            );
            if (layout[file]) {
                if (layout[file].size !== archive.size)
                    throw new Error('Shared archive mismatch');
                addressTable[file] = layout[file];
                continue;
            }
            const path = await localFile(root, file);
            const handle = await open(path, 'r');
            let starts;
            try {
                const reader = await fromFileHandle(handle);
                if (reader.length !== archive.size)
                    throw new Error('Invalid archive: ' + file);
                starts =
                    mode === 'range'
                        ? []
                        : archive === info.clothPages
                          ? archive.groups.map((g) => g.offset).filter(Boolean)
                          : (await openArchive(reader)).files.map(
                                (entry) => entry.position,
                            );
            } finally {
                await handle.close();
            }
            const { digest, lengths } = await archivePlan(
                path,
                archive.size,
                starts,
                target,
                mode,
            );
            // Keep cell coordinates readable. Number other archives in
            // manifest order, never in request or filesystem order.
            const spatial =
                /\/(irradiance|shards)\/([-\d_]+)-[a-f0-9]+\.czar$/.exec(file);
            const folder =
                mount &&
                (plan.archives[digest]?.folder ??
                    (spatial
                        ? (spatial[1] === 'irradiance' ? 'light/' : 'cells/') +
                          (multiple ? scene + '_' : '') +
                          spatial[2]
                        : 'assets/' + ++pool));
            addressTable[file] = layout[file] = {
                digest,
                folder,
                size: archive.size,
                lengths,
            };
            plan.archives[digest] ??= { file, lengths, folder };
        }
        layouts[pack.path] = await object(
            compress(json(addressTable)),
            'application/json',
            mount && regionLayout(pack.path, multiple),
        );
    }
    const delivery = { version: mount ? 3 : 2, mount, mode, files, layouts };
    const body = compress(json({ ...catalog, delivery }));
    if (body.length > 100_000_000) throw new Error('Catalog exceeds 100 MB');
    const key = mount
        ? regionCatalog(mount)
        : 'releases/' + catalog.release + '/index-' + sha(body) + '.bin';
    const path = join(output, 'public', key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body, { flag: 'wx' });
    plan.metadata[key] = {
        type: 'application/json',
        encoding: 'br',
        length: body.length,
    };
    const lengths = Object.values(plan.archives).flatMap((a) => a.lengths);
    if (write) await materialize(root, output, plan);
    const layoutSizes = Object.fromEntries(
        Object.entries(layouts).map(([path, digest]) => [
            path,
            plan.metadata[
                mount ? mount + '/' + regionLayout(path, multiple) : 'objects/' + digest + '.bin'
            ].length,
        ]),
    );
    const receipt = {
        catalog: key,
        ...(mount && { mount, catalogSha256: sha(body) }),
        release: catalog.release,
        source: catalog.source,
        sourceCatalog: plan.sourceCatalog,
        avifRequired,
        mode,
        target,
        materialized: write,
        logicalArchives: Object.keys(layout).length,
        objects: lengths.length + Object.keys(plan.metadata).length,
        bytes:
            lengths.reduce((total, n) => total + n, 0) +
            Object.values(plan.metadata).reduce(
                (total, x) => total + x.length,
                0,
            ),
        largest: lengths.reduce(
            (max, n) => Math.max(max, n),
            Math.max(...Object.values(plan.metadata).map((x) => x.length)),
        ),
        layoutBytes: Object.values(layoutSizes).reduce(
            (total, bytes) => total + bytes,
            0,
        ),
        maxLayoutBytes: Math.max(...Object.values(layoutSizes)),
        layoutSizes,
    };
    await writeFile(join(output, 'plan.json'), json(plan), { flag: 'wx' });
    await writeFile(
        join(output, 'receipt.json'),
        JSON.stringify(receipt, null, 2) + '\n',
        { flag: 'wx' },
    );
    return receipt;
}

function checkRegion(mount, navigation) {
    const region = mount.split('/')[0];
    if (region === 'Shared') {
        const regions = new Set(navigation?.routes?.map((route) => route.region));
        if (regions.size < 2 || [...regions].some((name) =>
            typeof name !== 'string' || name === 'Shared' || !/^[A-Za-z][\w-]*$/.test(name)))
            throw new Error('Shared delivery requires multiple named regions');
        return;
    }
    if (
        !navigation?.routes?.length ||
        !navigation.routes.every((route) => route.region === region)
    )
        throw new Error('Region does not match scene navigation: ' + region);
}

// Clean URLs carry no archive digest. Reassemble the hash in order from
// the staged shards so a partial copy or a same-size stale file fails closed.
async function verifyRegionArchives(root, encoded, checked) {
    const rows = Object.values(JSON.parse(brotliDecompressSync(encoded)));
    if (!rows.length) throw new Error('Missing regional archives');
    for (const row of rows) {
        const folder = regionFolder(row.folder);
        if (checked.has(folder)) {
            const previous = checked.get(folder);
            if (previous.digest !== row.digest || previous.size !== row.size ||
                previous.lengths.length !== row.lengths.length ||
                previous.lengths.some((n, i) => n !== row.lengths[i]))
                throw new Error('Conflicting regional archive: ' + folder);
            continue;
        }
        const hasher = createHash('sha256');
        let size = 0;
        for (const [index, length] of row.lengths.entries()) {
            const file = await localFile(root, folder + '/' + index + '.bin');
            let bytes = 0;
            for await (const chunk of createReadStream(file, {
                highWaterMark: MiB,
            })) {
                hasher.update(chunk);
                bytes += chunk.length;
            }
            if (bytes !== length)
                throw new Error('Invalid shard size: ' + file);
            size += bytes;
        }
        if (!size || size !== row.size || hasher.digest('hex') !== row.digest)
            throw new Error('Invalid regional archive: ' + folder);
        checked.set(folder, row);
    }
}

// The local receipt is private and never part of the public object set.
// A local HTTP review can use a virtual plan. A production build cannot.
export async function verifyDelivery(url, directory) {
    const catalog = new URL(url, 'http://localhost/');
    if (catalog.search || catalog.hash || catalog.username || catalog.password)
        throw new Error('World catalogs must use stable public URLs');
    const named = /\/[A-Za-z][\w-]*\/v[1-9]\d*\/index\.json$/.test(
        catalog.pathname,
    );
    if (!named && !catalog.pathname.endsWith('.bin') && !directory) return;
    if (!directory)
        throw new Error(
            'Set WORLD_DELIVERY_DIRECTORY to the verified CDN output',
        );
    const dir = await realpath(directory);
    const receipt = JSON.parse(
        await readFile(join(dir, 'receipt.json'), 'utf8'),
    );
    const match = /^releases\/([0-9a-f]{16})\/index-([0-9a-f]{64})\.bin$/.exec(
        receipt.catalog,
    );
    if (
        !catalog.pathname.endsWith('/' + receipt.catalog) ||
        (named
            ? receipt.catalog !== regionCatalog(receipt.mount)
            : !match || receipt.release !== match[1])
    )
        throw new Error('CDN catalog URL and release receipt disagree');
    if (catalog.protocol === 'https:' && !receipt.materialized)
        throw new Error('A delivery plan is not a staged production release');
    const body = await readFile(join(dir, 'public', receipt.catalog));
    if (sha(body) !== (named ? receipt.catalogSha256 : match[2]))
        throw new Error('CDN catalog changed after staging');
    const data = JSON.parse(brotliDecompressSync(body));
    const delivery = data.delivery;
    const isDigest = (value) =>
        typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    const v1 = !named && delivery?.version === 1 && isDigest(delivery.layout);
    const paths = Object.values(data.packages ?? {}).map((pack) => pack?.path);
    const perScene =
        (named
            ? delivery?.version === 3 &&
              delivery.mount === receipt.mount &&
              delivery.mode === 'range'
            : delivery?.version === 2) &&
        paths.length > 0 &&
        Object.keys(delivery.layouts ?? {}).length === paths.length &&
        paths.every(
            (path) =>
                typeof path === 'string' &&
                Object.hasOwn(delivery.layouts, path) &&
                isDigest(delivery.layouts[path]),
        );
    if (
        data.release !== receipt.release ||
        delivery?.mode !== receipt.mode ||
        data.source?.buildGuid !== receipt.source?.buildGuid ||
        data.source?.contentHash !== receipt.source?.contentHash ||
        (!v1 && !perScene)
    )
        throw new Error('CDN source, layout or profile mismatch');
    const multiple = paths.length > 1;
    const checked = new Map();
    const root = join(dir, 'public', named ? receipt.mount : 'objects');
    const layouts = v1 ? [['', delivery.layout]] : Object.entries(delivery.layouts);
    for (const [path, digest] of layouts) {
        const bytes = await readFile(
            join(root, named ? regionLayout(path, multiple) : digest + '.bin'),
        );
        if (sha(bytes) !== digest)
            throw new Error('CDN source, layout or profile mismatch');
        if (named) await verifyRegionArchives(root, bytes, checked);
    }
    if (named) {
        for (const [file, digest] of Object.entries(delivery.files)) {
            const bytes = await readFile(join(root, regionMetadata(file, multiple)));
            if (sha(bytes) !== digest)
                throw new Error('CDN metadata mismatch: ' + file);
            if (file === data.navigation)
                checkRegion(
                    receipt.mount,
                    JSON.parse(brotliDecompressSync(bytes)),
                );
        }
        if (!Object.hasOwn(delivery.files, data.navigation))
            throw new Error('Missing scene navigation');
    }
    const tables = v1
        ? { layout: delivery.layout }
        : { layouts: delivery.layouts };
    return {
        release: receipt.release,
        mode: receipt.mode,
        source: receipt.source,
        sourceCatalog: receipt.sourceCatalog,
        ...tables,
        ...(named && {
            mount: receipt.mount,
            catalogSha256: receipt.catalogSha256,
        }),
        materialized: receipt.materialized,
    };
}

async function nearbyPlans(root, data, pack, manifest, core, blobs, parts, paths, tails) {
    const encoded = await readFile(join(root, regionLayout(pack.path, Object.keys(data.packages).length > 1)));
    if (sha(encoded) !== data.delivery.layouts[pack.path]) throw new Error('Unbound opening layout');
    const layout = JSON.parse(brotliDecompressSync(encoded));
    const { openingGeometry } = await importer('web-layout');
    const members = new Map();
    for (const path of [paths.chains, paths.geometries, paths.tree, paths.materials, paths.environment])
        members.set(path, await core.get(path).bytes());
    const local = new Map();
    const offset = core.files[0].position;
    for (const file of core.files) {
        if (file.path.startsWith('blobs/')) local.set(file.position - offset, await file.bytes());
    }
    return openingGeometry({ manifest, blobs, members, core: local }, parts, async (name) => {
        const row = layout[pack.path + name];
        const folder = regionFolder(row.folder);
        const chunks = [];
        for (const [id, size] of row.lengths.entries()) {
            const chunk = await readFile(await localFile(root, folder + '/' + id + '.bin'));
            if (chunk.length !== size) throw new Error('Incomplete opening shard: ' + name);
            chunks.push(chunk);
        }
        const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        if (sha(bytes) !== row.digest) throw new Error('Changed opening shard: ' + name);
        return bytes;
    }, tails);
}

// Organize visible members for points and area entrances. The viewer still validates
// and opens the pinned boot, and never depends on a hint for correctness.
export async function openingRanges(editions, directories) {
    const files = new Map();
    for (const [i, edition] of editions.entries()) {
        const data = edition.index?.data;
        if (data?.delivery?.version !== 3 || !data.delivery.mount.startsWith('Shared/')) continue;
        const root = join(directories[i], 'public', data.delivery.mount);
        const multiple = Object.keys(data.packages).length > 1;
        const read = async file => {
            const bytes = await readFile(join(root, regionMetadata(file, multiple)));
            if (sha(bytes) !== data.delivery.files[file]) throw new Error('Changed opening input: ' + file);
            return brotliDecompressSync(bytes);
        };
        const { openArchive, fromUint8Array } = await import(load.resolve('@mary-ext/czar'));
        const { CORE_PATHS } = await import(load.resolve('@endfield/noclip-format/manifest'));
        const { decodeBlobTable } = await import(load.resolve('@endfield/noclip-format/blob-table'));
        const { decodeTextureTable } = await import(load.resolve('@endfield/noclip-format/texture-table'));
        const { TEXTURE_FORMATS } = await import(load.resolve('@endfield/noclip-format/textures'));
        const { BlobKind } = await import(load.resolve('@endfield/noclip-format/blobs'));
        const { validFocus } = await import(load.resolve('@endfield/noclip-format/oem'));
        const views = new Map();
        for (const [area, { scene, level, generation, focus }] of Object.entries(overviewHints)) {
            if (!data.files[area] || data.packages[scene]?.generation !== generation) continue;
            (edition.overviews ??= {})[area] = { scene, level, focus };
            if (!views.has(scene)) views.set(scene, []);
            views.get(scene).push(focus);
        }
        const partitions = [];
        for (const file of new Set(Object.values(data.files))) {
            const part = JSON.parse(await read(file));
            partitions.push(part);
            for (const point of part.points) {
                if (point.view?.focus?.length && !views.has(point.scene)) views.set(point.scene, []);
            }
        }
        for (const [scene, lists] of views) {
            const pack = data.packages[scene];
            const bytes = await read(pack.path + 'core.czar');
            if (sha(bytes) !== pack.coreSha256) throw new Error('Unbound opening archive: ' + scene);
            const core = await openArchive(fromUint8Array(bytes));
            const manifest = JSON.parse(zstdDecompressSync(await core.get(CORE_PATHS.manifest).bytes()));
            const { archives } = manifest;
            const blobs = decodeBlobTable(await core.get(CORE_PATHS.blobs).bytes());
            const textures = decodeTextureTable(zstdDecompressSync(await core.get(CORE_PATHS.textures).bytes()));
            // Only independent, aligned BC tails are safe to read before the
            // first material pass. The viewer checks BC support separately.
            const tails = new Set();
            const surfaces = new Map();
            for (let n = 0; n < textures.count; n++) {
                if (!textures.pieceCount(n)) continue;
                const entry = textures.entry(n);
                if (entry?.status !== 'ready' || entry.kind !== '2d') continue;
                const format = TEXTURE_FORMATS[entry.format];
                if (format?.blockWidth > 1 && entry.width % format.blockWidth === 0 &&
                    entry.height % format.blockHeight === 0) {
                    const id = textures.pieceBlob(n, 0);
                    tails.add(id);
                    if (blobs[id].length <= 64 * 1024) surfaces.set(n, id);
                }
            }
            const build = (lists, nearby, focus) => {
                const groups = new Map();
                const ids = new Set();
                for (const list of lists) {
                    if (!validFocus(list, blobs)) throw new Error('Invalid opening view: ' + scene);
                    for (const id of list) ids.add(id);
                }
                for (const list of Object.values(nearby ?? {}))
                    for (const id of list) ids.add(id);
                for (const id of ids) {
                    const { kind, archive, offset, length } = blobs[id];
                    const info = archives[archive];
                    if (info.role === 'core' || (kind === BlobKind.Texture && !tails.has(id))) continue;
                    if (!groups.has(archive)) groups.set(archive, [info.name, info.size, []]);
                    const group = groups.get(archive);
                    const entries = kind === BlobKind.Texture ? (group[3] ??= []) : group[2];
                    entries.push(id, info.dataOffset + offset, length);
                }
                if (!groups.size && !focus) return;
                return json({ generation: pack.generation, groups: [...groups.values()], nearby, focus });
            };
            const area = build(lists);
            if (area) {
                const name = 'assets/opening-' + sha(area).slice(0, 20) + '.json';
                files.set(name, area);
                (edition.openings ??= {})[scene] = name;
            }

            // One short page per run of IDs. Nearby points share the member
            // address table without making a single visit read the entire scene.
            const parts = partitions.filter(part => part.points.some(p => p.scene === scene));
            const plans = await nearbyPlans(root, data, pack, manifest, core, blobs, parts, CORE_PATHS, surfaces);
            const points = new Map(parts.flatMap(part => part.points)
                .filter(p => p.scene === scene && p.view?.focus?.length)
                .map(p => [p.id, p]));
            for (const group of edition.index.groups) {
                if (group[1] !== scene) continue;
                let id = 0;
                const ordered = group[2].map(delta => {
                    id += delta;
                    return points.get(String(id));
                });
                if (!ordered.some(Boolean)) continue;
                const pages = [];
                for (let at = 0; at < ordered.length; at += OPENING_PAGE_SIZE) {
                    // Keep slots for unframed IDs so a missing view never shifts its neighbours.
                    const chunk = ordered.slice(at, at + OPENING_PAGE_SIZE).filter(Boolean);
                    const nearby = {};
                    for (const point of chunk) {
                        let room = 2 * MiB;
                        // Surface hints share the existing budget with nearby meshes.
                        let colour = 128 * 1024;
                        const extra = [];
                        for (const id of plans.get(point.id) ?? []) {
                            if (extra.length >= 96) break;
                            if (blobs[id].length > room) continue;
                            if (tails.has(id)) {
                                if (blobs[id].length > colour) continue;
                                colour -= blobs[id].length;
                            }
                            room -= blobs[id].length;
                            extra.push(id);
                        }
                        nearby[point.id] = extra;
                    }
                    // The companion still authorizes the point. Bind its exact focal IDs
                    // to this content-addressed page to overlap prefetch with that read.
                    const focus = Object.fromEntries(chunk.map(p => [p.id, p.view.focus]));
                    pages.push(build(Object.values(focus), nearby, focus));
                }
                const digest = sha(json(pages.map(sha))).slice(0, 20);
                group[3] = digest;
                for (const [i, bytes] of pages.entries())
                    files.set(openingPage(digest, i * OPENING_PAGE_SIZE), bytes);
            }
        }
    }
    return files;
}

// Let the document discover the selected package before the entry module arrives.
// Generate only immutable, named paths from the same verified edition as the viewer.
export function documentHints(editions) {
    if (editions.length !== 1) return;
    const { catalog, index, overviews, openings } = editions[0];
    if (index?.data.delivery?.version !== 3) return;
    const { files, navigation, packages } = index.data;
    const multiple = Object.keys(packages).length > 1;
    const scenes = {};
    for (const [key, pack] of Object.entries(packages)) {
        if (!pack.bootSha256) continue;
        scenes[key] = [
            regionMetadata(pack.path + 'boot.czar', multiple),
            regionLayout(pack.path, multiple),
        ];
    }
    const areas = Object.fromEntries(Object.entries(overviews ?? {})
        .map(([key, view]) => [key, view.scene]));
    return { catalog, release: index.data.release, groups: index.groups, files, navigation, scenes, areas, openings };
}

// A named mount has a pinned catalog digest. Keep the URL lookup for
// unindexed previews and embed verified launch tables for full editions.
export async function verifyEditions(url, primary, extra = []) {
    if (!Array.isArray(extra) || !extra.every((dir) => typeof dir === 'string' && dir))
        throw new Error('WORLD_ADDITIONAL_DELIVERIES must be a JSON array of delivery directories');
    const delivery = await verifyDelivery(url, primary);
    if (!extra.length && (!delivery?.mount?.startsWith('Shared/') || !URL.canParse(url)))
        return { delivery, editions: [] };
    if (!delivery?.mount) throw new Error('Multiple editions require named regional deliveries');

    const editions = [];
    const additional = [];
    const partitions = new Set();
    const points = new Set();
    for (const directory of [primary, ...extra]) {
        const { mount } = JSON.parse(await readFile(join(directory, 'receipt.json'), 'utf8'));
        const file = regionCatalog(mount);
        const catalog = new URL('../../' + file, url).href;
        const first = editions.length === 0;
        const verified = first ? delivery : await verifyDelivery(catalog, directory);
        if (verified.source.buildGuid !== delivery.source.buildGuid ||
            verified.source.contentHash !== delivery.source.contentHash)
            throw new Error('Regional catalogs use different game builds');
        const encoded = await readFile(join(directory, 'public', file));
        if (sha(encoded) !== verified.catalogSha256)
            throw new Error('Regional catalog changed during verification');
        const data = JSON.parse(brotliDecompressSync(encoded));
        const subregions = Object.keys(data.files);
        const ids = Object.keys(data.pointIndex);
        if (!ids.length || !subregions.length) throw new Error('Empty regional release');
        for (const key of subregions) {
            if (partitions.has(key)) throw new Error('Duplicate subregion: ' + key);
            partitions.add(key);
        }
        for (const id of ids) {
            if (points.has(id) || !Object.hasOwn(data.files, data.pointIndex[id]))
                throw new Error('Ambiguous regional point: ' + id);
            points.add(id);
        }
        const index = packIndex(data);
        editions.push({ catalog, subregions, points: index || first ? [] : ids, index });
        if (!first) additional.push(verified);
    }
    return { delivery: { ...delivery, additional }, editions };
}

if (
    process.argv[1] &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            out: { type: 'string' },
            mode: { type: 'string' },
            scene: { type: 'string' },
            mount: { type: 'string' },
            'flatten-layers': { type: 'boolean' },
            repack: { type: 'boolean' },
            'block-cache': { type: 'string' },
            'compact-materials': { type: 'boolean' },
            materialize: { type: 'boolean' },
            'target-kib': { type: 'string' },
        },
    });
    if (!positionals.length || (!values.repack && positionals.length !== 1) || !values.out)
        throw new Error(
            'world-cdn.mjs <release> --out <fresh directory> [--scene NAME[,NAME...]] [--mount REGION/v1] [--materialize] [--flatten-layers] [--compact-materials] [--mode parts|range] [--target-kib N] or <edition> [<edition> ...] --repack --mount REGION/v2 --out DIR [--block-cache DIR]',
        );
    if (values.repack && (values.scene || values.mode || values['flatten-layers'] ||
        values['compact-materials'] || values['target-kib'] || !values.mount))
        throw new Error('Repack a complete edition into a new --mount');
    if (values['block-cache'] && !values.repack) throw new Error('--block-cache needs --repack');
    const receipt = values.repack
        ? await repackDelivery(positionals, values.out, values.mount, values['block-cache'])
        : await buildDelivery(positionals[0], values.out, {
              mode: values.mode,
              scene: values.scene,
              mount: values.mount,
              flattenLayers: values['flatten-layers'],
              compactMaterials: values['compact-materials'],
              write: values.materialize,
              target:
                  values['target-kib'] === undefined
                      ? undefined
                      : Number(values['target-kib']) * 1024,
          });
    console.log(JSON.stringify(receipt, null, 2));
}
