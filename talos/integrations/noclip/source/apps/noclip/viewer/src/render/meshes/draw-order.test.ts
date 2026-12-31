import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	emptyLook,
	EXTRA_UV1_SHIFT,
	ExtraLookFlags,
	LookFlags,
	LookRow,
	type MaterialLook,
} from '../../looks/look.ts';
import type { TextureBinding } from '../textures/texture-store.ts';

import { PASS_PHASES } from './draw-ranges.ts';
import { drawRangeOf, sortByKey } from './draw-order.ts';

const look = (fields: Partial<MaterialLook>): MaterialLook => ({ ...emptyLook({ drawn: true }), ...fields });

const bound = { version: 0 } as TextureBinding;

const ready = { slots: [bound], alphaReady: true, alphaPending: false, complete: true };

test('cutouts wait for a declared alpha mask but untextured cutouts still draw', () => {
	const context = { castOnly: false, stencil: true, state: ready };
	assert.equal(drawRangeOf(look({}), context), 'opaqueLit');
	assert.equal(drawRangeOf(look({ flags: LookFlags.ParallaxMap }), context), 'opaque');
	assert.equal(drawRangeOf(look({ queue: 'transparent' }), context), 'transparent');
	assert.equal(drawRangeOf(look({ queue: 'transparentDepthWrite' }), context), 'transparentDepthWrite');
	assert.equal(drawRangeOf(look({ queue: 'transparentDepthOnly' }), context), 'transparentDepthOnly');
	assert.equal(drawRangeOf(look({ queue: 'cutout' }), context), 'cutout');
	assert.equal(
		drawRangeOf(look({ queue: 'cutout' }), { ...context, state: { ...ready, alphaReady: false } }),
		'opaque',
	);
	const masked = look({ queue: 'cutout' });
	masked.textures[0] = 3;
	assert.equal(drawRangeOf(masked, { ...context, state: { ...ready, alphaReady: false, alphaPending: true } }), null);
	assert.equal(drawRangeOf(masked, { ...context, state: { ...ready, alphaReady: false } }), 'opaque');
	assert.equal(drawRangeOf(masked, context), 'cutout');
	assert.equal(drawRangeOf(look({ queue: 'cutoutOverlay', castsShadows: false }), context), 'cutoutOverlay');
	assert.equal(
		drawRangeOf(look({ queue: 'cutoutOverlay', castsShadows: false }), {
			...context,
			state: { ...ready, alphaReady: false },
		}),
		null,
	);
});

test('masked and layered opaque looks keep depth, shadow and colour passes', () => {
	const context = { castOnly: false, stencil: true, state: ready };
	const mask = look({
		flags: LookFlags.TriChannelMask,
		extraFlags: ExtraLookFlags.TriMaskMap | (1 << EXTRA_UV1_SHIFT),
	});
	const layers = LookFlags.ParallaxMap | LookFlags.ParallaxNoiseMap;
	assert.equal(drawRangeOf(mask, context), 'opaqueLit');
	// The specialized vertex stage must match the full depth pass.
	for (const at of [LookRow.sway, LookRow.meta + 1]) {
		const animated = look({});
		animated.params[at] = 1;
		assert.notEqual(drawRangeOf(animated, context), 'opaqueLit');
	}
	assert.equal(drawRangeOf(look({ flags: layers }), context), 'opaque');
	assert.equal(drawRangeOf(look({ flags: layers | LookFlags.LayerBlend }), context), 'opaquePbr');
	assert.equal(drawRangeOf(look({ flags: LookFlags.Trunk | LookFlags.MaskMap }), context), 'opaque');
	for (const pass of ['prepass', 'main', 'shadow', 'lightShadow'] as const) {
		assert.equal(PASS_PHASES[pass].filter((p) => p.range === 'opaquePbr').length, 1);
	}
});

test('effects wait for all their textures, unlit looks for their base colour', () => {
	const effect = look({ queue: 'refract', flags: LookFlags.Effect, castsShadows: false });
	const waiting = {
		castOnly: false,
		stencil: true,
		state: { slots: [null], alphaPending: false, alphaReady: false, complete: false },
	};
	assert.equal(drawRangeOf(effect, { ...waiting, state: ready }), 'refract');
	assert.equal(drawRangeOf(effect, waiting), null);
	const unlit = look({ flags: LookFlags.Unlit, textures: [3, null, null, null, null, null, null] });
	assert.equal(drawRangeOf(unlit, waiting), null);
	assert.equal(drawRangeOf(unlit, { ...waiting, state: ready }), 'opaque');
});

test('cast-only buckets draw only shadow-casting surfaces, and stencil looks need a stencil', () => {
	const castOnly = { castOnly: true, stencil: false, state: ready };
	assert.equal(drawRangeOf(look({}), castOnly), 'opaqueLit');
	assert.equal(drawRangeOf(look({ castsShadows: false }), castOnly), null);
	assert.equal(drawRangeOf(look({ queue: 'transparent' }), castOnly), null);
	const mask = look({
		queue: 'stencilMask',
		castsShadows: false,
		stencil: {
			compare: 'always',
			replace: true,
			reference: 1,
			readMask: 255,
			writeMask: 255,
			depthCompare: 'greater',
		},
	});
	assert.equal(drawRangeOf(mask, { ...castOnly, castOnly: false }), null);
	assert.equal(drawRangeOf(mask, { castOnly: false, stencil: true, state: ready }), 'stencilMask');
});

test('draw sorting preserves equal keys and full precision across shrinking ranges', () => {
	const scratch: { key: number; index: number }[] = [];
	for (const count of [1025, 331, 97, 96, 71, 32, 13, 12, 11, 1, 0]) {
		const entries = Array.from({ length: count }, (_, index) => ({
			key: [2 ** 52 + 1, 2 ** 52, 0, 1.0000000001, 1, 1.0000000002, 0][(count - index) % 7],
			index,
		}));
		const expected = entries.slice().sort((a, b) => a.key - b.key);
		sortByKey(entries, scratch);
		assert.deepEqual(entries, expected);
	}
});
