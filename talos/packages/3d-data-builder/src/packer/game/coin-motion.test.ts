import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LevelSpline } from '3d-data-builder/formats/endfield/level-splines';
import { coinMotion } from '3d-data-builder/game/coin-motion';

const bits = (value: number): string => {
	const view = new DataView(new ArrayBuffer(4));
	view.setFloat32(0, value);
	return String(view.getUint32(0));
};
const param = (key: string, value: string | number) => ({
	key, value: { type: typeof value === 'string' ? 5 : 3, valueArray: [{ valueBit64: String(value), valueString: null }] },
});
const config = [
	param('spline_id', 0), param('movable', 0), param('radius', bits(10)),
	param('use_same_speed', 1), param('speed', bits(2)),
];
const template = {
	componentList: [{
		$type: 'Beyond_Gameplay_Core_InteractiveCollectionCoinComponentDataForMemoryPack',
		propertyList: config,
	}],
	templateVariant: [['coin_variant', { componentDiffProperties: [['Comp_InteractiveCollectionCoin', {
		value: [param('movable', 1), param('speed', bits(7))],
	}]] }]],
};
const row = {
	entityDataIdKey: 'coin_variant', createState: 0,
	position: [99, 2, 99], rotation: [0, 0, 0], scale: [1, 1, 1],
	componentProperties: [[142, [param('spline_id', 7), param('speed', bits(5)), param('partly_loop', 1)]]],
};
const spline: LevelSpline = {
	id: 7, position: [10, 20, 30], rotation: [0, 0, 0], closed: false,
	knots: [0, 2].map((x) => ({ position: [x, 0, 0], rotation: [0, 0, 0, 1], tangentIn: [0, 0, 0], tangentOut: [0, 0, 0] })),
};
const source = { buildGuid: 'build', contentHash: 'content', path: 'level.json' };

test('motion binds the effective coin parameters and authored spline start', () => {
	const motion = coinMotion(template, row, '1', () => [spline], source);
	assert.ok(motion);
	assert.deepEqual(motion.placedPosition, [99, 2, 99]);
	assert.deepEqual(motion.startPosition, [10, 20, 30]);
	assert.equal(motion.segments[0].speed, 5);
	assert.equal(motion.repeatFrom, 0);
	assert.deepEqual(motion.source, source);
});

test('static coins do not demand a spline and moving coins require an exact source match', () => {
	assert.equal(coinMotion(template, { ...row, entityDataIdKey: 'coin_static' }, '1', () => [], source), null);
	assert.throws(() => coinMotion(template, row, '1', () => [], source), /missing or ambiguous/);
});
