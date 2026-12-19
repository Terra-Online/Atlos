// Local-only, content-addressed delivery for a verified OEM preview or oem-web release.
// No credentials, uploads, mutable pointers, source rewrites or directory walks.
import { createHash, hash } from 'node:crypto';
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
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { parseArgs } from 'node:util';
import { selectScene } from './world-scene.mjs';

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
    for (const [digest, { file, lengths }] of Object.entries(plan.archives)) {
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
        const folder = join(output, 'public', 'objects', digest);
        await mkdir(folder, { recursive: true });
        const hasher = createHash('sha256');
        const handle = await open(path, 'r');
        let start = 0;
        try {
            for (const length of lengths) {
                const chunk = Buffer.allocUnsafe(Math.min(length, 4 * MiB));
                const result = await open(
                    join(folder, start + '-' + length + '.bin'),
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

async function localFile(root, file) {
    if (!/^[\w./-]+$/.test(file) || file.startsWith('/') || file.includes('..'))
        throw new Error('Unsafe release path');
    const path = await realpath(join(root, file));
    if (!path.startsWith(root + sep) || !(await stat(path)).isFile())
        throw new Error('Expected a release file: ' + file);
    return path;
}

export async function buildDelivery(
    input,
    destination,
    {
        mode = 'range',
        target = mode === 'range' ? defaultRange : 16 * 1024,
        write = false,
        scene: onlyScene,
        flattenLayers = false,
    } = {},
) {
    if (flattenLayers && (!onlyScene || !write))
        throw new Error('Flattening requires --scene and --materialize');
    if (mode !== 'parts' && mode !== 'range')
        throw new Error('Choose parts or range');
    if (mode === 'range') rangeParts(1, target);
    else partition(1, [], target);
    const root = await realpath(input);
    const output = resolve(destination);
    if (output === root || output.startsWith(root + sep))
        throw new Error('Use a fresh destination outside the source release');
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
    await mkdir(dirname(output), { recursive: true });
    await mkdir(output);
    const options = { mode, target, write, sourceCatalog: sha(original) };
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
        );
        await check([web]);
        const packed = JSON.parse(await readFile(join(web, 'index.json')));
        return await writeDelivery(web, output, packed, new Map(), options);
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

async function writeDelivery(
    root,
    output,
    catalog,
    companions,
    { mode, target, write, sourceCatalog },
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
    const objects = join(output, 'public', 'objects');
    await mkdir(objects, { recursive: true });
    const plan = {
        version: 1,
        release: catalog.release,
        source: catalog.source,
        sourceCatalog,
        cacheControl: control,
        chunkType: binary,
        metadata: {},
        archives: {},
    };
    const files = {};
    const object = async (bytes, type) => {
        if (!bytes.length || bytes.length > 100_000_000)
            throw new Error('Metadata size outside CDN limits');
        const digest = sha(bytes);
        const key = 'objects/' + digest + '.bin';
        if (!plan.metadata[key]) {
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
            addressTable[file] = layout[file] = {
                digest,
                size: archive.size,
                lengths,
            };
            plan.archives[digest] ??= { file, lengths };
        }
        layouts[pack.path] = await object(
            compress(json(addressTable)),
            'application/json',
        );
    }
    const delivery = { version: 2, mode, files, layouts };
    const body = compress(json({ ...catalog, delivery }));
    if (body.length > 100_000_000) throw new Error('Catalog exceeds 100 MB');
    const key = 'releases/' + catalog.release + '/index-' + sha(body) + '.bin';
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
            plan.metadata['objects/' + digest + '.bin'].length,
        ]),
    );
    const receipt = {
        catalog: key,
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

// The local receipt is private and never part of the public object set.
// A local HTTP review can use a virtual plan. A production build cannot.
export async function verifyDelivery(url, directory) {
    const catalog = new URL(url, 'http://localhost/');
    if (catalog.search || catalog.hash || catalog.username || catalog.password)
        throw new Error('World catalogs must use stable public URLs');
    if (!catalog.pathname.endsWith('.bin')) return;
    if (!directory)
        throw new Error(
            'Set WORLD_DELIVERY_DIRECTORY to the verified CDN output',
        );
    const dir = resolve(directory);
    const receipt = JSON.parse(
        await readFile(join(dir, 'receipt.json'), 'utf8'),
    );
    const match = /^releases\/([0-9a-f]{16})\/index-([0-9a-f]{64})\.bin$/.exec(
        receipt.catalog,
    );
    if (
        !match ||
        !catalog.pathname.endsWith('/' + receipt.catalog) ||
        receipt.release !== match[1]
    )
        throw new Error('CDN catalog URL and release receipt disagree');
    if (catalog.protocol === 'https:' && !receipt.materialized)
        throw new Error('A delivery plan is not a staged production release');
    const body = await readFile(join(dir, 'public', receipt.catalog));
    if (sha(body) !== match[2])
        throw new Error('CDN catalog changed after staging');
    const data = JSON.parse(brotliDecompressSync(body));
    const delivery = data.delivery;
    const isDigest = (value) =>
        typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    const v1 = delivery?.version === 1 && isDigest(delivery.layout);
    const paths = Object.values(data.packages ?? {}).map((pack) => pack?.path);
    const v2 =
        delivery?.version === 2 &&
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
        (!v1 && !v2)
    )
        throw new Error('CDN source, layout or profile mismatch');
    const digests = new Set(
        v1 ? [delivery.layout] : Object.values(delivery.layouts),
    );
    for (const digest of digests) {
        if (
            sha(
                await readFile(join(dir, 'public', 'objects', digest + '.bin')),
            ) !== digest
        )
            throw new Error('CDN source, layout or profile mismatch');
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
        materialized: receipt.materialized,
    };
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
            'flatten-layers': { type: 'boolean' },
            materialize: { type: 'boolean' },
            'target-kib': { type: 'string' },
        },
    });
    if (positionals.length !== 1 || !values.out)
        throw new Error(
            'world-cdn.mjs <release> --out <fresh directory> [--scene NAME] [--materialize] [--flatten-layers] [--mode parts|range] [--target-kib N]',
        );
    console.log(
        JSON.stringify(
            await buildDelivery(positionals[0], values.out, {
                mode: values.mode,
                scene: values.scene,
                flattenLayers: values['flatten-layers'],
                write: values.materialize,
                target:
                    values['target-kib'] === undefined
                        ? undefined
                        : Number(values['target-kib']) * 1024,
            }),
            null,
            2,
        ),
    );
}
