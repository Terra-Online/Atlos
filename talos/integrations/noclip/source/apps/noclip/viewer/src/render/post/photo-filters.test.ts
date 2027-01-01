import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MinMaxCurveInfo } from '@endfield/noclip-format/particles';
import type { PhotoEffect, PhotoFilter } from '@endfield/noclip-format/photo-filters';

import { deriveEnvironment } from '../../environment/derive.ts';
import type { EnvironmentInput } from '../../environment/profile-input.ts';
import { EnvironmentState } from '../../viewer/environment-state.ts';

import { parsePhotoFilters, photoProfile } from './photo-filters.ts';

const constant = (scalar: number): MinMaxCurveInfo => ({
	mode: 0,
	scalar,
});
const effect = (): PhotoEffect => ({
	name: 'billboard',
	matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
	tint: [1, 1, 1, 1],
	ignorePostExposure: false,
	particles: {
		renderMode: 0,
		alignment: 0,
		stretch: null,
		screenSize: null,
		sizedByScale: true,
		duration: 5,
		looping: true,
		startDelay: constant(0),
		maxParticles: 10,
		emissionBound: 6,
		simulationSpeed: 1,
		startLifetime: constant(2),
		rate: constant(3),
		startSize: [constant(1), constant(1), constant(1)],
		startRotation: [constant(0), constant(0), constant(0)],
		startColor: { mode: 0, color: [1, 1, 1, 1] },
		colorOverLifetime: null,
		sizeOverLifetime: null,
		rotationOverLifetime: null,
		shape: null,
		emitterMotion: null,
		trail: null,
		motion: {
			kind: 'free',
			startSpeed: constant(1),
			gravityModifier: constant(0),
			velocity: null,
			clamp: null,
			forces: null,
		},
		ringBuffer: null,
		customData: null,
		textureSheet: null,
		pivot: [0, 0, 0],
		meshWeights: [1],
		mesh: 0,
		bursts: [],
	},
	texture: {
		width: 4,
		height: 4,
		format: 'bc7-rgba-unorm-srgb',
		levels: [Buffer.alloc(16).toString('base64')],
		sampler: {
			addressModeU: 'repeat',
			addressModeV: 'repeat',
			addressModeW: 'repeat',
			minFilter: 'linear',
			magFilter: 'linear',
			mipmapFilter: 'nearest',
			maxAnisotropy: 1,
			mipBias: 0,
		},
	},
});

const filter = (): PhotoFilter => ({
	id: 'test',
	name: 'Test',
	unsupported: [],
	grading: null,
	vignette: { intensity: 0.7 },
	lut: {
		size: 4,
		format: 'bc7-rgba-unorm',
		data: Buffer.alloc(64).toString('base64'),
		contribution: 1,
	},
});
const library = (filters: PhotoFilter[]) => ({
	format: 'endfield-noclip.photo-filters',
	version: 4,
	filters,
});

test('rejects incompatible libraries, duplicate ids, malformed grading and invalid GPU payload sizes', () => {
	assert.equal(parsePhotoFilters(library([filter()])).filters.length, 1);
	assert.throws(() => parsePhotoFilters({ ...library([]), version: 1 }), /unsupported/);
	assert.throws(() => parsePhotoFilters(library([filter(), filter()])), /invalid photo filter/);
	assert.throws(
		() => parsePhotoFilters(library([{ ...filter(), lut: { ...filter().lut!, data: '' } }])),
		/invalid LUT/,
	);
	assert.throws(
		() => parsePhotoFilters({ ...library([]), filters: [{ ...filter(), grading: {} }] }),
		/invalid grading/,
	);
	assert.throws(
		() => parsePhotoFilters(library([{ ...filter(), vignette: { intensity: NaN } }])),
		/invalid vignette/,
	);
});

test('photo overrides also apply without a scene profile and never mutate the shared defaults', () => {
	const before = deriveEnvironment(null);
	const filtered = deriveEnvironment(null, filter());
	assert.equal(filtered.post.vignette?.intensity, 0.7);
	assert.deepEqual(filtered.sunIlluminance, before.sunIlluminance);
	assert.deepEqual(filtered.grading, before.grading);
	assert.deepEqual(filtered.post.bloom, before.post.bloom);
	assert.deepEqual(deriveEnvironment(null), before);
});

test('bloom overrides preserve the scene tint and unrelated post sections, and none restores the scene', () => {
	// photoProfile only reads post and grading; the other scene sections are opaque here.
	const scene = {
		post: {
			bloom: {
				resolutionHighQuality: 4,
				thresholdHighQuality: 1.2,
				intensityHighQuality: 0.3,
				scatterHighQuality: 0.4,
				tint: [0.2, 0.5, 1, 1],
				blendMode: 0,
			},
			ambientOcclusion: null,
			vignette: null,
			screenSpaceReflection: null,
		},
	} as unknown as EnvironmentInput;
	const before = structuredClone(scene);
	const look = {
		...filter(),
		vignette: null,
		bloom: { thresholdHighQuality: 0.7, intensityHighQuality: 0.75 },
	};
	assert.equal(parsePhotoFilters(library([look])).filters.length, 1);
	const result = photoProfile(scene, look);
	assert.deepEqual(result.post?.bloom, { ...scene.post?.bloom, ...look.bloom });
	assert.equal(result.post?.vignette, null);
	assert.deepEqual(scene, before);
	assert.equal(photoProfile(scene, null), scene);
	assert.ok(Math.abs(deriveEnvironment(null, look).post.bloom!.intensity - (2 ** 0.75 - 1)) < 1e-12);
	assert.throws(
		() => parsePhotoFilters(library([{ ...look, bloom: { intensityHighQuality: Infinity } }])),
		/invalid bloom/,
	);
});

test('rejects malformed effect transforms, particle curves, texture mips and unsupported render states', () => {
	const parse = (fx: PhotoEffect) => parsePhotoFilters(library([{ ...filter(), effects: [fx] }]));
	assert.equal(parse(effect()).filters[0].effects?.length, 1);
	const box = effect();
	box.particles.shape = {
		kind: 5,
		position: [0, 0, 0],
		rotation: [0, 0, 0],
		scale: [1, 1, 1],
		randomDirection: 0,
		sphericalDirection: 0,
		randomPosition: 0,
	};
	box.particles.textureSheet = {
		tiles: [2, 2],
		rows: { kind: 'fixed', row: 1 },
		frameOverTime: null,
		startFrame: constant(0),
		fps: 1,
		cycles: 1,
		uvChannels: 1,
	};
	assert.equal(parse(box).filters[0].effects?.length, 1);
	Object.assign(box.particles.textureSheet.rows, { row: 2 });
	assert.throws(() => parse(box), /invalid effects/);
	const stale = JSON.stringify(library([{ ...filter(), effects: [effect()] }])).replace(',"forces":null', '');
	assert.throws(() => parsePhotoFilters(JSON.parse(stale)), /invalid effects/);
	assert.throws(() => parse({ ...effect(), matrix: [1] }), /invalid effects/);
	const badCurve = effect();
	Object.assign(badCurve.particles.startSize[0], { mode: 1, curve: null });
	assert.throws(() => parse(badCurve), /invalid effects/);
	const delayed = effect();
	delayed.particles.startDelay = { ...constant(2), mode: 3, min: 1 };
	assert.equal(parse(delayed).filters[0].effects?.length, 1);
	delayed.particles.startDelay = constant(-1);
	assert.throws(() => parse(delayed), /invalid effects/);
	const badMotion = effect();
	badMotion.particles.motion = {
		kind: 'free',
		startSpeed: constant(1),
		gravityModifier: constant(1),
		velocity: null,
		clamp: null,
		forces: null,
	};
	assert.throws(() => parse(badMotion), /invalid effects/);
	const speedLimited = effect();
	speedLimited.particles.motion = {
		kind: 'free',
		startSpeed: constant(1),
		gravityModifier: constant(0),
		velocity: null,
		clamp: { kind: 'limit', limit: constant(1), dampen: 1, drag: null },
		forces: null,
	};
	assert.throws(() => parse(speedLimited), /invalid effects/);
	const badMip = effect();
	badMip.texture.levels = [Buffer.alloc(1).toString('base64')];
	assert.throws(() => parse(badMip), /invalid effects/);
	const badSampler = effect();
	badSampler.texture.sampler.maxAnisotropy = 4;
	assert.throws(() => parse(badSampler), /invalid effects/);
});

// the volume plan can stay identical while the user changes the photo override.
test('changing or clearing a photo filter invalidates an unchanged environment plan', () => {
	const state = new EnvironmentState();
	const input = {
		scene: undefined,
		eye: [0, 0, 0] as [number, number, number],
		volumes: true,
		pinnedPhase: null,
		loaded: [],
		dt: 0,
	};
	const original = state.update(input, { force: false });
	assert.ok(original);
	assert.equal(state.update(input, { force: false }), null);
	const photoFilter = filter();
	const selected = { ...input, photoFilter };
	assert.equal(state.update(selected, { force: false })?.environment.post.vignette?.intensity, 0.7);
	assert.equal(state.update(selected, { force: false }), null);
	const replacement = { ...photoFilter, vignette: { intensity: 0.2 } };
	assert.equal(
		state.update({ ...input, photoFilter: replacement }, { force: false })?.environment.post.vignette
			?.intensity,
		0.2,
	);
	assert.deepEqual(state.update(input, { force: false }), original);
});
