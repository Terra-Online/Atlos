#!/usr/bin/env node
import { or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { command } from '@optique/core/primitives';
import { run } from '@optique/run';

import { bundleParser } from './commands/bundle/parser.ts';
import { dataParser } from './commands/data/parser.ts';
import { initParser } from './commands/init/parser.ts';
import { inspectParser } from './commands/inspect/parser.ts';
import { vfsParser } from './commands/vfs/parser.ts';

// exit quietly when piped into `head` and the like
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
	if (error.code === 'EPIPE') {
		process.exit(0);
	}
	throw error;
});

const rootParser = or(
	command('bundle', bundleParser, {
		brief: message`inspect and search bundle objects; dump JSON or stream payloads`,
		footer: message`<name> is a bundle hex id, main/<hex>.ab, a full logical path, or an asset path/hash.`,
	}),
	command('data', dataParser, {
		brief: message`search asset paths, resolve hashes, and read SparkBuffer tables & interactives`,
	}),
	command('init', initParser, {
		brief: message`derive and validate install keys, then write the local config`,
		description: message`derive bundle cipher keys from the install, optionally import missing keys with --keys-from, validate them against the VFS, and write the local config file.`,
	}),
	command('inspect', inspectParser, {
		brief: message`inspect a shader, mesh, or texture`,
		footer: message`<object> is <bundle> [--path-id N] [--name re], an asset path, a unique filename/basename, or a path hash. omitting --path-id picks the unique matching object in the bundle.`,
	}),
	command('vfs', vfsParser, {
		brief: message`list virtual filesystem groups and files; extract logical files`,
		footer: message`<group> is an 8-hex group hash or a VfsGroup name (e.g. JsonData, Table, Bundle).`,
	}),
);

const parsed = run(rootParser, {
	programName: 'ef',
	brief: message`reads and queries a local Endfield install`,
	footer: message`run \`ef <command> --help\` or \`ef help <command> [subcommand]\` for detailed options.`,
	help: 'both',
	aboveError: 'usage',
	showDefault: true,
	showChoices: true,
	termWidth: 'auto',
});

try {
	switch (parsed.command) {
		case 'init': {
			const { runInit } = await import('./commands/init/run.ts');
			await runInit(parsed);
			break;
		}
		case 'vfs': {
			const { runVfs } = await import('./commands/vfs/run.ts');
			await runVfs(parsed);
			break;
		}
		case 'bundle': {
			const { runBundle } = await import('./commands/bundle/run.ts');
			await runBundle(parsed);
			break;
		}
		case 'data': {
			const { runData } = await import('./commands/data/run.ts');
			await runData(parsed);
			break;
		}
		case 'inspect': {
			switch (parsed.subcommand) {
				case 'shader': {
					const { runInspectShader } = await import('./commands/inspect/shader.ts');
					await runInspectShader(parsed);
					break;
				}
				case 'mesh': {
					const { runInspectMesh } = await import('./commands/inspect/mesh.ts');
					await runInspectMesh(parsed);
					break;
				}
				case 'texture': {
					const { runInspectTexture } = await import('./commands/inspect/texture.ts');
					await runInspectTexture(parsed);
					break;
				}
			}
			break;
		}
	}
} catch (error) {
	console.error(error instanceof Error ? (error.stack ?? error.message) : error);
	process.exitCode = 1;
}
