/**
 * binary container for {@link BlobCodec.Avif} texture pieces (`rgba8unorm` / `rgba8unorm-srgb`). stores
 * either a single RGB/RGBA AVIF per mip level (mode 0, for sRGB colour textures) or four independent
 * grayscale/constant channels per mip level (mode 1, for linear normal/ORM/water textures without YCbCr
 * chroma bleed). optionally stores only the largest mip level and synthesizes smaller mips via 2×2 box
 * downsampling on decode.
 *
 * @module
 */

import { viewOf } from './binary.ts';
import { PackageFormatError } from './errors.ts';

/** mode byte of an AVIF texture piece container */
export const AvifTextureMode = {
	/** one opaque RGB AVIF image per stored mip level (alpha filled with 255) */
	Rgba: 0,
	/** four independent channels per stored mip level, each constant (1 B) or a grayscale AVIF */
	SplitChannels: 1,
	/** one opaque RGB AVIF plus one separate grayscale alpha AVIF per level (avoids 2D canvas premultiplication) */
	RgbPlusAlpha: 2,
	/** log-compressed HDR RGB (`log2(1 + hdr) / maxLog`) per level, decoded to `rgb9e5ufloat` */
	HdrLogRgb: 3,
} as const;

export type AvifTextureMode = (typeof AvifTextureMode)[keyof typeof AvifTextureMode];

/** flag bits in an AVIF texture piece header */
export const AvifTextureFlags = {
	/** only the largest mip level is stored; remaining levels are box-downsampled on decode */
	GenerateMips: 1 << 0,
	/** alpha channel is opaque (`255`) everywhere (for mode 0 RGB-only AVIF) */
	OpaqueAlpha: 1 << 1,
	/** Authored mip levels stacked vertically per image, with separate channels or Zstd alpha. */
	StackedMips: 1 << 2,
	/** Single sampled data plane, decoded and uploaded as R8. */
	RedOnly: 1 << 3,
} as const;

/** channel encoding tag inside {@link AvifTextureMode.SplitChannels} */
export const AvifChannelKind = {
	/** constant 8-bit fill value across the entire level */
	Constant: 0,
	/** grayscale AVIF image (`width × (height * slices)`) */
	Avif: 1,
} as const;

export type AvifChannelKind = (typeof AvifChannelKind)[keyof typeof AvifChannelKind];

/** one encoded channel in split-channel mode */
export type AvifChannelPayload =
	| { kind: typeof AvifChannelKind.Constant; value: number }
	| { kind: typeof AvifChannelKind.Avif; data: Uint8Array };

/** one encoded level in {@link AvifTextureMode.HdrLogRgb} */
export interface AvifHdrLevelPayload {
	/** `log2(1 + maxHdr)` normalization factor for this level */
	maxLog: number;
	/** `0` = raw `w × (h * slices) × 3` RGB bytes (tiny mips), `1` = RGB AVIF image */
	kind: 0 | 1;
	/** raw RGB or AVIF bytes */
	data: Uint8Array;
}

/** parsed AVIF texture piece payload */
export type ParsedAvifTexture =
	| {
			mode: typeof AvifTextureMode.Rgba;
			flags: number;
			levelCount: number;
			slices: number;
			width: number;
			height: number;
			levels: Uint8Array[];
	  }
	| {
			mode: typeof AvifTextureMode.SplitChannels;
			flags: number;
			levelCount: number;
			slices: number;
			width: number;
			height: number;
			levels: [AvifChannelPayload, AvifChannelPayload, AvifChannelPayload, AvifChannelPayload][];
	  }
	| {
			mode: typeof AvifTextureMode.RgbPlusAlpha;
			flags: number;
			levelCount: number;
			slices: number;
			width: number;
			height: number;
			levels: [rgb: Uint8Array, alpha: Uint8Array][];
	  }
	| {
			mode: typeof AvifTextureMode.HdrLogRgb;
			flags: number;
			levelCount: number;
			slices: number;
			width: number;
			height: number;
			levels: AvifHdrLevelPayload[];
	  };

const HEADER_BYTES = 8;

/**
 * encodes a {@link ParsedAvifTexture} into bytes suitable for storing under {@link BlobCodec.Avif}.
 *
 * @param input mode, dimensions, flags, and encoded AVIF/constant payloads
 * @returns binary container bytes
 * @throws {RangeError} when header fields exceed their integer bounds
 */
export const encodeAvifTexture = (input: ParsedAvifTexture): Uint8Array => {
	if (input.width <= 0 || input.width > 0xff_ff || input.height <= 0 || input.height > 0xff_ff) {
		throw new RangeError(`avif texture dimensions out of u16 range: ${input.width}×${input.height}`);
	}
	if (input.levelCount <= 0 || input.levelCount > 255 || input.slices <= 0 || input.slices > 255) {
		throw new RangeError(`avif texture levels/slices out of u8 range: ${input.levelCount}/${input.slices}`);
	}
	const expectedLevels = (input.flags & (AvifTextureFlags.GenerateMips | AvifTextureFlags.StackedMips)) !== 0 ? 1 : input.levelCount;
	if (input.levels.length !== expectedLevels) {
		throw new RangeError(`expected ${expectedLevels} stored levels, got ${input.levels.length}`);
	}

	let total = HEADER_BYTES;
	if (input.mode === AvifTextureMode.Rgba) {
		for (const level of input.levels) {
			total += 4 + level.byteLength;
		}
	} else if (input.mode === AvifTextureMode.RgbPlusAlpha) {
		for (const [rgb, alpha] of input.levels) {
			total += 8 + rgb.byteLength + alpha.byteLength;
		}
	} else if (input.mode === AvifTextureMode.HdrLogRgb) {
		for (const level of input.levels) {
			total += 9 + level.data.byteLength;
		}
	} else {
		for (const channels of input.levels) {
			for (const ch of channels) {
				total += ch.kind === AvifChannelKind.Constant ? 2 : 5 + ch.data.byteLength;
			}
		}
	}

	const out = new Uint8Array(total);
	const view = viewOf(out);
	view.setUint8(0, input.mode);
	view.setUint8(1, input.flags);
	view.setUint8(2, input.levelCount);
	view.setUint8(3, input.slices);
	view.setUint16(4, input.width, true);
	view.setUint16(6, input.height, true);
	let at = HEADER_BYTES;

	if (input.mode === AvifTextureMode.Rgba) {
		for (const level of input.levels) {
			view.setUint32(at, level.byteLength, true);
			at += 4;
			out.set(level, at);
			at += level.byteLength;
		}
	} else if (input.mode === AvifTextureMode.RgbPlusAlpha) {
		for (const [rgb, alpha] of input.levels) {
			view.setUint32(at, rgb.byteLength, true);
			at += 4;
			out.set(rgb, at);
			at += rgb.byteLength;
			view.setUint32(at, alpha.byteLength, true);
			at += 4;
			out.set(alpha, at);
			at += alpha.byteLength;
		}
	} else if (input.mode === AvifTextureMode.HdrLogRgb) {
		for (const level of input.levels) {
			view.setFloat32(at, level.maxLog, true);
			at += 4;
			view.setUint8(at, level.kind);
			at += 1;
			view.setUint32(at, level.data.byteLength, true);
			at += 4;
			out.set(level.data, at);
			at += level.data.byteLength;
		}
	} else {
		for (const channels of input.levels) {
			for (const ch of channels) {
				view.setUint8(at, ch.kind);
				at += 1;
				if (ch.kind === AvifChannelKind.Constant) {
					view.setUint8(at, ch.value);
					at += 1;
				} else {
					view.setUint32(at, ch.data.byteLength, true);
					at += 4;
					out.set(ch.data, at);
					at += ch.data.byteLength;
				}
			}
		}
	}
	return out;
};

/**
 * parses a {@link BlobCodec.Avif} container into subarrays without copying image payloads.
 *
 * @param bytes raw stored container bytes
 * @returns parsed header and per-level payload views
 * @throws {PackageFormatError} on truncated or invalid framing
 */
export const parseAvifTexture = (bytes: Uint8Array): ParsedAvifTexture => {
	if (bytes.byteLength < HEADER_BYTES) {
		throw new PackageFormatError('avif texture container shorter than header');
	}
	const view = viewOf(bytes);
	const mode = view.getUint8(0);
	const flags = view.getUint8(1);
	const levelCount = view.getUint8(2);
	const slices = view.getUint8(3);
	const width = view.getUint16(4, true);
	const height = view.getUint16(6, true);
	if (levelCount === 0 || slices === 0 || width === 0 || height === 0) {
		throw new PackageFormatError('avif texture header has zero dimension or count');
	}
	if ((flags & AvifTextureFlags.RedOnly) && (mode !== AvifTextureMode.SplitChannels ||
		flags !== (AvifTextureFlags.StackedMips | AvifTextureFlags.RedOnly))) {
		throw new PackageFormatError('invalid single channel AVIF');
	}
	if ((flags & AvifTextureFlags.StackedMips) && ((mode !== AvifTextureMode.RgbPlusAlpha && mode !== AvifTextureMode.SplitChannels) || slices !== 1 ||
		(flags & ~AvifTextureFlags.RedOnly) !== AvifTextureFlags.StackedMips)) {
		throw new PackageFormatError('invalid stacked AVIF mip chain');
	}
	const storedLevels = (flags & (AvifTextureFlags.GenerateMips | AvifTextureFlags.StackedMips)) !== 0 ? 1 : levelCount;
	let at = HEADER_BYTES;

	if (mode === AvifTextureMode.Rgba) {
		const levels: Uint8Array[] = [];
		for (let i = 0; i < storedLevels; i++) {
			if (at + 4 > bytes.byteLength) {
				throw new PackageFormatError('truncated avif level length');
			}
			const len = view.getUint32(at, true);
			at += 4;
			if (at + len > bytes.byteLength) {
				throw new PackageFormatError('truncated avif level payload');
			}
			levels.push(bytes.subarray(at, at + len));
			at += len;
		}
		if (at !== bytes.byteLength) {
			throw new PackageFormatError('trailing bytes in avif texture container');
		}
		return { mode: AvifTextureMode.Rgba, flags, levelCount, slices, width, height, levels };
	}

	if (mode === AvifTextureMode.RgbPlusAlpha) {
		const levels: [Uint8Array, Uint8Array][] = [];
		for (let i = 0; i < storedLevels; i++) {
			if (at + 4 > bytes.byteLength) {
				throw new PackageFormatError('truncated avif rgb length');
			}
			const rgbLen = view.getUint32(at, true);
			at += 4;
			if (at + rgbLen + 4 > bytes.byteLength) {
				throw new PackageFormatError('truncated avif rgb+alpha payload');
			}
			const rgb = bytes.subarray(at, at + rgbLen);
			at += rgbLen;
			const alphaLen = view.getUint32(at, true);
			at += 4;
			if (at + alphaLen > bytes.byteLength) {
				throw new PackageFormatError('truncated avif alpha payload');
			}
			const alpha = bytes.subarray(at, at + alphaLen);
			at += alphaLen;
			levels.push([rgb, alpha]);
		}
		if (at !== bytes.byteLength) {
			throw new PackageFormatError('trailing bytes in avif rgb+alpha container');
		}
		return { mode: AvifTextureMode.RgbPlusAlpha, flags, levelCount, slices, width, height, levels };
	}

	if (mode === AvifTextureMode.HdrLogRgb) {
		const levels: AvifHdrLevelPayload[] = [];
		for (let i = 0; i < storedLevels; i++) {
			if (at + 9 > bytes.byteLength) {
				throw new PackageFormatError('truncated avif hdr level header');
			}
			const maxLog = view.getFloat32(at, true);
			at += 4;
			const kind = view.getUint8(at);
			at += 1;
			if (kind !== 0 && kind !== 1) {
				throw new PackageFormatError(`unknown avif hdr level kind ${kind}`);
			}
			const len = view.getUint32(at, true);
			at += 4;
			if (at + len > bytes.byteLength) {
				throw new PackageFormatError('truncated avif hdr level payload');
			}
			levels.push({ maxLog, kind, data: bytes.subarray(at, at + len) });
			at += len;
		}
		if (at !== bytes.byteLength) {
			throw new PackageFormatError('trailing bytes in avif hdr container');
		}
		return { mode: AvifTextureMode.HdrLogRgb, flags, levelCount, slices, width, height, levels };
	}

	if (mode === AvifTextureMode.SplitChannels) {
		const levels: [AvifChannelPayload, AvifChannelPayload, AvifChannelPayload, AvifChannelPayload][] = [];
		for (let i = 0; i < storedLevels; i++) {
			const channels: AvifChannelPayload[] = [];
			for (let c = 0; c < 4; c++) {
				if (at + 1 > bytes.byteLength) {
					throw new PackageFormatError('truncated avif channel header');
				}
				const kind = view.getUint8(at);
				at += 1;
				if (kind === AvifChannelKind.Constant) {
					if (at + 1 > bytes.byteLength) {
						throw new PackageFormatError('truncated avif constant channel');
					}
					channels.push({ kind: AvifChannelKind.Constant, value: view.getUint8(at) });
					at += 1;
				} else if (kind === AvifChannelKind.Avif) {
					if (at + 4 > bytes.byteLength) {
						throw new PackageFormatError('truncated avif channel length');
					}
					const len = view.getUint32(at, true);
					at += 4;
					if (at + len > bytes.byteLength) {
						throw new PackageFormatError('truncated avif channel payload');
					}
					channels.push({ kind: AvifChannelKind.Avif, data: bytes.subarray(at, at + len) });
					at += len;
				} else {
					throw new PackageFormatError(`unknown avif channel kind ${kind}`);
				}
			}
			levels.push([channels[0], channels[1], channels[2], channels[3]]);
		}
		if (at !== bytes.byteLength) {
			throw new PackageFormatError('trailing bytes in avif split-channel container');
		}
		return { mode: AvifTextureMode.SplitChannels, flags, levelCount, slices, width, height, levels };
	}

	throw new PackageFormatError(`unknown avif texture mode ${mode}`);
};

/**
 * packs a non-negative linear HDR RGB triple into a WebGPU `rgb9e5ufloat` shared-exponent 32-bit word
 * (`[E:5][B:9][G:9][R:9]`, bias 15, max value 65408).
 *
 * @param r linear red (>= 0)
 * @param g linear green (>= 0)
 * @param b linear blue (>= 0)
 * @returns packed `u32` `rgb9e5ufloat` value
 */
export const packRgb9e5 = (r: number, g: number, b: number): number => {
	const MAX_RGB9E5 = 65_408;
	const rc = r > 0 ? (r < MAX_RGB9E5 ? r : MAX_RGB9E5) : 0;
	const gc = g > 0 ? (g < MAX_RGB9E5 ? g : MAX_RGB9E5) : 0;
	const bc = b > 0 ? (b < MAX_RGB9E5 ? b : MAX_RGB9E5) : 0;
	const maxC = rc > gc ? (rc > bc ? rc : bc) : gc > bc ? gc : bc;
	if (maxC <= 0) {
		return 0;
	}
	let expShared = Math.max(-16, Math.floor(Math.log2(maxC))) + 16;
	let denom = 2 ** (expShared - 24);
	const maxM = Math.floor(maxC / denom + 0.5);
	if (maxM === 512) {
		expShared++;
		denom *= 2;
	}
	if (expShared > 31) {
		expShared = 31;
		denom = 2 ** 7;
	}
	const rm = Math.min(511, Math.floor(rc / denom + 0.5));
	const gm = Math.min(511, Math.floor(gc / denom + 0.5));
	const bm = Math.min(511, Math.floor(bc / denom + 0.5));
	return ((expShared << 27) | (bm << 18) | (gm << 9) | rm) >>> 0;
};

/**
 * decodes log-encoded 8-bit RGB (`log2(1 + hdr) / maxLog`) pixels into packed `rgb9e5ufloat` bytes.
 *
 * @param pixels RGB (`stride = 3`) or RGBA (`stride = 4`) 8-bit pixel buffer
 * @param maxLog per-level `log2(1 + maxHdr)` scale factor
 * @param count number of pixels to convert
 * @param stride bytes per input pixel (`3` or `4`)
 * @returns `count × 4` bytes of `rgb9e5ufloat` texels
 */
export const decodeHdrLogRgbToRgb9e5 = (
	pixels: Uint8Array | Uint8ClampedArray,
	maxLog: number,
	count: number,
	stride: 3 | 4,
): Uint8Array<ArrayBuffer> => {
	// precompute 256-entry LUT so inner loop does zero Math.pow calls
	const lut = new Float32Array(256);
	const k = maxLog / 255;
	for (let i = 1; i < 256; i++) {
		lut[i] = 2 ** (i * k) - 1;
	}
	const out = new Uint32Array(count);
	for (let p = 0; p < count; p++) {
		const i = p * stride;
		out[p] = packRgb9e5(lut[pixels[i]], lut[pixels[i + 1]], lut[pixels[i + 2]]);
	}
	return new Uint8Array(out.buffer);
};

/**
 * computes total RGBA8 byte length across `levelCount` mip levels starting from `width × height × slices`.
 *
 * @param width top level width, px
 * @param height top level height, px
 * @param slices array layers / cube faces
 * @param levelCount number of mip levels
 * @returns total uncompressed RGBA8 bytes
 */
export const rgbaMipChainBytes = (width: number, height: number, slices: number, levelCount: number): number => {
	let total = 0;
	for (let l = 0; l < levelCount; l++) {
		const w = Math.max(1, width >> l);
		const h = Math.max(1, height >> l);
		total += w * h * slices * 4;
	}
	return total;
};

/**
 * generates `levelCount - 1` smaller mip levels after `topLevel` by 2×2 box downsampling per slice, returning
 * one contiguous RGBA8 buffer matching WebGPU `TextureStore` piece layout. when `preserveAlphaCoverage` is
 * enabled on an alpha-cutout sRGB texture, scales each downsampled mip's alpha to preserve the top level's
 * `alpha >= 128` coverage fraction so distant foliage and cutout decals do not thin out.
 *
 * @param topLevel RGBA8 bytes of the largest mip level (`width × height × slices × 4`)
 * @param width top level width, px
 * @param height top level height, px
 * @param slices array layers / cube faces
 * @param levelCount total number of levels to emit (including `topLevel`)
 * @param preserveAlphaCoverage scale downsampled mip alpha to match top-level alpha-cutout coverage
 * @returns contiguous RGBA8 mip chain bytes
 */
export const generateRgbaMipChain = (
	topLevel: Uint8Array,
	width: number,
	height: number,
	slices: number,
	levelCount: number,
	preserveAlphaCoverage = false,
): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(rgbaMipChainBytes(width, height, slices, levelCount));
	out.set(topLevel, 0);

	// compute per-slice target alpha>=128 coverage from topLevel when preserving alpha-cutout coverage
	const sliceTargetCov = new Float32Array(slices);
	const sliceRawAlpha: (Uint8Array | null)[] = Array.from({ length: slices }, () => null);
	if (preserveAlphaCoverage && levelCount > 1) {
		const topPixels = width * height;
		const topSliceBytes = topPixels * 4;
		for (let s = 0; s < slices; s++) {
			const base = s * topSliceBytes;
			let low = 0;
			let high = 0;
			let ge128 = 0;
			const raw = new Uint8Array(topPixels);
			for (let p = 0; p < topPixels; p++) {
				const a = topLevel[base + p * 4 + 3];
				raw[p] = a;
				if (a < 64) {
					low++;
				} else if (a >= 192) {
					high++;
				}
				if (a >= 128) {
					ge128++;
				}
			}
			const cov = ge128 / topPixels;
			if (cov >= 0.01 && cov <= 0.92 && (low + high) / topPixels >= 0.5) {
				sliceTargetCov[s] = cov;
				sliceRawAlpha[s] = raw;
			}
		}
	}

	let prevOffset = 0;
	let prevW = width;
	let prevH = height;
	let nextOffset = prevW * prevH * slices * 4;

	for (let l = 1; l < levelCount; l++) {
		const nextW = Math.max(1, prevW >> 1);
		const nextH = Math.max(1, prevH >> 1);
		const prevSliceBytes = prevW * prevH * 4;
		const nextSliceBytes = nextW * nextH * 4;
		const nextPixels = nextW * nextH;
		for (let s = 0; s < slices; s++) {
			const srcBase = prevOffset + s * prevSliceBytes;
			const dstBase = nextOffset + s * nextSliceBytes;
			const prevRawA = sliceRawAlpha[s];
			const nextRawA = prevRawA !== null ? new Uint8Array(nextPixels) : null;
			for (let y = 0; y < nextH; y++) {
				const sy0 = Math.min(prevH - 1, y * 2);
				const sy1 = Math.min(prevH - 1, sy0 + 1);
				const row0 = srcBase + sy0 * prevW * 4;
				const row1 = srcBase + sy1 * prevW * 4;
				const dstRow = dstBase + y * nextW * 4;
				for (let x = 0; x < nextW; x++) {
					const sx0 = Math.min(prevW - 1, x * 2);
					const sx1 = Math.min(prevW - 1, x * 2 + 1);
					const o00 = row0 + sx0 * 4;
					const o01 = row0 + sx1 * 4;
					const o10 = row1 + sx0 * 4;
					const o11 = row1 + sx1 * 4;
					const dst = dstRow + x * 4;
					if (prevRawA !== null && nextRawA !== null) {
						const a00 = prevRawA[sy0 * prevW + sx0];
						const a01 = prevRawA[sy0 * prevW + sx1];
						const a10 = prevRawA[sy1 * prevW + sx0];
						const a11 = prevRawA[sy1 * prevW + sx1];
						const aSum = a00 + a01 + a10 + a11;
						nextRawA[y * nextW + x] = (aSum + 2) >> 2;
						if (aSum > 0) {
							for (let c = 0; c < 3; c++) {
								out[dst + c] = Math.round(
									(out[o00 + c] * a00 + out[o01 + c] * a01 + out[o10 + c] * a10 + out[o11 + c] * a11) /
										aSum,
								);
							}
						} else {
							for (let c = 0; c < 3; c++) {
								out[dst + c] = (out[o00 + c] + out[o01 + c] + out[o10 + c] + out[o11 + c] + 2) >> 2;
							}
						}
						out[dst + 3] = nextRawA[y * nextW + x];
					} else {
						for (let c = 0; c < 4; c++) {
							out[dst + c] = (out[o00 + c] + out[o01 + c] + out[o10 + c] + out[o11 + c] + 2) >> 2;
						}
					}
				}
			}
			if (nextRawA !== null) {
				sliceRawAlpha[s] = nextRawA;
				const target = sliceTargetCov[s];
				let lo = 1;
				let hi = 8;
				for (let iter = 0; iter < 10; iter++) {
					const mid = (lo + hi) * 0.5;
					let ge = 0;
					for (let p = 0; p < nextPixels; p++) {
						if (nextRawA[p] * mid >= 127.5) {
							ge++;
						}
					}
					if (ge / nextPixels < target) {
						lo = mid;
					} else {
						hi = mid;
					}
				}
				const scale = (lo + hi) * 0.5;
				for (let p = 0; p < nextPixels; p++) {
					out[dstBase + p * 4 + 3] = Math.min(255, Math.round(nextRawA[p] * scale));
				}
			}
		}
		prevOffset = nextOffset;
		prevW = nextW;
		prevH = nextH;
		nextOffset += nextSliceBytes * slices;
	}
	return out;
};
