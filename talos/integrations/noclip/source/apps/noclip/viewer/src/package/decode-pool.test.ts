import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import { BlobCodec } from '@endfield/noclip-format/blobs';

import { DecodePool, DecoderLost, POSTED_PER_WORKER, SharedBytes } from './decode-pool.ts';
import type { WorkerMessage } from './decode-protocol.ts';

/** records what the pool posts, and answers when told to */
class FakeWorker extends EventTarget {
	static made: FakeWorker[] = [];
	packets: { messages: WorkerMessage[]; transfer: unknown[] }[] = [];
	posted: { message: WorkerMessage; transfer: unknown[] }[] = [];

	constructor() {
		super();
		FakeWorker.made.push(this);
	}

	postMessage(message: WorkerMessage | WorkerMessage[], transfer: unknown[]): void {
		if (Array.isArray(message)) this.packets.push({ messages: message, transfer });
		else this.posted.push({ message, transfer });
	}

	terminate(): void {}

	/** answers a decode request as a decoded texture */
	answer(id: number): void {
		this.dispatchEvent(
			new MessageEvent('message', { data: [{ id, kind: 'texture', data: new ArrayBuffer(0) }] }),
		);
	}
}

const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
before(() => {
	Object.defineProperty(globalThis, 'Worker', { value: FakeWorker, configurable: true, writable: true });
});
after(() => {
	if (original === undefined) {
		Reflect.deleteProperty(globalThis, 'Worker');
	} else {
		Object.defineProperty(globalThis, 'Worker', original);
	}
});

const job = (bytes: SharedBytes, offset: number, length: number) => ({
	kind: 'texture' as const,
	bytes,
	offset,
	length,
	codec: BlobCodec.None,
	rawLength: length,
});

const types = (worker: FakeWorker): string[] => worker.posted.map(({ message }) => message.type);

it("sends a read's buffer once to the worker taking its first job, and its other jobs there too", async () => {
	FakeWorker.made = [];
	const pool = new DecodePool(2);
	const [first, second] = FakeWorker.made;
	const signal = new AbortController().signal;
	const read = new SharedBytes(new ArrayBuffer(32), 2);
	const other = new SharedBytes(new ArrayBuffer(16), 1);

	const decoded = pool.run(job(read, 0, 16), signal);
	pool.run(job(read, 16, 16), signal);
	pool.run(job(other, 0, 16), signal);

	assert.deepEqual(types(first), ['buffer', 'decode', 'decode']);
	assert.deepEqual(types(second), ['buffer', 'decode']);
	const [buffer, a, b] = first.posted;
	assert.deepEqual(buffer.transfer, [read.data], 'transferred whole');
	assert.ok(a.message.type === 'decode' && b.message.type === 'decode');
	assert.deepEqual([a.message.request.offset, a.message.request.last], [0, false]);
	assert.deepEqual([b.message.request.offset, b.message.request.last], [16, true]);

	first.answer(a.message.request.id);
	assert.equal((await decoded).kind, 'texture');
	pool.destroy();
});

it('uses only the decoder slots that the host actually granted', () => {
	FakeWorker.made = [];
	class LimitedWorker extends FakeWorker {
		constructor() {
			if (FakeWorker.made.length) throw new Error('worker limit');
			super();
		}
	}
	Object.defineProperty(globalThis, 'Worker', { value: LimitedWorker });
	try {
		const pool = new DecodePool(4);
		assert.equal(pool.free, POSTED_PER_WORKER);
		assert.throws(() => new DecodePool(1), DecoderLost);
		pool.destroy();
	} finally {
		Object.defineProperty(globalThis, 'Worker', { value: FakeWorker });
	}
});

it('tells the worker to free a buffer once its remaining jobs are released instead of run', () => {
	FakeWorker.made = [];
	const pool = new DecodePool(1);
	const [worker] = FakeWorker.made;
	const read = new SharedBytes(new ArrayBuffer(32), 3);

	pool.run(job(read, 0, 16), new AbortController().signal);
	pool.release(read);
	assert.deepEqual(types(worker), ['buffer', 'decode']);
	pool.release(read);
	assert.deepEqual(types(worker), ['buffer', 'decode', 'release']);

	// bytes no job reached stay on the main thread
	const unused = new SharedBytes(new ArrayBuffer(16), 1);
	pool.release(unused);
	assert.equal(worker.posted.length, 3);
	pool.destroy();
});

it('keeps a job for a full worker queued while others go to idle workers', () => {
	FakeWorker.made = [];
	const pool = new DecodePool(2);
	const [first, second] = FakeWorker.made;
	const signal = new AbortController().signal;
	const jobs = POSTED_PER_WORKER + 1;
	const read = new SharedBytes(new ArrayBuffer(16 * (jobs + 1)), jobs + 1);

	for (let i = 0; i < jobs; i++) {
		pool.run(job(read, i * 16, 16), signal);
	}
	const other = new SharedBytes(new ArrayBuffer(16), 1);
	pool.run(job(other, 0, 16), signal);
	// a worker's fill posted to the first worker, one waiting for it; the other read went to the idle worker
	assert.equal(types(first).filter((type) => type === 'decode').length, POSTED_PER_WORKER);
	assert.deepEqual(types(second), ['buffer', 'decode']);

	const posted = first.posted[1].message;
	assert.ok(posted.type === 'decode');
	first.answer(posted.request.id);
	assert.equal(types(first).filter((type) => type === 'decode').length, jobs);
	pool.release(read);
	assert.equal(types(first).at(-1), 'release');
	pool.destroy();
});
it('groups small reads with their transfers and balances workers by outstanding bytes', async () => {
	FakeWorker.made = [];
	const pool = new DecodePool(2);
	const [first, second] = FakeWorker.made;
	const signal = new AbortController().signal;
	const large = new SharedBytes(new ArrayBuffer(2 ** 20), 1);
	const shared = new SharedBytes(new ArrayBuffer(32), 2);
	const tiny = new SharedBytes(new ArrayBuffer(8), 1);
	const jobs: ReturnType<typeof pool.run>[] = [];
	pool.run(job(large, 0, large.data.byteLength), signal);
	pool.batch(() => {
		jobs.push(pool.run(job(shared, 0, 16), signal));
		jobs.push(pool.run(job(shared, 16, 16), signal));
		jobs.push(pool.run(job(tiny, 0, 8), signal));
	});
	assert.equal(first.packets.length, 0);
	assert.equal(second.packets.length, 1);
	const { messages, transfer } = second.packets[0];
	assert.deepEqual(messages.map(m => m.type), ['buffer', 'decode', 'decode', 'buffer', 'decode']);
	assert.deepEqual(transfer, [shared.data, tiny.data]);
	const replies = messages.flatMap(m => m.type === 'decode' ?
		[{ id: m.request.id, kind: 'texture', data: new ArrayBuffer(0) }] : []);
	second.dispatchEvent(new MessageEvent('message', { data: replies.reverse() }));
	assert.equal((await Promise.all(jobs)).length, 3);
	assert.equal(pool.free, 2 * POSTED_PER_WORKER - 1);
	pool.destroy();
});

it('retires a broken decoder and settles jobs still waiting on its transferred buffer', async () => {
	FakeWorker.made = [];
	const pool = new DecodePool(2);
	const [first, second] = FakeWorker.made;
	const signal = new AbortController().signal;
	const errors: Error[] = [];
	pool.onUnavailable = error => errors.push(error);
	const count = POSTED_PER_WORKER + 1;
	const held = new SharedBytes(new ArrayBuffer(count * 16), count + 1);
	const results = Promise.allSettled(Array.from({ length: count }, (_, i) => pool.run(job(held, i * 16, 16), signal)));
	first.dispatchEvent(new Event('messageerror'));
	for (const result of await results) {
		assert.ok(result.status === 'rejected' && result.reason instanceof DecoderLost);
	}
	await assert.rejects(pool.run(job(held, 0, 16), signal), DecoderLost);
	assert.equal(held.users, 0);
	assert.equal(pool.free, POSTED_PER_WORKER);
	assert.equal(errors.length, 0);

	const next = pool.run(job(new SharedBytes(new ArrayBuffer(16), 1), 0, 16), signal);
	const request = second.posted.at(-1)?.message;
	assert.ok(request?.type === 'decode');
	second.answer(request.request.id);
	assert.equal((await next).kind, 'texture');
	second.dispatchEvent(new Event('error'));
	second.dispatchEvent(new Event('messageerror'));
	assert.equal(errors.length, 1);
	assert.equal(pool.free, 0);
	await assert.rejects(pool.run(job(new SharedBytes(new ArrayBuffer(16), 1), 0, 16), signal), DecoderLost);
	pool.destroy();
});
