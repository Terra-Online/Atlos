import { BlobKind } from '@endfield/noclip-format/blobs';
import type { Chain } from '@endfield/noclip-format/instances';
import type { RowKinds } from '../content/instance-rows.ts';

import { expandedBytes } from './block-texture.ts';
import type {
	BlobEncoding,
	Decoded,
	DecodeRequest,
	DecodeResponse,
	WorkerMessage,
} from './decode-protocol.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * stored bytes that decode jobs read ranges of, such as one coalesced range read. the pool transfers the
 * buffer whole to the worker that takes its first job, so its later jobs go to that worker too
 */
export class SharedBytes {
	/** the bytes; detached once a worker has them */
	readonly data: ArrayBuffer;
	/** jobs that may still read the bytes and haven't been posted; the pool counts them down */
	users: number;
	/** the pool's id for the buffer once posted, else 0 */
	id = 0;
	/** the worker holding the buffer, or -1 before it's posted */
	worker = -1;

	/**
	 * @param data the bytes; the pool transfers the buffer, so nothing else may keep using it
	 * @param users how many jobs will read it: each is passed to {@link DecodePool.run} or
	 *   {@link DecodePool.release} once
	 */
	constructor(data: ArrayBuffer, users: number) {
		this.data = data;
		this.users = users;
	}
}

/** a blob as stored, which every decode job carries */
export interface StoredBlob extends BlobEncoding {
	bytes: SharedBytes;
	/** the stored bytes' range in {@link bytes} */
	offset: number;
	length: number;
}

/** a {@link DecodeRequest} before the pool posts it */
export type DecodeJob = DistributiveOmit<DecodeRequest, keyof StoredBlob | 'id' | 'buffer' | 'last'> &
	StoredBlob;

/** Charge the worker queue and upload backlog for expanded texels, keeping the wire length intact. */
export const decodeBytes = (job: DecodeJob): number => {
	if (!('expand' in job) || !job.expand) {
		return job.rawLength;
	}
	return job.expand === true ? job.rawLength * 4 : expandedBytes(job.expand);
};

/**
 * Detail references can point to either standard instance blocks or packed foliage clusters.
 * @param kind the package's blob kind
 * @param stored the encoded range
 * @param rowKinds row assignment for ordinary instance blocks
 * @returns the same decode job for framing and streaming
 */
export const instanceJob = (
	kind: BlobKind,
	stored: StoredBlob,
	rowKinds: RowKinds,
): Extract<DecodeJob, { kind: 'instances' }> =>
	kind === BlobKind.Foliage
		? { kind: 'instances', ...stored, foliage: true }
		: { kind: 'instances', ...stored, rowKinds };

/**
 * jobs posted to a worker at most at once; the rest wait in the pool, where they can still be cancelled. a
 * worker's answers wait for the main thread, which is busy for most of a frame while streaming, so the jobs
 * it has in hand are what a frame can take in: with 4, a few dozen blobs a frame got through while the
 * workers idled
 */
export const POSTED_PER_WORKER = 64;

interface Queued {
	request: DecodeJob;
	signal: AbortSignal;
	resolve: (value: Decoded) => void;
	reject: (reason: unknown) => void;
}

interface Packet {
	messages: WorkerMessage[];
	transfer: Transferable[];
}

interface Pending {
	cost: number;
	kind: DecodeJob['kind'];
	resolve: (value: Decoded) => void;
	reject: (reason: Error) => void;
	worker: number;
}

/** A lost worker owns detached input buffers. Ordinary codec errors are not retryable. */
export class DecoderLost extends Error {}

/** runs {@link DecodeRequest}s on worker threads */
export class DecodePool {
	#workers: Worker[] = [];
	#failed = new Map<number, DecoderLost>();
	onUnavailable?: (error: DecoderLost) => void;
	#busy: number[] = [];
	#load: number[] = [];
	#packets: Packet[] = [];
	#batching = false;
	#queue: Queued[] = [];
	#jobs = new Map<number, Pending>();
	/** signals whose abort drops their queued jobs */
	#watched = new WeakSet<AbortSignal>();
	#nextId = 1;
	#nextBuffer = 1;

	/** @param size worker count */
	constructor(size: number) {
		for (let i = 0; i < size; i++) {
			let worker: Worker;
			try {
				worker = new Worker(new URL('./decode-worker.ts', import.meta.url), {
					type: 'module',
					name: `decode-${i}`,
				});
			} catch (error) {
				// A host may limit the number of workers in the page.
				if (this.#workers.length) break;
				throw new DecoderLost(error instanceof Error ? error.message : String(error));
			}
			worker.addEventListener('message', (event: MessageEvent<DecodeResponse[]>) => {
				for (const response of event.data) this.#settle(response);
				this.#post();
			});
			worker.addEventListener('error', (event) => {
				this.#failWorker(i, new DecoderLost(event.message || 'Decode worker failed'));
			});
			worker.addEventListener('messageerror', () => {
				this.#failWorker(i, new DecoderLost('Cannot read a decode worker response'));
			});
			this.#workers.push(worker);
			this.#busy.push(0);
			this.#load.push(0);
			this.#packets.push({ messages: [], transfer: [] });
		}
	}

	/**
	 * broadcasts the active package's canonical chain hashes to every worker so `.inst` `PLTT` palettes resolve
	 * to global chain indices off the main thread
	 *
	 * @param chains package chain table
	 */
	setChains(chains: readonly Chain[]): void {
		const hashes = new BigUint64Array(chains.length);
		for (let i = 0; i < chains.length; i++) {
			hashes[i] = chains[i].contentHash ?? 0n;
		}
		for (let i = 0; i < this.#workers.length; i++) {
			this.#send(i, { type: 'chains', hashes });
		}
	}

	/**
	 * queues a job for the least busy worker, or for the worker already holding its bytes.
	 *
	 * @param request the job; it's one of its bytes' users
	 * @param signal aborting it rejects the job with its reason, unless a worker has already taken it
	 * @returns the decoded blob, of the job's kind
	 */
	run<J extends DecodeJob>(request: J, signal: AbortSignal): Promise<Extract<Decoded, { kind: J['kind'] }>> {
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				this.release(request.bytes);
				reject(signal.reason);
				return;
			}
			if (!this.#watched.has(signal)) {
				this.#watched.add(signal);
				signal.addEventListener('abort', () => this.#dropAborted(), { once: true });
			}
			const job: Queued = {
				request,
				signal,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- #settle checks the answer's kind
				resolve: resolve as (value: Decoded) => void,
				reject,
			};
			// A new job cannot free a slot. Revisit blocked jobs only when a
			// worker finishes a packet, keeping their FIFO order on that worker.
			if (!this.#dispatch(job)) this.#queue.push(job);
		});
	}

	/**
	 * gives up a use of the bytes without running a job on them, so the worker holding them can free them once
	 * no job will read them
	 *
	 * @param bytes the bytes
	 */
	release(bytes: SharedBytes): void {
		bytes.users--;
		if (bytes.users === 0 && bytes.worker >= 0) {
			this.#send(bytes.worker, { type: 'release', buffer: bytes.id });
		}
	}

	/**
	 * jobs {@link run} can take now without waiting in the pool, so a caller that orders its own work can hand
	 * it over as late as possible
	 */
	get free(): number {
		return (this.#workers.length - this.#failed.size) * POSTED_PER_WORKER - this.#jobs.size - this.#queue.length;
	}

	/** terminates the workers; pending jobs never settle */
	destroy(): void {
		for (const worker of this.#workers) {
			worker.terminate();
		}
		this.onUnavailable = undefined;
		this.#workers = [];
		this.#failed.clear();
		this.#queue = [];
		this.#jobs.clear();
	}

	/**
	 * Post a synchronous group of reads together, preserving transfer and
	 * release order. Do not defer the last partial packet to a timer or frame.
	 */
	batch(submit: () => void): void {
		if (this.#batching) return submit();
		this.#batching = true;
		try {
			submit();
		} finally {
			this.#batching = false;
			for (let i = 0; i < this.#packets.length; i++) this.#flush(i);
		}
	}

	/** False means the job is still waiting for capacity. */
	#dispatch(job: Queued): boolean {
		const { bytes } = job.request;
		if (this.#failed.size) {
			const error = this.#failed.get(bytes.worker) ??
				(this.#failed.size === this.#workers.length ? this.#failed.get(0) : undefined);
			if (error) {
				bytes.users--;
				job.reject(error);
				return true;
			}
		}
		const worker = this.#workerFor(bytes);
		if (worker < 0) return false;
		this.#start(job, worker);
		return true;
	}

	/** hands queued jobs to workers with room, in queue order except where a job's worker is full */
	#post(): void {
		let kept = 0;
		for (const job of this.#queue) {
			if (!this.#dispatch(job)) this.#queue[kept++] = job;
		}
		this.#queue.length = kept;
	}

	/** @returns the worker a job on these bytes can be posted to now, or -1 */
	#workerFor(bytes: SharedBytes): number {
		if (bytes.worker >= 0) return this.#busy[bytes.worker] < POSTED_PER_WORKER ? bytes.worker : -1;
		let worker = -1;
		for (let i = 0; i < this.#workers.length; i++) {
			if (this.#busy[i] >= POSTED_PER_WORKER || this.#failed.has(i)) continue;
			if (worker < 0 || this.#load[i] < this.#load[worker]) worker = i;
		}
		return worker;
	}

	#start(job: Queued, worker: number): void {
		const { bytes, ...fields } = job.request;
		if (bytes.worker < 0) {
			bytes.worker = worker;
			bytes.id = this.#nextBuffer++;
			this.#send(worker, { type: 'buffer', buffer: bytes.id, data: bytes.data }, [bytes.data]);
		}
		bytes.users--;
		const id = this.#nextId++;
		this.#busy[worker]++;
		// A multi-megabyte AVIF or block texture occupies a worker longer
		// than a small instance list. Retain a per-job cost for tiny reads.
		const cost = 16384 + decodeBytes(job.request);
		this.#load[worker] += cost;
		this.#jobs.set(id, { kind: fields.kind, cost, resolve: job.resolve, reject: job.reject, worker });
		const request: DecodeRequest = { ...fields, id, buffer: bytes.id, last: bytes.users === 0 };
		this.#send(worker, { type: 'decode', request });
	}

	#send(worker: number, message: WorkerMessage, transfer: Transferable[] = []): void {
		if (this.#failed.has(worker)) return;
		if (!this.#batching) {
			this.#workers[worker].postMessage(message, transfer);
			return;
		}
		const packet = this.#packets[worker];
		packet.messages.push(message);
		packet.transfer.push(...transfer);
		// Always keep the buffer with its first decode. Bound one worker task
		// so a burst of small objects cannot hold later responses for a frame.
		if (message.type === 'decode' && (packet.messages.length >= 24 || message.request.rawLength >= 512 * 1024)) {
			this.#flush(worker);
		}
	}

	#flush(worker: number): void {
		const packet = this.#packets[worker];
		if (!packet.messages.length) return;
		this.#workers[worker].postMessage(packet.messages, packet.transfer);
		this.#packets[worker] = { messages: [], transfer: [] };
	}

	/** rejects and drops the queued jobs whose signal was aborted */
	#dropAborted(): void {
		const kept: Queued[] = [];
		for (const job of this.#queue) {
			if (job.signal.aborted) {
				this.release(job.request.bytes);
				job.reject(job.signal.reason);
			} else {
				kept.push(job);
			}
		}
		this.#queue = kept;
	}

	#failWorker(worker: number, error: DecoderLost): void {
		if (!this.#workers[worker] || this.#failed.has(worker)) return;
		this.#failed.set(worker, error);
		this.#workers[worker].terminate();
		for (const [id, job] of this.#jobs) {
			if (job.worker === worker) {
				this.#jobs.delete(id);
				job.reject(error);
			}
		}
		this.#busy[worker] = 0;
		this.#load[worker] = 0;
		this.#post();
		if (this.#failed.size === this.#workers.length) this.onUnavailable?.(error);
	}

	#settle(response: DecodeResponse): void {
		const job = this.#jobs.get(response.id);
		if (job === undefined) {
			return;
		}
		this.#jobs.delete(response.id);
		this.#busy[job.worker]--;
		this.#load[job.worker] -= job.cost;
		if (response.kind === 'error') {
			job.reject(new Error(response.message));
		} else if (response.kind !== job.kind) {
			job.reject(new Error(`decode worker answered a ${job.kind} job with ${response.kind}`));
		} else {
			job.resolve(response);
		}
	}
}
