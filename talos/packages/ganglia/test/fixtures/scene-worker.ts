import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { RouteResult } from '@opendfieldmap/ganglia';

import { requestControl } from '#@/bench/adapters/ganglia-v1/worker-host.ts';
import { QUERY_CUTOFF_MS } from '#@/bench/cutoff.ts';
import { createTimings } from '#@/bench/timings.ts';
import { workerMemory, type WorkerRequest, type WorkerReply } from '#@/bench/workers.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import { actionCatalogStats, setActionCatalogPhase } from '#@/src/v1/route/action-catalog.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

if (!process.send) throw new Error('Fixture requires a child process');
const send = (message: WorkerReply) => process.send!(message);
process.once('message', async (message: WorkerRequest) => {
  if (message.type !== 'setup') throw new Error('Fixture requires setup');
  const setup = message.setup;
  let trained = 0;
  const catalog = () => ({ ...actionCatalogStats(), added: trained });
  setActionCatalogPhase(setup.catalogPhase ?? 'disabled');
  if (setup.dataRoot === 'slow-start') await new Promise((resolve) => setTimeout(resolve, 80));
  if (setup.dataRoot === 'startup-failure') throw new Error('fixture startup failure');
  const timedCandidate = setup.dataRoot === 'timed-candidate';
  const metadata = {
    ...(timedCandidate ? { motionBinding: prepareMotion(physical).binding } : {}),
    scene: 'fixture',
    source: { buildGuid: 'fixture', contentHash: 'fixture' },
    hashes: { ground: setup.dataRoot === 'mismatch' ? String(setup.index) : 'ground' } as Record<
      string,
      string
    >,
    gameAdapterSha256: 'adapter',
    kernelSha256: 'kernel',
    resolvedKernel: 'fixture',
    rules: { maxVertical: 0.5 },
    inputBytes: 1,
    execution: {
      mode: 'inline',
      workers: 0,
      lanes: 1,
      memory: { processRssSampledPeakBytes: 0, mainHeapUsedSampledPeakBytes: 0 },
    },
  };
  const regionFile = join(setup.dataRoot, 'fixture-region');
  if (setup.preparation) {
    try {
      metadata.hashes.region = await readFile(regionFile, 'utf8');
      metadata.inputBytes++;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  let cancel: (() => void) | undefined;
  let activeId: number | undefined;
  process.on('message', async (message: WorkerRequest) => {
    if (message.type === 'cancel') {
      if (activeId === message.id) cancel?.();
      return;
    }
    if (message.type === 'close') {
      if (setup.dataRoot === 'close-failure') process.exit(2);
      send({ type: 'closed' });
      process.disconnect();
      return;
    }
    if (message.type === 'catalog-phase' || message.type === 'benchmark-phase') {
      if (message.type === 'catalog-phase') setActionCatalogPhase(message.phase);
      send({ type: 'control', id: message.id, catalog: catalog() });
      return;
    }
    if (message.type !== 'solve') throw new Error('Unexpected fixture setup');
    const { id, query, events } = message;
    activeId = id;
    if (query.goal[1] === 1) process.exit(2);
    if (query.goal[1] === 2) {
      send({ type: 'error', id, error: 'fixture failure' });
      return;
    }
    if (query.goal[1] === 6) {
      metadata.hashes.region = 'new-region';
      metadata.inputBytes++;
      if (setup.preparation) await writeFile(regionFile, 'new-region');
      send({ type: 'region', files: { ground: regionFile, collision: `${regionFile}.collision` } });
    }
    if (query.goal[1] === 7) metadata.hashes.ground = 'changed';
    if (events)
      send({
        type: 'event',
        id,
        event: { type: 'progress', phase: 'search' },
        memory: workerMemory(),
        detail: 'fixture-search',
      });
    const withPlan = setup.dataRoot === 'retained-plan-test' || timedCandidate;
    if ((setup.dataRoot === 'first-complete-test' || withPlan) && events) {
      const result: RouteResult = {
        plan: withPlan
          ? {
              start: query.starts[0].id,
              actions: [{ mode: 'walk', to: query.goal, sprint: false, dash: false }],
            }
          : undefined,
        route: {
          status: 'complete',
          start: query.starts[0].id,
          arrivalCost: 0,
          cost: 1,
          length: 1,
          points: [query.starts[0].position, query.goal],
          segments: [
            { mode: 'walk', points: [query.starts[0].position, query.goal], times: [0, 1] },
          ],
        },
        connections: [],
        diagnostics: { truncated: false, ...(withPlan && { mechanism: { exercise: ['early'] } }) },
      };
      for (const partial of [true, false, false])
        send({
          type: 'event',
          id,
          event: { type: 'candidate', result: { ...result, partial }, optimizing: true },
        });
    }
    if (query.goal[1] === 9) {
      const control = requestControl(message.timeoutMs ?? QUERY_CUTOFF_MS);
      const end = performance.now() + query.goal[0];
      try {
        while (performance.now() < end) {
          await Promise.resolve();
          control.checkpoint();
        }
      } catch (error) {
        if (!control.controller.signal.aborted) throw error;
        activeId = undefined;
        send({ type: 'error', id, error: 'phase cancelled' });
        return;
      }
    } else if (query.goal[1] >= 3) {
      const end = performance.now() + query.goal[0];
      while (performance.now() < end) {}
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timedCandidate ? 2 * message.timeoutMs! : query.goal[0]);
        cancel = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    cancel = undefined;
    activeId = undefined;
    if (actionCatalogStats().phase === 'training') trained++;
    const result: RouteResult = {
      route: {
        status: 'complete',
        start: query.starts[0].id,
        arrivalCost: 1,
        cost: 1,
        length: 1,
        points: [query.goal],
        segments: [],
      },
      connections: [],
      diagnostics: {
        truncated: false,
        candidateAttempts: 1,
        ...(withPlan && { mechanism: { exercise: ['late'] } }),
      },
      reason: String(process.pid),
    };
    const timings = createTimings();
    timings.normalizationMs = 2;
    timings.localSolveMs = 3;
    timings.physical.calls = 1;
    timings.physical.stagesMs.ground = 3;
    timings.physical.preparation.ground = { hits: 1, misses: 0 };
    send({
      type: 'result',
      id,
      result,
      timings,
      memory: workerMemory(),
      metadata,
      catalog: catalog(),
    });
  });
  send({
    type: 'ready',
    config: setup.config,
    inputLoadMs: 1,
    preparationMs: 2,
    memory: workerMemory(),
    catalog: catalog(),
    metadata,
  });
});
