/**
 * the transparent pass's draw order: every draw's instances in one list, far to near, as the game merges its
 * sorted transparent lists (`docs/game-data/materials.md#transparent-draw-order`)
 *
 * @module
 */

/**
 * @param layer a renderer's sorting layer (its place in the layer order), i16
 * @param order its sorting order within the layer, i16
 * @param queue its material's render queue, 0–65535
 * @returns its sort band: lower bands draw first, whatever their distance
 */
export const sortBand = (layer: number, order: number, queue: number): number =>
	(layer * 65_536 + order) * 65_536 + queue;

/** a draw's instances in draw order, as the merge reads them */
export interface SortedSource {
	/** each instance's {@link sortBand}, ascending */
	bands: readonly number[];
	/** each instance's distance from the camera, m, far to near within a band */
	distances: readonly number[];
	/** how many of them draw, from the first */
	count: number;
}

/**
 * merges draws' instances into one order, lower bands first and far to near within a band, in runs:
 * consecutive instances of one draw draw together, as the game draws neighbouring instances of one mesh and
 * material in one call. on a tie, the earlier source goes first
 *
 * @param sources the draws, each in that order
 * @param runs filled with `[source, first, count]` triples, `first` counting from the source's first
 *   instance; cleared first
 */
export const mergeFarToNear = (sources: readonly SortedSource[], runs: number[]): void => {
	runs.length = 0;
	// a binary heap of sources by their next instance, the one to draw first on top
	const heap: number[] = [];
	const next = sources.map(() => 0);
	const band = (source: number): number => sources[source].bands[next[source]];
	const key = (source: number): number => sources[source].distances[next[source]];
	/** whether `a` goes before `b` */
	const before = (a: number, b: number): boolean => {
		const ba = band(a);
		const bb = band(b);
		if (ba !== bb) {
			return ba < bb;
		}
		return key(a) > key(b) || (key(a) === key(b) && a < b);
	};
	const down = (at: number): void => {
		const source = heap[at];
		let i = at;
		while (2 * i + 1 < heap.length) {
			const left = 2 * i + 1;
			const right = left + 1;
			const top = right < heap.length && before(heap[right], heap[left]) ? right : left;
			if (!before(heap[top], source)) break;
			heap[i] = heap[top];
			i = top;
		}
		heap[i] = source;
	};
	for (let s = 0; s < sources.length; s++) {
		if (sources[s].count > 0) heap.push(s);
	}
	// All sources are known up front. Heapify once and only sift down
	// afterwards since the next instance never precedes its predecessor.
	for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
	while (heap.length > 0) {
		const source = heap[0];
		const first = next[source];
		const { count } = sources[source];
		// take instances while this source stays ahead of every other
		next[source]++;
		while (next[source] < count) {
			if (heap.length > 1) {
				const other = heap.length > 2 && before(heap[2], heap[1]) ? heap[2] : heap[1];
				if (before(other, source)) {
					break;
				}
			}
			next[source]++;
		}
		runs.push(source, first, next[source] - first);
		if (next[source] >= count) {
			// the last source takes the finished one's place
			heap[0] = heap[heap.length - 1];
			heap.length--;
		}
		if (heap.length > 0) {
			down(0);
		}
	}
};
