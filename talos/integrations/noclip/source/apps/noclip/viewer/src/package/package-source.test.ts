import assert from 'node:assert/strict';
import { it } from 'node:test';

import { BOOT_ARCHIVE, CORE_ARCHIVE } from '@endfield/noclip-format/manifest';

import {
	fileListSource,
	httpSource,
	PackageChangedError,
	parseByteRanges,
	preloadPackage,
	preloadRanges,
	readCachedRange,
} from './package-source.ts';

it('reuses the full core if a boot file is unavailable but never falls back after cancellation', async () => {
	const source = fileListSource([picked(new Uint8Array([42]), CORE_ARCHIVE)]);
	source.boot = { generation: 'a'.repeat(32), coreSha256: 'b'.repeat(64) };
	const reads: string[] = [];
	const read = source.readFile.bind(source);
	const controller = new AbortController();
	let cancel = false;
	source.readFile = async (name, signal) => {
		reads.push(name);
		if (cancel) {
			controller.abort();
		}
		return read(name, signal);
	};
	const ready = await preloadPackage(source, controller.signal);
	assert.equal(ready.boot, undefined);
	assert.deepEqual(await ready.readFile(CORE_ARCHIVE), new Uint8Array([42]));
	assert.deepEqual(reads, [BOOT_ARCHIVE, CORE_ARCHIVE]);
	cancel = true;
	await assert.rejects(preloadPackage(source, controller.signal), { name: 'AbortError' });
	assert.deepEqual(reads, [BOOT_ARCHIVE, CORE_ARCHIVE, BOOT_ARCHIVE]);
});

/** a file as a directory input lists it (Node's `File` has no `webkitRelativePath`) */
const picked = (bytes: Uint8Array<ArrayBuffer>, name: string): File =>
	Object.defineProperty(new File([bytes], name), 'webkitRelativePath', { value: `package/${name}` });

it('refuses range reads from an archive whose size no longer matches the manifest', async () => {
	const source = fileListSource([
		picked(new Uint8Array(4), CORE_ARCHIVE),
		picked(new Uint8Array([1, 2, 3, 4, 5, 6]), 'shard.czar'),
	]);
	assert.deepEqual(
		await source.readRange('shard.czar', { offset: 2, length: 3, fileSize: 6 }),
		new Uint8Array([3, 4, 5]),
	);
	assert.deepEqual(
		await readCachedRange(source, 'shard.czar', { offset: 2, length: 3, fileSize: 6 }),
		new Uint8Array([3, 4, 5]),
	);
	await assert.rejects(
		source.readRange('shard.czar', { offset: 2, length: 3, fileSize: 8 }),
		PackageChangedError,
	);
});

it('shares an exact CDN asset identity across scenes for single and multi-range reads', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.test/') });
	try {
		const release = { generation: 'a'.repeat(32), coreSha256: 'b'.repeat(64) };
		const base = 'https://data.test/releases/1234/packages/';
		const file = 'shared/assets-0123456789abcdef.czar';
		const urls: string[] = [];
		const first = httpSource(base + 'map01/', async (url, init) => {
			urls.push(url.href);
			const range = new Headers(init.headers).get('range');
			if (range === 'bytes=0-0') {
				return new Response('a', { status: 206, headers: { 'Content-Range': 'bytes 0-0/64' } });
			}
			return new Response('--abc\r\nContent-Range: bytes 0-0/64\r\n\r\na\r\n' +
				'--abc\r\nContent-Range: bytes 32-32/64\r\n\r\nb\r\n--abc--\r\n', {
				status: 206, headers: { 'Content-Type': 'multipart/byteranges; boundary=abc' },
			});
		}, release);
		const second = httpSource(base + 'map02', fetch, release);
		const range = { offset: 0, length: 1, fileSize: 64 };
		assert.equal(first.archiveCacheKey?.(file), base + file);
		assert.equal(second.archiveCacheKey?.(file), base + file);
		assert.equal(first.archiveCacheKey?.('shared/other-0123456789abcdef.czar'), null);
		assert.equal(first.archiveCacheKey?.('../' + file), null);
		assert.equal((await first.readRange(file, range))[0], 97);
		const result = await first.readRanges(file, [range, { ...range, offset: 32 }]);
		assert.deepEqual(result.map(bytes => bytes[0]), [97, 98]);
		assert.deepEqual(urls, [base + file, base + file]);
	} finally {
		if (previous) {
			Object.defineProperty(globalThis, 'location', previous);
		} else {
			Reflect.deleteProperty(globalThis, 'location');
		}
	}
});

it('allows content-named CDN blobs only for explicitly pinned public packages', () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', {
		configurable: true,
		value: new URL('https://viewer.test/'),
	});
	try {
		const path = 'assets/common.1-0123456789abcdef.czar';
		const remote = 'https://data.test/release/map02/';
		const release = { generation: 'a'.repeat(32) };
		assert.equal(httpSource('/map02').archiveCacheKey?.(path), 'https://viewer.test/map02/' + path);
		assert.equal(httpSource(remote).archiveCacheKey?.(path), null);
		assert.equal(httpSource(remote, fetch, release).archiveCacheKey?.(path), remote + path);
		assert.equal(httpSource(remote, fetch, release).archiveCacheKey?.(CORE_ARCHIVE), null);
		for (const url of [
			remote + '?token=test',
			remote + '#hint',
			'https://name:password@data.test/',
			'http://data.test/',
		]) {
			assert.equal(httpSource(url, fetch, release).archiveCacheKey?.(path), null);
		}
	} finally {
		if (previous) {
			Object.defineProperty(globalThis, 'location', previous);
		} else {
			Reflect.deleteProperty(globalThis, 'location');
		}
	}
});

it('reads several ranges of a local file, each into a buffer of its own', async () => {
	const source = fileListSource([
		picked(new Uint8Array(4), CORE_ARCHIVE),
		picked(new Uint8Array([1, 2, 3, 4, 5, 6]), 'shard.czar'),
	]);
	const [a, b] = await source.readRanges('shard.czar', [
		{ offset: 0, length: 2, fileSize: 6 },
		{ offset: 4, length: 2, fileSize: 6 },
	]);
	assert.deepEqual(a, new Uint8Array([1, 2]));
	assert.deepEqual(b, new Uint8Array([5, 6]));
	assert.notEqual(a.buffer, b.buffer);
});

it('splits a multipart/byteranges body by its parts’ content ranges', () => {
	const text = (value: string): number[] => [...new TextEncoder().encode(value)];
	// the first part's bytes hold a line break and the boundary itself, which only the lengths tell apart
	const first = text('\r\n--b\r\n');
	const body = new Uint8Array([
		...text('--b\r\nContent-Type: application/octet-stream\r\n'),
		...text(`Content-Range: bytes 10-${10 + first.length - 1}/100\r\n\r\n`),
		...first,
		...text('\r\n--b\r\ncontent-range: bytes 40-41/*\r\n\r\n'),
		7,
		8,
		...text('\r\n--b--\r\n'),
	]);
	const parts = parseByteRanges(body, 'b');
	assert.deepEqual(
		parts.map(({ offset, fileSize, bytes }) => ({ offset, fileSize, bytes: [...bytes] })),
		[
			{ offset: 10, fileSize: 100, bytes: first },
			{ offset: 40, fileSize: null, bytes: [7, 8] },
		],
	);
	assert.throws(() => parseByteRanges(body.subarray(0, body.length - 12).slice(), 'b'), /malformed/);
});

it('reads adjacent misses once and keeps the aligned byte slices independently transferable', async () => {
	const source = httpSource('/packages/test/');
	const spans: number[][] = [];
	source.readRange = async (_path, { offset, length }) => {
		spans.push([offset, length]);
		return Uint8Array.from({ length }, (_, i) => offset + i);
	};
	const [a, b] = await source.readRanges('asset', [
		{ offset: 16, length: 1, fileSize: 64 },
		{ offset: 32, length: 3, fileSize: 64 },
	]);
	assert.deepEqual(spans, [[16, 19]]);
	assert.deepEqual([...a], [16]);
	a.buffer.transfer();
	assert.deepEqual([...b], [32, 33, 34]);
});

it('resumes a cancelled immutable mip twice and never joins bytes from changed archives', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.test/') });
	try {
		const length = 512 * 1024;
		const step = 128 * 1024;
		const range = { offset: 96, length, fileSize: length + 160 };
		const path = 'assets/common-0123456789abcdef.czar';
		for (const changed of [false, true]) {
			const starts: number[] = [];
			let abort = new AbortController();
			const source = httpSource('/scene/', async (_url, init) => {
				const start = Number(new Headers(init.headers).get('range')!.slice(6).split('-')[0]);
				starts.push(start);
				const attempt = starts.length;
				let sent = false;
				const body = new ReadableStream({
					pull(controller) {
						if (sent) {
							abort.abort();
							controller.error(abort.signal.reason);
							return;
						}
						sent = true;
						const remaining = range.offset + length - start;
						controller.enqueue(new Uint8Array(attempt < 3 ? step : remaining).fill(attempt));
						if (attempt === 3) controller.close();
					},
				}, { highWaterMark: 0 });
				return new Response(body, { status: 206, headers: {
					'Content-Range': `bytes ${start}-${range.offset + length - 1}/${range.fileSize}`,
					ETag: changed && attempt === 3 ? '"new"' : '"one"',
				} });
			}, { generation: 'a'.repeat(32), coreSha256: 'b'.repeat(64) });
			await assert.rejects(source.readRange(path, range, abort.signal), { name: 'AbortError' });
			abort = new AbortController();
			await assert.rejects(source.readRange(path, range, abort.signal), { name: 'AbortError' });
			abort = new AbortController();
			const last = source.readRange(path, range, abort.signal);
			if (changed) {
				await assert.rejects(last, PackageChangedError);
			} else {
				const data = await last;
				assert.equal(data.byteLength, length);
				assert.ok(data.every((byte, i) => byte === Math.min(3, 1 + Math.floor(i / step))));
			}
			assert.deepEqual(starts, [96, 96 + step, 96 + step * 2]);
		}
	} finally {
		if (previous) Object.defineProperty(globalThis, 'location', previous);
		else Reflect.deleteProperty(globalThis, 'location');
	}
});

it('reads across stream chunks and cancels an ignored range before the rest of a large shard', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.test/') });
	try {
		let pulls = 0, cancelled = false;
		const size = 1024 * 1024 * 1024;
		const source = httpSource('/scene', async () => new Response(new ReadableStream({
			pull(controller) {
				pulls++;
				if (pulls > 2) throw new Error('read past the requested region');
				controller.enqueue(pulls === 1 ? Uint8Array.of(0, 1, 2) : Uint8Array.of(3, 4, 5));
			},
			cancel() {
				cancelled = true;
			},
		}, { highWaterMark: 0 }), { headers: { 'Content-Length': String(size) } }));
		const bytes = await source.readRange('large.czar', { offset: 2, length: 3, fileSize: size });
		assert.deepEqual([...bytes], [2, 3, 4]);
		assert.equal(bytes.buffer.byteLength, 3);
		assert.ok(cancelled);
		assert.equal(pulls, 2);

		// A response with no known decoded size must still match the pinned archive.
		const unknown = httpSource('/scene', async () => new Response(Uint8Array.of(0, 1, 2, 3, 4)));
		const range = { offset: 1, length: 2, fileSize: 5 };
		assert.deepEqual([...await unknown.readRange('small.czar', range)], [1, 2]);
		await assert.rejects(unknown.readRange('small.czar', { ...range, fileSize: 4 }), PackageChangedError);
		const truncated = httpSource('/scene', async () => new Response(Uint8Array.of(0), {
			headers: { 'Content-Length': '5' },
		}));
		await assert.rejects(truncated.readRange('small.czar', range), (error: unknown) =>
			error instanceof Error && !(error instanceof PackageChangedError) && /short read/.test(error.message));
		const compressed = httpSource('/scene', async () => Object.defineProperty(
			new Response(Uint8Array.of(0, 1, 2, 3, 4), { headers: { 'Content-Length': '3' } }),
			'type', { value: 'cors' },
		));
		assert.deepEqual([...await compressed.readRange('small.czar', range)], [1, 2]);
		const replaced = httpSource('/scene', async () => new Response(Uint8Array.of(1), {
			status: 206, headers: { 'Content-Range': 'bytes 1-1/2' },
		}));
		await assert.rejects(replaced.readRange('small.czar', range), PackageChangedError);
	} finally {
		if (previous) Object.defineProperty(globalThis, 'location', previous);
		else Reflect.deleteProperty(globalThis, 'location');
	}
});

it('keeps injected transport metadata for multipart reads and their single-range fallback', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', {
		configurable: true,
		value: { href: 'https://viewer.test/' },
	});
	try {
		for (const multipart of [true, false]) {
			const calls: { range: string | null; content: unknown }[] = [];
			const source = httpSource('https://data.test/map02/', async (url, init, metadata) => {
				assert.equal(url.href, 'https://data.test/map02/shard.czar');
				const range = new Headers(init.headers).get('range');
				calls.push({ range, content: metadata?.content });
				// Leave more than one alignment gap so this exercises real multipart I/O.
				if (range === 'bytes=0-1,32-33') {
					if (!multipart) {
						return new Response('ab' + '.'.repeat(30) + 'ef');
					}
					return new Response(
						'--b\r\nContent-Range: bytes 0-1/34\r\n\r\nab\r\n--b\r\nContent-Range: bytes 32-33/34\r\n\r\nef\r\n--b--\r\n',
						{
							status: 206,
							headers: { 'content-type': 'multipart/byteranges; boundary=b' },
						},
					);
				}
				return new Response(range === 'bytes=0-1' ? 'ab' : 'ef', {
					status: 206,
					headers: { 'content-range': range === 'bytes=0-1' ? 'bytes 0-1/34' : 'bytes 32-33/34' },
				});
			});
			const parts = await source.readRanges('shard.czar', [
				{ offset: 0, length: 2, fileSize: 34, content: [{ kind: 'geometry', bytes: 2 }] },
				{ offset: 32, length: 2, fileSize: 34, content: [{ kind: 'texture', bytes: 2 }] },
			]);
			assert.deepEqual(
				parts.map((bytes) => new TextDecoder().decode(bytes)),
				['ab', 'ef'],
			);
			assert.deepEqual(calls[0].content, [
				{ kind: 'geometry', bytes: 2 },
				{ kind: 'texture', bytes: 2 },
			]);
			assert.equal(calls.length, multipart ? 1 : 3);
			if (!multipart) {
				assert.deepEqual(
					calls.slice(1).map((call) => call.content),
					[[{ kind: 'geometry', bytes: 2 }], [{ kind: 'texture', bytes: 2 }]],
				);
			}
		}
		const adjacent = httpSource('/packages/test/', async (_url, init, metadata) => {
			assert.equal(new Headers(init.headers).get('range'), 'bytes=0-16');
			assert.deepEqual(metadata?.content, [{ kind: 'geometry', bytes: 2 }, { kind: 'texture', bytes: 1 }]);
			return new Response(new Uint8Array(17), { status: 206, headers: { 'content-range': 'bytes 0-16/17' } });
		});
		const ranges = [
			{ offset: 0, length: 2, fileSize: 17, content: [{ kind: 'geometry', bytes: 2 }] },
			{ offset: 16, length: 1, fileSize: 17, content: [{ kind: 'texture', bytes: 1 }] },
		];
		await adjacent.readRanges('shard.czar', ranges);
		assert.equal(ranges[0].content.length, 1);
		// Same length and archive size, but for a different blob. Never store
		// this under the requested range's persistent key.
		const stale = httpSource('/packages/test/', async () =>
			new Response('AB', { status: 206, headers: { 'content-range': 'bytes 0-1/34' } }),
		);
		await assert.rejects(
			stale.readRange('shard.czar', { offset: 32, length: 2, fileSize: 34 }),
			/unexpected Content-Range/,
		);
	} finally {
		if (previous) {
			Object.defineProperty(globalThis, 'location', previous);
		} else {
			Reflect.deleteProperty(globalThis, 'location');
		}
	}
});

it('credits payload bytes before a multipart body completes without handing off partial ranges', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'https://viewer.test/' } });
	try {
		const size = 256 * 1024;
		const second = size + 128;
		const fileSize = second + 1;
		const header = new TextEncoder().encode(`--b\r\nContent-Range: bytes 0-${size - 1}/${fileSize}\r\n\r\n`);
		const footer = new TextEncoder().encode(`\r\n--b\r\nContent-Range: bytes ${second}-${second}/${fileSize}\r\n\r\nx\r\n--b--\r\n`);
		const progress = { received: 0, responding: false };
		const gate = Promise.withResolvers<void>();
		const source = httpSource('https://data.test/', async () => {
			const body = new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(header);
					controller.enqueue(new Uint8Array(size).fill(7));
					await gate.promise;
					controller.enqueue(footer);
					controller.close();
				},
			});
			return new Response(body, {
				status: 206,
				headers: {
					'Content-Type': 'multipart/byteranges; boundary=b',
					'Content-Length': String(header.length + size + footer.length),
				},
			});
		});
		const response = source.readRanges('a', [
			{ offset: 0, length: size, fileSize, progress },
			{ offset: second, length: 1, fileSize, progress },
		]);
		await new Promise(resolve => setTimeout(resolve, 0));
		const credit = progress.received;
		gate.resolve();
		const [a, b] = await response;
		assert.ok(credit > 0 && credit <= size);
		assert.equal(progress.received, size + 1);
		assert.equal(a.length, size);
		assert.equal(a[0], 7);
		assert.equal(b[0], 120);
	} finally {
		if (previous) Object.defineProperty(globalThis, 'location', previous);
		else Reflect.deleteProperty(globalThis, 'location');
	}
});

it('limits simultaneous single-range fallback bodies and negotiates multipart only once', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.test/') });
	try {
		const ranges = Array.from({ length: 16 }, (_, i) => ({ offset: 32 * i, length: 1, fileSize: 512 }));
		let active = 0;
		let peak = 0;
		let attempts = 0;
		const source = httpSource('/release/', async (_url, init) => {
			const header = new Headers(init.headers).get('range')!;
			if (header.includes(',')) {
				attempts++;
				await new Promise((resolve) => setTimeout(resolve, 5));
				return new Response(null, { status: 416 });
			}
			const offset = Number(header.split('=')[1].split('-')[0]);
			peak = Math.max(++active, peak);
			return new Response(new ReadableStream<Uint8Array>({
				async start(controller) {
					await new Promise((resolve) => setTimeout(resolve, 2));
					active--;
					controller.enqueue(Uint8Array.of(offset / 32));
					controller.close();
				},
			}), { status: 206, headers: { 'content-range': 'bytes ' + offset + '-' + offset + '/512' } });
		});
		const parts = await Promise.all(Array.from({ length: 5 }, () => source.readRanges('assets.czar', ranges)));
		assert.equal(attempts, 1);
		assert.equal(peak, 8);
		for (const row of parts) {
			assert.deepEqual(row.map((bytes) => bytes[0]), ranges.map((_, index) => index));
		}
		let requests = 0;
		const busy = httpSource('/release/', async () => {
			requests++;
			return new Response(null, { status: 429 });
		});
		await assert.rejects(busy.readRanges('assets.czar', ranges), /HTTP 429/);
		assert.equal(requests, 1);
	} finally {
		if (previous) {
			Object.defineProperty(globalThis, 'location', previous);
		} else {
			Reflect.deleteProperty(globalThis, 'location');
		}
	}
});

it('shares FIFO permits across whole files, single ranges and negotiated multipart until bodies settle', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.test/') });
	const probe = Promise.withResolvers<void>();
	const drain = Promise.withResolvers<void>();
	try {
		const ranges = [0, 32].map((offset) => ({ offset, length: 1, fileSize: 33 }));
		const calls: string[] = [];
		const source = httpSource('/preview/', async (url, init) => {
			const range = new Headers(init.headers).get('range');
			const multi = !!range?.includes(',');
			calls.push(url.pathname.split('/').at(-1)!);
			const gate = calls.length === 1 ? probe : drain;
			const text = multi ? '--b\r\nContent-Range: bytes 0-0/33\r\n\r\na\r\n--b\r\nContent-Range: bytes 32-32/33\r\n\r\nb\r\n--b--\r\n' : 'a';
			const headers = new Headers();
			if (multi) headers.set('Content-Type', 'multipart/byteranges; boundary=b');
			else if (range) headers.set('Content-Range', 'bytes 0-0/33');
			return new Response(new ReadableStream<Uint8Array>({
				async start(controller) {
					await gate.promise;
					controller.enqueue(new TextEncoder().encode(text));
					controller.close();
				},
			}), { status: range ? 206 : 200, headers });
		});
		const first = source.readRanges('probe', ranges);
		const stop = new AbortController();
		const waiting = source.readRanges('waiting', ranges, stop.signal);
		stop.abort();
		await assert.rejects(waiting, { name: 'AbortError' });
		assert.deepEqual(calls, ['probe']);
		const batch = Array.from({ length: 8 }, (_, i) => source.readRanges('batch' + i, ranges));
		// The first response has headers but no bytes. Keep its permit while
		// starting the other seven bodies without another round trip.
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, ['probe', ...Array.from({ length: 7 }, (_, i) => 'batch' + i)]);
		probe.resolve();
		await first;
		const file = source.readFile('core');
		const cancel = new AbortController();
		const queued = source.readRanges('cancelled', ranges, cancel.signal);
		const single = source.readRange('single', ranges[0]);
		cancel.abort();
		await assert.rejects(queued, { name: 'AbortError' });
		// Headers have been returned, but all eight multipart bodies are blocked.
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(calls.length, 9);
		drain.resolve();
		await Promise.all([...batch, file, single]);
		assert.deepEqual(calls.slice(9), ['core', 'single']);
	} finally {
		probe.resolve();
		drain.resolve();
		if (previous) Object.defineProperty(globalThis, 'location', previous);
		else Reflect.deleteProperty(globalThis, 'location');
	}
});

it('bounds parallel CDN probes, honors guard downgrades, and releases cancelled consumers', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
	Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.test/') });
	try {
		for (const guarded of [false, true]) {
			const ranges = [0, 32].map((offset) => ({ offset, length: 1, fileSize: 33 }));
			const ready = Promise.withResolvers<void>();
			let attempts = 0;
			const source = httpSource('/release/', async (_url, init) => {
				const range = new Headers(init.headers).get('range')!;
				if (range.includes(',')) {
					attempts++;
					await ready.promise;
					return new Response(null, { status: 416 });
				}
				const at = Number(range.split('=')[1].split('-')[0]);
				return new Response(Uint8Array.of(at), {
					status: 206, headers: { 'content-range': 'bytes ' + at + '-' + at + '/33' },
				});
			}, undefined, 48, { parallelProbe: true });
			if (guarded) source.limitRequests?.(8);
			const work = Promise.all(Array.from({ length: 9 }, () => source.readRanges('assets.czar', ranges)));
			const cancel = new AbortController();
			const late = source.readRanges('assets.czar', ranges, cancel.signal);
			cancel.abort();
			await assert.rejects(late, { name: 'AbortError' });
			assert.equal(attempts, guarded ? 1 : 4);
			ready.resolve();
			for (const pair of await work) assert.deepEqual(pair.map((p) => p[0]), [0, 32]);
			assert.equal(attempts, guarded ? 1 : 4);
		}
	} finally {
		if (previous) Object.defineProperty(globalThis, 'location', previous);
		else Reflect.deleteProperty(globalThis, 'location');
	}
});
it('shares only matching first-view reads and falls back to normal demand after a missed hint', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const ranges = [0, 4, 8].map((offset) => ({ fileSize: 12, offset, length: 4 }));
	const log: number[][] = [];
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const source = {
		...fileListSource([picked(new Uint8Array(12), CORE_ARCHIVE)]),
		archiveCacheKey: (path: string) => path,
		async readRanges(_path: string, batch: readonly { offset: number }[]) {
			log.push(batch.map(({ offset }) => offset));
			if (log.length === 1) {
				started.resolve();
				await release.promise;
			}
			if (batch[0].offset === 8 && log.length === 2) throw new Error('hint dropped');
			return batch.map(({ offset }) => new Uint8Array(4).fill(offset));
		},
	};
	const ready = preloadRanges(source, Promise.resolve([
		{ path: 'a', ranges: [ranges[0]] },
		{ path: 'a', ranges: [ranges[2]] },
	]), new AbortController().signal);
	await started.promise;
	// The index is cheap, the boot and GPU setup may still be pending.
	t.mock.timers.tick(8000);
	const reading = ready.readRanges('a', ranges);
	release.resolve();
	const bytes = await reading;
	assert.deepEqual(log, [[0], [8], [4], [8]]);
	assert.deepEqual(bytes.map((part) => part[0]), [0, 4, 8]);
	structuredClone(bytes[0].buffer, { transfer: [bytes[0].buffer] });
	assert.equal(bytes[1].byteLength, 4);
	assert.equal((await ready.readRanges('a', [ranges[0]]))[0].byteLength, 4);
});

it('drops unclaimed preload ranges when the opening view ends', async () => {
	const source = fileListSource([picked(new Uint8Array(8), CORE_ARCHIVE)]);
	const ranges = [{ fileSize: 8, offset: 0, length: 4 }];
	const warm = Promise.withResolvers<void>();
	let reads = 0;
	const ready = preloadRanges({
		...source,
		archiveCacheKey: (path) => path,
		async readRanges() {
			reads++;
			warm.resolve();
			return [new Uint8Array(4)];
		},
	}, Promise.resolve([{ path: 'a', ranges }]), new AbortController().signal);
	await warm.promise;
	ready.releasePreload?.();
	await ready.readRanges('a', ranges);
	assert.equal(reads, 2);
});

it('does not prefetch a view after on-demand streaming has already started', async () => {
	const data = new Uint8Array(8);
	const source = fileListSource([picked(data, CORE_ARCHIVE)]);
	const ranges = [{ fileSize: 8, offset: 0, length: 4 }];
	const release = Promise.withResolvers<{ path: string; ranges: typeof ranges }[]>();
	let reads = 0;
	const ready = preloadRanges({
		...source,
		archiveCacheKey: (path) => path,
		async readRanges() {
			reads++;
			return [data.slice(0, 4)];
		},
	}, release.promise, new AbortController().signal);
	await ready.readRanges('b', ranges);
	release.resolve([{ path: 'b', ranges }]);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(reads, 1);
});
