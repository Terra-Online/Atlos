/* oxlint-disable no-await-in-loop -- keep only one decoded asset at a time */

import { parseSparkBean } from '3d-data-builder/formats/hg/spark-buffer';
import { numberField } from '3d-data-builder/formats/unity/values';
import type { Context } from '3d-data-builder/install/context';
import { VfsGroup } from '3d-data-builder/install/vfs';

import { characterMovement, commonCapsule } from './character-movement.ts';
const positive = (value: unknown, name: string): number => {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		throw new Error(`invalid movement setting ${name}`);
	}
	return value;
};

export async function readMovement(ctx: Context) {
	const paths = await ctx.world.pathHash(),
		resolver = await ctx.resolver();
	const prefix = 'Assets/Beyond/DynamicAssets/GameData/';
	const movement = 'GameplayConfig/MovementSetting/';
	const required = new Set([
		`${prefix}${movement}MovementSetting_Default.asset`,
		`${prefix}GameplayConfig/WorldSetting.asset`,
		`${prefix}NavMesh/DefaultNavMeshBuildData.asset`,
	]);
	const assets = [];
	const characters = [];
	for (const [hash, path] of paths.entries()) {
		const player = path.startsWith(`${prefix}${movement}`) && path.endsWith('.asset');
		const character = path.startsWith(`${prefix}CharacterData/data_chr_`) && path.endsWith('.asset');
		if (!player && !character && !required.has(path)) {
			continue;
		}
		const settings = await resolver.read(await resolver.findUnique({ hash, path }, 114));
		if (character) {
			characters.push({ path, ...characterMovement(settings) });
			continue;
		}
		assets.push({
			purpose: player ? 'player' : path.includes('/NavMesh/') ? 'ai-navigation' : 'world',
			path,
			settings,
		});
		required.delete(path);
	}
	if (required.size) {
		throw new Error(`missing movement settings: ${[...required].join(', ')}`);
	}
	assets.sort((a, b) => a.path.localeCompare(b.path));
	characters.sort((a, b) => a.id.localeCompare(b.id));
	const settings = assets.find((asset) => asset.path.endsWith('/MovementSetting_Default.asset'))!.settings;
	const constantsFile = await ctx.vfs.find(VfsGroup.Table, 'Data/TableCfg/GlobalConst.bytes');
	if (!constantsFile) {
		throw new Error('missing movement resource constants');
	}
	const constants = parseSparkBean(await constantsFile.readVerified());
	if (constants.name !== 'GlobalConst') {
		throw new Error('unexpected movement resource constants');
	}

	const energyCost = positive(constants.value.dashCostEnergyValue, 'dashCostEnergyValue');
	const capacity = positive(constants.value.maxDashEnergyLimit, 'maxDashEnergyLimit') / energyCost;
	const delay = numberField(settings, '_dashBlockRecoverTime');
	if (capacity < 1 || !Number.isFinite(delay) || delay < 0) {
		throw new Error('invalid sprint resource bounds');
	}
	// sprint activation shares the action resource. holding the gait does not repeatedly pay entry cost.
	// normalize capacity by one activation and initialize at the requested maximum, without regional buffs.
	const sustainedSprint = {
		speed: positive(numberField(settings, '_runSpeed'), '_runSpeed'),
		sprintSpeed: positive(numberField(settings, '_sprintSpeed'), '_sprintSpeed'),
		sprintAcceleration: positive(numberField(settings, '_sprintAcceleration'), '_sprintAcceleration'),
		// held sprint intent survives ordinary air transitions without a fresh input activation.
		sprintThrough: ['jump', 'drop'] satisfies ('jump' | 'drop')[],
		// Approximate ground pulse using configured distance/duration. Ordinary dash
		// uses animation motion, whose speed curve is not represented by this model.
		dash: {
			speed:
				positive(numberField(settings, '_dashSkillDistance'), '_dashSkillDistance') /
				positive(numberField(settings, '_dashDuration'), '_dashDuration'),
			duration: positive(numberField(settings, '_dashDuration'), '_dashDuration'),
			cooldown: positive(numberField(settings, '_dashInputCd'), '_dashInputCd'),
			cost: 1,
		},
		stamina: {
			capacity,
			initial: capacity,
			activationCost: 1,
			sprintDrain: 0,
			recoveryRate: 1 / positive(numberField(settings, '_dashCd'), '_dashCd'),
			recoveryDelay: delay,
			reserve: 0,
			recoveryDuringSprint: true,
			recoveryDuringNonWalk: true,
		},
	};
	const build = await ctx.world.manifest();
	const data = {
		version: 1,
		source: { buildGuid: build.guid, contentHash: build.contentHash },
		// authored inputs do not establish the applied capsule, active modifiers or collision-free trajectories.
		motionValidation: 'unresolved',
		assets,
		characters,
		defaultProfile: commonCapsule(characters),
		sustainedSprint,
	};
	return data;
}
