import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeBc6hUf16Slice } from './bc6h.ts';

describe('bc6h', () => {
	it('decodes mode-10 one-subset untransformed solid block accurately', () => {
		// Mode 10 (5-bit header 0b00011 = 3): R0=512 (0x200), G0=512, B0=512, R1=512, G1=512, B1=512, all indices 0
		const block = new Uint8Array(16);
		let bit = 0;
		const writeBits = (val: number, count: number): void => {
			for (let i = 0; i < count; i++) {
				if ((val >> i) & 1) {
					block[bit >> 3] |= 1 << (bit & 7);
				}
				bit++;
			}
		};
		writeBits(3, 5); // mode 10
		for (let i = 0; i < 6; i++) {
			writeBits(512, 10);
		}
		const rgba = decodeBc6hUf16Slice(block, 4, 4);
		// unquantize(512, 10) = 32800; (32800 * 31) >> 6 = 15887 -> halfToFloat(0x3e0f) ≈ 1.515
		assert.equal(rgba.length, 4 * 4 * 4);
		assert.ok(rgba[0] > 1.4 && rgba[0] < 1.65);
		assert.equal(rgba[0], rgba[1]);
		assert.equal(rgba[0], rgba[2]);
		assert.equal(rgba[3], 1);
	});

	it('decodes reserved mode blocks to zero without throwing', () => {
		const block = new Uint8Array(16);
		block[0] = 0b11111; // reserved mode 31
		const rgba = decodeBc6hUf16Slice(block, 2, 2);
		assert.equal(rgba.length, 16);
		assert.deepEqual([...rgba], Array.from({ length: 16 }, () => 0));
	});
});
