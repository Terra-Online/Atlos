import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parse } from '@optique/core/parser';

import { packParser } from './commands/pack/parser.ts';
import { sceneParser } from './commands/scene/parser.ts';

describe('World packer CLI parsers', () => {
	test('enforces mutual exclusions and coupled groups in command parsers', () => {
		// pack: --existing XOR <scene> / --cache XOR --no-cache
		assert.equal(parse(packParser, ['--existing', 'map02']).success, false);
		assert.equal(parse(packParser, ['map02', '--cache', '/tmp/c', '--no-cache']).success, false);
		assert.equal(parse(packParser, ['map02', '--no-cache']).success, true);

		// scene find: --near and --radius must be paired
		assert.equal(parse(sceneParser, ['find', 'map02', '--near', '-1,2,-3']).success, false);
		assert.equal(parse(sceneParser, ['find', 'map02', '--near', '-1,2,-3', '--radius', '25']).success, true);

		// scene chunk: negative chunk key works without --
		const chunkRes = parse(sceneParser, ['chunk', 'map01', '-13_-10_0_0', '--json']);
		assert.equal(chunkRes.success, true);
		if (chunkRes.success && chunkRes.value.subcommand === 'chunk') {
			assert.equal(chunkRes.value.chunk, '-13_-10_0_0');
		}
	});
});
