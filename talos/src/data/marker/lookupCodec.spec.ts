import { expect, it } from 'vitest';
import { decodeLookup, encodeLookup, type Lookup } from './lookupCodec.mjs';

it('round-trips exact ID spelling, lookup order and archive ambiguity through JSON', () => {
    const lookup: Lookup = {
        subregions: ['VL_1', 'WL_8', 'WL_9'],
        points: {
            '20000000010': 1,
            '20000000002': 0,
            '20000000000': 1,
            '7': 0,
            '007': 0,
            '9007199254740993': 0,
            ['__proto__']: 1,
        },
        firstTypes: { ore: '20000000010', letter: '007', '': '9007199254740993' },
        archives: { letter: '007', report: null },
        moved: { '20000000002': 'WL_8' },
        representatives: { ore: ['20000000010', '7', '20000000002'], ['__proto__']: ['__proto__'] },
    };
    const encoded = encodeLookup(lookup);
    expect(encoded.pointDeltas).toEqual([[7, 19999999995], [20000000000, 10], []]);
    expect(encoded.otherPoints).toEqual({ '007': 0, '9007199254740993': 0, ['__proto__']: 1 });
    expect(encoded.representatives.ore).toEqual([0, 2, 1]);
    const roundTrip = JSON.parse(JSON.stringify(encoded)) as typeof encoded;
    expect(JSON.stringify(decodeLookup(roundTrip))).toBe(JSON.stringify(lookup));
});

it('preserves safe-integer points separated by more than one safe-integer delta', () => {
    const lookup: Lookup = {
        subregions: ['VL_1'],
        points: { '-9007199254740991': 0, '4294967296': 0, '9007199254740991': 0 },
        firstTypes: {},
        archives: {},
        moved: {},
        representatives: {},
    };
    const encoded = encodeLookup(lookup);
    expect(encoded.otherPoints).toBeUndefined();
    expect(encoded.pointOrder).toBeUndefined();
    expect(JSON.stringify(decodeLookup(encoded))).toBe(JSON.stringify(lookup));
});
