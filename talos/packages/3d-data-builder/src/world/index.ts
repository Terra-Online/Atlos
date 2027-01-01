import { basename, join, resolve } from 'node:path';

import { Store, hash, lease, type Artifact, type Session, type Target } from '3d-data-builder';
import { clients, describe, home, registered, type Client } from '3d-data-builder/client';
import { available, reserve } from '3d-data-builder/client/storage';
import { sceneIds } from '3d-data-builder/packer/commands/oem';
import { z } from 'zod';

import { deliver, type Delivery } from './deliver.ts';
import { releasePath, verifyInputs } from './files.ts';
import { install, pack, texture, options, type Texture, type Pack } from './native.ts';
import { cameraBudget, previewLabel, release, type Release } from './releases.ts';

type Local = { root?: string };
export type Request = Local & { game: string } & (Texture | Pack | Release | Delivery);
type Kind = Request['target'];
export type Reference = Local & {
  game?: string;
  key?: string;
  target?: Kind;
  scene?: string;
  deep?: boolean;
};
const owner = 'world-data';
const storage = (root: string) =>
  new Store(root, { owner, concurrency: 1, reserveBytes: reserve() });

async function plan(
  root: string,
  request: Request,
  session: Session,
): Promise<{
  client: Client;
  target: Target;
  steps: Target[];
  refresh?: string;
}> {
  const client = await registered(root, request.game);
  if (request.target === 'delivery') return deliver(session, root, client, request);
  const source = install(root, client, options.parse(request).jobs);
  if (request.target !== 'texture' && request.target !== 'pack')
    return release(session, source, request);
  const target = request.target === 'texture' ? texture(source, request) : pack(source, request);
  return { client, target, steps: [target] };
}

async function describePlan(root: string, session: Session, request: Request) {
  const { client, target, steps, refresh } = await plan(root, request, session);
  const stages = await Promise.all(
    steps.map(async (step: Target) => {
      const result = await session.plan(step);
      return {
        name: step.name,
        status: result.status,
        key: 'key' in result ? result.key : undefined,
        bytes: result.status === 'hit' ? result.artifact.bytes : 0,
        additional: result.budget,
      };
    }),
  );
  const free = await available(root);
  const additional =
    stages.reduce((n, item) => n + item.additional, 0) +
    (stages.some((s) => s.name === 'preview' && s.status === 'pending-upstream')
      ? cameraBudget
      : 0);
  return {
    target,
    report: {
      client: describe(client),
      refresh,
      stages,
      free,
      reserved: reserve(),
      additional,
      fits: additional === 0 || free >= additional + reserve(),
    },
  };
}

export async function preview(request: Request) {
  const root = resolve(request.root ?? home());
  return storage(root).use(async (s) => (await describePlan(root, s, request)).report);
}

function product(a: Artifact, client: Client) {
  const { name, inputs, owner: productOwner } = a.receipt.recipe;
  if (productOwner !== owner || inputs.client !== client.identity)
    throw Error('Wrong World build or owner');
  const common = {
    key: a.key,
    content: a.content,
    client: describe(client),
    hit: a.hit,
    bytes: a.bytes,
    directory: a.directory,
  };
  if (name === 'texture')
    return {
      ...common,
      target: 'texture' as const,
      scenes: [] as string[],
      entry: join(a.directory, 'texture.json'),
    };
  if (name === 'pack')
    return {
      ...common,
      target: 'pack' as const,
      scenes: [String(inputs.scene)],
      full: inputs.full === true,
      entry: join(a.directory, 'packages', String(inputs.scene)),
    };
  if (name === 'delivery') {
    const scenes = z.array(z.string()).parse(inputs.scenes);
    const files = a.receipt.files.filter((f) =>
      /^delivery\/public\/(?:[\w-]+\/v\d+\/index\.json|releases\/[a-f0-9]{16}\/index-[a-f0-9]{64}\.bin)$/.test(
        f.name,
      ),
    );
    if (files.length !== 1) throw Error('Missing or ambiguous delivery catalog');
    return {
      ...common,
      target: 'delivery' as const,
      scenes,
      full: scenes.length === sceneIds.length,
      entry: join(a.directory, files[0].name),
      delivery: join(a.directory, 'delivery'),
    };
  }
  if (name === 'catalog' || name === 'navigation' || name === 'preview') {
    const scenes = z.array(z.string()).parse(inputs.scenes);
    const dir = releasePath(a);
    return {
      ...common,
      target: name as 'catalog' | 'navigation' | 'preview',
      scenes,
      releaseId: basename(dir),
      full: scenes.length === sceneIds.length,
      entry: join(dir, 'index.json'),
    };
  }
  throw Error('Unsupported World result ' + name);
}

function label(a: Artifact) {
  const { name, inputs } = a.receipt.recipe;
  if (name === 'preview') return previewLabel(String(inputs.client), inputs.scenes);
  const coverage =
    name === 'delivery'
      ? [inputs.scenes, inputs.mount, inputs.mode]
      : (inputs.scenes ?? (name === 'texture' ? inputs.asset : inputs));
  return String(inputs.client) + '.' + name + '.' + hash(coverage);
}

export async function prepare(request: Request) {
  const root = resolve(request.root ?? home());
  return storage(root).use(async (session) => {
    const { client, target, steps } = await plan(root, request, session);
    const { result } = await session.build({ result: target });
    const refs: Record<string, string> = { result: result.key };
    for (const [i, step] of steps.entries())
      if (step !== target) refs['input' + i] = (await session.build({ step })).step.key;
    const value = product(result, client);
    if (value.target === 'delivery') await verifyInputs(result);
    await session.select(label(result), refs, true);
    return value;
  });
}

async function read(session: Session, root: string, ref: Reference) {
  const client = ref.game ? await registered(root, ref.game) : undefined;
  if (!client && !ref.key) throw Error('Specify --game or --key');
  const keys = new Set<string>();
  if (ref.key) keys.add(ref.key);
  else
    for (const name of await session.selections()) {
      if (!name.startsWith(client!.identity + '.' + (ref.target ? ref.target + '.' : ''))) continue;
      const binding = await session.selected(name);
      if (binding) keys.add(binding.result);
    }
  const found = [];
  for (const key of keys) {
    const a = await session.open(key, ref.deep);
    const value = product(
      a,
      client ?? (await registered(root, String(a.receipt.recipe.inputs.client))),
    );
    if (ref.target && value.target !== ref.target) continue;
    if (ref.scene && !value.scenes.includes(ref.scene)) continue;
    if (value.target === 'delivery' && !ref.deep) await verifyInputs(a);
    found.push(value);
  }
  if (!found.length)
    throw Error(
      'No matching World data. Run pnpm --filter 3d-data-builder world:build with --game and --target first.',
    );
  if (found.length !== 1)
    throw Error('Ambiguous World selection. Choose --key ' + found.map((x) => x.key).join(' or '));
  return found[0];
}

export async function open(ref: Reference) {
  const root = resolve(ref.root ?? home());
  const release = await lease(root);
  try {
    const value = await storage(root).use((s) => read(s, root, ref));
    return { ...value, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function inspect({ root = home(), game }: Local & { game?: string } = {}) {
  const store = storage(resolve(root));
  return store.use(async (s) => {
    const all = game ? [await registered(root, game)] : await clients(root);
    const selected = [];
    const missing = [];
    for (const label of await s.selections()) {
      const client = all.find((c) => label.startsWith(c.identity + '.'));
      if (!client) continue;
      const current = await s.selected(label);
      if (!current) continue;
      try {
        selected.push(product(await s.open(current.result), client));
      } catch (error) {
        missing.push({ key: current.result, reason: String(error) });
      }
    }
    return {
      root: store.root,
      clients: all.map(describe),
      scenes: sceneIds,
      selected,
      missing,
      free: await available(root),
      reserved: reserve(),
    };
  });
}

export function clean({
  root = home(),
  ...options
}: Local & { key?: string; apply?: boolean } = {}) {
  return storage(resolve(root)).clean(options);
}
