import { afterEach, expect, it, vi } from 'vitest';
import { createDelivery, downloads } from './delivery';

const mockFetch = (reply: (url: string, init: RequestInit) => Response) =>
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
        Promise.resolve(reply(url, init)),
    );
const release = 'a'.repeat(16);
const catalogUrl =
    'https://cdn.test/world/releases/' +
    release +
    '/index-' +
    'b'.repeat(64) +
    '.bin';
const layout = 'c'.repeat(64);
const digest = 'd'.repeat(64);
const archive = 'shared/assets-0123456789abcdef.czar';
const pack = {
    path: 'packages/scene/',
    generation: 'e'.repeat(32),
    version: 2,
};
const core = 'f'.repeat(64);
const base = {
    format: 'oem-noclip' as const,
    version: 1 as const,
    release,
    source: { buildGuid: 'test', contentHash: 'test' },
    packages: { scene: pack },
    pointIndex: {},
    files: {},
};
const spec = {
    version: 1,
    mode: 'parts',
    files: { 'packages/scene/core.czar': core },
    layout,
};
const catalog = { ...base, delivery: spec };
const signal = () => new AbortController().signal;
const table = {
    ['packages/' + archive]: { digest, lengths: [4, 4], size: 8 },
};
const prefix = 'https://cdn.test/world/objects/';
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('shares the named CDN body budget across reads (coarse %s)', async (coarse) => {
    vi.stubGlobal('location', new URL('https://world.test/'));
    vi.stubGlobal('matchMedia', () => ({ matches: coarse }));
    const mount = 'Valley_4/v3';
    const root = 'https://cdn.test/world/' + mount + '/';
    const selected = {
        ...base,
        delivery: {
            version: 3, mode: 'range', mount, files: spec.files,
            layouts: { [pack.path]: layout },
        },
    };
    let active = 0;
    let peak = 0;
    mockFetch((url) => {
        if (url.endsWith('/layout.json'))
            return Response.json({
                ['packages/' + archive]: { digest, lengths: [8], size: 8, folder: 'assets/1' },
            });
        peak = Math.max(peak, ++active);
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                setTimeout(() => {
                    controller.enqueue(Uint8Array.of(1));
                    controller.close();
                    active--;
                }, 2);
            },
        });
        return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-0/8' } });
    });
    const source = createDelivery(selected, root + 'index.json', signal())!.source(pack);
    expect(source.openingRequests).toBe(coarse ? 48 : 96);
    expect(source.cruise).toEqual({
        requests: coarse ? 16 : 64,
        bytes: (coarse ? 2 : 4) * 2 ** 20,
    });
    const burst = () => Promise.all(Array.from({ length: 160 }, () =>
        source.readRange(archive, { offset: 0, length: 1, fileSize: 8 }),
    ));
    await burst();
    expect(peak).toBe(coarse ? 48 : 96);
    expect(active).toBe(0);
    peak = 0;
    source.limitRequests?.(8);
    await burst();
    expect(peak).toBe(8);
    expect(active).toBe(0);
});

it.each(['same', 'weak', 'changed', 'guarded'])(
    'resumes only verified prefixes of interrupted named ranges (%s)',
    async (mode) => {
        vi.stubGlobal('location', new URL('https://world.test/'));
        const mount = 'Wuling/v1';
        const selected = {
            ...base,
            delivery: {
                version: 3, mode: 'range', mount, files: spec.files,
                layouts: { [pack.path]: layout },
            },
        };
        const length = 256 * 1024;
        const received = 96 * 1024;
        const range = { offset: 64, length, fileSize: length + 128 };
        const abort = new AbortController();
        const starts: number[] = [];
        mockFetch((url, init) => {
            if (url.endsWith('/layout.json')) {
                return Response.json({
                    ['packages/' + archive]: {
                        digest, lengths: [range.fileSize], size: range.fileSize, folder: 'assets/1',
                    },
                });
            }
            const headers = init.headers;
            const header = headers && 'range' in headers ? headers.range : '';
            expect(header).toMatch(/^bytes=\d+-\d+$/);
            const start = Number(header.slice(6).split('-')[0]);
            starts.push(start);
            const end = range.offset + length - 1;
            let sent = false;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (sent) {
                        abort.abort();
                        controller.error(abort.signal.reason);
                    } else if (starts.length === 1) {
                        sent = true;
                        controller.enqueue(new Uint8Array(received).fill(1));
                    } else {
                        controller.enqueue(new Uint8Array(end + 1 - start).fill(2));
                        controller.close();
                    }
                },
            }, { highWaterMark: 0 });
            return new Response(body, {
                status: 206,
                headers: {
                    'Content-Range': `bytes ${start}-${end}/${range.fileSize}`,
                    ETag: mode === 'weak' ? 'W/"old"' :
                        mode === 'changed' && starts.length > 1 ? '"new"' : '"old"',
                },
            });
        });
        const url = 'https://cdn.test/world/' + mount + '/index.json';
        const source = createDelivery(selected, url, signal())!.source(pack);
        if (mode === 'guarded') source.limitRequests?.(8);
        const progress = { responding: false, received: 0 };
        await expect(source.readRange(archive, { ...range, progress }, abort.signal))
            .rejects.toMatchObject({ name: 'AbortError' });
        const resume = mode === 'changed' || mode === 'same';
        expect(progress.received).toBe(resume ? received : 0);
        const next = { responding: false, received: 0 };
        const retry = source.readRange(archive, { ...range, progress: next }, signal());
        if (mode === 'changed') {
            await expect(retry).rejects.toThrow('range identity changed');
            expect(next.received).toBe(0);
        } else {
            const bytes = await retry;
            expect(next.received).toBe(resume ? length : 0);
            expect(bytes.length).toBe(length);
            expect(bytes.every((value, i) => value === (resume && i < received ? 1 : 2))).toBe(true);
        }
        expect(starts).toEqual([range.offset, range.offset + (resume ? received : 0)]);
    },
);

it('keeps metadata and cross-shard reads inside the selected named edition', async () => {
    vi.stubGlobal('location', new URL('https://world.test/'));
    const root = 'https://cdn.test/_dev/endfield/atlos/world/Dijiang/v1/';
    const url = root + 'index.json';
    const selected = {
        ...base,
        delivery: {
            version: 3,
            mode: 'range',
            mount: 'Dijiang/v1',
            files: { ...spec.files, 'points/DJ_1.json': core },
            layouts: { [pack.path]: layout },
        },
    };
    const cdn = createDelivery(selected, url, signal())!;
    expect(cdn.metadata('packages/scene/core.czar').href).toBe(
        root + 'core.bin',
    );
    expect(cdn.metadata('points/DJ_1.json').href).toBe(
        root + 'points/DJ_1.json',
    );
    expect(() =>
        createDelivery(selected, url.replace('/v1/', '/v2/'), signal()),
    ).toThrow('release');
    const seen: string[] = [];
    const path = 'packages/' + archive;
    const respond = (folder: string) =>
        mockFetch((input, init) => {
            if (input === root + 'layout.json')
                return Response.json({ [path]: { ...table[path], folder } });
            seen.push(input);
            const first = input.endsWith('/0.bin');
            expect(init.headers).toEqual({
                range: first ? 'bytes=3-3' : 'bytes=0-1',
            });
            return new Response(first ? 'd' : 'ef', {
                status: 206,
                headers: {
                    'Content-Range': first ? 'bytes 3-3/4' : 'bytes 0-1/4',
                },
            });
        });
    const range = { offset: 3, length: 3, fileSize: 8 };
    respond('assets/1');
    const result = await cdn.source(pack).readRange(archive, range);
    expect(new TextDecoder().decode(result)).toBe('def');
    expect(seen.sort()).toEqual([
        root + 'assets/1/0.bin',
        root + 'assets/1/1.bin',
    ]);
    respond('../another');
    await expect(
        createDelivery(selected, url, signal())!
            .source(pack)
            .readRange(archive, range),
    ).rejects.toThrow('folder');
});

it('isolates named scene metadata while sharing a regional point partition', async () => {
    vi.stubGlobal('location', new URL('https://world.test/'));
    const root = 'https://cdn.test/world/Wuling/v1/';
    const interior = { ...pack, path: 'packages/interior/' };
    const selected = {
        ...base,
        packages: { scene: pack, interior },
        delivery: {
            version: 3,
            mode: 'range',
            mount: 'Wuling/v1',
            files: {
                ...spec.files,
                'packages/interior/core.czar': '1'.repeat(64),
                'points/WL_2.json': '2'.repeat(64),
            },
            layouts: { [pack.path]: layout, [interior.path]: '3'.repeat(64) },
        },
    };
    const seen: string[] = [];
    mockFetch((input) => {
        seen.push(input);
        if (input === root + 'packages/interior/layout.json')
            return Response.json({
                ['packages/' + archive]: { digest, lengths: [1], size: 1, folder: 'assets/1' },
            });
        return new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/1' } });
    });
    const cdn = createDelivery(selected, root + 'index.json', signal())!;
    expect(cdn.metadata('points/WL_2.json').href).toBe(root + 'points/WL_2.json');
    for (const { path } of [pack, interior])
        expect(cdn.metadata(path + 'core.czar').href).toBe(root + path + 'core.bin');
    await cdn.source(interior).readRange(archive, { offset: 0, length: 1, fileSize: 1 });
    expect(seen).toEqual([root + 'packages/interior/layout.json', root + 'assets/1/0.bin']);
});

it('only opts in pinned catalogs and never runs a speculative download on creation', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(createDelivery(base, catalogUrl, signal())).toBeNull();
    expect(() =>
        createDelivery(catalog, catalogUrl + '?ts=1234', signal()),
    ).toThrow('release');
    expect(() =>
        createDelivery(
            catalog,
            catalogUrl.replace(release, '1'.repeat(16)),
            signal(),
        ),
    ).toThrow('release');
    const cdn = createDelivery(catalog, catalogUrl, signal())!;
    expect(cdn.metadata('packages/scene/core.czar').href).toBe(
        prefix + core + '.bin',
    );
    expect(() => cdn.metadata('../other')).toThrow('path');
    expect(() => cdn.metadata('unknown')).toThrow('Unbound');
    expect(fetch).not.toHaveBeenCalled();
});

it('fetches immutable whole objects only, reassembles crossing reads and reuses siblings', async () => {
    vi.stubGlobal('location', new URL('https://world.test/'));
    const requests: string[] = [];
    mockFetch((input, init) => {
        expect(init.credentials).toBe('omit');
        expect(new Headers(init.headers).has('range')).toBe(false);
        requests.push(input);
        if (input === prefix + core + '.bin') return new Response('core');
        if (input === prefix + layout + '.bin') return Response.json(table);
        return new Response(input.endsWith('/0-4.bin') ? 'abcd' : 'efgh');
    });
    const source = createDelivery(catalog, catalogUrl, signal())!.source(pack);
    const [a, b] = await source.readRanges(archive, [
        { offset: 0, length: 1, fileSize: 8 },
        { offset: 2, length: 5, fileSize: 8 },
    ]);
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    expect(decode(a)).toBe('a');
    structuredClone(a.buffer, { transfer: [a.buffer] });
    expect(decode(b)).toBe('cdefg');
    expect(
        decode(
            await source.readRange(archive, {
                offset: 1,
                length: 1,
                fileSize: 8,
            }),
        ),
    ).toBe('b');
    expect(decode(await source.readFile('core.czar'))).toBe('core');
    expect(requests).toEqual([
        prefix + layout + '.bin',
        prefix + digest + '/0-4.bin',
        prefix + digest + '/4-4.bin',
        prefix + core + '.bin',
    ]);
    await expect(
        source.readRange(archive, { offset: 0, length: 1, fileSize: 7 }),
    ).rejects.toThrow('Stale');
});

it('preserves the logical address when a negotiated range read crosses shards', async () => {
    vi.stubGlobal('location', new URL('https://world.test/'));
    const calls: string[] = [];
    mockFetch((input, init) => {
        if (input === prefix + layout + '.bin') return Response.json(table);
        const first = input.endsWith('/0-4.bin');
        expect(init.headers).toEqual({
            range: first ? 'bytes=3-3' : 'bytes=0-1',
        });
        calls.push(input.slice(-7));
        return new Response(first ? 'd' : 'ef', {
            status: 206,
            headers: { 'Content-Range': first ? 'bytes 3-3/4' : 'bytes 0-1/4' },
        });
    });
    const rangeCatalog = { ...catalog, delivery: { ...spec, mode: 'range' } };
    const source = createDelivery(rangeCatalog, catalogUrl, signal())!.source(
        pack,
    );
    const result = await source.readRange(archive, {
        offset: 3,
        length: 3,
        fileSize: 8,
    });
    expect(new TextDecoder().decode(result)).toBe('def');
    expect(calls.sort()).toEqual(['0-4.bin', '4-4.bin']);
});

it('merges adjacent members without downloading a 50 kB hole or changing caller order', async () => {
    vi.stubGlobal('location', new URL('https://world.test/'));
    const size = 256 * 1024;
    const wide = {
        ['packages/' + archive]: { digest, lengths: [size], size },
    };
    const headers: RequestInit['headers'][] = [];
    mockFetch((input, init) => {
        if (input === prefix + layout + '.bin') return Response.json(wide);
        headers.push(init.headers);
        // The CDN may return the two parts in a different order.
        return new Response(
            [
                '--part',
                `Content-Range: bytes 50000-50001/${size}`,
                '',
                'cd',
                '--part',
                `Content-Range: bytes 0-17/${size}`,
                '',
                'ab..............ef',
                '--part--',
                '',
            ].join('\r\n'),
            {
                status: 206,
                headers: { 'Content-Type': 'multipart/byteranges; boundary=part' },
            },
        );
    });
    const selected = {
        ...catalog,
        delivery: { ...spec, mode: 'range' },
    };
    const source = createDelivery(selected, catalogUrl, signal())!.source(pack);
    const result = await source.readRanges(archive, [
        { offset: 50_000, length: 2, fileSize: size },
        { offset: 16, length: 2, fileSize: size },
        { offset: 0, length: 2, fileSize: size },
    ]);
    expect(headers).toEqual([{ range: 'bytes=0-17,50000-50001' }]);
    expect(result.map((part) => Array.from(part))).toEqual([
        [99, 100],
        [101, 102],
        [97, 98],
    ]);
    expect(result[1].buffer).not.toBe(result[2].buffer);
});

it.each([
    { status: 200, span: null },
    { status: 206, span: null },
    { status: 206, span: 'bytes 1-2/*' },
    { status: 206, span: 'bytes 1-2/4', encoding: 'br' },
])(
    'cancels invalid CDN singles before consuming a shard ($status, $span)',
    async ({ status, span, encoding }) => {
        vi.stubGlobal('location', new URL('https://world.test/'));
        const cancel = vi.fn();
        const pull = vi.fn(
            (controller: ReadableStreamDefaultController<Uint8Array>) => {
                controller.enqueue(
                    new TextEncoder().encode(status === 200 ? 'abcd' : 'bc'),
                );
                controller.close();
            },
        );
        mockFetch((input) => {
            if (input === prefix + layout + '.bin') return Response.json(table);
            const body = new ReadableStream<Uint8Array>(
                { pull, cancel },
                { highWaterMark: 0 },
            );
            return new Response(body, {
                status,
                headers: {
                    ...(span ? { 'Content-Range': span } : {}),
                    ...(encoding ? { 'Content-Encoding': encoding } : {}),
                },
            });
        });
        const rangeCatalog = {
            ...catalog,
            delivery: { ...spec, mode: 'range' },
        };
        const source = createDelivery(
            rangeCatalog,
            catalogUrl,
            signal(),
        )!.source(pack);
        await expect(
            source.readRange(archive, { offset: 1, length: 2, fileSize: 8 }),
        ).rejects.toThrow('Invalid CDN single range');
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(pull).not.toHaveBeenCalled();
    },
);

it('rejects a truncated part, retries on next demand and never caches a partial response', async () => {
    let attempts = 0;
    mockFetch((input) => {
        if (input === prefix + layout + '.bin') return Response.json(table);
        return new Response(++attempts === 1 ? 'x' : 'abcd');
    });
    const source = createDelivery(catalog, catalogUrl, signal())!.source(pack);
    const read = () =>
        source.readRange(archive, { offset: 0, length: 1, fileSize: 8 });
    await expect(read()).rejects.toThrow('length mismatch');
    expect(await read()).toEqual(new Uint8Array([97]));
    expect(attempts).toBe(2);
});

it('shares a body, lets a subscriber leave and cancels the last queued subscriber', async () => {
    const get = downloads(1);
    const first = new AbortController();
    const waiting = new AbortController();
    const pending = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const load = vi.fn((signal: AbortSignal) => {
        expect(signal.aborted).toBe(false);
        return pending.promise;
    });
    const a = get('a', load, first.signal);
    const b = get('a', load);
    const c = get('b', load, waiting.signal);
    first.abort();
    waiting.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    await expect(c).rejects.toMatchObject({ name: 'AbortError' });
    pending.resolve(new Uint8Array([3]));
    expect(await b).toEqual(new Uint8Array([3]));
    expect(load).toHaveBeenCalledTimes(1);
});

it.each([4, 8])(
    'holds at most %s slots across concurrent batches',
    async (limit) => {
        const get = downloads(limit);
        let running = 0,
            peak = 0;
        await Promise.all(
            Array.from({ length: 30 }, (_, i) =>
                get(String(i), async () => {
                    peak = Math.max(peak, ++running);
                    await new Promise((resolve) => setTimeout(resolve, 1));
                    running--;
                    return new Uint8Array(1);
                }),
            ),
        );
        expect(peak).toBe(limit);
    },
);

it('loads only the selected package address table, once per shared table', async () => {
    const secondary = { ...pack, path: 'packages/other/' };
    const other = '1'.repeat(64);
    const selected = {
        ...base,
        packages: { scene: pack, other: secondary },
        delivery: {
            version: 2,
            mode: 'parts',
            files: spec.files,
            layouts: { [pack.path]: layout, [secondary.path]: other },
        },
    };
    const seen: string[] = [];
    mockFetch((input) => {
        seen.push(input);
        if (input === prefix + layout + '.bin') return Response.json(table);
        if (input === prefix + other + '.bin') return Response.json(table);
        return new Response('abcd');
    });
    const cdn = createDelivery(selected, catalogUrl, signal())!;
    expect(seen).toEqual([]);
    const range = { offset: 0, length: 1, fileSize: 8 };
    await expect(cdn.source(pack).readRange(archive, range)).resolves.toEqual(
        new Uint8Array([97]),
    );
    await cdn.source(pack).readRange(archive, range);
    expect(seen).toEqual([
        prefix + layout + '.bin',
        prefix + digest + '/0-4.bin',
    ]);
    await cdn.source(secondary).readRange(archive, range);
    expect(seen.at(-1)).toBe(prefix + other + '.bin');
    const mismatch = {
        ...selected,
        delivery: {
            ...selected.delivery,
            layouts: { [pack.path]: layout },
        },
    };
    expect(() => createDelivery(mismatch, catalogUrl, signal())).toThrow(
        'layout',
    );
});
