import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDeployPrefix } from './release-channel.js';
import { toPrefixedObjectKey } from './tile-index.js';
import { cleanupCandidates, expiredReleaseAssets, managedPrefixes, isManagedAsset } from './lib/release-retention.mjs';

export const createReleaseStore = async (runner, options, target) => {
    const storage = target === 'org' ? 'r2' : 'oss';
    const config = JSON.parse(
        await fs.readFile(
            path.join(
                runner.root,
                'config',
                storage === 'r2' ? 'config.r2.json' : 'config.json',
            ),
            'utf8',
        ),
    );
    const build = config.web.build;
    const settings = build[storage];
    const { prefix } = resolveDeployPrefix({
        basePrefix: settings.prefix,
        channel: options.channel,
        target: storage,
        deployChannels: build.deployChannels,
        env: runner.env,
    });
    const key = toPrefixedObjectKey(prefix, `_release/${target}-${options.channel}/state.json`);
    let get, put, remove, list;
    if (storage === 'r2') {
        const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } = await import(
            '@aws-sdk/client-s3'
        );
        const client = new S3Client({
            endpoint: settings.endpoint,
            region: settings.region || 'auto',
            forcePathStyle: true,
            maxAttempts: 1,
            credentials: {
                accessKeyId: settings.accessKeyId,
                secretAccessKey: settings.accessKeySecret,
            },
        });
        list = async (Prefix, ContinuationToken) => {
            const page = await client.send(new ListObjectsV2Command({
                Bucket: settings.bucket, Prefix, ContinuationToken,
            }), { abortSignal: runner.signal });
            return {
                objects: (page.Contents ?? []).map(({ Key, LastModified }) => ({
                    name: Key, lastModified: LastModified,
                })),
                isTruncated: page.IsTruncated,
                nextContinuationToken: page.NextContinuationToken,
            };
        };
        get = async (name) => {
            const result = await client.send(
                new GetObjectCommand({ Bucket: settings.bucket, Key: name }),
                { abortSignal: runner.signal },
            );
            return result.Body.transformToString();
        };
        put = (name, body) =>
            client.send(
                new PutObjectCommand({
                    Bucket: settings.bucket,
                    Key: name,
                    Body: body,
                    ContentType: 'application/json',
                    CacheControl: 'no-store',
                }),
                { abortSignal: runner.signal },
            );
        remove = async (names) => {
            const result = await client.send(new DeleteObjectsCommand({
                Bucket: settings.bucket,
                Delete: { Objects: names.map((Key) => ({ Key })), Quiet: true },
            }), { abortSignal: runner.signal });
            if (result.Errors?.length) throw new Error('R2 reported failed asset deletions.');
        };
    } else {
        const { default: OSS } = await import('ali-oss');
        const client = new OSS({
            ...settings,
            authorizationV4: true,
            timeout: 120000,
        });
        list = (prefix, continuationToken) => client.listV2({ prefix, continuationToken });
        get = async (name) => (await client.get(name)).content.toString();
        put = (name, body) =>
            client.put(name, Buffer.from(body), {
                headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-store',
                },
            });
        remove = async (names) => {
            const { deleted } = await client.deleteMulti(names);
            const confirmed = new Set(deleted.map(({ Key }) => Key));
            if (names.some((name) => !confirmed.has(name)))
                throw new Error('OSS did not confirm all asset deletions.');
        };
    }
    const read = async () => {
        try {
            return JSON.parse(await get(key));
        } catch (error) {
            if (error.status === 404 || error.$metadata?.httpStatusCode === 404) return null;
            throw error;
        }
    };
    const write = (state) => put(key, JSON.stringify(state));
    return {
        read,
        write,
        async deleteAssets(id) {
            const state = await read();
            if (state?.status !== 'ready' || state.id !== id || !state.assets) return;
            const { active } = state.assets;
            const required = [
                ...managedPrefixes.filter((dir) => dir.endsWith('assets/')).map((dir) => [dir, '.js']),
                ['assets/fonts/shards/v1/', '.woff2'],
                ['layer/regions/', '.bin'], ['layer/regions/', '/index.json'],
                ['layer/dial/', '/assets/index.json'],
            ];
            if (required.some(([dir, suffix]) => !active.some((file) =>
                file.startsWith(dir) && file.endsWith(suffix) && isManagedAsset(file))))
                throw new Error('Incomplete active release asset inventory.');
            const root = toPrefixedObjectKey(prefix, '');
            const objects = [];
            const protectedMeshes = new Set();
            for (const dir of managedPrefixes) {
                let token;
                do {
                    runner.signal?.throwIfAborted();
                    const page = await list(root + dir, token);
                    for (const { name, lastModified } of page.objects) {
                        if (!name.startsWith(root + dir)) throw new Error('Unexpected object prefix.');
                        const file = name.slice(root.length);
                        // Stable legacy catalogs can still serve older meshes outside dist.
                        if (/^layer\/regions\/[\w-]+\.json$/.test(file)) {
                            const source = await get(name);
                            JSON.parse(source);
                            for (const [mesh] of source.matchAll(/[\w-]+-[a-f0-9]{12}\.bin/g))
                                protectedMeshes.add('layer/regions/' + mesh);
                        }
                        if (isManagedAsset(file))
                            objects.push({ file, modified: new Date(lastModified).getTime() });
                    }
                    if (!page.isTruncated) break;
                    if (!page.nextContinuationToken || token === page.nextContinuationToken)
                        throw new Error('Incomplete release asset listing.');
                    token = page.nextContinuationToken;
                } while (token);
            }
            const now = Date.now();
            const candidates = cleanupCandidates(state.assets, objects, now, protectedMeshes);
            const present = new Set(objects.map(({ file }) => file));
            const retired = { ...state.assets.retired };
            for (const file of expiredReleaseAssets(state.assets, now))
                if (!present.has(file)) delete retired[file];
            const current = async () => {
                const latest = await read();
                return latest?.id === id && latest.status === 'ready';
            };
            for (let i = 0; i < candidates.length; i += 1000) {
                runner.signal?.throwIfAborted();
                if (!(await current())) return;
                const batch = candidates.slice(i, i + 1000);
                await remove(batch.map((file) => toPrefixedObjectKey(prefix, file)));
                for (const file of batch) delete retired[file];
            }
            if (Object.keys(retired).length !== Object.keys(state.assets.retired).length && await current())
                await write({ ...state, assets: { ...state.assets, retired } });
            console.log(`[release] deleted ${candidates.length} expired release assets.`);
        },
    };
};
