import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDeployPrefix } from './release-channel.js';
import { toPrefixedObjectKey } from './tile-index.js';
import { expiredReleaseAssets } from './lib/release-retention.mjs';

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
    let get, put, remove;
    if (storage === 'r2') {
        const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectsCommand } = await import(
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
        async deleteAssets(id, files) {
            const state = await read();
            if (state?.status !== 'ready' || state.id !== id || !state.assets) return;
            const expired = new Set(expiredReleaseAssets(state.assets, Date.now()));
            const candidates = files.filter((file) => expired.has(file));
            const retired = { ...state.assets.retired };
            for (let i = 0; i < candidates.length; i += 1000) {
                runner.signal?.throwIfAborted();
                if ((await read())?.id !== id) return;
                const batch = candidates.slice(i, i + 1000);
                await remove(batch.map((file) => toPrefixedObjectKey(prefix, file)));
                for (const file of batch) delete retired[file];
            }
            if (candidates.length && (await read())?.id === id) {
                await write({ ...state, assets: { ...state.assets, retired } });
                console.log(`[release] deleted ${candidates.length} retired main assets.`);
            }
        },
    };
};
