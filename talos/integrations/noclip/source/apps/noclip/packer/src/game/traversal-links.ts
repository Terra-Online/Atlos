import { numberField } from '@endfield/formats/unity/values';
import { createDeviceConnections } from '@opendfieldmap/ganglia/solver/host';
import { normalizeDevices, type Input, type Options } from '@opendfieldmap/ganglia-data/extractor/game/traversal-links';

export { normalizeDevices };
export const deviceConnections = (input: Input, options: Options) =>
	createDeviceConnections(normalizeDevices(input, options, options.profile.radius), {
		surfaces: options.surfaces,
		world: options.world,
		profile: options.profile,
		walls: options.walls,
		model: {
			gravity: numberField(options.settings, '_gravity'),
			fallingGravity: numberField(options.settings, '_fallingGravity'),
			maxFallingSpeed: numberField(options.settings, '_maxFallingSpeed'),
			apexTime: numberField(options.settings, '_apexTime'),
		},
		maxSlope: numberField(options.settings, '_slopeLimit'),
	});
