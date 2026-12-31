#!/usr/bin/env node
import { or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { command } from '@optique/core/primitives';
import { run } from '@optique/run';

import { auditParser } from './cli/commands/audit/parser.ts';
import { dataParser } from './cli/commands/data/parser.ts';
import { inspectParser } from './cli/commands/inspect/parser.ts';
import { packParser } from './cli/commands/pack/parser.ts';
import { sceneParser } from './cli/commands/scene/parser.ts';
import { dispatchOemCommand, oemCommandNames } from './cli/oem-commands.ts';

// exit quietly when piped into `head` and the like
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
	if (error.code === 'EPIPE') {
		process.exit(0);
	}
	throw error;
});

const rootParser = or(
	command('audit', auditParser, {
		brief: message`survey packed packages and debug data`,
		description: message`query packed packages under talos/.cache/endfield/packages/<scene>/ (or --dir) without opening a game install.`,
	}),
	command('data', dataParser, {
		brief: message`inspect level scripts and interactive view-state pose data`,
	}),
	command('inspect', inspectParser, {
		brief: message`inspect a prefab, material, or water config as the packer compiles it`,
		footer: message`<object> is <bundle> [--path-id N] [--name re], an asset path, a unique filename/basename, or a path hash. omitting --path-id picks the unique matching object in the bundle.`,
	}),
	command('pack', packParser, {
		brief: message`build a viewer package for a scene, level, or world rectangle`,
		description: message`write a viewer package for one streaming scene (e.g. map02), or with --existing repack every package already under talos/.cache/endfield/packages/ (preserving each package's scene, --level, and --bounds from its manifest) in one install session.`,
		footer: message`output defaults to talos/.cache/endfield/packages/<scene>[-<level>]. converted meshes, textures, and blobs are cached across packs under talos/.cache/endfield/packages/.cache and swept to what built packages hold; pass --no-cache to bypass caching.`,
	}),
	command('scene', sceneParser, {
		brief: message`browse scenes, levels, controls, environments, and everything placed near a point`,
	}),
);

const main = async () => {
	if (await dispatchOemCommand(process.argv.slice(2))) {
		return;
	}
	const parsed = run(rootParser, {
		programName: 'endfield-noclip',
		brief: message`reads a local Endfield install and builds or inspects viewer packages`,
		footer: message`run \`endfield-noclip <command> --help\` or \`endfield-noclip help <command> [subcommand]\` for detailed options. OEM commands: ${oemCommandNames.join(', ')}.`,
		help: 'both',
		aboveError: 'usage',
		showDefault: true,
		showChoices: true,
		termWidth: 'auto',
	});

	switch (parsed.command) {
		case 'pack': {
			const { runPack } = await import('./cli/commands/pack/run.ts');
			await runPack(parsed);
			break;
		}
		case 'data': {
			const { runData } = await import('./cli/commands/data/run.ts');
			await runData(parsed);
			break;
		}
		case 'inspect': {
			switch (parsed.subcommand) {
				case 'prefab': {
					const { runInspectPrefab } = await import('./cli/commands/inspect/prefab.ts');
					await runInspectPrefab(parsed);
					break;
				}
				case 'material': {
					const { runInspectMaterial } = await import('./cli/commands/inspect/material.ts');
					await runInspectMaterial(parsed);
					break;
				}
				case 'collision': {
					const { runInspectCollision } = await import('./cli/commands/inspect/collision.ts');
					await runInspectCollision(parsed);
					break;
				}
				case 'water-config': {
					const { runInspectWaterConfig } = await import('./cli/commands/inspect/water-config.ts');
					await runInspectWaterConfig(parsed);
					break;
				}
			}
			break;
		}
		case 'scene': {
			switch (parsed.subcommand) {
				case 'list': {
					const { runSceneList } = await import('./cli/commands/scene/list.ts');
					await runSceneList(parsed);
					break;
				}
				case 'levels': {
					const { runSceneLevels } = await import('./cli/commands/scene/list.ts');
					await runSceneLevels(parsed);
					break;
				}
				case 'find': {
					const { runSceneFind } = await import('./cli/commands/scene/find.ts');
					await runSceneFind(parsed);
					break;
				}
				case 'chunk': {
					const { runSceneChunk } = await import('./cli/commands/scene/chunk.ts');
					await runSceneChunk(parsed);
					break;
				}
				case 'prefabs': {
					const { runScenePrefabs } = await import('./cli/commands/scene/prefabs.ts');
					await runScenePrefabs(parsed);
					break;
				}
				case 'env': {
					const { runSceneEnv } = await import('./cli/commands/scene/env.ts');
					await runSceneEnv(parsed);
					break;
				}
				case 'controls': {
					const { runSceneControls } = await import('./cli/commands/scene/controls.ts');
					await runSceneControls(parsed);
					break;
				}
			}
			break;
		}
		case 'audit': {
			switch (parsed.subcommand) {
				case 'list': {
					const { runAuditList } = await import('./cli/commands/audit/list.ts');
					await runAuditList(parsed);
					break;
				}
				case 'core': {
					const { runAuditCore } = await import('./cli/commands/audit/core.ts');
					await runAuditCore(parsed);
					break;
				}
				case 'tree': {
					const { runAuditTree } = await import('./cli/commands/audit/tree.ts');
					await runAuditTree(parsed);
					break;
				}
				case 'instances': {
					const { runAuditInstances } = await import('./cli/commands/audit/instances.ts');
					await runAuditInstances(parsed);
					break;
				}
				case 'materials': {
					const { runAuditMaterials } = await import('./cli/commands/audit/assets.ts');
					await runAuditMaterials(parsed);
					break;
				}
				case 'geometries': {
					const { runAuditGeometries } = await import('./cli/commands/audit/assets.ts');
					await runAuditGeometries(parsed);
					break;
				}
				case 'textures': {
					const { runAuditTextures } = await import('./cli/commands/audit/assets.ts');
					await runAuditTextures(parsed);
					break;
				}
				case 'stand-ins': {
					const { runAuditStandIns } = await import('./cli/commands/audit/stand-ins.ts');
					await runAuditStandIns(parsed);
					break;
				}
				case 'interactives': {
					const { runAuditInteractives } = await import('./cli/commands/audit/interactives.ts');
					await runAuditInteractives(parsed);
					break;
				}
				case 'water': {
					const { runAuditWater } = await import('./cli/commands/audit/water.ts');
					await runAuditWater(parsed);
					break;
				}
				case 'env': {
					const { runAuditEnv } = await import('./cli/commands/audit/env.ts');
					await runAuditEnv(parsed);
					break;
				}
				case 'irradiance': {
					const { runAuditIrradiance } = await import('./cli/commands/audit/irradiance.ts');
					await runAuditIrradiance(parsed);
					break;
				}
			}
			break;
		}
	}
};

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? (error.stack ?? error.message) : error);
	process.exitCode = 1;
}
