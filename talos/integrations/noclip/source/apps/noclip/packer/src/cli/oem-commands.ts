const commands = {
	'air-walls': () => import('@opendfieldmap/ganglia-data/extractor/commands/air-walls'),
	'collision-inputs': () => import('../commands/collision-inputs.ts'),
	filters: () => import('../commands/filters.ts'),
	'interaction-points': () => import('@endfield/game-data/commands/interaction-points'),
	'movement-settings': () => import('@endfield/game-data/commands/movement-settings'),
	navmesh: () => import('@endfield/game-data/commands/navmesh'),
	'oem-check': () => import('../commands/oem-check.ts'),
	'oem-navigation': () => import('../commands/oem-navigation.ts'),
	'oem-views': () => import('../commands/oem-views.ts'),
	'oem-web': () => import('../commands/oem-web.ts'),
	oem: () => import('../commands/oem.ts'),
	'player-ground': () => import('@opendfieldmap/ganglia-data/extractor/commands/player-ground'),
	'player-route': () => import('../commands/player-route.ts'),
	'player-scene': () => import('@opendfieldmap/ganglia-data/extractor/commands/player-scene'),
	'travel-points': () => import('@endfield/game-data/commands/travel-points'),
	'traversal-devices': () => import('@opendfieldmap/ganglia-data/extractor/commands/traversal-devices'),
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
