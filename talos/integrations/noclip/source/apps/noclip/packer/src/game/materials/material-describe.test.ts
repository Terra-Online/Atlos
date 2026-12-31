import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeMaterial, sampledSlots } from './material-describe.ts';
import type { MaterialValues, ShaderEntry, ShaderFamily } from '@endfield/game-data/game/materials/material-values';

/** a shader without declared properties */
const shaderEntry = (
	name: string,
	family: ShaderFamily,
	overrides: Partial<ShaderEntry> = {},
): ShaderEntry => ({
	name,
	family,
	floats: {},
	colors: {},
	vectors: {},
	textures: {},
	normalMaps: [],
	gammaColors: [],
	...overrides,
});

/** an opaque material with no overrides */
const materialValues = (overrides: Partial<MaterialValues> = {}): MaterialValues => ({
	shader: 0,
	keywords: [],
	renderQueue: 2000,
	blend: 'opaque',
	blendFactors: null,
	alphaClipThreshold: null,
	cull: 'back',
	zWrite: true,
	baseTextureMapCount: null,
	slots: {},
	floats: {},
	colors: {},
	vectors: {},
	...overrides,
});

describe('describeMaterial', () => {
	it('leaves water proxies and reflection-only effects undrawn', () => {
		assert.equal(
			describeMaterial(materialValues(), shaderEntry('HGRP/WaterProxy', 'waterProxy')).kind,
			'undrawn',
		);
		assert.equal(
			describeMaterial(materialValues(), shaderEntry('HGRP/Effect/VFXReflectionPass', 'unknown')).kind,
			'undrawn',
		);
	});

	it('marks shaders without a family and additive surfaces unsupported, with a reason', () => {
		const unknown = describeMaterial(materialValues(), shaderEntry('HGRP/CharacterNPR', 'unknown'));
		assert.equal(unknown.kind, 'unsupported');
		const additive = describeMaterial(materialValues({ blend: 'additive' }), shaderEntry('HGRP/Lit', 'lit'));
		assert.deepEqual(additive, {
			kind: 'unsupported',
			reason: 'additive blending outside the effect shaders',
		});
	});

	it('describes plain VFXTransparentDepthOnly and rejects undrawn keywords or depth tests', () => {
		const shader = shaderEntry('HGRP/Effect/VFXTransparentDepthOnly', 'vfxTransparentDepth');
		assert.deepEqual(
			describeMaterial(materialValues({ renderQueue: 3000, blend: 'premultiplied' }), shader),
			{
				kind: 'transparentDepthOnly',
			},
		);
		assert.equal(
			describeMaterial(materialValues({ keywords: ['_USE_VERTOFFSET'] }), shader).kind,
			'unsupported',
		);
		assert.equal(describeMaterial(materialValues({ floats: { _ZTest: 8 } }), shader).kind, 'unsupported');
		assert.equal(
			describeMaterial(materialValues({ floats: { _DisableZTest: 1 } }), shader).kind,
			'unsupported',
		);
	});
});

describe('sampledSlots', () => {
	const slot = (texture: number) => ({
		texture,
		uv: 0,
		scale: [1, 1] as [number, number],
		offset: [0, 0] as [number, number],
	});
	const slots = {
		_BaseColorMap: slot(0),
		_NormalMap: slot(1),
		_EmissiveMap: slot(2),
		_CommonVATMap: slot(3),
	};

	it('leaves out bound maps the keywords leave off, which only conversion reads', () => {
		const lit = shaderEntry('HGRP/Lit', 'lit');
		assert.deepEqual(sampledSlots(materialValues({ slots }), lit), new Set(['_BaseColorMap', '_NormalMap']));
		assert.deepEqual(
			sampledSlots(materialValues({ slots, keywords: ['_EMISSIVE_MAP'] }), lit),
			new Set(['_BaseColorMap', '_NormalMap', '_EmissiveMap']),
		);
	});

	it('leaves out HLOD normal maps', () => {
		const hlod = shaderEntry('HGRP/LitHLOD', 'hlod');
		assert.deepEqual(sampledSlots(materialValues({ slots }), hlod), new Set(['_BaseColorMap']));
	});

	it('leaves out the vertex animation VFXBaseV2’s meshes are baked with', () => {
		const base = shaderEntry('HGRP/Effect/VFXBaseV2', 'vfxBase');
		const vat = { _MainTex: slot(0), _PositionTexture: slot(1), _RotationTexture: slot(2) };
		const material = materialValues({
			slots: vat,
			keywords: ['_VAT_RIGIDBODY'],
			floats: {
				_TextureFormat: 1,
				_B_autoPlayback: 1,
				_frameCount: 128,
				_houdiniFPS: 24,
				_playbackSpeed: 1,
				_boundMaxX: 1,
				_boundMaxY: 1,
				_boundMaxZ: 1,
			},
			renderQueue: 3000,
			blend: 'premultiplied',
		});
		assert.deepEqual(sampledSlots(material, base), new Set(['_MainTex']));
	});

	it('is empty for undrawn and unsupported materials', () => {
		const proxy = shaderEntry('HGRP/WaterProxy', 'waterProxy');
		assert.equal(sampledSlots(materialValues({ slots }), proxy).size, 0);
		assert.equal(sampledSlots(materialValues({ slots }), shaderEntry('X', 'unknown')).size, 0);
	});
});
