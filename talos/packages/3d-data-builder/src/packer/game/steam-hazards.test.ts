import assert from 'node:assert/strict';
import { test } from 'node:test';

import { levelInteractiveFromValue } from '3d-data-builder/formats/endfield/level-interactives';
import type { MemoryPackValue } from '3d-data-builder/formats/endfield/memory-pack';

import { toScript } from '3d-data-builder/game/script-drivers';
import { scriptedSteamIds, steamHazards } from '3d-data-builder/game/steam-hazards';

const bits = (value: number) => {
	const view = new DataView(new ArrayBuffer(4));
	view.setFloat32(0, value, true);
	return String(view.getUint32(0, true));
};
const param = (key: string, type: number, values: number[]): MemoryPackValue => ({
	key,
	value: {
		type,
		valueArray: values.map((value) => ({
			valueBit64: type === 1 ? String(value) : bits(value),
			valueString: null,
		})),
	},
});
const template: MemoryPackValue = {
	componentList: [
		{
			$type: 'Beyond_Gameplay_Core_InteractiveSteamBlockerComponentDataForMemoryPack',
			propertyList: [
				param('position_list', 12, [0, 0, 0]),
				param('max_length', 5, [4]),
				param('height', 5, [0.5]),
				param('size_y', 5, [2]),
				param('variable_3', 1, [0]),
			],
		},
	],
};
const placement = (rotation: number[], overrides: MemoryPackValue[]) =>
	levelInteractiveFromValue(
		{
			entityDataIdKey: 'steam',
			createState: 0,
			levelLogicId: '12',
			position: [10, 2, 20],
			rotation,
			scale: [1, 1, 1],
			properties: [],
			componentProperties: [[91, overrides]],
		},
		12n,
	);
const near = (actual: number[], expected: number[]) =>
	assert.ok(
		actual.every((value, i) => Math.abs(value - expected[i]) < 1e-5),
		JSON.stringify({ actual, expected }),
	);

test('rotates individual maximum nozzle envelopes and respects component-scoped dimensions', () => {
	const zones = steamHazards(
		template,
		placement([0, 90, 0], [param('position_list', 12, [0, -1, 0, 0, 1, 0]), param('max_length', 5, [3])]),
		'active',
	);
	assert.equal(zones.length, 2);
	near(zones[0].min, [10, 0.75, 19.975]);
	near(zones[0].max, [13, 1.25, 20.025]);
	near(zones[1].min, [10, 2.75, 19.975]);
	assert.equal(zones[0].polygon?.length, 4);
	assert.equal(zones[0].state, 'active');
	assert.equal(zones[0].occlusion, 'unclipped');
});

test('alternate height and pitched jets retain conservative bounds without a misleading upright prism', () => {
	const [zone] = steamHazards(template, placement([90, 0, 0], [param('variable_3', 1, [1])]), 'unknown');
	near(zone.min, [9.975, -2, 19]);
	near(zone.max, [10.025, 2, 21]);
	assert.equal(zone.polygon, undefined);
	assert.equal(zone.state, 'unknown');
	assert.equal(zone.activation, 'lifecycle-unresolved');
	assert.equal(steamHazards({ componentList: [] }, placement([0, 0, 0], []), 'active').length, 0);
	assert.throws(
		() => steamHazards(template, placement([0, 0, 0], [param('position_list', 12, [0, 1])]), 'active'),
		/positions/,
	);
	assert.throws(
		() => steamHazards(template, placement([0, 0, 0], [param('max_length', 5, [-1])]), 'active'),
		/dimensions/,
	);
});

test('lifecycle scan retains node and getter references without interpreting parameter flags as switches', () => {
	const script = toScript('1', 'level', {
		actionMap: {
			dataMap: {
				headerList: [],
				actionList: [{ ID: 0, target: { constValue: { logicId: '12', useSlotId: false }, paramSource: 0 } }],
				getterList: [{ ID: 1, target: { constValue: { logicId: '13', useSlotId: false }, paramSource: 0 } }],
			},
		},
	});
	assert.ok(script);
	assert.deepEqual(scriptedSteamIds([script], new Set(['12', '13', '14']), []), new Set(['12', '13']));
	assert.deepEqual(
		scriptedSteamIds([], new Set(['12', '13']), [{ scriptId: '12', refWorldEntityIdList: ['13'] }]),
		new Set(['13']),
	);
	const [zone] = steamHazards(
		template,
		placement(
			[0, 0, 0],
			[param('variable_0', 1, [0]), param('variable_1', 1, [0]), param('variable_2', 1, [0])],
		),
		'active',
	);
	assert.equal(zone.state, 'active');
});
