import { parseArgs } from 'node:util';

import { ensureGameNode } from '3d-data-builder/client/runtime';
import { size } from '3d-data-builder/client/storage';
import { clean, inspect, open, prepare, preview, type Request } from '3d-data-builder/world';
import { z } from 'zod';

import { colour, material } from '../../src/world/layers.ts';

const usage = `pnpm --filter 3d-data-builder world:status [--game BUILD]
pnpm --filter 3d-data-builder world:plan|world:build --game BUILD --target
  texture --asset ID [--max-texture-size N]
  pack --scene NAME [--level ID | --bounds=xmin,xmax,zmin,zmax] [--no-assets]
  catalog|navigation|preview --map SNAPSHOT --scene NAME[,NAME...]|all [--packages DIR]
  catalog|navigation|preview --from DIR
  delivery (--input-key PREVIEW | --from DIR) [--scene NAME[,NAME...]] [--mount REGION/vN]
  delivery --edition DIR [--edition DIR...] --mount Shared/vN
pnpm --filter 3d-data-builder world:open|world:serve (--game BUILD | --key KEY) [--target preview] [--scene NAME] [--deep]
pnpm --filter 3d-data-builder world:clean [--key KEY] [--apply]

Use --jobs N for parallel scene conversion and camera work.
Preview accepts --points IDS or --subregions IDS for camera updates, --arrivals FILE,
--colours DIR, --surfaces DIR and --probes DIR or --colour-profile balanced|compact|lean,\n--surface-profile surfaces|planes and --convert-probes. Delivery accepts --mode range|parts,
--target-kib N, --flatten-layers and --compact-materials. Use --json for machine output.`;
const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const targets = z.enum(['texture', 'pack', 'catalog', 'navigation', 'preview', 'delivery']);
const number = (value?: string) => (value === undefined ? undefined : Number(value));
const list = (value?: string) => value?.split(',').map((x) => x.trim());

function parse() {
  const {
    values: v,
    positionals: [command, ...extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      json: flag,
      help: flag,
      game: text,
      key: text,
      target: text,
      scene: text,
      level: text,
      asset: text,
      jobs: text,
      'max-texture-size': text,
      bounds: text,
      'no-assets': flag,
      'dry-run': flag,
      deep: flag,
      from: text,
      map: text,
      packages: text,
      points: text,
      subregions: text,
      arrivals: text,
      colours: text,
      surfaces: text,
      probes: text,
      'colour-profile': text,
      'surface-profile': text,
      'convert-probes': flag,
      'input-key': text,
      mount: text,
      edition: { ...text, multiple: true },
      mode: text,
      'target-kib': text,
      'flatten-layers': flag,
      'compact-materials': flag,
      apply: flag,
      port: text,
    },
  });
  if (extra.length) throw Error(usage);
  function only(...allowed: string[]) {
    const bad = Object.keys(v).filter((k) => k !== 'json' && !allowed.includes(k));
    if (bad.length)
      throw Error('Unexpected option --' + bad[0] + ' for ' + command + ' ' + (v.target ?? ''));
  }
  function request(): Request {
    if (!v.game || !v.target) throw Error(usage);
    const common = ['game', 'target', 'dry-run'];
    const opts = {
      game: v.game,
      jobs: number(v.jobs),
      maxTextureSize: number(v['max-texture-size']),
    };
    const target = targets.parse(v.target);
    const scenes = v.scene === 'all' ? undefined : list(v.scene);
    if (target === 'texture') {
      only(...common, 'max-texture-size', 'asset');
      if (!v.asset) throw Error('Specify --asset');
      return { ...opts, target, asset: v.asset };
    }
    if (target === 'pack') {
      only(...common, 'jobs', 'max-texture-size', 'level', 'bounds', 'no-assets', 'scene');
      if (scenes?.length !== 1) throw Error('Specify one --scene');
      const bounds =
        v.bounds === undefined
          ? undefined
          : z
              .tuple([z.number(), z.number(), z.number(), z.number()])
              .parse(list(v.bounds)?.map(Number));
      return {
        ...opts,
        target,
        scene: scenes[0],
        level: v.level,
        noAssets: v['no-assets'],
        bounds,
      };
    }
    if (target === 'delivery') {
      only(
        ...common,
        'from',
        'input-key',
        'edition',
        'mount',
        'mode',
        'scene',
        'target-kib',
        'flatten-layers',
        'compact-materials',
      );
      return {
        game: v.game,
        target,
        from: v.from,
        scenes,
        inputKey: v['input-key'],
        editions: v.edition,
        mount: v.mount,
        mode: z.enum(['range', 'parts']).optional().parse(v.mode),
        targetKiB: number(v['target-kib']),
        flattenLayers: v['flatten-layers'],
        compactMaterials: v['compact-materials'],
      };
    }
    only(
      ...common,
      'from',
      'scene',
      'packages',
      'map',
      'max-texture-size',
      'jobs',
      ...(target === 'preview'
        ? [
            'points',
            'subregions',
            'arrivals',
            'colours',
            'surfaces',
            'probes',
            'colour-profile',
            'surface-profile',
            'convert-probes',
          ]
        : []),
    );
    if (!v.from && !v.scene) throw Error('Select --scene NAME or --scene all');
    return {
      ...opts,
      target,
      scenes,
      map: v.map,
      packages: v.packages,
      from: v.from,
      points: list(v.points),
      subregions: list(v.subregions),
      arrivals: v.arrivals,
      colours: v.colours,
      surfaces: v.surfaces,
      probes: v.probes,
      colourProfile: colour.optional().parse(v['colour-profile']),
      surfaceProfile: material.optional().parse(v['surface-profile']),
      convertProbes: v['convert-probes'],
    };
  }
  return { command, v, only, request };
}

function describe(p: Awaited<ReturnType<typeof prepare>>) {
  return [
    [
      p.target,
      p.client.version,
      p.scenes.join(', '),
      'full' in p && !p.full ? 'subset' : '',
      size(p.bytes),
      p.hit ? 'cached' : 'built',
    ]
      .filter(Boolean)
      .join('   '),
    '  ' + p.key,
    '  ' + p.entry,
    ...(p.target === 'delivery' ? ['  WORLD_DELIVERY_DIRECTORY=' + p.delivery] : []),
  ];
}
async function main() {
  const { command, v, only, request } = parse();
  if (v.help) {
    console.log(usage);
    return;
  }
  const show = (data: unknown, lines: string[]) =>
    console.log(v.json ? JSON.stringify(data, null, 2) : lines.join('\n'));
  if (command === 'status') {
    only('game');
    const data = await inspect({ game: v.game });
    show(data, [
      'World Data   ' + data.root,
      'Disk   ' + size(data.free) + ' free, ' + size(data.reserved) + ' reserved',
      'Scenes   ' + data.scenes.join(', '),
      ...data.clients.map((c) => [c.platform, c.version, c.identity].join('   ')),
      ...data.selected.flatMap(describe),
      ...data.missing.map((m) => 'Unavailable   ' + m.key + '   ' + m.reason),
      ...(data.clients.length
        ? []
        : [
            'Register a client with pnpm --filter 3d-data-builder ganglia:client add VERSION --config FILE',
          ]),
      ...(data.selected.length
        ? []
        : ['No selected outputs. Run pnpm --filter 3d-data-builder world:plan --help.']),
    ]);
    return;
  }
  if (command === 'clean') {
    only('key', 'apply', 'dry-run');
    if (v.apply && v['dry-run']) throw Error('Choose --apply or --dry-run');
    const data = await clean({ key: v.key, apply: v.apply });
    show(data, [
      (v.apply ? 'Removed ' : 'Would remove ') + data.objects.length + ' World outputs',
      ...[...data.objects, ...data.protectedItems].map((x) =>
        [x.kind, size(x.bytes), x.key, x.protectedBy].filter(Boolean).join('   '),
      ),
    ]);
    return;
  }
  if (command === 'build' || command === 'plan') {
    const req = request();
    if (command === 'plan' || v['dry-run']) {
      const data = await preview(req);
      show(data, [
        data.client.version + '   ' + data.client.identity,
        ...(data.refresh ? [data.refresh] : []),
        ...data.stages.map((s) =>
          [
            s.name,
            s.status,
            s.key ?? 'waiting for input',
            s.status === 'hit' ? size(s.bytes) : 'budget ' + size(s.additional),
          ].join('   '),
        ),
        [
          data.fits ? 'Available' : 'Insufficient space',
          size(data.free) + ' free',
          size(data.reserved) + ' reserve',
          size(data.additional) + ' extra budget',
        ].join('   '),
      ]);
      return;
    }
    const p = await prepare(req);
    show(p, describe(p));
    return;
  }
  if (command === 'open' || command === 'serve') {
    only('game', 'key', 'scene', 'target', 'deep', ...(command === 'serve' ? ['port'] : []));
    const target = v.target
      ? targets.parse(v.target)
      : command === 'serve' && !v.key
        ? 'preview'
        : undefined;
    const p = await open({ game: v.game, key: v.key, scene: v.scene, target, deep: v.deep });
    try {
      if (command === 'open') show(p, describe(p));
      else await (await import('./serve.ts')).serve(p, number(v.port) ?? 5199, !!v.json);
    } finally {
      p.release();
    }
    return;
  }
  throw Error(usage);
}

try {
  ensureGameNode();
  await main();
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  console.error(process.argv.includes('--json') ? JSON.stringify({ error: message }) : message);
  process.exitCode = 1;
}
