import { decodeData } from './decode-data.ts';
import type { DecodeRequest, DecodeResponse, WorkerMessage } from './decode-protocol.ts';

/** buffers sent by the pool, by id, until no request reads them */
const buffers = new Map<number, ArrayBuffer>();

// Coalesce responses that became ready in this turn without waiting for
// asynchronous bitmap jobs in the same packet.
let answers: DecodeResponse[] = [];
let transfers: Transferable[] = [];
function respond(response: DecodeResponse, transfer: Transferable[] = []) {
	answers.push(response);
	transfers.push(...transfer);
	if (answers.length !== 1) return;
	queueMicrotask(() => {
		// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posting to its owner
		self.postMessage(answers, { transfer: transfers });
		answers = [];
		transfers = [];
	});
}

let precision: Promise<unknown> | undefined;

const decode = async (request: DecodeRequest): Promise<void> => {
	try {
		const data = buffers.get(request.buffer);
		if (request.last) {
			buffers.delete(request.buffer);
		}
		if (data === undefined) {
			throw new Error(`decode request reads buffer ${request.buffer}, which this worker doesn't hold`);
		}
		if (!DataView.prototype.getFloat16 || !DataView.prototype.setFloat16) {
			await (precision ??= import('./float16.ts'));
		}
		const { response, transfer } = await decodeData(request, data, chainIndex);
		respond(response, transfer);
	} catch (err) {
		const response: DecodeResponse = { id: request.id, kind: 'error', message: String(err) };
		respond(response);
	}
};

let chainIndex = new Map<bigint, number>();

function processMessage(message: WorkerMessage) {
	switch (message.type) {
		case 'chains': {
			const next = new Map<bigint, number>();
			for (let i = 0; i < message.hashes.length; i++) {
				const hash = message.hashes[i];
				if (hash !== 0n) {
					next.set(hash, i);
				}
			}
			chainIndex = next;
			return;
		}
		case 'buffer': {
			buffers.set(message.buffer, message.data);
			return;
		}
		case 'release': {
			buffers.delete(message.buffer);
			return;
		}
		case 'decode': {
			void decode(message.request);
			return;
		}
	}
}

self.addEventListener('message', (event: MessageEvent<WorkerMessage | WorkerMessage[]>) => {
	if (Array.isArray(event.data)) {
		for (const item of event.data) processMessage(item);
	} else {
		processMessage(event.data);
	}
});
