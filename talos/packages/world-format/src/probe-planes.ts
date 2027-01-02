// Probe cells contain a spatial hash followed by 16-byte L1 coefficients.
// Transform the complete byte stream, preserving any partial row at the end.
// Different bakes compress better as words or as differences between probes.
export const probePlanes = (src: Uint8Array, stride: number, decode: boolean): Uint8Array<ArrayBuffer> => {
	if (stride !== 4 && stride !== 16) throw new Error('invalid probe plane stride');
	const end = src.length - src.length % stride;
	const out = new Uint8Array(src.length);
	let at = 0;
	for (let channel = 0; channel < stride; channel++) {
		let prev = 0;
		for (let i = channel; i < end; i += stride) {
			if (decode) {
				out[i] = src[at++] + prev;
				if (stride === 16) prev = out[i];
			} else {
				out[at++] = src[i] - prev;
				if (stride === 16) prev = src[i];
			}
		}
	}
	out.set(src.subarray(end), end);
	return out;
};
