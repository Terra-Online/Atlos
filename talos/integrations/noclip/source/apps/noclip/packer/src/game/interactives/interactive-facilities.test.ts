import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LevelInteractive } from '@endfield/formats/endfield/level-interactives';
import type { MemoryPackValue } from '@endfield/formats/endfield/memory-pack';

import { fenceStartsOn } from '@endfield/game-data/game/interactives/electric-fences';
import { fixableRobotInts } from '@endfield/game-data/game/interactives/fixable-robots';
import { jumpPadArrow, verticalPadEffect } from '@endfield/game-data/game/interactives/jump-pads';
import { switchTargetGate, verticalRopeFloats } from '@endfield/game-data/game/interactives/rest-looks';
import { startState, stateOf } from '@endfield/game-data/game/interactives/template-data';
import { readTemplateTraits } from '@endfield/game-data/game/interactives/template-traits';

const property = (key: string, bits: string): MemoryPackValue => ({
	key,
	value: { type: 3, valueArray: [{ valueBit64: bits, valueString: null }] },
});

const commonPerform = { $type: 'Beyond_Gameplay_Core_InteractiveCommonPerformComponentDataForMemoryPack' };

test('recognizes destructible templates without losing their ordinary resting traits', () => {
	const traits = readTemplateTraits(
		{ componentList: [{ $type: 'Beyond_Gameplay_Core_InteractiveDestructibleComponentDataForMemoryPack' }] },
		'destructible',
	);
	assert.ok('kind' in traits && traits.kind === 'other' && traits.destructible);
	const ordinary = readTemplateTraits({ componentList: [] }, 'ordinary');
	assert.ok('kind' in ordinary && ordinary.kind === 'other' && !ordinary.destructible);
});

// the jump pad (int_jumpmachine): saved `state` 1, so it starts on; a variant overrides it only by setting
// `state` itself
const jumpPad: MemoryPackValue = {
	componentList: [commonPerform],
	saveProperties: [property('is_locked', '0'), property('state', '1')],
	configProperties: [],
	tempProperties: [],
	templateVariant: [
		['int_jumpmachine_free', { diffProperties: [property('free_jump', '1')] }],
		['int_jumpmachine_off', { diffProperties: [property('state', '0')] }],
	],
};

test('a template starts in its saved state, and a variant in its own', () => {
	assert.deepEqual(startState(jumpPad), { state: 1, variants: new Map([['int_jumpmachine_off', 0]]) });
});

test('a template without a common-perform component passes no state on', () => {
	assert.equal(startState({ componentList: [], saveProperties: [property('state', '1')] }), null);
});

test('a template without a state property starts at 0', () => {
	assert.deepEqual(startState({ componentList: [commonPerform] }), { state: 0, variants: new Map() });
});

const row = (own: bigint | null, params: [number, string, bigint][]): LevelInteractive => ({
	id: 1n,
	template: 'int_jumpmachine',
	createState: 0,
	position: [0, 0, 0],
	rotation: [0, 0, 0],
	scale: [1, 1, 1],
	modelScale: 0,
	isLocked: false,
	properties: own === null ? [] : [{ key: 'state', type: 3, values: [{ bits: own, text: null }] }],
	componentProperties: new Map(
		params.map(([type, key, bits]) => [type, [{ key, type: 3, values: [{ bits, text: null }] }]]),
	),
});

test("a placement's own state property overrides, then a state parameter on any component", () => {
	assert.equal(stateOf(row(0n, [[173, 'state', 1n]])), 0);
	assert.equal(stateOf(row(null, [[173, 'state', 1n]])), 1);
	assert.equal(stateOf(row(null, [[50, 'guide_trigger_by_state', 1n]])), null);
	assert.equal(stateOf(row(null, [[169, 'state', 0xffffffffn]])), -1);
});

const text = (key: string, value: string): MemoryPackValue => ({
	key,
	value: { type: 7, valueArray: [{ valueBit64: '0', valueString: value }] },
});

// the jump pad: its component's arrow effect, and its entity's target position of (-8.3, 0.6, -0.07). the free
// variant sets `free_jump` on both, but only the component's counts
const padTemplate: MemoryPackValue = {
	componentList: [
		{
			$type: 'Beyond_Gameplay_Core_JumpMachineComponentDataForMemoryPack',
			propertyList: [text('effect', 'P_common_bouncingplatform_arrow_01'), property('free_jump', '0')],
		},
	],
	saveProperties: [property('is_locked', '0'), property('state', '1')],
	configProperties: [
		property('free_jump', '0'),
		{
			key: 'target_position',
			value: {
				type: 11,
				valueArray: ['-1056587121', '1057400816', '-1111993876'].map((valueBit64) => ({
					valueBit64,
					valueString: null,
				})),
			},
		},
	],
	templateVariant: [
		[
			'int_jumpmachine_free',
			{
				componentDiffProperties: [['Comp_JumpMachine', { value: [property('free_jump', '1')] }]],
				diffProperties: [property('free_jump', '1')],
			},
		],
	],
};

test('an unlocked jump pad turns its arrow towards its target position', () => {
	const pad = { ...row(null, []), position: [-8.3, 0, 10] as [number, number, number] };
	const arrow = jumpPadArrow(padTemplate, pad);
	assert.equal(arrow?.effect, 'P_common_bouncingplatform_arrow_01');
	// about straight down -z
	assert.ok(arrow !== null && Math.abs(Math.abs(arrow.yaw) - 180) < 2, `yaw ${arrow?.yaw}`);
});

test('a free jump pad, or one whose state is off, places no arrow', () => {
	assert.equal(jumpPadArrow(padTemplate, { ...row(null, []), template: 'int_jumpmachine_free' }), null);
	assert.equal(jumpPadArrow(padTemplate, row(0n, [])), null);
});

test('the is_locked property alone leaves a jump pad that is on with its arrow', () => {
	const pad = row(null, []);
	pad.properties = [{ key: 'is_locked', type: 1, values: [{ bits: 1n, text: null }] }];
	assert.notEqual(jumpPadArrow(padTemplate, pad), null);
});

test("a free pad placement that turns its component's free jump off places an arrow", () => {
	const pad = { ...row(null, [[169, 'free_jump', 0n]]), template: 'int_jumpmachine_free' };
	assert.equal(jumpPadArrow(padTemplate, pad)?.effect, 'P_common_bouncingplatform_arrow_01');
});

const port = (id: bigint, y: number, target: bigint | null): LevelInteractive => ({
	...row(null, []),
	id,
	template: 'int_rope_port_top_right',
	position: [88.2, y, 101.7],
	properties: target === null ? [] : [{ key: 'target', type: 13, values: [{ bits: target, text: null }] }],
});

test("a vertical rope's length is the height to the port its target names", () => {
	// indie_race001's lift near 88, 116–123, 102
	const top = port(12800020498n, 122.7, 12800020500n);
	const bottom = port(12800020500n, 115.7, null);
	const rows = new Map([top, bottom].map((entry) => [entry.id, entry]));
	const [[key, height]] = verticalRopeFloats(top, rows);
	assert.equal(key, 'RopeLength');
	assert.ok(Math.abs(height - 7) < 1e-9);
	assert.deepEqual(verticalRopeFloats(bottom, rows), new Map());
	assert.deepEqual(verticalRopeFloats(port(1n, 0, 1n), rows), new Map());
});

// the broken robot (int_fixable_robot): its component's parameters default to 0
const fixableRobot: MemoryPackValue = {
	componentList: [
		commonPerform,
		{
			$type: 'Beyond_Gameplay_Core_FixableRobotComponentDataForMemoryPack',
			propertyList: [property('destroy_self', '1'), property('damage_type', '0'), property('level', '0')],
		},
	],
	saveProperties: [property('state', '0')],
	templateVariant: [],
};

test("a broken robot passes its component's damage type, level and exit type to its view states", () => {
	const traits = readTemplateTraits(fixableRobot, 'robot');
	assert.ok(
		'kind' in traits &&
			traits.kind === 'other' &&
			traits.blackboard.some(({ contributor }) => contributor.name === 'fixableRobot'),
	);
	// map02_lv010's robot 37900200005 near 491, 237, 1231 sets level 1 and exit type 2
	const placed = { ...row(null, []), template: 'int_fixable_robot' };
	placed.componentProperties = new Map([
		[
			97,
			[
				{ key: 'level', type: 3, values: [{ bits: 1n, text: null }] },
				{ key: 'exit_type', type: 3, values: [{ bits: 2n, text: null }] },
			],
		],
	]);
	assert.deepEqual(
		fixableRobotInts(fixableRobot, placed),
		new Map([
			['damage_type', 0],
			['level', 1],
			['exit_type', 2],
		]),
	);
});

// the vertical jump pad (int_jumpmachine_vertical): saved `state` 0; map01_lv006's pads set 1
const verticalPad: MemoryPackValue = {
	componentList: [
		commonPerform,
		{ $type: 'Beyond_Gameplay_Core_JumpMachineVerticalComponentDataForMemoryPack' },
	],
	saveProperties: [property('state', '0')],
	configProperties: [],
	tempProperties: [],
	templateVariant: [],
};

test('a vertical jump pad plays its vent effect only while its state is on', () => {
	const pad = { ...row(1n, []), template: 'int_jumpmachine_vertical' };
	assert.equal(verticalPadEffect(verticalPad, pad), 'P_interactive_cavewell+1_001_01_loop');
	assert.equal(verticalPadEffect(verticalPad, { ...pad, properties: [] }), null);
});

// the laser gate (int_electric_fence_e): saved `state` 0; The Hub's int_electric_fence_elower placements set 1
const laserGate: MemoryPackValue = {
	componentList: [{ $type: 'Beyond_Gameplay_ElectricFenceComponentDataForMemoryPack' }],
	saveProperties: [property('state', '0'), property('has_power', '0')],
	configProperties: [],
	tempProperties: [],
	templateVariant: [],
};

test('a laser gate is read as one, and plays its beams only while its state is on', () => {
	const traits = readTemplateTraits(laserGate, 'gate');
	assert.ok('kind' in traits && traits.kind === 'other' && traits.electricFence === laserGate);
	const gate = { ...row(1n, []), template: 'int_electric_fence_elower' };
	assert.equal(fenceStartsOn(laserGate, gate), true);
	assert.equal(fenceStartsOn(laserGate, { ...gate, properties: [] }), false);
});

const telescopicLogic = {
	$type: 'Beyond_Gameplay_Core_InteractiveLogicControllerComponentDataForMemoryPack',
	logicType: 8,
};

test('a door component wins over a telescopic bridge logic, which needs a piece count', () => {
	const door = { $type: 'Beyond_Gameplay_Core_InteractiveDoorCommonComponentDataForMemoryPack' };
	assert.deepEqual(readTemplateTraits({ componentList: [telescopicLogic, door] }, 'bridge'), {
		kind: 'door',
	});
	assert.deepEqual(
		readTemplateTraits(
			{ componentList: [telescopicLogic], configProperties: [property('pieces', '4')] },
			'bridge',
		),
		{ kind: 'telescopic', pieces: 4 },
	);
	assert.deepEqual(readTemplateTraits({ componentList: [telescopicLogic], configProperties: [] }, 'bridge'), {
		failure: 'bridge is a telescopic bridge without a valid pieces count',
	});
});

test('a switch follows its target when target_list names a single controlled interactive', () => {
	const gateA = {
		off: [[{ control: 'mapVar:85:#27', mask: 23 }]],
		on: [[{ control: 'mapVar:85:#27', mask: 8 }]],
	};
	const gateB = {
		off: [[{ control: 'door:200', mask: 1 }]],
		on: [[{ control: 'door:200', mask: 2 }]],
	};
	const targets = new Map([
		['22800030026', gateA],
		['200', gateB],
	]);
	const sw = (component: number, ids: bigint[]): LevelInteractive => ({
		...row(null, []),
		id: 22800030028n,
		template: 'int_switch_wuling',
		componentProperties: new Map([
			[component, [{ key: 'target_list', type: 14, values: ids.map((bits) => ({ bits, text: null })) }]],
		]),
	});
	// single controlled target matches (ignoring self-references and uncontrolled siblings)
	assert.deepEqual(switchTargetGate(sw(102, [22800030026n, 999n, 22800030028n]), targets), gateA);
	assert.deepEqual(switchTargetGate(sw(175, [200n]), targets), gateB);
	// two distinct controlled targets stay unlinked
	assert.equal(switchTargetGate(sw(102, [22800030026n, 200n]), targets), null);
	// uncontrolled target or non-switch component returns null
	assert.equal(switchTargetGate(sw(102, [999n]), targets), null);
	assert.equal(switchTargetGate(sw(50, [22800030026n]), targets), null);
});

test('a spore mushroom template is flagged so its view states start Active', () => {
	const traits = readTemplateTraits(
		{ componentList: [{ $type: 'Beyond_Gameplay_Core_SporeMushroomComponentDataForMemoryPack' }] },
		'spore',
	);
	assert.ok(
		'kind' in traits &&
			traits.kind === 'other' &&
			traits.blackboard.some(({ contributor }) => contributor.name === 'sporeMushroom'),
	);
	const plain = readTemplateTraits({ componentList: [commonPerform] }, 'plain');
	assert.ok(
		'kind' in plain &&
			plain.kind === 'other' &&
			!plain.blackboard.some(({ contributor }) => contributor.name === 'sporeMushroom'),
	);
});
