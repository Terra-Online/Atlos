import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';

import type { ByteRange } from '../package/package-source.ts';
import { DecodePool } from '../package/decode-pool.ts';
import type { ViewerPackage } from '../package/viewer-package.ts';

import type { ResidencyHandlers } from './residency.ts';
import { SCENE_PRIORITY, StreamManager } from './stream-manager.ts';

it('prioritizes drawable coverage on open and retires the burst when travel starts', async () => {
	const reads: string[] = [];
	const blobs: ViewerPackage['blobs'] = [BlobKind.Texture, BlobKind.Geometry, BlobKind.Texture, BlobKind.Instances].map((kind, i) => ({
		kind, codec: BlobCodec.None, archive: i + 1, offset: 0,
		length: i === 0 ? 131072 : 64, rawLength: i === 0 ? 131072 : 64,
	}));
	const source: Pick<ViewerPackage['source'], 'readRanges' | 'openingRequests' | 'releasePreload'> = {
		openingRequests: 3,
		releasePreload: () => { reads.push('end-opening'); },
		readRanges: (path, _ranges, signal) => new Promise((_, reject) => {
			reads.push(path);
			signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
		}),
	};
	const pkg = {
		manifest: { archives: ['core', 'fine', 'mesh', 'tail', 'instances'].map((name) => ({ name })) },
		blobs, source,
		blobRange(index: number) {
			const { archive, length } = blobs[index];
			return { archive, path: this.manifest.archives[archive].name, start: 0, length, archiveSize: length };
		},
	} as ViewerPackage;
	const stream = new StreamManager(pkg, new DecodePool(0), {} as ResidencyHandlers, {
		budgetBytes: 1024 ** 2, maxRequests: 1, uploadBytesPerFrame: 1024,
	});
	const draw = (frame: number) => {
		stream.beginFrame(frame);
		stream.want(0, 9000);
		stream.want(1, 20);
		stream.want(2, 10);
		stream.want(3, 1);
		stream.update({ coarseAnchor: () => null });
	};
	try {
		draw(1);
		assert.deepEqual(reads, ['instances', 'mesh', 'tail']);
		stream.visibility.cruising = true;
		stream.beginFrame(50);
		stream.update({ coarseAnchor: () => null });
		await setImmediate();
		stream.visibility.cruising = false;
		draw(51);
		assert.deepEqual(reads, ['instances', 'mesh', 'tail', 'end-opening', 'fine']);
	} finally {
		stream.destroy();
	}
});

it('bounds touch refinement and restores the normal queue after fast travel', async () => {
	const MiB = 2 ** 20;
	const blobs: ViewerPackage['blobs'] = Array.from({ length: 32 }, (_, i) => {
		const length = i < 16 ? MiB : 1024;
		return { kind: BlobKind.Texture, codec: BlobCodec.None, archive: i + 1, offset: 0, length, rawLength: length };
	});
	const source: Pick<ViewerPackage['source'], 'openingRequests' | 'cruise' | 'readRanges'> = {
		openingRequests: 32,
		cruise: { requests: 8, bytes: MiB },
		readRanges: (_path, _ranges, signal) => new Promise((_, reject) => {
			signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
		}),
	};
	const pkg = {
		manifest: { archives: Array.from({ length: blobs.length + 1 }, (_, i) => ({ name: String(i) })) },
		blobs, source,
		blobRange(index: number) {
			const { archive, length } = blobs[index];
			return { archive, path: String(archive), start: 0, length, archiveSize: length };
		},
	} as ViewerPackage;
	const stream = new StreamManager(pkg, new DecodePool(0), {} as ResidencyHandlers, {
		budgetBytes: 64 * MiB, maxRequests: 32, uploadBytesPerFrame: MiB,
	});
	const draw = (frame: number, first: number, count: number) => {
		stream.beginFrame(frame);
		for (let i = first; i < first + count; i++) stream.want(i, 1);
		stream.update({ coarseAnchor: () => null });
		return stream.stats.requestsInFlight;
	};
	try {
		// Simulate a very fast link. Each outstanding read holds 1 MiB.
		stream.stats.downloadedBytes = 100 * MiB;
		stream.visibility.pending = true;
		assert.equal(draw(1, 0, 16), 4);
		stream.visibility.pending = false;
		assert.equal(draw(2, 0, 16), 12);
		stream.visibility.cruising = true;
		draw(40, 0, 0);
		await setImmediate();
		// Small reads hit the travel slot limit before the byte window.
		assert.equal(draw(41, 16, 16), 8);
		stream.visibility.cruising = false;
		assert.equal(draw(42, 16, 16), 16);
	} finally {
		stream.destroy();
	}
});

// One pending read per archive makes admission observable without any GPU work.
function queuedStream(entries: [string, BlobKind, number][], guarded = false) {
	const MiB = 2 ** 20;
	const reads: string[] = [];
	const limits: number[] = [];
	const transfers = new Map<string, ByteRange['progress']>();
	const finish = new Map<string, () => void>();
	const blobs = entries.map(([, kind, length], i) => ({
		kind, codec: BlobCodec.None, archive: i + 1, offset: 0, length, rawLength: length,
	}));
	const source: Partial<ViewerPackage['source']> = {
		openingRequests: 96,
		cruise: { requests: 64, bytes: 4 * MiB },
		rangeWindow: {
			foreground: 6 * MiB, detail: 16 * MiB, burst: 36 * MiB,
			batch: MiB / 2, focusMs: 100, foregroundMs: 1400,
		},
		limitRequests: count => { limits.push(count); },
		readRanges: (path, ranges, signal) => new Promise((resolve, reject) => {
			reads.push(path);
			finish.set(path, () => resolve(ranges.map((range) => new Uint8Array(range.length))));
			transfers.set(path, ranges[0].progress);
			signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
		}),
	};
	const pkg = {
		manifest: { scene: { id: 'map02' }, archives: [{ name: 'core' }, ...entries.map(([name]) => ({ name }))] },
		blobs, source,
		blobRange(index: number) {
			const { archive, length } = blobs[index];
			return { archive, path: entries[index][0], start: 0, length, archiveSize: length };
		},
	} as ViewerPackage;
	const stream = new StreamManager(pkg, new DecodePool(0), {} as ResidencyHandlers, {
		budgetBytes: 64 * MiB, maxRequests: guarded ? 8 : 32, guarded, uploadBytesPerFrame: MiB,
	});
	let frame = 0;
	const draw = (...priorities: number[]) => {
		stream.beginFrame(++frame);
		priorities.forEach((priority, i) => stream.want(i, priority));
		stream.update({ coarseAnchor: () => null });
	};
	return { stream, reads, limits, draw, transfers, finish };
}

it('keeps detail behind the telephoto mesh chain but releases it even if a mesh stalls', (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw } = queuedStream([
		['fine', BlobKind.Texture, 2 ** 20],
		['mesh', BlobKind.Geometry, 1024],
		['tail', BlobKind.Texture, 64],
		['rows', BlobKind.Instances, 64],
	]);
	try {
		stream.visibility.lastZoom = now;
		draw(1e6, 3, 2, 1);
		assert.deepEqual(reads, ['rows', 'mesh', 'tail']);
		now = 1600;
		draw(1e6, 3, 2, 1);
		assert.equal(reads.length, 3);
		now = 10000;
		draw(1e6, 3, 2, 1);
		assert.deepEqual(reads, ['rows', 'mesh', 'tail', 'fine']);
	} finally {
		stream.destroy();
	}
});

it('resumes full textures when zoom stops over already resident geometry', (t) => {
	let now = 100;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw } = queuedStream([['detail', BlobKind.Texture, 2 ** 20]]);
	try {
		stream.visibility.lastZoom = now;
		draw(1);
		assert.equal(reads.length, 0);
		now += 200;
		draw(1);
		assert.deepEqual(reads, ['detail']);
	} finally {
		stream.destroy();
	}
});

it('releases the opening queue without cancelling a slow point mesh until departure', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw, finish } = queuedStream([
		['background', BlobKind.Geometry, 1024],
		['wall', BlobKind.Geometry, 16384],
		['mask', BlobKind.Texture, 4096],
	]);
	try {
		stream.startView([1, 2], { canPrime: () => true });
		draw(100);
		assert.deepEqual(reads, ['wall', 'mask']);
		// The instance list is still missing at the end of the 100 ms
		// focus interval. Ordinary reads now have access to the queue.
		now = 120;
		draw(100);
		assert.deepEqual(reads, ['wall', 'mask', 'background']);
		for (let i = 0; i < 40; i++) {
			now += 20;
			draw();
		}
		await setImmediate();
		assert.equal(stream.get(0)?.state, 'idle');
		assert.equal(stream.stats.requestsInFlight, 2);
		finish.get('mask')!();
		await setImmediate();
		assert.equal(stream.get(2)?.state, 'fetched');
		stream.visibility.cruising = true;
		for (let i = 0; i < 5; i++) draw();
		await setImmediate();
		assert.equal(stream.get(1)?.state, 'idle');
		assert.equal(stream.stats.requestsInFlight, 0);
		assert.equal(reads.length, 3);
	} finally {
		stream.destroy();
	}
});

it('batches a busy opening refill but lets a stalled link spend the remaining window', (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw, transfers } = queuedStream(
		Array.from({ length: 32 }, (_, i) => [String(i), BlobKind.Geometry, i < 6 ? 2 ** 20 : 4096]),
	);
	const tick = () => draw(...Array.from({ length: 32 }, (_, i) => 100 - i));
	try {
		stream.visibility.pending = true;
		tick();
		assert.equal(reads.length, 6);
		const prefix = transfers.get(reads[0]);
		assert.ok(prefix);
		prefix.responding = true;
		prefix.received = 128 * 1024;
		now = 25;
		tick();
		assert.equal(reads.length, 6);
		now = 300;
		tick();
		assert.equal(reads.length, 32);
	} finally {
		stream.destroy();
	}
});

it('starts at full capacity and adjusts outstanding bytes only after a network sample', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw, finish } = queuedStream(
		Array.from({ length: 16 }, (_, i) => [String(i), BlobKind.Geometry, 2 ** 20]),
	);
	const tick = () => draw(...Array.from({ length: 16 }, (_, i) => 20 - i));
	try {
		stream.visibility.pending = true;
		tick();
		assert.equal(reads.length, 6);
		// Even a late first response should refill the whole window.
		now = 500;
		finish.get(reads[0])!();
		await setImmediate();
		tick();
		assert.equal(stream.stats.requestsInFlight, 6);
		// On a slow link let current reads finish before admitting more.
		now = 900;
		finish.get(reads[1])!();
		await setImmediate();
		tick();
		assert.equal(stream.stats.requestsInFlight, 5);
		assert.equal(reads.length, 7);
		stream.visibility.pending = false;
		tick();
		assert.equal(stream.stats.requestsInFlight, 8);
		// A burst restores overlap while still opening.
		now = 980;
		for (const key of reads.slice(2, 5)) finish.get(key)!();
		await setImmediate();
		now = 1050;
		finish.get(reads[5])!();
		await setImmediate();
		tick();
		assert.equal(reads.length, 16);
	} finally {
		stream.destroy();
	}
});

it('schedules scene-wide lighting before fine mips without delaying geometry discovery', () => {
	const { stream, reads, draw } = queuedStream([
		['fine', BlobKind.Texture, 2 ** 20],
		['geometry', BlobKind.Geometry, 128],
		['lighting', BlobKind.Texture, 384 * 1024],
		['rows', BlobKind.Instances, 128],
	]);
	try {
		draw(8000, 20, SCENE_PRIORITY, 1);
		assert.deepEqual(reads, ['rows', 'lighting', 'geometry', 'fine']);
	} finally {
		stream.destroy();
	}
});

it('lets a newly visible surface overtake detail already waiting on a busy slow opening', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw, finish } = queuedStream([
		...Array.from({ length: 64 }, (_, i): [string, BlobKind, number] =>
			[String(i), BlobKind.Geometry, 2 ** 20]),
		['surface', BlobKind.TerrainSurface, 2 ** 18],
	]);
	const detail = Array.from({ length: 64 }, (_, i) => 100 - i);
	try {
		stream.visibility.pending = true;
		draw(...detail);
		assert.equal(reads.length, 6);
		now = 500;
		finish.get(reads[0])!();
		await setImmediate();
		now = 1500;
		finish.get(reads[1])!();
		await setImmediate();
		stream.visibility.pending = false;
		draw(...detail);
		assert.equal(reads.length, 6);
		now = 2500;
		for (const key of reads.slice(2)) finish.get(key)!();
		await setImmediate();
		draw(...detail, 1);
		assert.equal(reads[6], 'surface');
		assert.ok(stream.stats.requestsInFlight > 1);
	} finally {
		stream.destroy();
	}
});

it('leaves room for opening geometry before large textures without starving their low mips', () => {
	const { stream, reads, draw } = queuedStream([
		['mesh', BlobKind.Geometry, 1024],
		['tail', BlobKind.Texture, 4096],
		['fine', BlobKind.Texture, 2 ** 20],
	]);
	try {
		stream.visibility.pending = true;
		draw(3);
		draw(3, 2, 1e6);
		assert.deepEqual(reads, ['mesh', 'tail']);
		stream.visibility.pending = false;
		draw(3, 2, 1e6);
		assert.deepEqual(reads, ['mesh', 'tail', 'fine']);
	} finally {
		stream.destroy();
	}
});

it('does not mistake a batch of late completions for sustained opening bandwidth', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw, finish } = queuedStream(
		Array.from({ length: 30 }, (_, i) => [String(i), BlobKind.Geometry, 2 ** 20]),
	);
	const tick = () => draw(...Array.from({ length: 30 }, (_, i) => 50 - i));
	try {
		stream.visibility.pending = true;
		tick();
		now = 3000;
		finish.get(reads[0])!();
		await setImmediate();
		now = 3150;
		for (const key of reads.slice(1, 5)) finish.get(key)!();
		await setImmediate();
		stream.visibility.pending = false;
		tick();
		assert.equal(stream.stats.requestsInFlight, 8);
	} finally {
		stream.destroy();
	}
});

it('overlaps large detail ranges after flight without overriding the guarded stream budget', () => {
	for (const guarded of [false, true]) {
		const { stream, reads, limits, draw } = queuedStream([
			['water', BlobKind.Texture, 7 * 2 ** 20],
			['sky', BlobKind.Texture, 6 * 2 ** 20],
			['other', BlobKind.Texture, 4 * 2 ** 20],
		], guarded);
		try {
			stream.visibility.cruising = true;
			draw();
			stream.visibility.cruising = false;
			draw(10, 9, 8);
			assert.deepEqual(reads, guarded ? ['water'] : ['water', 'sky']);
			assert.deepEqual(limits, guarded ? [8] : []);
		} finally {
			stream.destroy();
		}
	}
});

it('confirms transient flyby requests without holding nearby meshes or texture tails', (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw } = queuedStream([
		['rows', BlobKind.Instances, 64],
		['mesh', BlobKind.Geometry, 64],
		['tail', BlobKind.Texture, 64],
		['fine', BlobKind.Texture, 128 * 1024],
	]);
	try {
		stream.visibility.cruising = true;
		draw(1);
		now = 20;
		draw(1, 100, 1, 1);
		assert.deepEqual(reads, ['rows', 'tail']);
		now = 40;
		draw(1, 600, 1, 1);
		assert.deepEqual(reads, ['rows', 'tail', 'mesh']);
		now = 100;
		draw(1, 600, 1, 1);
		assert.deepEqual(reads, ['rows', 'tail', 'mesh', 'fine']);
	} finally {
		stream.destroy();
	}
});

it('credits received bytes without releasing a permit or exceeding the bounded flight window', () => {
	const { stream, reads, draw, transfers } = queuedStream(
		Array.from({ length: 6 }, (_, i) => [String(i), BlobKind.Geometry, 2 ** 20]),
	);
	try {
		stream.visibility.cruising = true;
		const tick = () => draw(950, 900, 850, 800, 750, 700);
		tick();
		assert.equal(reads.length, 4);
		for (const key of reads) {
			const progress = transfers.get(key);
			assert.ok(progress);
			progress.responding = true;
			progress.received = 900 * 1024;
		}
		tick();
		assert.equal(reads.length, 5);
		assert.equal(stream.stats.requestsInFlight, 5);
	} finally {
		stream.destroy();
	}
});

it('confirms a short-lived large mip even on an idle link, then releases it on stopping', (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw } = queuedStream([['detail', BlobKind.Texture, 2 ** 20]]);
	try {
		stream.visibility.cruising = true;
		draw(500);
		now = 90;
		draw(500);
		assert.deepEqual(reads, []);
		stream.visibility.cruising = false;
		draw(500);
		assert.deepEqual(reads, ['detail']);
	} finally {
		stream.destroy();
	}
});

it('lets a tiny reselected light probe finish on a slow link but cancels on departure', async () => {
	const { stream, reads, draw } = queuedStream([['light', BlobKind.Irradiance, 730]]);
	try {
		draw(100);
		for (let i = 0; i < 4; i++) draw();
		await setImmediate();
		assert.equal(stream.stats.requestsInFlight, 0);

		draw(100);
		for (let i = 0; i < 14; i++) draw();
		await setImmediate();
		assert.deepEqual(reads, ['light', 'light']);
		assert.equal(stream.stats.requestsInFlight, 1);

		stream.visibility.cruising = true;
		draw();
		await setImmediate();
		assert.equal(stream.stats.requestsInFlight, 0);
	} finally {
		stream.destroy();
	}
});

it('reopens the travel window after a turn cancels a large mesh', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { stream, reads, draw } = queuedStream([
		['a', BlobKind.Geometry, 2 ** 20],
		['b', BlobKind.Geometry, 2 ** 20],
		['c', BlobKind.Geometry, 2 ** 20],
	]);
	try {
		stream.visibility.cruising = true;
		draw(900);
		for (let i = 0; i < 4; i++) draw();
		await setImmediate();
		assert.equal(stream.stats.requestsInFlight, 0);
		now = 100;
		draw(900, 800, 700);
		assert.deepEqual(reads, ['a', 'a', 'b']);
		now = 900;
		draw(900, 800, 700);
		assert.deepEqual(reads, ['a', 'a', 'b', 'c']);
	} finally {
		stream.destroy();
	}
});

function pendingRead(size: number, scene?: string) {
	// Stop at the range boundary. An aborted read must never reach a worker or GPU handler.
	const blobs: ViewerPackage['blobs'] = [
		{ kind: BlobKind.Texture, codec: BlobCodec.None, archive: 1, offset: 0, length: size, rawLength: size },
	];
	const source: Pick<ViewerPackage['source'], 'readRanges'> = {
		readRanges: (_path, _ranges, signal) => new Promise((_, reject) => {
			assert.ok(signal);
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		}),
	};
	const pkg = {
		manifest: { scene: { id: scene }, archives: [{ name: 'core.czar' }, { name: 'assets/test.czar' }] },
		blobs,
		source,
		blobRange: (index: number) => {
			assert.equal(index, 0);
			return { archive: 1, path: 'assets/test.czar', start: 128, length: size, archiveSize: 128 + size };
		},
	} as ViewerPackage;
	const stream = new StreamManager(pkg, new DecodePool(0), {} as ResidencyHandlers, {
		budgetBytes: Math.max(size * 2, 1024), maxRequests: 1, uploadBytesPerFrame: 1024,
	});
	const textures = { coarseAnchor: () => null };
	stream.beginFrame(1);
	stream.want(0, 1);
	stream.update(textures);
	assert.equal(stream.stats.requestsInFlight, 1);
	assert.equal(stream.loading, true);
	return { stream, textures };
}

it('clears the last cancelled read from stats without another traversal', async () => {
	const { stream, textures } = pendingRead(64);
	stream.beginFrame(50);
	stream.update(textures);
	await setImmediate();
	assert.equal(stream.loading, false);
	assert.equal(stream.stats.failed, 0);
	assert.equal(stream.stats.requestsInFlight, 0);
	stream.destroy();
});

it('keeps a large Wuling texture through one brief readback gap, but cancels after departure', async () => {
	const { stream, textures } = pendingRead(2 ** 20, 'map02');
	try {
		stream.beginFrame(14);
		stream.update(textures);
		await setImmediate();
		assert.equal(stream.stats.requestsInFlight, 1);
		stream.visibility.cruising = true;
		stream.beginFrame(15);
		stream.update(textures);
		await setImmediate();
		assert.equal(stream.stats.requestsInFlight, 0);
	} finally {
		stream.destroy();
	}
});
it('does not starve one large visible mip behind tiny refills on a stationary open', () => {
	const MiB = 2 ** 20;
	for (const [importance, expected] of [[1600, 'large'], [8, 'small']] as const) {
		const { stream, reads, draw } = queuedStream([
			['surface', BlobKind.TerrainSurface, 10 * MiB],
			['coverage', BlobKind.Instances, 5 * MiB],
			['large', BlobKind.Texture, 3 * MiB],
			['small', BlobKind.Texture, MiB],
		]);
		try {
			draw(100, 90, importance, 1);
			assert.deepEqual(reads, ['surface', 'coverage', expected]);
		} finally {
			stream.destroy();
		}
	}
});
