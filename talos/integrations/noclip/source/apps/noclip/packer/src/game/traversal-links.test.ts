import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Surface, type Vec3, type Wall } from '@opendfieldmap/ganglia';
import { createCollisionWorld } from '@opendfieldmap/ganglia/collision';
import { createGroundPlanner, jumpDuration } from '@opendfieldmap/ganglia/solver/host';

import { traversalDevice } from '@endfield/game-data/game/traversal-devices';
import { deviceConnections, normalizeDevices } from './traversal-links.ts';

const source = { buildGuid: 'build', contentHash: 'hash' };
const profile = { radius: 0.2, height: 1.6 };
const settings = { _slopeLimit: 45, _gravity: 40, _fallingGravity: 38, _maxFallingSpeed: 70, _apexTime: 0.1 };
const floor = (id: string, x: number, y: number): Surface => ({
	id,
	vertices: [
		[x - 2, y, -2],
		[x - 2, y, 2],
		[x + 2, y, 2],
		[x + 2, y, -2],
	],
});
const parameter = (key: string, value: number | boolean | Vec3) => {
	const float = (v: number) => {
		const view = new DataView(new ArrayBuffer(4));
		view.setFloat32(0, v, true);
		return String(view.getInt32(0, true));
	};
	return {
		key,
		value: {
			type: Array.isArray(value)
				? 11
				: typeof value === 'boolean'
					? 1
					: key === 'state' || key === 'shape'
						? 3
						: 5,
			valueArray: (Array.isArray(value) ? value : [value]).map((v) => ({
				valueBit64:
					typeof v === 'boolean'
						? String(Number(v))
						: key === 'state' || key === 'shape'
							? String(v)
							: float(v),
			})),
		},
	};
};
const template = (type: string, values: ReturnType<typeof parameter>[]) => ({
	source: 'template',
	config: values,
	saved: [],
	variants: [],
	components: [
		{ type, properties: values },
		{
			type: 'Beyond_Gameplay_Core_TriggerObserverComponentDataForMemoryPack',
			properties: [
				parameter('shape', 2),
				parameter('radius', 2),
				parameter('center', [0, 1, 0]),
				parameter('size', [1, 1, 1]),
				parameter('interactive_direction_check', false),
				parameter('check_area_offset', [0, 0, 0]),
				parameter('check_area_radius', 2),
				parameter('check_area_height', 2),
				parameter('check_angle', 360),
				parameter('check_angle_offset', 0),
				parameter('player_direction_check', false),
				parameter('in_trigger_volume_performance', false),
			],
		},
	],
});
const device = (id: string, templateId: string, position: Vec3, target?: string) =>
	traversalDevice(
		{
			entityDataIdKey: templateId,
			levelLogicId: id,
			position,
			rotation: [0, 0, 0],
			scale: [1, 1, 1],
			createState: 0,
			isLocked: false,
			progressLockCondition: null,
			properties: target
				? [{ key: 'target', value: { type: 13, valueArray: [{ valueBit64: target }] } }]
				: [],
			componentProperties: [],
			mapProperties: [],
			globalProperties: [],
		},
		'level',
	)!;
const setup = (
	surfaces: Surface[],
	walls: Wall[] = [],
	bounds?: { min: [number, number]; max: [number, number] },
) => {
	const positions: number[] = [],
		indices: number[] = [];
	for (const surface of surfaces) {
		const first = positions.length / 3;
		positions.push(...surface.vertices.flat());
		indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
	}
	return {
		scene: 'scene',
		source,
		surfaces,
		world: createCollisionWorld({ positions, indices }, { bounds }),
		settings,
		profile,
		walls,
	};
};

test('fixed launch joins supported ground, preserves device timing and rejects reverse and obstructed uses under the fully enabled snapshot', () => {
	const surfaces = [floor('start', 0, 0), floor('end', 8, 4)];
	const entry = device('1', 'int_jumpmachine', [0, 0, 0]);
	entry.placement.componentProperties.push([169, [parameter('input_affect', false)]]);
	const values = [
		parameter('height', 7),
		parameter('target_position', [8, 4, 0]),
		parameter('state', 1),
		parameter('free_jump', false),
		parameter('use_electric', false),
		parameter('unlock_height_limit', false),
		parameter('input_affect', true),
	];
	const input = {
		version: 1,
		scene: 'scene',
		source,
		devices: [entry],
		templates: { int_jumpmachine: template('JumpMachineComponentData', values) },
	};
	const options = setup(surfaces);
	const result = deviceConnections(input, options);
	assert.equal(result.connections.length, 1);
	const planner = createGroundPlanner(surfaces, {
		speed: 4,
		maxVertical: 0.3,
		profile,
		walls: [],
		connections: result.connections,
	});
	const route = planner.plan([{ id: 'start', position: [-1, 0, 0], cost: 0, state: 'available' }], [9, 4, 0]);
	assert.equal(route.status, 'complete');
	if (route.status !== 'complete') {
		throw new Error('expected launch');
	}
	assert.deepEqual(
		route.segments.map((s) => s.mode),
		['walk', 'launch', 'walk'],
	);
	assert.equal(
		planner.plan([{ id: 'end', position: [9, 4, 0], cost: 0, state: 'available' }], [-1, 0, 0]).status,
		'no-verified-route',
	);
	// an authored aim can be in the air. landing must retain the launch speed
	// and continue past the aim, rather than snapping the aim down to the floor.
	entry.placement.properties.push(parameter('target_position', [8, 4.7, 0]));
	const airborne = deviceConnections(input, options);
	assert.equal(airborne.connections.length, 1);
	const flight = airborne.connections[0];
	const start = flight.points[0],
		end = flight.points.at(-1)!;
	assert.ok(Math.abs(end[1] - 4.01) < 1e-6);
	assert.ok(end[0] > 8);
	const aimTime = jumpDuration(start[1], Math.fround(4.7), {
		gravity: settings['_gravity'],
		fallingGravity: settings['_fallingGravity'],
		maxFallingSpeed: settings['_maxFallingSpeed'],
		apexTime: settings['_apexTime'],
		maxJumpHeight: Math.max(7, Math.fround(4.7) + 3 - start[1]),
		mode: 'jump',
	});
	assert.ok(aimTime);
	assert.ok(Math.abs((end[0] - start[0]) / flight.times.at(-1)! - (8 - start[0]) / aimTime) < 1e-6);
	const blocked = setup(surfaces, [{ min: [3, -1, -3], max: [4, 20, 3], state: 'active' }]);
	assert.equal(deviceConnections(input, blocked).connections.length, 0);
	entry.placement.isLocked = true;
	entry.placement.createState = 1;
	entry.placement.properties.push(parameter('state', 0), parameter('has_power', false));
	input.templates.int_jumpmachine = template('JumpMachineComponentData', [
		...values,
		parameter('use_electric', true),
		parameter('has_power', false),
	]);
	assert.equal(deviceConnections(input, options).connections.length, 1);
	entry.placement.properties.push(parameter('target_position', [100, 4.7, 0]));
	const bounded = setup(surfaces, [], { min: [-3, -3], max: [11, 3] });
	assert.equal(deviceConnections(input, bounded).connections.length, 0);
	entry.placement.properties.push(parameter('free_jump', true));
	const free = normalizeDevices(input, options).devices[0];
	assert.equal(free.fixedLaunch, false);
	assert.equal(free.freeLaunch, true);
	assert.equal(deviceConnections(input, options).connections.length, 0);
	assert.throws(
		() => deviceConnections({ ...input, source: { ...source, contentHash: 'other' } }, options),
		/share scene and build/,
	);
});

test('electric launch components retain their authored motion without an ordinary-pad electricity flag', () => {
	const surfaces = [floor('start', 0, 0), floor('end', 8, 4)];
	const entry = device('1', 'int_jumpmachine_electric', [0, 0, 0]);
	const input = {
		version: 1,
		scene: 'scene',
		source,
		devices: [entry],
		templates: {
			int_jumpmachine_electric: template(
				'Beyond_Gameplay_Core_JumpMachineElectricComponentDataForMemoryPack',
				[
					parameter('height', 7),
					parameter('target_position', [8, 4, 0]),
					parameter('state', 0),
					parameter('has_power', false),
					parameter('free_jump', false),
					parameter('unlock_height_limit', false),
				],
			),
		},
	};
	const options = setup(surfaces);
	const launch = normalizeDevices(input, options).devices[0];
	assert.equal(launch.resolved, true);
	assert.equal(launch.fixedLaunch, true);
	assert.deepEqual(launch.aim, [8, 4, 0]);
	assert.equal(launch.height, 7);
	const result = deviceConnections(input, options);
	assert.equal(result.connections.length, 1);
	assert.equal(result.connections[0].mode, 'launch');
	entry.placement.componentProperties.push([150, [parameter('height', 9), parameter('input_affect', false)]]);
	const overridden = normalizeDevices(input, options).devices[0];
	assert.equal(overridden.resolved, true);
	assert.equal(overridden.fixedLaunch, true);
	assert.equal(overridden.height, 9);
	assert.equal(deviceConnections(input, options).connections.length, 1);
	const blocked = setup(surfaces, [{ min: [3, -1, -3], max: [4, 20, 3], state: 'active' }]);
	assert.equal(deviceConnections(input, blocked).connections.length, 0);
	entry.placement.properties.push(parameter('free_jump', true));
	const free = normalizeDevices(input, options).devices[0];
	assert.equal(free.fixedLaunch, false);
	assert.equal(free.freeLaunch, true);
});

test('all reciprocal ropes are enabled while support, collision and geometry constraints still apply', () => {
	const surfaces = [floor('lower', 0, 0), floor('upper', 4, 6)];
	const lower = device('1', 'int_rope_port', [1.8, 0, 0], '2'),
		upper = device('2', 'int_rope_port', [1.8, 6, 0], '1');
	const input = {
		version: 1,
		scene: 'scene',
		source,
		devices: [lower, upper],
		templates: {
			int_rope_port: template('InteractiveVerticalRopeComponentData', [
				parameter('state', 1),
				parameter('speed', 8),
				parameter('duration', 1),
			]),
		},
	};
	const options = setup(surfaces);
	const result = deviceConnections(input, options);
	assert.equal(result.connections.length, 1);
	assert.equal(result.connections[0].mode, 'rope');
	assert.deepEqual(result.connections[0].points[0], result.connections[0].points[1]);
	assert.equal(result.connections[0].times[1], 1);
	const planner = createGroundPlanner(surfaces, {
		speed: 4,
		maxVertical: 0.3,
		profile,
		walls: [],
		connections: result.connections,
	});
	const route = planner.plan([{ id: 'start', position: [0, 0, 0], cost: 0, state: 'available' }], [4, 6, 0]);
	assert.equal(route.status, 'complete');
	lower.placement.properties.push(parameter('state', 0));
	lower.placement.isLocked = true;
	assert.equal(deviceConnections(input, options).connections.length, 1);
	assert.equal(
		deviceConnections(input, setup(surfaces, [{ min: [1, 1, -3], max: [4, 8, 3], state: 'active' }]))
			.connections.length,
		0,
	);
});

test('acceleration devices retain source trigger and buff duration independently of camera timing', () => {
	const entry = device('1', 'int_accelerate_buff', [0, 0, 0]);
	const duration = parameter('accelerate_buff', 3);
	duration.value.type = 6;
	const raw = template('TriggerObserverComponentData', [duration, parameter('ccs_duration', 20)]);
	const input = {
		version: 1,
		scene: 'scene',
		source,
		devices: [entry],
		templates: { int_accelerate_buff: raw },
	};
	const result = deviceConnections(input, setup([floor('floor', 0, 0)]));
	assert.equal(result.boosts.length, 1);
	assert.equal(result.boosts[0].duration, 3);
	assert.equal(result.boosts[0].multiplier, 2.2);
	assert.equal(result.boosts[0].id, '1');
	assert.ok(result.boosts[0].interaction.radius > 0);
	entry.placement.properties.push(parameter('accelerate_buff', -1));
	assert.equal(deviceConnections(input, setup([floor('floor', 0, 0)])).boosts.length, 0);
});

test('binds a bounce mushroom to its own collider and reads the component-scoped aim', () => {
	const entry = device('42200010001', 'int_jump_mushroom', [0, 0, 0]);
	entry.placement.componentProperties.push([216, [parameter('target_position', [8, 4, 0])]]);
	const input = {
		version: 1,
		scene: 'scene',
		source,
		devices: [entry],
		templates: {
			int_jump_mushroom: template('JumpMushroomComponentData', [
				parameter('free_jump', false),
				parameter('height', 10),
			]),
		},
		staticSupports: [
			{
				id: entry.id,
				positions: [-1, 1, -1, 1, 1, -1, 1, 1, 1, -1, 1, 1],
				indices: [0, 1, 2, 0, 2, 3],
			},
		],
	};
	const [mushroom] = normalizeDevices(input, { scene: 'scene', source }).devices;
	assert.equal(mushroom.fixedLaunch, true);
	assert.deepEqual(mushroom.aim, [8, 4, 0]);
	assert.deepEqual(mushroom.goal?.position, [0, 1, 0]);
	const connections = deviceConnections(input, setup([floor('cap', 0, 1), floor('landing', 8, 4)]));
	assert.ok(connections.connections.some((connection) => connection.id === 'launch/42200010001'));
});
