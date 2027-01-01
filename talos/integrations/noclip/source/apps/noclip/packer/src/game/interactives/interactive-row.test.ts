import assert from 'node:assert/strict';
import { it } from 'node:test';

import { conditionVisible } from '@endfield/noclip-format/conditions';

import { GameState } from '@endfield/game-data/game/state/game-state';

import { nexusVisibility, RowSwitches } from '@endfield/game-data/game/interactives/interactive-row';

it('shows the bridge console without enabling other late spawns or overlapping the mission replacement', () => {
	const gate = nexusVisibility(new GameState(), {
		alternatives: [[{ control: 'created:base01_lv001', mask: 2 }, { control: 'other', mask: 2 }]],
	});
	const shown = (quest: number, mission: number, other = 1) =>
		conditionVisible(gate, { 'quest:e1m10_q#18': quest, 'mission:e12m5d5': mission, other });
	assert.equal(shown(0, 0), false);
	assert.equal(shown(2, 0), true);
	assert.equal(shown(3, 3), true);
	assert.equal(shown(3, 2), false);
	assert.equal(shown(3, 3, 0), false);
});

it('keeps event photo markers opt-in even when the component override is absent', () => {
	const switches = new RowSwitches(new Set());
	const spot = {
		created: null,
		levelId: 'base01_lv001',
		levelTag: 0,
		path: '',
		row: {
			template: 'int_activity_snap_shot',
			id: 9800220004n,
			createState: 0,
			position: [0, 0, 0] as [number, number, number],
			rotation: [0, 0, 0] as [number, number, number],
			scale: [1, 1, 1] as [number, number, number],
			modelScale: 0,
			isLocked: false,
			properties: [],
			componentProperties: new Map(),
		},
	};
	assert.deepEqual(switches.of(spot), ['activity:snapshot']);
	assert.equal(switches.activities()[0].default, 0);
	assert.deepEqual(switches.of({ ...spot, row: { ...spot.row, template: 'int_campfire_v2' } }), []);
});
