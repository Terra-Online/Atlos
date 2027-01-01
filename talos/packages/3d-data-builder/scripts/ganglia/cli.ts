import { parseArgs } from 'node:util';

import { home, register } from '3d-data-builder/client';
import { candidate, install } from '3d-data-builder/client/install';
import { ensureGameNode } from '3d-data-builder/client/runtime';
import { available, clean, directory } from '3d-data-builder/ganglia/cache';
import { describe } from '3d-data-builder/ganglia/client';
import { prepare, preview } from '3d-data-builder/ganglia/prepare';
import { z } from 'zod';

import { formatClean, formatStatus, size, status } from './status.ts';

const usage = `pnpm --filter 3d-data-builder ganglia:client [add VERSION --config FILE]
pnpm --filter 3d-data-builder ganglia:client versions --links LAUNCHER_RESPONSE
pnpm --filter 3d-data-builder ganglia:client install VERSION --config FILE --links LAUNCHER_RESPONSE --sha256 DIGEST --file-list FILE
pnpm --filter 3d-data-builder ganglia:prepare-world --game BUILD --scene MAP [--jobs N] [--dry-run | --deep] [--refresh] [--pin] [--progression completed|fully-enabled]
  --jobs N    limit parallel ground tile builds (1 to 32, automatic by default)
  --refresh   select the current build recipe, reusing matching stages
pnpm --filter 3d-data-builder ganglia:status
pnpm --filter 3d-data-builder ganglia:clean [--dry-run | --apply] [--key KEY]

Add --json to any command for structured output. Use pnpm -s in pipes.`;

const {
  positionals: [cmd, op, version],
  values: v,
} = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string' },
    links: { type: 'string' },
    sha256: { type: 'string' },
    'file-list': { type: 'string' },
    game: { type: 'string' },
    key: { type: 'string' },
    scene: { type: 'string' },
    jobs: { type: 'string' },
    progression: { type: 'string' },
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    pin: { type: 'boolean' },
    deep: { type: 'boolean' },
    refresh: { type: 'boolean' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const root = home();
function print<T>(value: T, format: (value: T) => string) {
  console.log(v.json ? JSON.stringify(value, null, 2) : format(value));
}
function registered(c: ReturnType<typeof describe>) {
  return [
    `Registered ${c.platform} ${c.version}   ${c.supported ? 'supported' : 'unsupported'}`,
    `Build    ${c.source.buildGuid}`,
    `Content  ${c.source.contentHash}`,
    c.supported ? `Use --game ${c.identity}` : `No compatible extractor for ${c.identity}`,
  ].join('\n');
}

async function main() {
  if (v.help) return console.log(usage);
  if (cmd === 'prepare-world' || (cmd === 'client' && (op === 'add' || op === 'install')))
    ensureGameNode(cmd === 'client');
  if (cmd === 'prepare-world' && v.game && v.scene) {
    const progression = z
      .enum(['completed', 'fully-enabled'])
      .default('completed')
      .parse(v.progression);
    const request = {
      game: v.game,
      scene: v.scene,
      jobs: v.jobs === undefined ? undefined : Number(v.jobs),
      pin: v.pin,
      deep: v.deep,
      refresh: v.refresh,
      progression,
    };
    if (v['dry-run'])
      return print(await preview(request), (p) =>
        [
          `Preparation preview   ${request.game} / ${p.scene}`,
          '',
          'Stage      Status        Stored    Additional',
          ...p.stages.map(
            (s) =>
              `${s.kind.padEnd(10)} ${s.hit ? 'HIT  ' : 'BUILD'}   ${size(s.storedBytes).padStart(11)}   ${size(s.additionalBytes).padStart(11)}`,
          ),
          ...new Set(
            p.stages
              .filter((s) => !s.hit)
              .map((s) => 'Build required for this selection (' + s.reason + ').'),
          ),
          '',
          `Disk              ${size(p.free)} free, ${size(p.reserve)} reserved`,
          `Additional peak   ${size(p.additionalBytes)}`,
          !p.additionalBytes
            ? 'All stages cached.'
            : p.fits
              ? 'Enough space for the estimated peak.'
              : `Short by ${size(p.reserve + p.additionalBytes - p.free)}.`,
          ...(p.additionalBytes ? [p.estimate] : []),
        ].join('\n'),
      );
    const result = await prepare({
      ...request,
      onBuild: (kind) => console.error(`Building ${request.scene} ${kind}…`),
    });
    try {
      return print(result.report, (r) =>
        [
          `Prepared ${r.game} / ${r.scene} / ${r.progression}${v.pin ? '   pinned' : ''}${v.deep ? '   deep check passed' : ''}`,
          '',
          ...r.stages.map(
            (s) =>
              `${s.kind.padEnd(10)} ${s.hit ? 'HIT  ' : 'BUILT'}   ${size(s.bytes).padStart(11)}`,
          ),
          '',
          `Elapsed   ${(r.elapsedMs / 1000).toFixed(2)} s     Peak process memory   ${size(r.peakProcessBytes)}`,
        ].join('\n'),
      );
    } finally {
      result.release();
    }
  }
  if (cmd === 'client' && op === 'versions' && v.links)
    return print(
      await candidate(v.links),
      (c) =>
        `PC ${c.version}   ${c.parts} parts   ${size(c.archiveBytes)} full archive\nManifest SHA-256   ${c.sha256}`,
    );
  if (
    cmd === 'client' &&
    op === 'install' &&
    version &&
    v.config &&
    v.links &&
    v.sha256 &&
    v['file-list'] &&
    !v['dry-run']
  ) {
    let verified = 0,
      written = 0;
    const result = await install(
      root,
      version,
      v.config,
      v.links,
      v.sha256,
      v['file-list'],
      (files, bytes) => {
        verified = files;
        written = bytes;
        if (files === 1 || files % 25 === 0)
          console.error(`Verified ${files} file${files === 1 ? '' : 's'}, ${size(bytes)} written`);
      },
    );
    return print(
      describe(result),
      (c) =>
        `Verified ${verified} file${verified === 1 ? '' : 's'}, ${size(written)} written\n${registered(c)}`,
    );
  }
  if (cmd === 'client' && op === 'add' && version && v.config)
    return print(describe(await register(root, version, v.config)), registered);
  if (cmd === 'status' || (cmd === 'client' && !op))
    return print(await status(root), (report) => formatStatus(report, cmd === 'client'));
  if (
    cmd === 'clean' &&
    !op &&
    !(v.apply && v['dry-run']) &&
    Object.keys(v).every((k) => ['key', 'apply', 'dry-run', 'json'].includes(k))
  ) {
    const before = await available(await directory(root));
    const { objects, protectedItems } = await clean(root, !!v.apply, v.key);
    return print(
      {
        root,
        applied: !!v.apply,
        objects,
        protectedItems,
        estimatedBytes: objects.reduce((sum, i) => sum + i.bytes, 0),
        freeChange: (await available(root)) - before,
      },
      formatClean,
    );
  }
  throw Error(usage);
}
try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Game data operation failed');
  process.exitCode = 1;
}
