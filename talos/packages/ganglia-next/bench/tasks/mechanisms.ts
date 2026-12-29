import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import type { Task, Mechanism } from '#@/bench/tasks/types.ts';
import { deviceFacts, chordTiles, windowFor } from '#@/src/data/window.ts';
import { type World, WindowLimit } from '#@/src/data/world.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { Execution } from '#@/src/kernel/types.ts';
import { snapshot } from '#@/src/solver.ts';

import {
  resolveQuery,
  sourceSupportWorld,
  QueryInputError,
} from '../../../ganglia/bench/mechanisms/query.ts';
import { readSuite, readDiagnosticSuite } from '../../../ganglia/bench/mechanisms/suite.ts';

const directory = fileURLToPath(
  new URL('../../../ganglia/bench/scenes/mechanisms/', import.meta.url),
);
export async function translate(world: World, dataRoot: string, negative: boolean) {
  const main = await readSuite(join(directory, 'suite.json'));
  const suite = negative
    ? await readDiagnosticSuite(join(directory, 'negative-controls.json'))
    : main;
  const { scene, source } = world;
  const { profile } = suite.sources[scene];
  const regions = new Map(
    main.scenarios.flatMap(({ setup: { input } }) =>
      input.scene === scene && input.kind === 'frozen-window'
        ? [[input.region, input.bounds] as const]
        : [],
    ),
  );
  if (
    !isDeepStrictEqual(source, suite.source) ||
    !isDeepStrictEqual(profile, world.settings.profile)
  )
    throw new Error('Mechanism source or player mismatch');
  const scenarios = new Map(main.scenarios.flatMap((s) => s.cases.map((c) => [c.id, s] as const)));
  const file = join(dataRoot, 'routing', scene + '-interaction-points.json');
  const document: unknown = JSON.parse(await readFile(file, 'utf8'));
  const catalog: unknown = JSON.parse(
    await readFile(join(dataRoot, 'routing', scene + '-traversal-devices.json'), 'utf8'),
  );
  const facts = await deviceFacts(world);
  const tasks: Task[] = [];
  for (const item of suite.cases.filter((i) => i.scene === scene)) {
    const { id, setup, group, assertions } = item;
    const scenario = negative ? undefined : scenarios.get(id);
    const region = setup.physical?.region;
    const area = region ? regions.get(region) : undefined;
    if (region && !area) throw new Error('Missing frozen-window bounds for ' + region);
    const control: Mechanism['negative'] = !negative
      ? undefined
      : item.tags.includes('coverage-boundary')
        ? 'coverage'
        : item.query.starts.every((s) => s.state !== 'available')
          ? 'unavailable'
          : 'occupied';
    // The release specifies an alternative to the unrestricted experiment
    // for two IDs. Workload identity keeps those capped controls separate.
    const task: Task = {
      id,
      query: {
        starts: item.query.starts,
        goal: item.query.goal,
        ...(item.query.interaction ? { interaction: item.query.interaction } : {}),
      },
      conditions: {
        ...(area ? { bounds: { min: [area[0], area[1]], max: [area[2], area[3]] } } : {}),
        ...(setup.locomotion ? { locomotion: setup.locomotion } : {}),
        ...(setup.followingPlacement ? { movable: setup.followingPlacement.movableSourceIds } : {}),
      },
      group: {
        family: group,
        scenario: scenario?.id ?? 'controls',
        scope: region ?? 'dynamic',
        expected: negative ? 'reject' : (item.expected ?? 'complete'),
      },
      mechanism: {
        group,
        scenario: scenario?.id ?? 'controls',
        trained: scenario?.training.includes(id) ?? false,
        assertions,
        scope: region,
        expected: negative ? 'reject' : (item.expected ?? 'complete'),
        device: setup.requiredDevice,
        support: setup.requiredSupport,
        negative: control,
      },
    };
    tasks.push(task);
    const meta = task.mechanism!;
    const required = setup.requiredDevice;
    const excluded = setup.excludedUnresolvedDevice;
    const support = setup.requiredSupport;
    const moving = facts?.movingSupports?.find((s) => s.id === support);
    const boxes = facts?.followingSupports ?? [];
    if (
      (required && !facts?.devices.some((d) => d.id === required)) ||
      (excluded && !facts?.devices.some((d) => d.id === excluded && !d.resolved)) ||
      (support && !moving && !boxes.some((b) => b.id === support)) ||
      (setup.supportModel && !moving?.circular) ||
      (setup.assumption && moving?.assumption !== setup.assumption) ||
      setup.followingPlacement?.sourceActivityRanges.some(
        (r) =>
          !boxes.some(
            (b) =>
              b.id === r.id && isDeepStrictEqual(r.spawn, b.spawn) && r.radius === b.maxDistance,
          ),
      )
    ) {
      task.unavailable = { status: 'conflict', reason: 'Scenario and source device facts differ' };
      continue;
    }
    if (control) {
      const start = task.query.starts[0];
      const check = await world.withWindow(
        windowFor(chordTiles(start.position, start.position, 2, world.span), world.span),
        (physical) => prepareMotion(snapshot(physical, task.conditions!)).contacts([start])[0],
      );
      meta.controlEvidence = 'reason' in check ? check.reason : 'supported';
      if (
        !{ unavailable: ['start'], coverage: ['unloaded'], occupied: ['collision', 'support'] }[
          control
        ].includes(meta.controlEvidence)
      ) {
        task.unavailable = {
          status: 'conflict',
          reason: 'Unexpected control contact ' + meta.controlEvidence,
        };
        continue;
      }
    }
    if (!setup.projectStartToPhysicalSupport) continue;
    try {
      const { query } = await resolveQuery(
        item,
        { file, document, source, profile, catalog },
        async (_start, volume) => {
          const [x, , z] = volume.position;
          const r = volume.interaction.radius + 2;
          return world.withWindow({ min: [x - r, z - r], max: [x + r, z + r] }, (input) => {
            const { bounds, tiles } = input.ground.build!;
            if (!bounds || !tiles) throw new Error('Missing source projection coverage');
            return {
              input,
              world: sourceSupportWorld(input, { bounds, tiles, tileSpan: world.span }, volume),
              revision: world.binding,
              source,
              files: world.inputs,
              reuse: 'source support only',
            };
          });
        },
      );
      task.mechanism!.originalStart = task.query.starts;
      task.query = { ...task.query, starts: query.starts };
    } catch (error) {
      if (!(error instanceof QueryInputError || error instanceof WindowLimit)) throw error;
      // An occupied-contact control tests the original position. Preserve the
      // failed volume resolution alongside independent proof of the collision.
      if (
        control === 'occupied' &&
        meta.controlEvidence === 'collision' &&
        error instanceof QueryInputError &&
        error.status === 'input-unresolved'
      ) {
        meta.resolution = error.message;
        continue;
      }
      task.unavailable = {
        status:
          error instanceof QueryInputError && error.status === 'input-invalid'
            ? 'conflict'
            : 'missing',
        reason: error.message,
      };
    }
  }
  return tasks;
}

export type Evidence = {
  modes: string[];
  connections: string[];
  boosts: string[];
  supports: { device: string; family: string; role: string }[];
};
export function evidence(e: Extract<Execution, { status: 'valid' }>): Evidence {
  return {
    modes: [...new Set(e.segments.filter((s) => !s.traversal).map((s) => s.mode))],
    connections: [...new Set(e.segments.flatMap((s) => (s.connection ? [s.connection] : [])))],
    boosts: e.boosts.map((b) => b.id),
    supports: e.supportBoxes.map(({ device, family, role }) => ({ device, family, role })),
  };
}
export function exercises(task: Task, proof?: Evidence): Record<string, boolean | null> {
  const meta = task.mechanism;
  if (!meta) return {};
  const { device, support } = meta;
  function used(name: string): boolean | null {
    if (!proof) return null;
    const { connections, boosts, modes, supports } = proof;
    const contact = supports.filter((s) => !support || s.device === support);
    const boxes = new Set(
      supports.filter((s) => s.family === 'following-box').map((s) => s.device),
    );
    switch (name) {
      case 'launch':
      case 'rope':
      case 'drop':
        return (
          modes.includes(name) &&
          (!device ||
            connections.some(
              (c) => c === name + '/' + device || c.startsWith(name + '/' + device + '/'),
            ))
        );
      case 'boost-pickup':
        return boosts.some((b) => !device || device === b);
      case 'box-placement':
        return !!support && boxes.has(support);
      case 'joint-box-placement':
        return boxes.size >= 2 && (task.conditions?.movable ?? []).every((id) => boxes.has(id));
      case 'single-conveyor-pose':
        return (
          contact.length === 1 && contact[0].family === 'conveyor' && contact[0].role === 'use'
        );
      case 'waterwheel-circular-surface':
        return contact.some((s) => s.family === 'waterwheel' && s.role === 'board');
      case 'moving-support-transfer':
        return contact.some((s) => s.role === 'board');
      case 'contact-support':
      case 'vertical-reachability':
      case 'sampled-tilt-support':
      case 'swept-roof-support':
        return contact.length > 0;
      default:
        return name.startsWith('at-least-') ? boxes.size >= Number(name.split('-')[2]) : null;
    }
  }
  return Object.fromEntries(
    meta.assertions
      .filter((a) => a.startsWith('exercise:'))
      .map((a) => [a.slice(9), used(a.slice(9))]),
  );
}
