/**
 * Khronos / Direct3D 11 spec-exact `bc6h-rgb-ufloat` (`BC6H_UF16`) block decoder.
 *
 * @module
 */

// 32 two-subset 4×4 partition patterns (Khronos BPTC Table P2)
const P2: readonly number[] = [
	0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80,
	0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000,
	0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce,
	0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
];

// Second-subset anchor index for each of the 32 two-subset partitions (Khronos BPTC)
const ANCHOR2: readonly number[] = [
	15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15,
	15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2,
];

// Interpolation weights for 3-bit (two-subset) and 4-bit (one-subset) indices
const W3: readonly number[] = [0, 9, 18, 27, 37, 46, 55, 64];
const W4: readonly number[] = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];

// Bit-slice descriptor: [fieldIndex (0..11 = r0,g0,b0, r1,g1,b1, r2,g2,b2, r3,g3,b3), dstBitLow, dstBitHigh]
// When dstBitHigh < dstBitLow, bits are reversed (MSB first in stream).
type Slice = readonly [field: number, lo: number, hi: number];

const R0 = 0;
const G0 = 1;
const B0 = 2;
const R1 = 3;
const G1 = 4;
const B1 = 5;
const R2 = 6;
const G2 = 7;
const B2 = 8;
const R3 = 9;
const G3 = 10;
const B3 = 11;

interface Bc6hMode {
	subsets: 1 | 2;
	transformed: boolean;
	epBits: number;
	deltaBits: readonly [number, number, number];
	slices: readonly Slice[];
}

// Official Microsoft Direct3D 11 / Khronos BC6H bit layout per mode (bits following the 2- or 5-bit mode field)
const MODES: Readonly<Record<number, Bc6hMode>> = {
	// Mode 0 (0b00, 2-bit header): 82 bits total including 5-bit partition at 77..81
	0: {
		subsets: 2,
		transformed: true,
		epBits: 10,
		deltaBits: [5, 5, 5],
		slices: [
			[G2, 4, 4], [B2, 4, 4], [B3, 4, 4], [R0, 0, 9], [G0, 0, 9], [B0, 0, 9],
			[R1, 0, 4], [G3, 4, 4], [G2, 0, 3], [G1, 0, 4], [B3, 0, 0], [G3, 0, 3],
			[B1, 0, 4], [B3, 1, 1], [B2, 0, 3], [R2, 0, 4], [B3, 2, 2], [R3, 0, 4], [B3, 3, 3],
		],
	},
	// Mode 1 (0b01, 2-bit header)
	1: {
		subsets: 2,
		transformed: true,
		epBits: 7,
		deltaBits: [6, 6, 6],
		slices: [
			[G2, 5, 5], [G3, 4, 5], [R0, 0, 6], [B3, 0, 1], [B2, 4, 4], [G0, 0, 6],
			[B2, 5, 5], [B3, 2, 2], [G2, 4, 4], [B0, 0, 6], [B3, 3, 3], [B3, 5, 5], [B3, 4, 4],
			[R1, 0, 5], [G2, 0, 3], [G1, 0, 5], [G3, 0, 3], [B1, 0, 5], [B2, 0, 3], [R2, 0, 5], [R3, 0, 5],
		],
	},
	// Mode 2 (0b00010, 5-bit header)
	2: {
		subsets: 2,
		transformed: true,
		epBits: 11,
		deltaBits: [5, 4, 4],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 4], [R0, 10, 10], [G2, 0, 3],
			[G1, 0, 3], [G0, 10, 10], [B3, 0, 0], [G3, 0, 3], [B1, 0, 3], [B0, 10, 10],
			[B3, 1, 1], [B2, 0, 3], [R2, 0, 4], [B3, 2, 2], [R3, 0, 4], [B3, 3, 3],
		],
	},
	// Mode 3 (0b00110, 5-bit header)
	6: {
		subsets: 2,
		transformed: true,
		epBits: 11,
		deltaBits: [4, 5, 4],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 3], [R0, 10, 10], [G3, 4, 4],
			[G2, 0, 3], [G1, 0, 4], [G0, 10, 10], [G3, 0, 3], [B1, 0, 3], [B0, 10, 10],
			[B3, 1, 1], [B2, 0, 3], [R2, 0, 3], [B3, 0, 0], [B3, 2, 2], [R3, 0, 3], [G2, 4, 4], [B3, 3, 3],
		],
	},
	// Mode 4 (0b01010, 5-bit header)
	10: {
		subsets: 2,
		transformed: true,
		epBits: 11,
		deltaBits: [4, 4, 5],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 3], [R0, 10, 10], [B2, 4, 4],
			[G2, 0, 3], [G1, 0, 3], [G0, 10, 10], [B3, 0, 0], [G3, 0, 3], [B1, 0, 4],
			[B0, 10, 10], [B2, 0, 3], [R2, 0, 3], [B3, 1, 2], [R3, 0, 3], [B3, 4, 4], [B3, 3, 3],
		],
	},
	// Mode 5 (0b01110, 5-bit header)
	14: {
		subsets: 2,
		transformed: true,
		epBits: 9,
		deltaBits: [5, 5, 5],
		slices: [
			[R0, 0, 8], [B2, 4, 4], [G0, 0, 8], [G2, 4, 4], [B0, 0, 8], [B3, 4, 4],
			[R1, 0, 4], [G3, 4, 4], [G2, 0, 3], [G1, 0, 4], [B3, 0, 0], [G3, 0, 3],
			[B1, 0, 4], [B3, 1, 1], [B2, 0, 3], [R2, 0, 4], [B3, 2, 2], [R3, 0, 4], [B3, 3, 3],
		],
	},
	// Mode 6 (0b10010, 5-bit header)
	18: {
		subsets: 2,
		transformed: true,
		epBits: 8,
		deltaBits: [6, 5, 5],
		slices: [
			[R0, 0, 7], [G3, 4, 4], [B2, 4, 4], [G0, 0, 7], [B3, 2, 2], [G2, 4, 4],
			[B0, 0, 7], [B3, 3, 3], [B3, 4, 4], [R1, 0, 5], [G2, 0, 3], [G1, 0, 4],
			[B3, 0, 0], [G3, 0, 3], [B1, 0, 4], [B3, 1, 1], [B2, 0, 3], [R2, 0, 5], [R3, 0, 5],
		],
	},
	// Mode 7 (0b10110, 5-bit header)
	22: {
		subsets: 2,
		transformed: true,
		epBits: 8,
		deltaBits: [5, 6, 5],
		slices: [
			[R0, 0, 7], [B3, 0, 0], [B2, 4, 4], [G0, 0, 7], [G2, 5, 5], [G2, 4, 4],
			[B0, 0, 7], [G3, 5, 5], [B3, 4, 4], [R1, 0, 4], [G3, 4, 4], [G2, 0, 3],
			[G1, 0, 5], [G3, 0, 3], [B1, 0, 4], [B3, 1, 1], [B2, 0, 3], [R2, 0, 4],
			[B3, 2, 2], [R3, 0, 4], [B3, 3, 3],
		],
	},
	// Mode 8 (0b11010, 5-bit header)
	26: {
		subsets: 2,
		transformed: true,
		epBits: 8,
		deltaBits: [5, 5, 6],
		slices: [
			[R0, 0, 7], [B3, 1, 1], [B2, 4, 4], [G0, 0, 7], [B2, 5, 5], [G2, 4, 4],
			[B0, 0, 7], [B3, 5, 5], [B3, 4, 4], [R1, 0, 4], [G3, 4, 4], [G2, 0, 3],
			[G1, 0, 4], [B3, 0, 0], [G3, 0, 3], [B1, 0, 5], [B2, 0, 3], [R2, 0, 4],
			[B3, 2, 2], [R3, 0, 4], [B3, 3, 3],
		],
	},
	// Mode 9 (0b11110, 5-bit header, untransformed)
	30: {
		subsets: 2,
		transformed: false,
		epBits: 6,
		deltaBits: [6, 6, 6],
		slices: [
			[R0, 0, 5], [G3, 4, 4], [B3, 0, 1], [B2, 4, 4], [G0, 0, 5], [G2, 5, 5],
			[B2, 5, 5], [B3, 2, 2], [G2, 4, 4], [B0, 0, 5], [G3, 5, 5], [B3, 3, 3],
			[B3, 5, 5], [B3, 4, 4], [R1, 0, 5], [G2, 0, 3], [G1, 0, 5], [G3, 0, 3],
			[B1, 0, 5], [B2, 0, 3], [R2, 0, 5], [R3, 0, 5],
		],
	},
	// Mode 10 (0b00011, 5-bit header, 1 subset, untransformed)
	3: {
		subsets: 1,
		transformed: false,
		epBits: 10,
		deltaBits: [10, 10, 10],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 9], [G1, 0, 9], [B1, 0, 9],
		],
	},
	// Mode 11 (0b00111, 5-bit header, 1 subset, transformed)
	7: {
		subsets: 1,
		transformed: true,
		epBits: 11,
		deltaBits: [9, 9, 9],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 8], [R0, 10, 10],
			[G1, 0, 8], [G0, 10, 10], [B1, 0, 8], [B0, 10, 10],
		],
	},
	// Mode 12 (0b01011, 5-bit header, 1 subset, transformed)
	11: {
		subsets: 1,
		transformed: true,
		epBits: 12,
		deltaBits: [8, 8, 8],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 7], [R0, 11, 10],
			[G1, 0, 7], [G0, 11, 10], [B1, 0, 7], [B0, 11, 10],
		],
	},
	// Mode 13 (0b01111, 5-bit header, 1 subset, transformed)
	15: {
		subsets: 1,
		transformed: true,
		epBits: 16,
		deltaBits: [4, 4, 4],
		slices: [
			[R0, 0, 9], [G0, 0, 9], [B0, 0, 9], [R1, 0, 3], [R0, 15, 10],
			[G1, 0, 3], [G0, 15, 10], [B1, 0, 3], [B0, 15, 10],
		],
	},
};

const readBits = (block: Uint8Array, offset: number, bitPos: number, count: number): number => {
	let val = 0;
	for (let i = 0; i < count; i++) {
		const b = bitPos + i;
		const bit = (block[offset + (b >> 3)] >> (b & 7)) & 1;
		val |= bit << i;
	}
	return val;
};

const signExtend = (v: number, bits: number): number => {
	const shift = 32 - bits;
	return (v << shift) >> shift;
};

const unquantizeUnsigned = (x: number, bits: number): number => {
	if (bits >= 15) {
		return x;
	}
	if (x === 0) {
		return 0;
	}
	if (x === (1 << bits) - 1) {
		return 0xff_ff;
	}
	return Math.floor(((x * 65_536) + 0x80_00) / (1 << bits));
};

const halfToFloat = (h: number): number => {
	const exp = (h >> 10) & 31;
	const mant = h & 1023;
	if (exp === 0) {
		return mant * 2 ** -24;
	}
	if (exp === 31) {
		return 65_504;
	}
	return (1024 + mant) * 2 ** (exp - 25);
};

const decodeBlock = (block: Uint8Array, offset: number, outRgba: Float32Array, outW: number, bx: number, by: number, w: number, h: number): void => {
	const b0 = block[offset];
	const modeKey = (b0 & 2) === 0 ? b0 & 1 : b0 & 31;
	const mode = MODES[modeKey];
	if (mode === undefined) {
		// reserved mode -> 0 per spec
		return;
	}
	let bitPos = (b0 & 2) === 0 ? 2 : 5;
	const ep = new Int32Array(12);
	for (const [field, lo, hi] of mode.slices) {
		if (lo <= hi) {
			const count = hi - lo + 1;
			ep[field] |= readBits(block, offset, bitPos, count) << lo;
			bitPos += count;
		} else {
			// reversed bit order (e.g., [R0, 15, 10] writes bit 15 down to bit 10)
			const count = lo - hi + 1;
			for (let i = 0; i < count; i++) {
				const bit = readBits(block, offset, bitPos++, 1);
				ep[field] |= bit << (lo - i);
			}
		}
	}

	const partId = mode.subsets === 2 ? readBits(block, offset, bitPos, 5) : 0;
	if (mode.subsets === 2) {
		bitPos += 5;
	}

	const mask = (1 << mode.epBits) - 1;
	if (mode.transformed) {
		const epCount = mode.subsets * 2;
		for (let i = 1; i < epCount; i++) {
			ep[i * 3] = (ep[0] + signExtend(ep[i * 3], mode.deltaBits[0])) & mask;
			ep[i * 3 + 1] = (ep[1] + signExtend(ep[i * 3 + 1], mode.deltaBits[1])) & mask;
			ep[i * 3 + 2] = (ep[2] + signExtend(ep[i * 3 + 2], mode.deltaBits[2])) & mask;
		}
	}

	const epCount = mode.subsets * 2;
	for (let i = 0; i < epCount * 3; i++) {
		ep[i] = unquantizeUnsigned(ep[i], mode.epBits);
	}

	const idxBits = mode.subsets === 1 ? 4 : 3;
	const weights = mode.subsets === 1 ? W4 : W3;
	const partMask = mode.subsets === 2 ? P2[partId] : 0;
	const anchor1 = mode.subsets === 2 ? ANCHOR2[partId] : -1;

	for (let p = 0; p < 16; p++) {
		const subset = mode.subsets === 2 ? (partMask >> p) & 1 : 0;
		const isAnchor = p === 0 || (mode.subsets === 2 && p === anchor1);
		const bits = isAnchor ? idxBits - 1 : idxBits;
		const idx = readBits(block, offset, bitPos, bits);
		bitPos += bits;

		const px = bx + (p & 3);
		const py = by + (p >> 2);
		if (px >= w || py >= h) {
			continue;
		}
		const w1 = weights[idx];
		const w0 = 64 - w1;
		const base = subset * 6;
		const rQ = (w0 * ep[base] + w1 * ep[base + 3] + 32) >> 6;
		const gQ = (w0 * ep[base + 1] + w1 * ep[base + 4] + 32) >> 6;
		const bQ = (w0 * ep[base + 2] + w1 * ep[base + 5] + 32) >> 6;
		// finish unquantize for unsigned BC6H: (val * 31) >> 6
		const dst = (py * outW + px) * 4;
		outRgba[dst] = halfToFloat((rQ * 31) >> 6);
		outRgba[dst + 1] = halfToFloat((gQ * 31) >> 6);
		outRgba[dst + 2] = halfToFloat((bQ * 31) >> 6);
		outRgba[dst + 3] = 1;
	}
};

/**
 * decodes one 2D image slice of unsigned `bc6h-rgb-ufloat` blocks into linear `Float32Array` RGBA pixels.
 *
 * @param bcBytes raw BC6H blocks (`ceil(width/4) * ceil(height/4) * 16` bytes)
 * @param width slice width, px
 * @param height slice height, px
 * @returns `width * height * 4` linear float32 RGBA values
 */
export const decodeBc6hUf16Slice = (bcBytes: Uint8Array, width: number, height: number): Float32Array => {
	const out = new Float32Array(width * height * 4);
	const bw = Math.ceil(width / 4);
	const bh = Math.ceil(height / 4);
	let off = 0;
	for (let by = 0; by < bh; by++) {
		for (let bx = 0; bx < bw; bx++) {
			decodeBlock(bcBytes, off, out, width, bx * 4, by * 4, width, height);
			off += 16;
		}
	}
	return out;
};
