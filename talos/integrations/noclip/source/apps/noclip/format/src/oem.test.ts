import assert from 'node:assert/strict';
import { it } from 'node:test';

import { BlobKind } from './blobs.ts';
import {
	companionStates,
	pointPicks,
	type CompanionControl,
	FOCUS_BYTES,
	isCompanion,
	isPointView,
	validFocus,
} from './oem.ts';
import type { StatesInfo } from './states.ts';

it('admits foliage in a first view and rejects stale, unrelated or oversized members', () => {
	const blobs = [
		{ kind: BlobKind.Foliage, length: 20 },
		{ kind: BlobKind.Geometry, length: FOCUS_BYTES - 20 },
		{ kind: BlobKind.Texture, length: 1 },
		{ kind: BlobKind.Cloth, length: 1 },
	];
	assert.equal(validFocus([0, 1], blobs), true);
	assert.equal(validFocus([0, 1, 2], blobs), false);
	assert.equal(validFocus([0, 3], blobs), false);
	assert.equal(validFocus([0, 4], blobs), false);
});

it('appends companion controls while retaining package references and rejects unknown picked IDs', () => {
	const mission = {
		id: 'base',
		name: 'Original',
		category: 'main' as const,
		chapter: null,
		episode: null,
		levelId: null,
	};
	const extra: CompanionControl = {
		id: 'quest:extra',
		kind: 'quest',
		name: 'Extra',
		category: 'story',
		levelTags: [],
		source: { kind: 'user' },
		story: { role: 'quest', mission: 'extra', step: 1 },
		values: [{ value: 3, label: 'Done' }],
		default: 3,
		assumption: '',
		drivers: [],
		place: null,
	};
	const base: StatesInfo = {
		categories: [{ id: 'story', title: 'Story', note: null }],
		controls: [
			{ ...extra, id: 'quest:base', category: 0, levels: [0], story: { role: 'quest', mission: 0, step: 1 } },
		],
		missions: [mission],
		mainStory: [0],
		conditionalSets: [{ alternatives: [[{ control: 0, mask: 8 }]] }],
		groups: [{ level: 0, condition: 0 }],
		streamAreas: null,
	};
	const merged = companionStates(base, {
		controls: [extra],
		missions: [
			{ ...mission, name: 'Replacement' },
			{ ...mission, id: 'extra' },
		],
	});
	assert.equal(merged.controls[0], base.controls[0]);
	assert.equal(merged.conditionalSets, base.conditionalSets);
	assert.deepEqual(merged.controls[1].story, { role: 'quest', mission: 1, step: 1 });
	assert.equal(merged.controls[1].category, 0);
	assert.equal(merged.missions[0].name, 'Original');
	assert.deepEqual(pointPicks(merged.controls, { 'quest:extra': 3 }), new Map([[1, 3]]));
	assert.throws(() => pointPicks(merged.controls, { missing: 3 }), /unknown companion control/);
});

it('accepts versioned clear and fallback views but rejects malformed camera values or old bindings', () => {
	const view = {
		key: 'noclip-point-view-v3:' + 'a'.repeat(64),
		position: [1, 2, 3],
		yaw: 0,
		pitch: -0.3,
		clear: true,
	};
	assert.equal(isPointView(view), true);
	assert.equal(isPointView({ ...view, key: 'noclip-point-view-v4:' + 'a'.repeat(64) }), true);
	assert.equal(isPointView({ ...view, clear: false }), true);
	for (const value of [
		{ ...view, position: [1, 2] },
		{ ...view, position: [1, 2, NaN] },
		{ ...view, pitch: 3 },
		{ ...view, key: 'noclip-point-view-v1:' + 'a'.repeat(64) },
		{ ...view, clear: undefined },
	]) {
		assert.equal(isPointView(value), false);
	}
});

it('validates obstruction replay metadata without accepting arbitrary state values', () => {
	const view = {
		key: 'noclip-point-view-v5:' + 'b'.repeat(64),
		position: [0, 3, -10],
		yaw: 0,
		pitch: 0,
		clear: true,
	};
	const interaction = { control: 'door:1', label: 'Door', before: 0, after: 1 };
	assert.equal(isPointView({ ...view, interactions: [interaction] }), true);
	for (const invalid of [
		{ ...interaction, after: 32 },
		{ ...interaction, before: -1 },
		{ ...interaction, after: 0 },
		{ ...interaction, label: null },
	]) {
		assert.equal(isPointView({ ...view, interactions: [invalid] }), false);
	}
});

it('accepts companion story controls with user sources and rejects derived or camera controls', () => {
	const control = {
		id: 'quest:test',
		kind: 'quest',
		name: 'Test',
		category: 'story',
		levelTags: [],
		story: null,
		default: 0,
		assumption: '',
		drivers: [],
		place: null,
		source: { kind: 'user' },
		values: [{ value: 0, label: 'Not started' }],
	};
	const companion = {
		version: 1,
		release: 'test',
		controls: [control],
		missions: [],
		labels: {},
		points: [],
	};
	assert.equal(isCompanion(companion), true);
	for (const field of ['category', 'levelTags', 'story', 'default', 'assumption', 'drivers', 'place']) {
		assert.equal(isCompanion({ ...companion, controls: [{ ...control, [field]: undefined }] }), false);
	}
	for (const source of [
		undefined,
		{ kind: 'derived', condition: 0 },
		{ kind: 'camera', test: { kind: 'area', area: 1 } },
	]) {
		assert.equal(isCompanion({ ...companion, controls: [{ ...control, source }] }), false);
	}
});
