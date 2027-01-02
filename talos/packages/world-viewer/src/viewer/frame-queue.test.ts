import assert from 'node:assert/strict';
import { it } from 'node:test';

import { FrameQueue } from './frame-queue.ts';

it('renders the most recent blocked refresh as soon as a slot opens without adding a third frame', async () => {
	const frames = new FrameQueue();
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const third = Promise.withResolvers<void>();
	const drawn: number[] = [];
	frames.submitted({ onSubmittedWorkDone: () => first.promise });
	frames.submitted({ onSubmittedWorkDone: () => second.promise });
	const draw = (time: number) => {
		assert.equal(frames.full, false);
		drawn.push(time);
		frames.submitted({ onSubmittedWorkDone: () => third.promise });
	};
	frames.request(() => draw(33));
	frames.request(() => draw(50));
	assert.deepEqual(drawn, []);
	first.resolve();
	await first.promise;
	assert.deepEqual(drawn, [50]);
	assert.equal(frames.full, true);
	second.resolve();
	third.resolve();
	await third.promise;
	assert.equal(frames.full, false);
	assert.deepEqual(drawn, [50]);
});

it('never calls a deferred renderer after cancellation or device loss', async () => {
	for (const lost of [false, true]) {
		const frames = new FrameQueue();
		const done = Promise.withResolvers<void>();
		const queue = { onSubmittedWorkDone: () => done.promise };
		frames.submitted(queue);
		frames.submitted(queue);
		const drawn: number[] = [];
		frames.request(() => drawn.push(17));
		if (lost) {
			done.reject(new Error('device lost'));
		} else {
			frames.cancel();
			done.resolve();
		}
		await done.promise.catch(() => undefined);
		assert.deepEqual(drawn, []);
		assert.equal(frames.full, false);
	}
});

it('borrows a slot for a busy refresh, drains on a stall and restores overlap after recovery', async (t) => {
	let now = 100;
	t.mock.method(performance, 'now', () => now);
	const frames = new FrameQueue();
	const pending: ReturnType<typeof Promise.withResolvers<void>>[] = [];
	const draw = () => {
		const done = Promise.withResolvers<void>();
		pending.push(done);
		frames.submitted({ onSubmittedWorkDone: () => done.promise });
	};
	const finish = async (elapsed: number) => {
		now += elapsed;
		const done = pending.shift()!;
		done.resolve();
		await done.promise;
	};
	// Two overlapping frames finishing one per refresh.
	for (let i = 0; i < 12; i++) {
		frames.request(draw);
		if (i) await finish(16);
		else now += 16;
	}
	frames.request(draw);
	now += 16;
	frames.request(draw);
	assert.equal(pending.length, 3);
	assert.ok(frames.full);
	frames.request(() => assert.fail('stale draw'));
	frames.request(draw);
	assert.equal(pending.length, 3);
	await finish(120);
	assert.equal(pending.length, 2);
	await finish(1);
	assert.equal(pending.length, 1);
	await finish(1);
	assert.equal(pending.length, 1);
	assert.ok(frames.full);
	for (let i = 0; i < 3; i++) {
		await finish(16);
		frames.request(draw);
	}
	assert.equal(frames.full, false);
	frames.request(draw);
	assert.equal(pending.length, 2);
	assert.ok(frames.full);
	frames.cancel();
	while (pending.length) await finish(1000);
	draw();
	assert.equal(frames.full, false);
	await finish(16);
});

it('does not infer sustained headroom from batched completion callbacks', async (t) => {
	let now = 100;
	t.mock.method(performance, 'now', () => now);
	const frames = new FrameQueue();
	const draw = () => {
		const done = Promise.withResolvers<void>();
		frames.submitted({ onSubmittedWorkDone: () => done.promise });
		return done;
	};
	for (let i = 0; i < 6; i++) {
		frames.request(() => {
			const first = draw();
			const second = draw();
			first.resolve();
			second.resolve();
		});
		await Promise.resolve();
		now += 16;
	}
	const first = draw();
	const second = draw();
	frames.request(() => assert.fail('batched callbacks must not unlock a third slot'));
	assert.ok(frames.full);
	frames.cancel();
	first.resolve();
	second.resolve();
});

it('restores two slots after the backlog clears and a fast frame completes', async (t) => {
	let now = 100;
	t.mock.method(performance, 'now', () => now);
	const frames = new FrameQueue();
	const submit = () => {
		const done = Promise.withResolvers<void>();
		frames.submitted({ onSubmittedWorkDone: () => done.promise });
		return done;
	};
	const slow = submit();
	now += 150;
	slow.resolve();
	await slow.promise;
	const recovered = submit();
	assert.ok(frames.full);
	now += 16;
	recovered.resolve();
	await recovered.promise;
	const next = submit();
	assert.equal(frames.full, false);
	next.resolve();
});
