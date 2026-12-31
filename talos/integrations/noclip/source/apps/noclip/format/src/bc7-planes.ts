/**
 * Lossless BC7 preprocessing for web archives. A mode byte per 16-byte block
 * precedes all endpoint planes, then all selector/partition planes, then
 * whole index bytes. Each section is grouped by mode. No bits are requantized.
 */
const layouts = [
	// partition or rotation bits, number of endpoints, RGB bits, alpha bits, p-bits
	[4, 6, 4, 0, 6],
	[6, 4, 6, 0, 2],
	[6, 6, 5, 0, 0],
	[6, 4, 7, 0, 4],
	[3, 2, 5, 6, 0],
	[2, 2, 7, 8, 0],
	[0, 2, 7, 7, 2],
	[6, 4, 5, 5, 4],
].map(([prefix, count, bits, alpha, p]) => {
	const fields = count * (alpha ? 4 : 3);
	const extra = 1 + Number(prefix > 0) + Number(p > 0);
	return { prefix, count, bits, alpha, p, fields, extra };
});

// Keep intermediate buffers in decode workers bounded independently of the
// renderer's resident budget. Larger pieces retain the original codec.
const MAX_RAW = 4 * 1024 * 1024;

const layout = (modes: Uint8Array) => {
	const counts = new Uint32Array(8);
	for (let i = 0; i < modes.length; i++) {
		const m = modes[i];
		if (m >= counts.length) throw new Error('invalid BC7 mode');
		counts[m]++;
	}
	let colors = modes.length;
	for (let m = 0; m < counts.length; m++) colors += counts[m] * layouts[m].fields;
	let rest = colors;
	for (let m = 0; m < counts.length; m++) rest += counts[m] * layouts[m].extra;
	let start = modes.length;
	const groups = layouts.map((spec, m) => {
		const { prefix, count, bits, alpha, p } = spec;
		const length = counts[m];
		const begin = m + 1 + prefix;
		const end = begin + count * (3 * bits + alpha) + p;
		const indexBytes = (128 - end) >>> 3;
		const group = { ...spec, begin, end, indexBytes, length, at: start, aux: colors, indices: rest };
		start += length * spec.fields;
		colors += length * spec.extra;
		rest += length * indexBytes;
		return group;
	});
	return { groups, size: rest };
};

const read = (data: Uint8Array, block: number, bit: number, bits: number) => {
	const i = block + (bit >>> 3);
	return ((data[i] | (data[i + 1] << 8)) >>> (bit & 7)) & ((1 << bits) - 1);
};

/** Return null for unsupported sizes or reserved BC7 modes, preserving the original frame. */
export const splitBc7 = (raw: Uint8Array): Uint8Array<ArrayBuffer> | null => {
	if (raw.length === 0 || raw.length % 16 || raw.length > MAX_RAW) return null;
	const modes = new Uint8Array(raw.length / 16);
	for (let i = 0; i < modes.length; i++) {
		const byte = raw[i * 16];
		if (!byte) return null;
		modes[i] = 31 - Math.clz32(byte & -byte);
	}
	const { groups, size } = layout(modes);
	const planes = new Uint8Array(size);
	planes.set(modes);
	for (let i = 0; i < modes.length; i++) {
		const block = i * 16;
		const mode = modes[i];
		const g = groups[mode];
		const { bits, count, length, alpha } = g;
		const mask = (1 << bits) - 1;
		const at = g.at++;
		for (let j = 0; j < count; j++) {
			const first = g.begin + bits * j;
			const green = read(raw, block, first + bits * count, bits);
			planes[at + j * length] = (read(raw, block, first, bits) - green) & mask;
			planes[at + (j + count) * length] = green;
			planes[at + (j + 2 * count) * length] = (read(raw, block, first + 2 * bits * count, bits) - green) & mask;
			if (alpha) planes[at + (j + 3 * count) * length] = read(raw, block, g.begin + 3 * count * bits + alpha * j, alpha);
		}
		let aux = g.aux++;
		if (g.prefix) {
			planes[aux] = read(raw, block, mode + 1, g.prefix);
			aux += length;
		}
		if (g.p) {
			planes[aux] = read(raw, block, g.end - g.p, g.p);
			aux += length;
		}
		planes[aux] = raw[block + (g.end >>> 3)] >>> (g.end & 7);
		for (let j = 16 - g.indexBytes; j < 16; j++) planes[g.indices++] = raw[block + j];
	}
	return planes;
};

const write = (data: Uint8Array, block: number, bit: number, value: number) => {
	const i = block + (bit >>> 3);
	const bits = value << (bit & 7);
	data[i] |= bits;
	data[i + 1] |= bits >>> 8;
};

/** Reject corrupt size fields before passing an allocation size to the zstd decoder. */
export const decodeBc7 = (
	frame: Uint8Array,
	rawLength: number,
	decompress: (bytes: Uint8Array, length: number) => Uint8Array,
): Uint8Array<ArrayBuffer> => {
	if (frame.length < 5 || rawLength <= 0 || rawLength > MAX_RAW || rawLength % 16 !== 0) {
		throw new Error('invalid BC7 frame');
	}
	const length = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, true);
	if (length < rawLength || length > 2 * rawLength) throw new Error('invalid BC7 plane size');
	const planes = decompress(frame.subarray(4), length);
	const modes = planes.subarray(0, rawLength / 16);
	const { groups, size } = layout(modes);
	if (planes.length !== length || size !== length) throw new Error('inconsistent BC7 planes');
	const raw = new Uint8Array(rawLength);
	for (let i = 0; i < modes.length; i++) {
		const block = i * 16;
		const mode = modes[i];
		const g = groups[mode];
		const { bits, count, length: stride, alpha } = g;
		const mask = (1 << bits) - 1;
		const at = g.at++;
		raw[block] = 1 << mode;
		for (let j = 0; j < count; j++) {
			const first = g.begin + bits * j;
			const green = planes[at + (j + count) * stride];
			write(raw, block, first, (planes[at + j * stride] + green) & mask);
			write(raw, block, first + count * bits, green);
			write(raw, block, first + 2 * count * bits, (planes[at + (j + 2 * count) * stride] + green) & mask);
			if (alpha) write(raw, block, g.begin + 3 * count * bits + alpha * j, planes[at + (j + 3 * count) * stride]);
		}
		let aux = g.aux++;
		if (g.prefix) {
			write(raw, block, mode + 1, planes[aux]);
			aux += stride;
		}
		if (g.p) {
			write(raw, block, g.end - g.p, planes[aux]);
			aux += stride;
		}
		raw[block + (g.end >>> 3)] |= planes[aux] << (g.end & 7);
		for (let j = 16 - g.indexBytes; j < 16; j++) raw[block + j] = planes[g.indices++];
	}
	return raw;
};
