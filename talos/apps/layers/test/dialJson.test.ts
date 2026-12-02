import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringifyDialJson } from '../scripts/dial/dial-json.mjs';

test('Dial JSON rounds long fractions and exponent notation and normalizes negative zero', () => {
    const values = [1.1234567, -1.1234567, 9e-7, 4e-7, -4e-7, -0];
    assert.equal(stringifyDialJson({ values }), '{"values":[1.123457,-1.123457,0.000001,0,0,0]}');
});

test('Dial JSON preserves numbers with at most six decimal places and uses normal JSON semantics', () => {
    // Multiplying these values by 1e6 would lose precision despite their short decimals.
    const values = [10000000000.000021, 100000000000.0219, 17, 1e21];
    const data = { values, label: '1.1234567', enabled: true, missing: Infinity };
    assert.equal(stringifyDialJson(data), JSON.stringify(data));
});
