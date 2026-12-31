import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	AvifChannelKind,
	AvifTextureFlags,
	AvifTextureMode,
	decodeHdrLogRgbToRgb9e5,
	encodeAvifTexture,
	generateRgbaMipChain,
	packRgb9e5,
	parseAvifTexture,
	rgbaMipChainBytes,
} from './avif-texture.ts';
import { PackageFormatError } from './errors.ts';
import { unpackColourMips } from './colour-layer.ts';

describe('avif-texture', () => {
	it('keeps independently stacked linear channels and rejects layered atlases', () => {
		const plane = { kind: AvifChannelKind.Constant, value: 127 } as const;
		const header = encodeAvifTexture({
			mode: AvifTextureMode.SplitChannels, flags: AvifTextureFlags.StackedMips,
			levelCount: 3, slices: 1, width: 4, height: 4,
			levels: [[plane, { kind: AvifChannelKind.Avif, data: new Uint8Array([1, 2]) }, plane, plane]],
		});
		const parsed = parseAvifTexture(header);
		assert.equal(parsed.levelCount, 3);
		assert.equal(parsed.levels.length, 1);
		header[3] = 2;
		assert.throws(() => parseAvifTexture(header), PackageFormatError);
	});
	it('retains original lower levels and lossless alpha, skipping the atlas padding', () => {
		const header = encodeAvifTexture({
			mode: AvifTextureMode.RgbPlusAlpha, flags: AvifTextureFlags.StackedMips,
			levelCount: 2, slices: 1, width: 2, height: 1,
			levels: [[new Uint8Array([1]), new Uint8Array([2])]],
		});
		assert.equal(parseAvifTexture(header).levels.length, 1);
		header[1] |= AvifTextureFlags.GenerateMips;
		assert.throws(() => parseAvifTexture(header), PackageFormatError);
		const rgb = new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255, 99, 88, 77, 255, 0, 0, 0, 0]);
		const alpha = new Uint8Array([0, 32, 254]);
		assert.deepEqual([...unpackColourMips(rgb, alpha, 2, 1, 2)], [1, 2, 3, 0, 4, 5, 6, 32, 99, 88, 77, 254]);
		assert.throws(() => unpackColourMips(rgb, alpha.subarray(1), 2, 1, 2), PackageFormatError);
		assert.throws(() => unpackColourMips(rgb.subarray(1), alpha, 2, 1, 2), PackageFormatError);
		const single = new Uint8ClampedArray([1, 2, 3, 255]);
		const restored = unpackColourMips(single, new Uint8Array([19]), 1, 1, 1);
		assert.equal(restored.buffer, single.buffer);
		assert.deepEqual([...restored], [1, 2, 3, 19]);
	});
	it('round-trips RGBA mode with multiple levels', () => {
		const encoded = encodeAvifTexture({
			mode: AvifTextureMode.Rgba,
			flags: AvifTextureFlags.OpaqueAlpha,
			levelCount: 2,
			slices: 1,
			width: 128,
			height: 128,
			levels: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])],
		});
		const parsed = parseAvifTexture(encoded);
		assert.equal(parsed.mode, AvifTextureMode.Rgba);
		assert.equal(parsed.width, 128);
		assert.equal(parsed.levelCount, 2);
		assert.deepEqual([...parsed.levels[0]], [1, 2, 3]);
		assert.deepEqual([...parsed.levels[1]], [4, 5]);
	});

	it('round-trips split-channel mode with mixed constant and AVIF channels', () => {
		const encoded = encodeAvifTexture({
			mode: AvifTextureMode.SplitChannels,
			flags: AvifTextureFlags.GenerateMips,
			levelCount: 4,
			slices: 2,
			width: 256,
			height: 256,
			levels: [
				[
					{ kind: AvifChannelKind.Avif, data: new Uint8Array([10, 20]) },
					{ kind: AvifChannelKind.Avif, data: new Uint8Array([30]) },
					{ kind: AvifChannelKind.Constant, value: 128 },
					{ kind: AvifChannelKind.Constant, value: 255 },
				],
			],
		});
		const parsed = parseAvifTexture(encoded);
		assert.equal(parsed.mode, AvifTextureMode.SplitChannels);
		assert.equal(parsed.slices, 2);
		assert.equal(parsed.levels.length, 1);
		assert.equal(parsed.levels[0][2].kind, AvifChannelKind.Constant);
		assert.equal(parsed.levels[0][2].value, 128);
		assert.throws(() => parseAvifTexture(encoded.subarray(0, encoded.length - 1)), PackageFormatError);
	});

	it('round-trips RGB+alpha mode with separate alpha payload', () => {
		const encoded = encodeAvifTexture({
			mode: AvifTextureMode.RgbPlusAlpha,
			flags: AvifTextureFlags.GenerateMips,
			levelCount: 5,
			slices: 1,
			width: 512,
			height: 256,
			levels: [[new Uint8Array([7, 8, 9]), new Uint8Array([11, 12])]],
		});
		const parsed = parseAvifTexture(encoded);
		assert.equal(parsed.mode, AvifTextureMode.RgbPlusAlpha);
		assert.equal(parsed.width, 512);
		assert.equal(parsed.height, 256);
		assert.equal(parsed.levelCount, 5);
		assert.equal(parsed.levels.length, 1);
		assert.deepEqual([...parsed.levels[0][0]], [7, 8, 9]);
		assert.deepEqual([...parsed.levels[0][1]], [11, 12]);
	});

	it('generates exact 2×2 box-filtered mip chains across slices', () => {
		// 2×2 × 2 slices
		const top = new Uint8Array([
			10, 20, 30, 40, 30, 40, 50, 60, 50, 60, 70, 80, 70, 80, 90, 100,
			100, 100, 100, 255, 200, 200, 200, 255, 100, 100, 100, 255, 200, 200, 200, 255,
		]);
		const chain = generateRgbaMipChain(top, 2, 2, 2, 2);
		assert.equal(chain.byteLength, rgbaMipChainBytes(2, 2, 2, 2));
		// slice 0 level 1 = mean(10,30,50,70)=40, etc.
		assert.deepEqual([...chain.subarray(32, 36)], [40, 50, 60, 70]);
		// slice 1 level 1 = mean(100,200,100,200)=150
		assert.deepEqual([...chain.subarray(36, 40)], [150, 150, 150, 255]);
	});

	it('preserves alpha-cutout coverage across downsampled mip levels', () => {
		// 8×8 checkerboard with 25% opaque green leaves (alpha=255) on transparent black (alpha=0)
		const top = new Uint8Array(8 * 8 * 4);
		for (let y = 0; y < 8; y++) {
			for (let x = 0; x < 8; x++) {
				const i = (y * 8 + x) * 4;
				if ((x & 1) === 0 && (y & 1) === 0) {
					top[i] = 40;
					top[i + 1] = 180;
					top[i + 2] = 60;
					top[i + 3] = 255;
				}
			}
		}
		const plain = generateRgbaMipChain(top, 8, 8, 1, 4, false);
		const preserved = generateRgbaMipChain(top, 8, 8, 1, 4, true);
		// level 1 (4×4) starts at byte 256: plain box filter drops every alpha to 64 (<128, vanishes)
		assert.equal(plain[256 + 3], 64);
		// coverage-preserving filter boosts alpha above cutout threshold and keeps green RGB un-darkened
		assert.ok(preserved[256 + 3] >= 128);
		assert.equal(preserved[256 + 1], 180);
	});

	it('round-trips HdrLogRgb mode and packs rgb9e5ufloat accurately', () => {
		const encoded = encodeAvifTexture({
			mode: AvifTextureMode.HdrLogRgb,
			flags: 0,
			levelCount: 2,
			slices: 6,
			width: 16,
			height: 16,
			levels: [
				{ maxLog: 10.5, kind: 1, data: new Uint8Array([1, 2, 3, 4]) },
				{ maxLog: 8.25, kind: 0, data: new Uint8Array([5, 6, 7]) },
			],
		});
		const parsed = parseAvifTexture(encoded);
		assert.equal(parsed.mode, AvifTextureMode.HdrLogRgb);
		assert.equal(parsed.levels.length, 2);
		assert.equal(parsed.levels[0].maxLog, 10.5);
		assert.equal(parsed.levels[0].kind, 1);
		assert.deepEqual([...parsed.levels[1].data], [5, 6, 7]);

		const unpack = (w: number): [number, number, number] => {
			const e = (w >>> 27) & 31;
			const scale = 2 ** (e - 24);
			return [(w & 511) * scale, ((w >>> 9) & 511) * scale, ((w >>> 18) & 511) * scale];
		};
		for (const [r, g, b] of [
			[0, 0, 0],
			[0.25, 0.5, 1.0],
			[12.5, 42.25, 128.0],
			[1000, 12_345, 25_000],
		] as const) {
			const [ur, ug, ub] = unpack(packRgb9e5(r, g, b));
			const tol = Math.max(1e-3, Math.max(r, g, b) * 0.005);
			assert.ok(Math.abs(ur - r) <= tol && Math.abs(ug - g) <= tol && Math.abs(ub - b) <= tol);
		}
		const maxLog = Math.log2(1 + 500);
		const bytes = decodeHdrLogRgbToRgb9e5(new Uint8Array([0, 128, 255]), maxLog, 1, 3);
		const [r0, g0, b0] = unpack(new Uint32Array(bytes.buffer)[0]);
		assert.equal(r0, 0);
		assert.ok(g0 > 15 && g0 < 30);
		assert.ok(Math.abs(b0 - 500) < 3);
	});
});
