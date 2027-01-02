import { describe, expect, it } from 'vitest';
import { vector } from './types';

describe('World message boundaries', () => {
    it('rejects nonfinite and incomplete camera coordinates', () => {
        expect(vector([1, 2, 3])).toBe(true);
        for (const value of [
            [1, 2],
            [1, Infinity, 3],
            [1, NaN, 3],
            ['1', 2, 3],
            {},
        ])
            expect(vector(value)).toBe(false);
    });
});
