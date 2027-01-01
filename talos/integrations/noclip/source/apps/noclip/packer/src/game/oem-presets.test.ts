import assert from 'node:assert/strict';
import { test } from 'node:test';

import { conditionVisible, resolveSceneValues } from '@endfield/noclip-format/conditions';
import { pointPicks, pointValues } from '@endfield/noclip-format/oem';
import type { SceneControl, StatesInfo } from '@endfield/noclip-format/states';

import { pointPresets } from './oem-presets.ts';

const quest = (id: string, step: number | null): SceneControl & { kind: 'quest' } => ({
	kind: 'quest',
	id: `quest:${id}`,
	name: id,
	story: step === null ? null : { role: 'quest', mission: 0, step },
	category: 0,
	source: { kind: 'user' },
	drivers: [],
	place: null,
	assumption: 'story finished',
	levels: [],
	default: 3,
	values: [0, 2, 3, 4, 5].map((value) => ({ value, label: String(value) })),
});
const states = (controls: SceneControl[]): StatesInfo => ({
	controls,
	conditionalSets: [],
	groups: [],
	streamAreas: null,
	categories: [{ id: 'story', title: 'Story', note: null }],
	mainStory: [0],
	missions: [{ id: 'e1m1', name: 'mission', category: 'main', chapter: null, episode: null, levelId: null }],
});

test('keeps completed defaults when they already satisfy a point', () => {
	const presets = pointPresets(states([quest('a', 1)]), {
		alternatives: [[{ control: 'quest:a', mask: 8 }]],
	});
	assert.deepEqual(presets[0].picks, {});
	assert.equal(presets[0].satisfies, true);
});

test('applies an AND alternative without flattening it into independent choices', () => {
	const s = states([quest('a', 1), quest('b', 2)]);
	const condition = {
		alternatives: [
			[
				{ control: 'quest:a', mask: 8 },
				{ control: 'quest:b', mask: 4 },
			],
		],
	};
	const presets = pointPresets(s, condition).filter((p) => p.satisfies);
	assert.ok(presets.length);
	for (const p of presets) {
		assert.equal(
			conditionVisible(
				condition,
				pointValues(s.controls, resolveSceneValues(s, pointPicks(s.controls, p.picks))),
			),
			true,
		);
	}
	assert.equal(presets[0].picks['quest:a'], undefined);
	assert.equal(presets[0].picks['quest:b'], 2);
});

test('rejects an impossible reversed quest ordering', () => {
	const s = states([quest('a', 1), quest('b', 2)]);
	const p = pointPresets(s, {
		alternatives: [
			[
				{ control: 'quest:a', mask: 1 },
				{ control: 'quest:b', mask: 8 },
			],
		],
	});
	assert.equal(
		p.some((entry) => entry.satisfies),
		false,
	);
});

test('uses the packed main story order for prerequisites spanning missions', () => {
	const s = states([
		{ ...quest('early_q#1', 1), story: { role: 'quest', mission: 0, step: 1 } },
		{ ...quest('late_q#1', 1), story: { role: 'quest', mission: 1, step: 1 } },
	]);
	s.mainStory = [0, 1];
	s.missions = ['early', 'late'].map((id) => ({ ...s.missions[0], id, name: id }));
	assert.equal(
		pointPresets(s, {
			alternatives: [
				[
					{ control: 'quest:early_q#1', mask: 8 },
					{ control: 'quest:late_q#1', mask: 4 },
				],
			],
		}).some((p) => p.satisfies),
		true,
	);
	assert.equal(
		pointPresets(s, {
			alternatives: [
				[
					{ control: 'quest:early_q#1', mask: 1 },
					{ control: 'quest:late_q#1', mask: 8 },
				],
			],
		}).some((p) => p.satisfies),
		false,
	);
});

test('preserves OR alternatives and refuses to invent an unplaceable quest state', () => {
	const s = states([quest('a', 1), quest('unknown', null)]);
	assert.equal(
		pointPresets(s, { alternatives: [[{ control: 'quest:unknown', mask: 4 }]] }).some((p) => p.satisfies),
		false,
	);
	assert.equal(
		pointPresets(s, {
			alternatives: [[{ control: 'quest:unknown', mask: 4 }], [{ control: 'quest:a', mask: 4 }]],
		}).some((p) => p.satisfies),
		true,
	);
});
