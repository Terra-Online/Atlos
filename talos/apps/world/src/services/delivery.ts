import { webArchivePath } from '@endfield/noclip-format/manifest';
import type { Catalog } from '@endfield/noclip-format/oem';
import {
    httpSource,
    PackageChangedError,
    type ByteRange,
    type PackageSource,
} from '@endfield/noclip-viewer/package-source';
import { loadMetadata, transport } from './transport';
import {
    regionCatalog,
    regionLayout,
    regionMetadata,
    regionFolder,
} from '@endfield/noclip-format/region-delivery';
import { record } from '@/services/noclip/types';

type Bytes = Uint8Array<ArrayBuffer>;
type Load = (signal: AbortSignal) => Promise<Bytes>;
type Work = {
    abort: AbortController;
    consumers: number;
    result: Promise<Bytes>;
};
const aborted = (signal?: AbortSignal) =>
    signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('Download cancelled', 'AbortError');
const hex = /^[0-9a-f]{64}$/;
const isDigest = (value: unknown): value is string =>
    typeof value === 'string' && hex.test(value);

// The stream manager already coalesces nearby logical members. Keep a second,
// physical-shard pass here because one logical read can be split across the
// 192 MiB CDN objects. Separate parts share one HTTP request, so only read
// across small gaps comparable to the multipart headers and alignment.
const RANGE_GAP = 256;
const RANGE_SPAN = 2 * 1024 * 1024;

type WirePiece = {
    target: number;
    at: number;
    range: ByteRange;
};
type WireSpan = { range: ByteRange; members: WirePiece[] };

function coalesceWirePieces(pieces: WirePiece[]): WireSpan[] {
    // The shard owns this list. Preserve caller order through each target index.
    pieces.sort((a, b) => a.range.offset - b.range.offset);
    const spans: WireSpan[] = [];
    for (const piece of pieces) {
        const previous = spans.at(-1);
        const end = piece.range.offset + piece.range.length;
        if (
            previous &&
            piece.range.offset -
                    (previous.range.offset + previous.range.length) <=
                RANGE_GAP &&
            end - previous.range.offset <= RANGE_SPAN
        ) {
            previous.range.length = Math.max(
                previous.range.offset + previous.range.length,
                end,
            ) - previous.range.offset;
            if (piece.range.content) {
                (previous.range.content ??= []).push(...piece.range.content);
            }
            previous.members.push(piece);
        } else {
            spans.push({
                range: { ...piece.range, content: piece.range.content?.slice() },
                members: [piece],
            });
        }
    }
    return spans;
}

// A slot covers the body, not just response headers. Each caller owns its
// cancellation, but the last one leaving drops even a queued request.
export function downloads(limit: number) {
    const active = new Map<string, Work>();
    const waiting: (() => void)[] = [];
    let running = 0;
    const pump = () => {
        while (running < limit && waiting.length) waiting.shift()!();
    };
    return (key: string, load: Load, signal?: AbortSignal): Promise<Bytes> => {
        signal?.throwIfAborted();
        let current = active.get(key);
        if (!current) {
            const abort = new AbortController();
            const result = new Promise<Bytes>((resolve, reject) => {
                waiting.push(() => {
                    if (abort.signal.aborted) {
                        reject(aborted(abort.signal));
                        return;
                    }
                    running++;
                    void Promise.resolve()
                        .then(() => {
                            abort.signal.throwIfAborted();
                            return load(abort.signal);
                        })
                        .then(resolve, reject)
                        .finally(() => {
                            running--;
                            pump();
                        });
                });
            });
            current = { abort, result, consumers: 0 };
            active.set(key, current);
            pump();
        }
        const job = current;
        job.consumers++;
        return new Promise<Bytes>((resolve, reject) => {
            let done = false;
            const leave = (cancelled = false) => {
                if (done) return;
                done = true;
                signal?.removeEventListener('abort', cancel);
                if (!--job.consumers && active.get(key) === job) {
                    active.delete(key);
                    if (cancelled) job.abort.abort();
                }
            };
            const cancel = () => {
                leave(true);
                reject(aborted(signal));
            };
            signal?.addEventListener('abort', cancel, { once: true });
            void job.result.then(
                (bytes) => {
                    leave();
                    resolve(bytes);
                },
                (error: unknown) => {
                    leave();
                    reject(
                        error instanceof Error
                            ? error
                            : new Error('CDN download failed', {
                                  cause: error,
                              }),
                    );
                },
            );
        });
    };
}

function layout(value: unknown, max: number, named: boolean) {
    if (!record(value)) throw new Error('Invalid CDN layout');
    const result = new Map<
        string,
        { digest: string; offsets: Uint32Array; folder?: string }
    >();
    for (const [file, row] of Object.entries(value)) {
        if (
            !record(row) ||
            !isDigest(row.digest) ||
            !Array.isArray(row.lengths) ||
            !row.lengths.length ||
            row.lengths.length > 1_000_000
        )
            throw new Error('Invalid CDN archive');
        const offsets = new Uint32Array(row.lengths.length + 1);
        let sum = 0;
        for (const [index, n] of row.lengths.entries()) {
            if (!Number.isSafeInteger(n) || n <= 0 || n > max)
                throw new Error('Invalid CDN part');
            sum += n;
            offsets[index + 1] = sum;
        }
        if (sum > 0xffffffff || sum !== row.size)
            throw new Error('CDN archive size mismatch');
        result.set(file, {
            digest: row.digest,
            offsets,
            folder: named ? regionFolder(row.folder) : undefined,
        });
    }
    return result;
}

// Keep only small neighbouring members between frames. The normal IndexedDB
// blob cache still owns long-lived and cross-window reuse.
function chunks(limit: number) {
    const get = downloads(limit);
    const hot = new Map<string, Bytes>();
    const budget = limit * 1024 * 1024;
    let held = 0;
    return async (
        url: URL,
        length: number,
        range: ByteRange,
        signal?: AbortSignal,
    ) => {
        signal?.throwIfAborted();
        const prior = hot.get(url.href);
        if (prior) {
            hot.delete(url.href);
            hot.set(url.href, prior);
            return prior;
        }
        return get(
            url.href,
            async (active) => {
                const response = await transport.fetch(
                    'scene',
                    url,
                    {
                        signal: active,
                        credentials: 'omit',
                        redirect: 'error',
                    },
                    range.content,
                );
                const declared = response.headers.get('content-length');
                if (
                    response.status !== 200 ||
                    (declared !== null && Number(declared) !== length)
                ) {
                    void response.body?.cancel().catch(() => {});
                    throw new Error(
                        'Invalid CDN part: HTTP ' + response.status,
                    );
                }
                const bytes = new Uint8Array(await response.arrayBuffer());
                active.throwIfAborted();
                if (bytes.length !== length)
                    throw new PackageChangedError('CDN part length mismatch');
                if (length <= 64 * 1024) {
                    for (const [key, cached] of hot) {
                        if (held + length <= budget) break;
                        hot.delete(key);
                        held -= cached.length;
                    }
                    hot.set(url.href, bytes);
                    held += length;
                }
                return bytes;
            },
            signal,
        );
    };
}

// Only prepared releases opt in. Static parts need no Worker, Range,
// credentials, cross-origin preflight or request-specific cache key.
export function createDelivery(
    catalog: Catalog,
    location: string,
    signal: AbortSignal,
) {
    if (!('delivery' in catalog)) return null;
    const spec = catalog.delivery;
    const url = new URL(location);
    const suffix = /\/releases\/([a-f0-9]{16})\/index-[a-f0-9]{64}\.bin$/.exec(
        url.pathname,
    );
    const named = record(spec) && spec.version === 3;
    if (
        !record(spec) ||
        (spec.mode !== 'parts' && spec.mode !== 'range') ||
        !record(spec.files) ||
        (named
            ? spec.mode !== 'range' ||
              !url.pathname.endsWith('/' + regionCatalog(spec.mount))
            : suffix?.[1] !== catalog.release) ||
        url.search ||
        url.hash ||
        url.username ||
        url.password
    )
        throw new Error('CDN release mismatch');
    const global =
        spec.version === 1 && isDigest(spec.layout) ? spec.layout : null;
    const layouts =
        (named || spec.version === 2) && record(spec.layouts)
            ? spec.layouts
            : null;
    const packages = Object.values(catalog.packages);
    if (
        (named && !packages.length) ||
        (!global &&
            (!layouts ||
                Object.keys(layouts).length !== packages.length ||
                packages.some(
                    ({ path }) =>
                        !Object.hasOwn(layouts, path) ||
                        !isDigest(layouts[path]),
                )))
    ) {
        throw new Error('CDN package layout mismatch');
    }
    const release = new URL('./', url);
    const root = named ? release : new URL('../../objects/', url);
    // Anonymous preload links use "same-origin". This still omits cookies
    // on the CDN and lets the layout and boot consume the HTML requests.
    const metadataCredentials = named && url.origin !== window.location.origin
        ? 'same-origin' : 'omit';
    const resolve = (file: string) => {
        const resolved = new URL(file, release);
        if (!resolved.href.startsWith(release.href))
            throw new Error('Invalid CDN asset path');
        return resolved.href.slice(release.href.length);
    };
    const files = spec.files;
    const metadata = (file: string) => {
        const key = resolve(file);
        const digest = files[key];
        if (!isDigest(digest)) throw new Error('Unbound CDN asset');
        return new URL(named ? regionMetadata(key, packages.length > 1) : digest + '.bin', root);
    };
    const coarse =
        typeof matchMedia !== 'undefined' &&
        matchMedia('(pointer: coarse)').matches;
    // Small meshes need slots. Detail needs enough bytes for the water and
    // sky textures to overlap, even after the initial burst has ended.
    const MiB = 2 ** 20;
    const openingRequests = named ? (coarse ? 48 : 96) : undefined;
    const rangeWindow = named
        ? {
              foreground: (coarse ? 8 : 12) * MiB,
              detail: (coarse ? 12 : 20) * MiB,
              burst: (coarse ? 20 : 48) * MiB,
              batch: coarse ? MiB / 2 : MiB,
              focusMs: coarse ? 100 : 60,
              foregroundMs: coarse ? 1200 : 1050,
          }
        : undefined;
    const limit = openingRequests ?? (coarse ? 4 : 8);
    const get = chunks(limit);
    const useRanges = spec.mode === 'range';
    const indexes = new Map<string, Promise<ReturnType<typeof layout>>>();
    const start = (pack: Catalog['packages'][string]) => {
        const digest = global ?? layouts?.[pack.path];
        if (!isDigest(digest)) throw new Error('Unbound CDN package layout');
        const prior = indexes.get(digest);
        if (prior) return prior;
        const address = new URL(
            named ? regionLayout(pack.path, packages.length > 1) : digest + '.bin',
            root,
        );
        const index = loadMetadata(signal, async () => {
            const response = await transport.fetch('scene', address, {
                signal,
                credentials: metadataCredentials,
                redirect: 'error',
            });
            if (response.status !== 200)
                throw new Error('CDN layout: HTTP ' + response.status);
            return response.json();
        }).then((data) => layout(data, (useRanges ? 256 : 4) * 2 ** 20, named));
        indexes.set(digest, index);
        // A superseded selection may never reach its first archive read.
        // Failed work is not sticky when the user opens the same scene again.
        void index.catch(() => indexes.delete(digest));
        return index;
    };
    return {
        metadata,
        source(pack: Catalog['packages'][string]): PackageSource {
            // Fetch the compact address table alongside boot, not on each blob.
            const table = start(pack);
            const base = new URL(pack.path, release);
            const source = httpSource(
                base.href,
                (input, init) =>
                    transport.fetch('scene', metadata(input.href), {
                        ...init,
                        credentials: metadataCredentials,
                        redirect: 'error',
                    }),
                pack,
            );
            // The generic CZAR reader can stream through an ignored Range. For
            // pinned CDN shards that may mean reading hundreds of MiB for one
            // blob. Reject at the browser boundary; an edge fill may still run.
            const wire = useRanges
                ? httpSource(root.href, async (input, init, range) => {
                      const response = await transport.fetch(
                          'scene',
                          input,
                          { ...init, credentials: 'omit', redirect: 'error' },
                          range?.content,
                      );
                      const headers = init.headers;
                      const header =
                          headers && 'range' in headers
                              ? headers.range
                              : new Headers(headers).get('range');
                      // Leave multipart capability negotiation and HTTP errors
                      // to noclip. Its single reader checks the exact offsets.
                      if (!response.ok || header?.includes(','))
                          return response;
                      const span = response.headers.get('content-range');
                      if (
                          response.status !== 206 ||
                          !span ||
                          span.endsWith('/*') ||
                          response.headers.has('content-encoding')
                      ) {
                          void response.body?.cancel().catch(() => {});
                          throw new Error(
                              'Invalid CDN single range: HTTP ' +
                                  response.status,
                          );
                      }
                      return response;
                  }, undefined, limit, {
                      resumeByETag: named,
                      parallelProbe: named,
                  })
                : null;
            const readRanges: PackageSource['readRanges'] = async (
                path,
                ranges,
                abort,
            ) => {
                abort?.throwIfAborted();
                const file = resolve(new URL(webArchivePath(path), base).href);
                const archive = (await table).get(file);
                abort?.throwIfAborted();
                if (!archive)
                    throw new PackageChangedError(
                        'Unbound CDN archive: ' + path,
                    );
                const { offsets, digest } = archive;
                const groups = new Map<number, WirePiece[]>();
                for (const [index, range] of ranges.entries()) {
                    const { offset, length, fileSize } = range;
                    if (
                        offsets.at(-1) !== fileSize ||
                        !Number.isSafeInteger(offset) ||
                        !Number.isSafeInteger(length) ||
                        offset < 0 ||
                        length <= 0 ||
                        offset + length > fileSize
                    )
                        throw new PackageChangedError(
                            'Stale CDN archive: ' + path,
                        );
                    let lo = 0,
                        hi = offsets.length - 1;
                    while (lo + 1 < hi) {
                        const mid = (lo + hi) >>> 1;
                        if (offsets[mid] <= offset) lo = mid;
                        else hi = mid;
                    }
                    for (let i = lo; offsets[i] < offset + length; i++) {
                        const start = offsets[i],
                            end = offsets[i + 1];
                        const first = Math.max(start, offset);
                        const last = Math.min(end, offset + length);
                        const parts = groups.get(i) ?? [];
                        parts.push({
                            target: index,
                            at: first - offset,
                            range: {
                                offset: first - start,
                                length: last - first,
                                fileSize: end - start,
                                content: range.content,
                                progress: range.progress,
                            },
                        });
                        groups.set(i, parts);
                    }
                }
                const result: Bytes[] = [];
                const pending = Array.from(groups);
                let next = 0;
                const worker = async () => {
                    while (next < pending.length) {
                        abort?.throwIfAborted();
                        const [i, pieces] = pending[next++];
                        const start = offsets[i],
                            size = offsets[i + 1] - start;
                        const name = archive.folder
                            ? archive.folder + '/' + i + '.bin'
                            : digest + '/' + start + '-' + size + '.bin';
                        const spans = wire ? coalesceWirePieces(pieces) : null;
                        const chunks = wire
                            ? await wire.readRanges(
                                  name,
                                  spans!.map((span) => span.range),
                                  abort,
                              )
                            : null;
                        const body = wire
                            ? null
                            : await get(
                                  new URL(name, root),
                                  size,
                                  pieces[0].range,
                                  abort,
                              );
                        if (chunks) {
                            for (const [n, span] of spans!.entries()) {
                                const chunk = chunks[n];
                                for (const piece of span.members) {
                                    const at =
                                        piece.range.offset -
                                        span.range.offset;
                                    const part = chunk.subarray(
                                        at,
                                        at + piece.range.length,
                                    );
                                    // A coalesced span is shared by its members.
                                    // Copy those views so transferring one result
                                    // cannot detach a sibling's bytes.
                                    const target = piece.target;
                                    if (
                                        span.members.length === 1 &&
                                        at === 0 &&
                                        part.length === chunk.length &&
                                        piece.at === 0 &&
                                        part.length === ranges[target].length
                                    )
                                        result[target] = part;
                                    else
                                        (result[target] ??= new Uint8Array(
                                            ranges[target].length,
                                        )).set(part, piece.at);
                                }
                            }
                        } else {
                            for (const piece of pieces) {
                                const { target, range } = piece;
                                const part = body!.subarray(
                                    range.offset,
                                    range.offset + range.length,
                                );
                                (result[target] ??= new Uint8Array(
                                    ranges[target].length,
                                )).set(part, piece.at);
                            }
                        }
                    }
                };
                await Promise.all(
                    Array.from(
                        { length: Math.min(limit, pending.length) },
                        worker,
                    ),
                );
                abort?.throwIfAborted();
                return result;
            };
            return {
                ...source,
                openingRequests,
                rangeWindow,
                limitRequests: wire?.limitRequests,
                cruise: named
                    ? { requests: coarse ? 16 : 64, bytes: (coarse ? 2 : 4) * MiB }
                    : undefined,
                readRanges,
                async readRange(path, range, abort) {
                    return (await readRanges(path, [range], abort))[0];
                },
            };
        },
    };
}
