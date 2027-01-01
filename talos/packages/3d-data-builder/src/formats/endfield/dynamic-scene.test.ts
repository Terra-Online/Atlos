import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FormatError } from '../binary/binary-reader.ts';
import { FlatBuffer } from '../binary/flatbuffer.ts';

import { DynamicData, dynamicResourceSlice, readDynamicScene } from './dynamic-scene.ts';

// #region synthetic FlatBuffer writer

/** forward-only writer: referenced data follows its referrer, so uoffsets stay positive */
class Writer {
	bytes = new Uint8Array(1 << 14);
	view = new DataView(this.bytes.buffer);
	pos = 0;

	reserve(size: number, align = 4): number {
		this.pos = Math.ceil(this.pos / align) * align;
		const at = this.pos;
		this.pos += size;
		return at;
	}

	/** vtable + table of 4-byte fields at the given slots; returns slot → field position */
	table(slotCount: number, slots: number[]): Map<number, number> {
		const vtable = this.reserve(4 + slotCount * 2, 2);
		const at = this.reserve(4 + slots.length * 4);
		this.view.setUint16(vtable, 4 + slotCount * 2, true);
		this.view.setUint16(vtable + 2, 4 + slots.length * 4, true);
		const fields = new Map<number, number>();
		slots.forEach((slot, i) => {
			this.view.setUint16(vtable + 4 + slot * 2, 4 + i * 4, true);
			fields.set(slot, at + 4 + i * 4);
		});
		this.view.setInt32(at, at - vtable, true);
		return fields;
	}

	link(field: number, target: number): void {
		this.view.setUint32(field, target - field, true);
	}

	/** a vector of `rows.length` fixed-width structs, each given as i32 words; returns its position */
	structs(width: number, rows: number[][]): number {
		const at = this.reserve(4 + width * rows.length, 8);
		this.view.setUint32(at, rows.length, true);
		rows.forEach((words, r) =>
			words.forEach((word, k) => this.view.setInt32(at + 4 + r * width + k * 4, word, true)),
		);
		return at;
	}

	finish(): Uint8Array {
		return this.bytes.slice(0, this.pos);
	}
}

// #endregion

const GRID = 0x070000;

/** DataGroup / DataIndex words: invalid, type, grid, index, num, total */
const ref = (type: number, index: number, num = 0) => [0, type, GRID, index, num, 0];

/**
 * one grid, two entities:
 *
 * - entity 0: IdComp 10200000003, SettlementControlComp (`stm_hongs_3`, main), ResourceComp with three groups
 *   (mask 0b00011, 0b10000, 0)
 * - entity 1: IdComp 7 and PoiControlComp (`INN_TABLE`)
 */
const build = (
	options: {
		resType?: number;
		modelBytes?: 96 | 104;
		scriptDefault?: number;
		gates?: { compare: number };
		/** the effect row's second copy of its position, which should repeat the first */
		effectCopy?: number;
		/** adds a third entity, an extra-scene slot */
		slot?: boolean;
		/** adds a last entity, an erosion root of core 3400020938 */
		erosion?: boolean;
		/** adds a last entity, a sludge patch of core 22800030023 */
		sludge?: boolean;
		/** adds a last entity, a water pipe */
		waterPipe?: boolean;
		/** links groups 1 (LOD 0) and 2 (LOD 1) through ResourceComp.LodInfo */
		lodChain?: boolean;
	} = {},
): Uint8Array => {
	const w = new Writer();
	const root = w.reserve(4);
	const rootFields = w.table(5, [3, 4]);
	w.link(root, rootFields.get(3)! - 4);

	const gridVector = w.reserve(8);
	w.view.setUint32(gridVector, 1, true);
	w.link(rootFields.get(3)!, gridVector);
	const strings = w.reserve(12);
	w.view.setUint32(strings, 2, true);
	w.link(rootFields.get(4)!, strings);

	const slots = [0, 3, 5, 7, 8, 9, 12, 16, 17, 27, 28, 29, 31, 32, 33, 36, 44, 46, 49, 52, 55, 57];
	const grid = w.table(58, slots);
	w.link(gridVector + 4, grid.get(0)! - 4);
	w.view.setUint32(grid.get(0)!, GRID, true);

	const dataIndex = [
		ref(DynamicData.IdComp, 0),
		ref(DynamicData.SettlementControlComp, 0),
		ref(DynamicData.ResourceComp, 0),
		ref(DynamicData.IdComp, 1),
		ref(DynamicData.PoiControlComp, 0),
		ref(29, 0),
		ref(DynamicData.MissionControlComp, 0),
		ref(DynamicData.GlobalVarControlComp, 0),
		ref(DynamicData.MapVarControlComp, 0),
		ref(DynamicData.ExtraSceneComp, 0),
		ref(DynamicData.ErosionRootComp, 1),
		ref(DynamicData.SludgeComp, 1),
		ref(DynamicData.WaterPipeComp, 1),
	].map((words) => words.slice(0, 4));
	w.link(grid.get(5)!, w.structs(16, dataIndex));
	// min and max corners (stored swapped), origin, direction
	const float = (value: number): number => new Int32Array(new Float32Array([value]).buffer)[0];
	w.link(grid.get(46)!, w.structs(40, [[...[3, 7, 4, -3, 2, -4, 0, 4.5, 0.5].map(float), 1]]));
	// two water pipes, so a misread stride reads the wrong pipe
	const waterPipe = (id: number, upstream: number, connected: number, outFall: number) => [
		...[-59, 61].map(float),
		connected,
		0,
		id % 2 ** 32,
		Math.floor(id / 2 ** 32),
		upstream % 2 ** 32,
		Math.floor(upstream / 2 ** 32),
		...[0.5, 9.5, 22.5].map(float),
		outFall,
	];
	w.link(grid.get(49)!, w.structs(48, [waterPipe(1, 0, 0, 1), waterPipe(10100290008, 10100290007, 1, 0)]));
	// two erosion roots, so a misread stride reads the wrong core: core id, PosList, core position, padding
	const erosionRoot = (id: number, x: number) => [
		id % 2 ** 32,
		0,
		...ref(2, 0, 3),
		...[x, 96.4, -189.7].map(float),
		0,
	];
	w.link(grid.get(36)!, w.structs(48, [erosionRoot(1, 0), erosionRoot(3400020938, 550.75)]));
	// two sludge patches: position at word 24, core id at word 62
	const sludge = (id: number, x: number) => {
		const words = Array.from({ length: 66 }, () => 0);
		words.splice(24, 3, ...[x, 247.2, 94.2].map(float));
		words[62] = id % 2 ** 32;
		words[63] = Math.floor(id / 2 ** 32);
		return words;
	};
	w.link(grid.get(44)!, w.structs(264, [sludge(1, 0), sludge(22800030023, -930.25)]));
	// any of (quest `stm_hongs_3` = completed, mission `INN_TABLE` ≠ processing), loaded while false; global
	// variable 79 ≠ 3 gating the load; a map variable that only drives the level
	w.link(grid.get(27)!, w.structs(32, [[...ref(DynamicData.MissionCondition, 0, 2), 1, 0]]));
	w.link(
		grid.get(16)!,
		w.structs(16, [
			[0, 1, 3, 1],
			[1, 0, 2, 0],
		]),
	);
	w.link(grid.get(28)!, w.structs(40, [[79, 1, options.gates?.compare ?? 1, 0, 3, 0, -1, -1, -1, -1]]));
	w.link(grid.get(52)!, w.structs(48, [[5, 0, 0, 0, 2, 0, -1, -1, -1, -1, 2, 0]]));
	w.link(grid.get(31)!, w.structs(4, [[options.scriptDefault ?? 0]]));

	// a scene state span over 42, then a stream area span over 701
	const visibility = (states: number, areas: number) => [
		states === 0 ? 1 : 0,
		49,
		GRID,
		0,
		states,
		2,
		areas === 0 ? 1 : 0,
		49,
		GRID,
		1,
		areas,
		2,
	];
	w.link(grid.get(3)!, w.structs(4, [[42], [701]]));
	const stride = options.modelBytes ?? 104;
	const models = w.structs(stride, [[], [], []]);
	w.view.setFloat32(models + 4 + 16, 12.5, true);
	w.view.setBigUint64(models + 4 + 64, 0x123456789n, true);
	w.view.setFloat32(models + 4 + stride + 16, -3.5, true);
	w.view.setBigUint64(models + 4 + stride + 64, 0x987654321n, true);
	w.link(grid.get(7)!, models);
	const effects = w.structs(144, [[]]);
	w.view.setFloat32(effects + 4 + 16, -7, true);
	w.view.setFloat32(effects + 4 + 120, options.effectCopy ?? -7, true);
	w.view.setFloat32(effects + 4 + 36, 2, true);
	w.view.setBigUint64(effects + 4 + 48, 0xabcdefn, true);
	w.link(grid.get(8)!, effects);
	w.link(grid.get(9)!, w.structs(36, [[123, 7, 0, 0, 0, 0, 0, 0, 2]]));
	const group = (model: number, logic: number) => [
		...ref(DynamicData.Model, model, 1),
		0,
		logic,
		102,
		-1,
		...visibility(model === 1 ? 1 : 0, model === 2 ? 1 : 0),
	];
	w.link(grid.get(12)!, w.structs(88, [group(0, 0b00011), group(1, 0b10000), group(2, 0)]));

	// UniqueId then OverrideId; the override differs so a misread stride fails
	const ids = w.structs(16, [
		[10200000003 % 2 ** 32, Math.floor(10200000003 / 2 ** 32), 99, 0],
		[7, 0, 98, 0],
	]);
	w.link(grid.get(17)!, ids);
	w.link(grid.get(29)!, w.structs(20, [[0, 0, 0, 0, 1]]));
	const resourceRow = Array.from({ length: 33 }, () => 0);
	resourceRow.splice(0, 6, ...ref(options.resType ?? DynamicData.ResourceGroupWithStateDesc, 0, 3));
	if (options.lodChain) {
		resourceRow.splice(25, 6, ...ref(DynamicData.LodGridResource, 0, 1));
	}
	w.link(grid.get(32)!, w.structs(132, [resourceRow]));
	w.link(
		grid.get(57)!,
		w.structs(
			92,
			options.lodChain
				? [
						[
							0,
							0,
							0,
							0,
							DynamicData.ResourceGroupWithStateDesc,
							GRID,
							1,
							0,
							DynamicData.ResourceGroupWithStateDesc,
							GRID,
							2,
							1,
							0,
							0,
							0,
						],
					]
				: [],
		),
	);
	w.link(
		grid.get(33)!,
		w.structs(84, [
			[16, 0, ...ref(1, 0, 3), 0, ...visibility(0, 0)],
			[39, 0, ...ref(1, 3, options.gates ? 6 : 3), 0, ...visibility(1, 1)],
			...(options.slot ? [[29, 0, ...ref(1, 9, 1), 0, ...visibility(0, 0)]] : []),
			...(options.erosion ? [[36, 0, ...ref(1, 10, 1), 0, ...visibility(0, 0)]] : []),
			...(options.sludge ? [[25, 0, ...ref(1, 11, 1), 0, ...visibility(0, 0)]] : []),
			...(options.waterPipe ? [[30, 0, ...ref(1, 12, 1), 0, ...visibility(0, 0)]] : []),
		]),
	);
	w.link(grid.get(55)!, w.structs(8, [[1, 161]]));

	const encoder = new TextEncoder();
	['stm_hongs_3', 'INN_TABLE'].forEach((text, i) => {
		const bytes = encoder.encode(text);
		const at = w.reserve(4 + bytes.length + 1);
		w.view.setUint32(at, bytes.length, true);
		w.bytes.set(bytes, at + 4);
		w.link(strings + 4 + i * 4, at);
	});
	return w.finish();
};

test('reads entity ids, controllers and resource groups', () => {
	const [settlement, poi] = readDynamicScene(build()).entities;
	assert.equal(settlement.grid, GRID);
	assert.equal(settlement.uid, 10200000003n);
	assert.equal(settlement.entityType, 16);
	assert.deepEqual(settlement.controllers, [
		{ kind: 'settlement', settlementId: 'stm_hongs_3', isMain: true },
	]);
	assert.deepEqual(
		settlement.resourceGroups.map((g) => [g.resources.type, g.resources.index, g.logicState, g.levelNum]),
		[
			[DynamicData.Model, 0, 0b00011, 102],
			[DynamicData.Model, 1, 0b10000, 102],
			[DynamicData.Model, 2, 0, 102],
		],
	);
	assert.equal(poi.uid, 7n);
	assert.deepEqual(poi.controllers, [{ kind: 'poi', poiId: 'INN_TABLE', domainType: 161 }]);
	assert.deepEqual(poi.resourceGroups, []);
});

test('reads mission and loading variable gates; level-only variables are not gates', () => {
	const [settlement, poi] = readDynamicScene(build({ gates: { compare: 1 } })).entities;
	assert.deepEqual(settlement.gates, []);
	assert.deepEqual(poi.gates, [
		{
			kind: 'mission',
			all: false,
			loadWhen: false,
			conditions: [
				{ id: 'stm_hongs_3', isQuest: true, state: 3, same: true },
				{ id: 'INN_TABLE', isQuest: false, state: 2, same: false },
			],
		},
		{ kind: 'globalVar', key: 79, compare: 1, value: 3, mapId: null },
	]);
	assert.throws(() => readDynamicScene(build({ gates: { compare: 6 } })), /globalVar control/);
});

test('rejects a ResourceComp whose Res slice is not a ResourceGroupWithStateDesc slice', () => {
	assert.throws(() => readDynamicScene(build({ resType: DynamicData.Model })), FormatError);
});

test('lazy model reads keep the producing install’s row width across interleaved sessions', () => {
	const early = readDynamicScene(build({ modelBytes: 96 }), 96);
	const current = readDynamicScene(build(), 104);
	for (const scene of [early, current]) {
		assert.equal(scene.grids[0].models[1].pathHash, 0x987654321n);
		assert.deepEqual(scene.grids[0].models[1].position, [-3.5, 0, 0]);
	}
});

test('dynamic resources preserve both visibility gates and exact model/ECS references', () => {
	const result = readDynamicScene(build());
	assert.deepEqual(
		result.entities.map((row) => row.states),
		[[], [42]],
	);
	assert.deepEqual(
		result.entities[0].resourceGroups.map((g) => g.states),
		[[], [42], []],
	);
	assert.deepEqual(
		result.entities.map((row) => row.areas),
		[[], [701]],
	);
	assert.deepEqual(
		result.entities[0].resourceGroups.map((g) => g.areas),
		[[], [], [701]],
	);
	const grid = result.grids[0];
	assert.equal(grid.models[0].pathHash, 0x123456789n);
	assert.deepEqual(grid.models[0].position, [12.5, 0, 0]);
	assert.equal(grid.models[1].pathHash, 0x987654321n);
	assert.deepEqual(grid.models[1].position, [-3.5, 0, 0]);
	assert.deepEqual(grid.ecs, [{ chunk: 123, index: 7, sceneIndex: 2 }]);
	assert.deepEqual(grid.effects, [
		{ pathHash: 0xabcdefn, position: [0, -7, 0], rotation: [0, 0, 0], scale: [2, 0, 0], lodGrids: [0, 0] },
	]);
	const badEffectScene = readDynamicScene(build({ effectCopy: 3 }));
	assert.equal(badEffectScene.entities.length, 2);
	assert.throws(() => badEffectScene.grids[0].effects, /effect row layout/);
	assert.equal(grid.models, grid.models);
	assert.equal(
		dynamicResourceSlice(grid.models, result.entities[0].resourceGroups[0].resources)[0],
		grid.models[0],
	);
	assert.throws(
		() => dynamicResourceSlice(grid.models, { type: 5, grid: GRID, index: 2, count: 2 }),
		FormatError,
	);
});

test('dynamic visibility totals must match their owning grid', () => {
	const bytes = build();
	const fb = new FlatBuffer(bytes);
	const grids = fb.vector(fb.root(), 3);
	const roots = fb.vector(fb.tableAt(grids.start, 0), 33);
	new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setInt32(roots.start + 36 + 20, 999, true);
	assert.throws(() => readDynamicScene(bytes), /visibility span/);
});

test('script-controlled scenery retains its authored load default', () => {
	assert.deepEqual(
		readDynamicScene(build()).entities.map((e) => e.scriptDefaultLoad),
		[null, false],
	);
	assert.equal(readDynamicScene(build({ scriptDefault: 1 })).entities[1].scriptDefaultLoad, true);
	assert.throws(() => readDynamicScene(build({ scriptDefault: 2 })), /script default load/);
});

test('reads an extra-scene slot: box, origin and quarter turns', () => {
	const entities = readDynamicScene(build({ slot: true })).entities;
	assert.equal(entities.length, 3);
	assert.deepEqual(entities[2].extraScene, {
		min: [3, 7, 4],
		max: [-3, 2, -4],
		position: [0, 4.5, 0.5],
		direction: 1,
	});
	assert.equal(entities[0].extraScene, null);
});

test('reads the blight core an erosion root belongs to', () => {
	const entities = readDynamicScene(build({ erosion: true })).entities;
	assert.equal(entities.length, 3);
	const position = [550.75, 96.4, -189.7].map(Math.fround);
	assert.deepEqual(entities[2].erosionCore, { id: 3400020938n, position });
	assert.equal(entities[0].erosionCore, null);
});

test('reads the sludge core a sludge patch belongs to', () => {
	const entities = readDynamicScene(build({ sludge: true })).entities;
	assert.equal(entities.length, 3);
	const position = [-930.25, 247.2, 94.2].map(Math.fround);
	assert.deepEqual(entities[2].sludgeCore, {
		id: 22800030023n,
		position,
		sludgeSize: 0,
		sizeY: 0,
		origin: [0, 0, 0],
		up: [0, 0, 0],
		right: [0, 0, 0],
		forward: [0, 0, 0],
		materialHash: 0n,
		textureHash: 0n,
		clipPlane0: 0,
		clipPlane1: 0,
	});
	assert.equal(entities[2].erosionCore, null);
	assert.equal(entities[0].sludgeCore, null);
});

test('reads a water pipe component', () => {
	const entities = readDynamicScene(build({ waterPipe: true })).entities;
	assert.equal(entities.length, 3);
	assert.deepEqual(entities[2].waterPipe, {
		interactiveId: 10100290008n,
		upstreamInteractiveId: 10100290007n,
		isOutFall: false,
		connectedToWaterWheel: true,
		initialAngle: -59,
		targetAngle: 61,
		delayActivateDownStream: 0.5,
		heightToDownStream: 9.5,
		heightToGround: 22.5,
	});
	assert.equal(entities[0].waterPipe, null);
});

test('ranks resource groups belonging to a ResourceComp.LodInfo chain', () => {
	assert.deepEqual(
		readDynamicScene(build()).entities[0].resourceGroups.map((group) => group.lod),
		[null, null, null],
	);
	assert.deepEqual(
		readDynamicScene(build({ lodChain: true })).entities[0].resourceGroups.map((group) => group.lod),
		[null, 0, 1],
	);
});

const buildConveyors = (): Uint8Array => {
	const w = new Writer();
	const root = w.reserve(4),
		rootFields = w.table(5, [3]);
	w.link(root, rootFields.get(3)! - 4);
	const grids = w.reserve(12);
	w.view.setUint32(grids, 2, true);
	w.link(rootFields.get(3)!, grids);
	const grid = w.table(42, [0, 5, 33, 38, 39, 40]);
	w.link(grids + 4, grid.get(0)! - 4);
	w.view.setUint32(grid.get(0)!, GRID, true);
	const types = [
		DynamicData.ConveyorBeltComp,
		DynamicData.ConveyorBeltBoxComp,
		DynamicData.ConveyorBeltBoxComp,
		DynamicData.ConveyorBeltGroupComp,
	];
	w.link(
		grid.get(5)!,
		w.structs(
			16,
			types.map((type, i) => ref(type, i === 2 ? 1 : 0).slice(0, 4)),
		),
	);
	w.link(
		grid.get(33)!,
		w.structs(
			84,
			types.map((_, i) => [10 + i, 0, ...ref(1, i, 1), 0, 1, 49, GRID, 0, 0, 0, 1, 49, GRID, 0, 0, 0]),
		),
	);
	const groupId = 0x100000005n;
	const belts = w.structs(16, [[]]);
	w.view.setBigUint64(belts + 4, groupId, true);
	w.view.setUint8(belts + 12, 1);
	w.link(grid.get(38)!, belts);
	const boxes = w.structs(16, [[], []]);
	for (let i = 0; i < 2; i++) {
		const at = boxes + 4 + i * 16;
		w.view.setBigUint64(at, groupId, true);
		w.view.setInt32(at + 8, i === 0 ? -7 : 123456, true);
		w.view.setFloat32(at + 12, i === 0 ? -0.25 : 1.5, true);
	}
	w.link(grid.get(39)!, boxes);
	const group = w.structs(40, [[]]);
	w.view.setFloat32(group + 4, -1.5, true);
	w.view.setFloat32(group + 8, 12, true);
	w.view.setInt32(group + 12, 28, true);
	w.view.setInt32(group + 16, 3, true);
	ref(DynamicData.ConveyorPath, 1, 1).forEach((word, i) => w.view.setInt32(group + 20 + i * 4, word, true));
	w.view.setUint32(group + 28, GRID + 1, true);
	w.link(grid.get(40)!, group);
	const pathGrid = w.table(42, [0, 41]);
	w.link(grids + 8, pathGrid.get(0)! - 4);
	w.view.setUint32(pathGrid.get(0)!, GRID + 1, true);
	const paths = w.structs(84, [[], []]);
	const at = paths + 4 + 84;
	w.view.setUint32(at, 1, true);
	for (let offset = 4; offset <= 80; offset += 4) {
		if (offset !== 72) {
			w.view.setFloat32(at + offset, offset / 4, true);
		}
	}
	w.view.setUint8(at + 72, 1);
	w.link(pathGrid.get(41)!, paths);
	return w.finish();
};

test('preserves conveyor identity, signed speed, box offsets and cross-grid path rows', () => {
	const conveyors = readDynamicScene(buildConveyors()).entities.map((entity) => entity.conveyor);
	assert.deepEqual(conveyors.slice(0, 3), [
		{ kind: 'belt', group: 0x100000005n, entry: true, exit: false },
		{ kind: 'box', group: 0x100000005n, fixedProgress: -7, lateralOffset: -0.25 },
		{ kind: 'box', group: 0x100000005n, fixedProgress: 123456, lateralOffset: 1.5 },
	]);
	assert.deepEqual(conveyors[3], {
		kind: 'group',
		speed: -1.5,
		length: 12,
		level: 28,
		spline: 3,
		paths: [
			{
				type: 1,
				start: [1, 2, 3],
				end: [4, 5, 6],
				width: 7,
				length: 8,
				radius: 9,
				center: [10, 11, 12],
				startAngle: 13,
				endAngle: 14,
				rotation: [15, 16, 17],
				clockwise: true,
				startProgress: 19,
				endProgress: 20,
			},
		],
	});
	assert.ok(readDynamicScene(build()).entities.every((entity) => entity.conveyor === undefined));
});

test('rejects malformed conveyor references, flags and non-finite geometry', () => {
	for (const [slot, offset, value, expected] of [
		[38, 8, 2, /conveyor boolean/],
		[40, 20, DynamicData.Model, /conveyor path reference/],
		[40, 32, -1, /conveyor path reference/],
		[40, 28, 2, /ConveyorPath.*outside/],
	] as const) {
		const bytes = buildConveyors(),
			fb = new FlatBuffer(bytes);
		const grid = fb.tableAt(fb.vector(fb.root(), 3).start, 0),
			rows = fb.vector(grid, slot);
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		view.setInt32(rows.start + offset, value, true);
		assert.throws(() => readDynamicScene(bytes), expected);
	}
	const bytes = buildConveyors(),
		fb = new FlatBuffer(bytes);
	const grid = fb.tableAt(fb.vector(fb.root(), 3).start, 1),
		paths = fb.vector(grid, 41);
	new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setFloat32(paths.start + 84 + 4, NaN, true);
	assert.throws(() => readDynamicScene(bytes), /non-finite conveyor/);
});
