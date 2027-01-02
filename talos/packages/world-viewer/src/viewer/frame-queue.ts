const STALL_MS = 1250;
const MAX_BATCH = 6;

type SubmissionQueue = {
	onSubmittedWorkDone(): Promise<void>;
	/** WebGL2 can test a fence even when the browser has delayed its polling timer. */
	pollSubmittedWork?: (work: Promise<void>) => boolean | undefined;
};

/** Bound CPU submission when animation outpaces the GPU. */
export class FrameQueue {
	#pending = 0;
	#deadline?: ReturnType<typeof setTimeout>;
	#poll?: () => boolean;
	/** Only recorded when the watchdog actually observed an unsignaled WebGL2 fence. */
	fenceWaitMs?: number;
	#stopped = false;
	readonly #onStall?: () => void;

	#limit: number;
	readonly #guarded: boolean;
	#refresh = 0;
	#interval = 1000 / 60;
	#completed = 0;
	#stable = 0;
	#slowTicks = 0;
	#lastBatch = 0;
	#epoch = 0;
	readonly #onFailure?: (reason: string) => void;
	constructor(onStall?: () => void, guarded = false, onFailure?: (reason: string) => void) {
		this.#guarded = guarded;
		this.#limit = guarded ? 1 : 2;
		this.#onStall = onStall;
		this.#onFailure = onFailure;
	}
	#waiting: (() => void) | null = null;

	get full(): boolean {
		return this.#pending >= this.#limit;
	}

	/**
	 * Coalesce missed refreshes. A queue slot becoming available just after a refresh can start its frame
	 * immediately, without waiting another entire display interval.
	 *
	 * @param render render one tick of the simulation
	 */
	request(render: () => void, refresh = performance.now()): void {
		if (this.#stopped) return;
		if (!this.#guarded) {
			// Follow the display, not the tick rate of an overloaded renderer.
			// Ignore duplicate callbacks, long pauses and skipped refreshes.
			const dt = refresh - this.#refresh;
			if (this.#refresh && dt >= 4 && dt <= 23) this.#interval += (dt - this.#interval) * 0.125;
			this.#refresh = refresh;
			// Third slot only on a real blocked refresh after sustained throughput.
			// Never manufacture work or submit multiple draws for the same refresh.
			if (this.#pending === 2 && this.#limit === 2 && this.#stable >= 8 &&
				refresh - this.#completed < 1.5 * this.#interval) {
				this.#limit = 3;
				this.#stable = 0;
			}
		}
		if (this.#pending) this.#watch();
		if (this.full) {
			this.#waiting = render;
		} else {
			render();
		}
	}

	/** Drop a pending draw before hiding the page or releasing the device. */
	cancel(): void {
		this.#clearDeadline();
		this.#waiting = null;
		this.#epoch++;
		this.#refresh = this.#completed = this.#stable = 0;
		this.#slowTicks = this.#lastBatch = 0;
		this.#limit = this.#guarded ? 1 : 2;
		this.#interval = 1000 / 60;
	}

	// Firefox can deliver GPU completions on a 100 ms timer even for tiny jobs.
	// Probe with two frames. Only grow on delayed completions arriving together,
	// then keep the overlap while the browser can also sustain fast completions.
	#observeBatch(now: number, step: number, latency: number): boolean {
		if (this.#lastBatch) {
			const elapsed = now - this.#lastBatch;
			if (latency <= 130 && elapsed <= 220) {
				// Rendering the frame woken by the first callback can take a refresh
				// before the next callback in the same batch gets to run.
				if (elapsed >= 40 && step <= 25 && latency >= 40) {
					this.#lastBatch = now;
					this.#limit = Math.min(MAX_BATCH, this.#limit + 1);
				} else if (this.#pending >= 2 && step <= 25 && latency < 40) {
					this.#lastBatch = now;
				}
				return true;
			}
			this.#lastBatch = 0;
			this.#limit = 1;
		}
		const periodic = Math.abs(step - 100) <= 12 && latency >= 70 && latency <= 120;
		this.#slowTicks = periodic && this.#limit === 1 && !this.#pending && this.#waiting
			? this.#slowTicks + 1 : 0;
		if (this.#slowTicks < 3) return false;
		this.#slowTicks = 0;
		this.#lastBatch = now;
		this.#limit = 2;
		return true;
	}

	// Completion includes browser callback delay. Drain on a stall and reopen gradually.
	#observe(start: number, queue: SubmissionQueue): void {
		const now = performance.now();
		const latency = now - start;
		const step = now - this.#completed;
		this.#completed = now;
		if ((this.#limit === 1 || this.#lastBatch) && !queue.pollSubmittedWork &&
			this.#observeBatch(now, step, latency)) return;
		const budget = Math.max(80, this.#interval * 5);
		if (latency > budget) {
			this.#limit = 1;
			this.#stable = 0;
		} else if (this.#limit === 1) {
			// A fully drained queue with room for two frames can overlap CPU and GPU
			// work again. Waiting for several serial frames adds a hitch after uploads.
			if (!this.#pending && latency < budget / 2) {
				this.#limit = 2;
				this.#stable = 0;
			}
		} else if (latency > this.#interval * 3 || (this.#waiting && step > this.#interval * 1.5)) {
			this.#limit = 2;
			this.#stable = 0;
		} else {
			// Completions delivered together after a busy main thread do not show
			// sustainable throughput. Borrow only when completions track refreshes.
			const steady = step >= this.#interval * 0.5 && step <= this.#interval * 1.1;
			this.#stable = steady ? Math.min(8, this.#stable + 1) : 0;
		}
	}

	#clearDeadline(): void {
		clearTimeout(this.#deadline);
		this.#deadline = undefined;
	}

	// A GPU hang can stop animation callbacks as well. Never require another
	// refresh to detect it, and never wake a late deferred draw after cutoff.
	#watch(): void {
		if (!this.#onStall || this.#deadline !== undefined || document.hidden) return;
		this.#deadline = setTimeout(() => {
			// A signaled or failed fence settles the original promise. Never
			// grant a new submission just because the watchdog fired.
			if (!document.hidden && this.#pending && this.#poll?.()) return;
			this.cancel();
			if (document.hidden || !this.#pending) return;
			this.#stopped = true;
			this.#onStall?.();
		}, STALL_MS);
	}

	/** @param queue the GPU queue with this frame's work already enqueued */
	submitted(queue: SubmissionQueue): void {
		this.#pending++;
		this.#watch();
		const start = performance.now();
		const epoch = this.#epoch;
		const work = queue.onSubmittedWorkDone();
		if (this.#guarded && queue.pollSubmittedWork) {
			this.#poll = () => {
				const settled = queue.pollSubmittedWork?.(work);
				if (settled === false) this.fenceWaitMs = Math.round(performance.now() - start);
				return settled === true;
			};
		}
		void work.then(
			() => {
				this.#pending--;
				this.#poll = undefined;
				const watching = this.#deadline !== undefined;
				this.#clearDeadline();
				if (this.#stopped) return;
				if (watching && this.#pending) this.#watch();
				if (!this.#guarded && epoch === this.#epoch) this.#observe(start, queue);
				// A reduced limit may require another completion before waking.
				if (this.full) return;
				const render = this.#waiting;
				this.#waiting = null;
				render?.();
			},
			(error: unknown) => {
				this.#pending--;
				this.#poll = undefined;
				this.cancel();
				if (this.#stopped) return;
				this.#stopped = true;
				this.#onFailure?.(error instanceof Error ? error.message : 'GPU queue failed');
			},
		);
	}
}
