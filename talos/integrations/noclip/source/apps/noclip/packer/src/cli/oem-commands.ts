const commands = {
	'air-walls': () => import('3d-data-builder/physics/commands/air-walls'),
	'collision-inputs': () => import('3d-data-builder/packer/commands/collision-inputs'),
	filters: () => import('3d-data-builder/packer/commands/filters'),
	'interaction-points': () => import('3d-data-builder/packer/commands/interaction-points'),
	'movement-settings': () => import('3d-data-builder/game/commands/movement-settings'),
	navmesh: () => import('3d-data-builder/game/commands/navmesh'),
	'oem-check': () => import('3d-data-builder/packer/commands/oem-check'),
	'oem-navigation': () => import('3d-data-builder/packer/commands/oem-navigation'),
	'oem-views': () => import('3d-data-builder/packer/commands/oem-views'),
	'oem-web': () => import('3d-data-builder/packer/commands/oem-web'),
	oem: () => import('3d-data-builder/packer/commands/oem'),
	'player-ground': () => import('3d-data-builder/physics/commands/player-ground'),
	'player-route': () => import('../commands/player-route.ts'),
	'player-scene': () => import('3d-data-builder/physics/commands/player-scene'),
	'travel-points': () => import('3d-data-builder/packer/commands/travel-points'),
	'traversal-devices': () => import('3d-data-builder/physics/commands/traversal-devices'),
	'walk-routes': () => import('../commands/walk-routes.ts'),
};

/** The commands consumed by Atlos and its local data tools. */
export const oemCommandNames = Object.keys(commands);

/** @param args arguments after the extractor path @returns whether it was an OEM command */
export const dispatchOemCommand = async (args: string[]): Promise<boolean> => {
	const help = args[0] === 'help';
	const offset = help ? 1 : 0;
	const name = args[offset];
	if (name === undefined || !Object.hasOwn(commands, name)) {
		return false;
	}
	const load = commands[name as keyof typeof commands];
	const command = await load();
	const flags = args.slice(offset + 1);
	const separator = flags.indexOf('--');
	const options = separator === -1 ? flags : flags.slice(0, separator);
	if (help || flags.length === 0 || options.includes('--help') || options.includes('-h')) {
		console.log(
			command.usage + '\n\n--config <file> selects the local config (default endfield.local.json).',
		);
	} else {
		await command.run(flags);
	}
	return true;
};
