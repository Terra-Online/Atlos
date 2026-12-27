import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { assessMechanism, expectation } from '#@/bench/mechanisms/assessment.ts';
import type { Case as Mechanism } from '#@/bench/mechanisms/suite.ts';
import type { assessReachability } from '#@/bench/navigation/evidence.ts';
import { classify } from '#@/bench/outcome.ts';
import { inputDigests, recordRun } from '#@/bench/reporting/recorder.ts';
import { runScenario } from '#@/bench/run.ts';
import { workerInput, type Scenario } from '#@/bench/scenario.ts';
import { prepareScoring, type Motion, type Publication } from '#@/bench/scoring/replay.ts';
import { summarizeScores, type Reachability } from '#@/bench/scoring/score.ts';
import type { Case } from '#@/bench/suite.ts';
import type { Plan } from '#@/src/model/plan.ts';

type Navigation = Parameters<typeof assessReachability<Plan>>;
const mechanism = (item: Case): item is Mechanism =>
  'assertions' in item && 'setup' in item && 'group' in item;

export interface ScoreOptions {
  suiteId: string;
  dataRoot: string;
  reference?: unknown;
  epsilon?: number;
  indexBytes?: number;
  unavailable?: readonly { item: Case; reason: string }[];
  navigation?: { candidates: ReadonlyMap<string, Navigation[1]>; proveImpossible?: Navigation[3] };
  population?: 'suite' | 'negative-control';
  signal?: AbortSignal;
  onProgress?: (id: string, completed: number, total: number) => void;
}

/** Own the prepared scenario through close. Only the solver's published
 * results cross into independent execution. No score enters its worker. */
export async function scoreScenario(scenario: Scenario, motion: Motion, options: ScoreOptions) {
  try {
    const { metadata, solver, inputLoadMs, timings } = workerInput(scenario);
    const { execution, scene, source } = metadata;
    if (!isDeepStrictEqual(metadata.motionBinding, motion.binding))
      throw new Error('Worker and verifier motion binding mismatch');
    const budget = { cutoffMs: execution.timeoutMs, epsilon: options.epsilon ?? 0.1 };
    const checking = performance.now();
    const unavailable = options.unavailable ?? [];
    const cases = [...scenario.cases, ...unavailable.map((e) => e.item)];
    const scorer = await prepareScoring(
      { scene, source, inputs: inputDigests(scenario, options.dataRoot) },
      cases,
      motion,
      budget,
      options.reference,
    );
    const evidence = new Map<string, Reachability>();
    if (options.navigation)
      for (const { id } of cases) {
        evidence.set(
          id,
          await scorer.assess(
            id,
            options.navigation.candidates.get(id) ?? [],
            options.navigation.proveImpossible,
          ),
        );
      }
    const referenceCheckMs = performance.now() - checking;
    const recording = recordRun({
      benchmarkId: 'scoring',
      suiteId: options.suiteId,
      gitRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: import.meta.dirname,
        encoding: 'utf8',
      }).trim(),
      solverSettings: solver.config,
      measurement: {
        cutoffMs: budget.cutoffMs,
        rounds: 1,
        scenarioWorkers: 1,
        solverWorkers: execution.workers,
        queryConcurrency: 1,
        dispatch: 'serial',
      },
      scenarios: [
        {
          scenarioId: scenario.id,
          setup: {
            world: scorer.binding,
            referenceDigest: scorer.referenceDigest,
            epsilon: budget.epsilon,
            population: options.population ?? 'suite',
          },
          cases: cases.map((item) => ({
            caseId: item.id,
            requirements: z.json().parse({
              ...(evidence.has(item.id) ? { navigation: evidence.get(item.id) } : {}),
              ...(mechanism(item) ? { mechanism: item.setup, group: item.group } : {}),
            }),
            ...(mechanism(item)
              ? { expectation: { kind: expectation(item), assertions: item.assertions } }
              : {}),
          })),
        },
      ],
    });
    const record = recording.startScenario(scenario, options.dataRoot);
    type Row = Awaited<ReturnType<typeof scorer.evaluate>> & {
      truncated?: boolean;
      regional?: unknown;
    };
    const rows: Row[] = [];
    const mechanisms: ReturnType<typeof assessMechanism>[] = [];
    const publications: Publication[] = [];
    let wallMs = 0,
      replayMs = 0;
    const started = performance.now();
    const readyPreparationMs = Math.max(
      ...execution.preparation.map((slot) => slot.preparationMs ?? 0),
    );
    let offlineWallMs = readyPreparationMs;
    const measure = () =>
      runScenario(scenario, {
        serial: true,
        signal: options.signal,
        onPhase(phase) {
          if (phase === 'batch') offlineWallMs += performance.now() - started;
        },
        onDelivery(_item, result, elapsedMs) {
          wallMs = elapsedMs;
          publications.push({ result, atMs: elapsedMs });
        },
        async onResult(item, result) {
          const before = performance.now();
          const cancellationMs =
            'cancellationMs' in result.diagnostics &&
            typeof result.diagnostics.cancellationMs === 'number'
              ? result.diagnostics.cancellationMs
              : undefined;
          const row = await scorer.evaluate(
            {
              id: item.id,
              search: classify(result),
              wallMs,
              cancellationMs,
              partial: result.partial,
              reason: result.reason,
              missingInput: result.reason?.startsWith('input-unavailable:'),
              reachability: evidence.get(item.id),
            },
            publications,
          );
          replayMs += performance.now() - before;
          const assessment = mechanism(item)
            ? assessMechanism(item, result, {
                population: options.population ?? 'suite',
                execution: row.terminal,
              })
            : undefined;
          if (assessment) mechanisms.push(assessment);
          record.attempt(item, result, assessment?.matchesExpectation);
          rows.push({
            ...row,
            truncated: result.diagnostics.truncated,
            ...('regional' in result.diagnostics && { regional: result.diagnostics.regional }),
          });
          options.onProgress?.(item.id, rows.length, cases.length);
          publications.length = 0;
        },
      });
    const { signal } = options;
    const measured = scenario.cases.length
      ? await measure().catch((error) => {
          if (!signal?.aborted || error !== signal.reason) throw error;
          return null;
        })
      : null;
    if (signal?.aborted) {
      recording.interrupt();
      for (const { id } of scenario.cases.slice(rows.length)) {
        rows.push(
          await scorer.evaluate(
            {
              id,
              search: 'not-run',
              wallMs: null,
              missingInput: false,
              reason: 'aborted',
              reachability: evidence.get(id),
            },
            [],
          ),
        );
      }
    }
    for (const { item, reason } of unavailable) {
      recording.preparationError(scenario.id, item.id, reason);
      rows.push(
        await scorer.evaluate(
          {
            id: item.id,
            search: 'not-run',
            wallMs: null,
            missingInput: true,
            reason,
            reachability: evidence.get(item.id),
          },
          [],
        ),
      );
    }
    record.finish();
    recording.finish();
    const resources = {
      offline: {
        wallScope: 'ready-preparation-plus-client-initialize-and-train',
        cpuScope: 'worker-initialize-to-batch',
        wallMs: offlineWallMs,
        cpuMs: execution.offlineCpuMs,
        indexBytes: metadata.construction?.bytes ?? options.indexBytes ?? null,
        construction: metadata.construction,
        preparationMs: timings.preparationMs,
        trainingMs: measured?.training.wallMs ?? null,
      },
      inputLoadMs,
      inputBytes: metadata.inputBytes,
      workerStartupMs: timings.workerStartupMs,
      memory: execution.memory,
      firstRequestMs: rows[0].wallMs,
      queriesPerSecond: measured?.batch.queriesPerSecond ?? null,
      referenceCheckMs,
      replayMs,
    };
    return {
      report: {
        benchmarkRun: recording.report,
        scores: { summary: summarizeScores(budget, rows), rows, resources, mechanisms },
      },
      nextReference: scorer.nextReference(),
    };
  } finally {
    await scenario.close();
  }
}
