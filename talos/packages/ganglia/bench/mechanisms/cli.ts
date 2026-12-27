import { execFileSync } from 'node:child_process';
/**
 * Mechanism CLI and report projection. Authored scenarios determine
 * sharing and ordered training; ID selection only filters measurement. Every
 * scenario uses the same run-level solver configuration. The shared runner owns
 * training, frozen queries and cleanup. The CLI resolves input
 * bindings before starting workers and owns the report and run artifacts.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { longCorridors } from '#@/bench/adapters/ganglia-v2/corridors.ts';
import { executionSuite, type ExecutionSuite } from '#@/bench/adapters/ganglia-v2/scopes.ts';
import { QUERY_CUTOFF_MS } from '#@/bench/cutoff.ts';
import { expectation, matchesExpectation } from '#@/bench/mechanisms/assessment.ts';
import { readDataset, scenarioBindings, scenarioBuilder } from '#@/bench/mechanisms/dataset.ts';
import type { Binding } from '#@/bench/mechanisms/scenario.ts';
import { checkSetup, readSuite } from '#@/bench/mechanisms/suite.ts';
import { classify, type Status } from '#@/bench/outcome.ts';
import { recordRun } from '#@/bench/reporting/recorder.ts';
import { runScenario } from '#@/bench/run.ts';
import { sourceHash } from '#@/bench/source.ts';
import type { WorkerResult } from '#@/bench/workers.ts';
import { gangliaV1Defaults } from '#@/src/solver/ganglia-v1.ts';
import { gangliaV2Defaults } from '#@/src/solver/ganglia-v2.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { values } = parseArgs({
  options: {
    suite: { type: 'string', default: resolve(root, 'bench/scenes/mechanisms/suite.json') },
    'data-root': {
      type: 'string',
      default: resolve(root, '../../../.local/data/mechanisms-266-pack'),
    },
    extractor: { type: 'string', default: resolve(root, '../../.cache/noclip') },
    'memory-budget-mib': { type: 'string', default: '2048' },
    adapter: { type: 'string', default: 'ganglia-v1-ts' },
    ids: { type: 'string' },
    output: { type: 'string' },
    compact: { type: 'boolean' },
    rules: { type: 'string', default: 'v1-reference' },
    'scenario-workers': { type: 'string', default: '1' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log(
    'Usage: node bench/mechanism-benchmark.ts --output <new-report.json> [--compact] [--rules v1-reference|approach-speed] [--data-root <candidate-input-root>] [--memory-budget-mib <total-loader-budget>] [--adapter ganglia-v1-ts|ganglia-v2] [--ids id,id]. Use --compact for comparisons without event logs, route files or optimizer traces. Input roots register one physical pack per scene in input-index.json. Each scenario trains the suite-declared catalog, freezes it, then measures one round without warmup. Deadlines use GANGLIA_BENCHMARK_QUERY_CUTOFF_MS and cooperative cancellation; workers are never replaced.',
  );
} else {
  if (!values.output) throw new Error('Provide --output for a new mechanism report');
  if (values.adapter !== 'ganglia-v1-ts' && values.adapter !== 'ganglia-v2')
    throw new Error('Unknown mechanism adapter');
  const rules = values.rules;
  if (rules !== 'v1-reference' && rules !== 'approach-speed')
    throw new Error('Unknown motion rules');
  if (values.adapter === 'ganglia-v1-ts' && rules !== 'v1-reference')
    throw new Error('The TypeScript reference can only exercise v1-reference rules');
  const scenarioWorkers = Number(values['scenario-workers']);
  if (!Number.isSafeInteger(scenarioWorkers) || scenarioWorkers < 1)
    throw new Error('Invalid scenario worker count');
  const budgetMiB = Number(values['memory-budget-mib']);
  if (
    !Number.isSafeInteger(budgetMiB) ||
    budgetMiB < scenarioWorkers ||
    budgetMiB > Number.MAX_SAFE_INTEGER / 1024 ** 2
  )
    throw new Error('Invalid physical loader memory budget');
  const memoryBudget = Math.floor((budgetMiB * 1024 ** 2) / scenarioWorkers);
  const authored = await readSuite(values.suite);
  const suite: ExecutionSuite =
    values.adapter === 'ganglia-v2' ? executionSuite(authored, longCorridors) : authored;
  const inputRoot = resolve(values['data-root']);

  const filter = values.ids && new Set(values.ids.split(','));
  const selected = suite.cases.filter((c) => !filter || filter.has(c.id));
  if (!selected.length || (filter && selected.length !== filter.size))
    throw new Error('Unknown case ID');
  const selectedIds = new Set(selected.map((item) => item.id));
  const bindings = await scenarioBindings(
    await readDataset(inputRoot),
    suite,
    values.suite,
    selectedIds,
    memoryBudget,
  );
  const output = resolve(values.output);
  mkdirSync(dirname(output), { recursive: true });
  const journal = values.compact ? undefined : output + '.events.jsonl';
  const record = (event: unknown) => {
    if (journal) appendFileSync(journal, JSON.stringify(event) + '\n');
  };
  const config =
    values.adapter === 'ganglia-v2'
      ? { ...gangliaV2Defaults, rules }
      : { ...gangliaV1Defaults, algorithm: values.adapter };
  const digest = () =>
    config.algorithm === 'ganglia-v2'
      ? sourceHash(
          root,
          ['src', 'bench', 'crates/ganglia-v2/src', 'crates/ganglia-model/src'],
          [
            'crates/ganglia-v2/Cargo.toml',
            'crates/ganglia-v2/Cargo.lock',
            'crates/ganglia-model/Cargo.toml',
          ],
        )
      : sourceHash(root, ['src', 'bench']);
  const before = await digest();
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const byId = new Map(suite.cases.map((item) => [item.id, item]));
  const recording = recordRun({
    benchmarkId: 'mechanisms',
    suiteId: suite.id,
    gitRevision: revision,
    solverSettings: config,
    measurement: {
      rounds: 1,
      scenarioWorkers,
      solverWorkers: 1,
      queryConcurrency: 1,
      dispatch: 'serial',
    },
    scenarios: suite.scenarios.flatMap((spec) => {
      const cases = spec.cases
        .filter((item) => selectedIds.has(item.id))
        .map((item) => ({
          caseId: item.id,
          requirements: item.requirements,
          expectation: {
            kind: expectation(byId.get(item.id)!),
            assertions: item.expect.assertions,
          },
        }));
      return cases.length
        ? [
            {
              scenarioId: spec.id,
              setup: {
                ...spec.setup,
                ...(spec.preparation
                  ? {
                      sourceScenarioId: spec.preparation.sourceScenarioId,
                      preparationBounds: {
                        min: spec.preparation.bounds.min,
                        max: spec.preparation.bounds.max,
                      },
                      ...(spec.preparation.bounds.tiles
                        ? {
                            preparationTiles: spec.preparation.bounds.tiles.map(({ x, z }) => ({
                              x,
                              z,
                            })),
                          }
                        : {}),
                    }
                  : {}),
                physicalInput: 'scene-pack',
                motionRules: rules,
                // Synchronous progress I/O changes dispatch latency. Keep full reports
                // comparable with historical runs, which always wrote a journal.
                ...(values.compact ? { eventJournal: false } : {}),
                memoryBudgetBytes: memoryBudget,
              },
              cases,
            },
          ]
        : [];
    }),
  });
  type Row = {
    id: string;
    group: string;
    status: Status;
    matchesExpectation: boolean;
    serviceMs?: number;
    timedOut?: boolean;
    [key: string]: unknown;
  };
  const summary = () => {
    const counts: Record<string, number> = {};
    const groups: Record<string, { attempted: number; success: number }> = {};
    for (const row of report.results) {
      counts[row.status] = (counts[row.status] ?? 0) + 1;
      const group = (groups[row.group] ??= { attempted: 0, success: 0 });
      group.attempted += Number(row.serviceMs !== undefined);
      group.success += Number(row.status === 'success');
    }
    const attempts = report.results.filter((row) => typeof row.serviceMs === 'number');
    const attempted = new Set(attempts.map((row) => row.id));
    return {
      counts,
      groups,
      measuredAttempts: attempts.length,
      expectationsMet: report.results.filter((row) => row.matchesExpectation).length,
      meanSerialAttemptMs: attempts.length
        ? attempts.reduce((sum, row) => sum + row.serviceMs!, 0) / attempts.length
        : null,
      unattemptedIds: selected.filter((c) => !attempted.has(c.id)).map((c) => c.id),
    };
  };
  const report = {
    benchmarkRun: recording.report,
    adapter: config.algorithm,
    revision,
    workingTreeDirty: !!execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
    sourceSha256: before,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      release: release(),
      cpu: cpus()[0]?.model ?? null,
      logicalCores: cpus().length,
      memoryBytes: totalmem(),
      fileCache: null,
    },
    suiteSha256: createHash('sha256')
      .update(await readFile(values.suite))
      .digest('hex'),
    dataRoot: inputRoot,
    policy: config,
    scenarioPreparation:
      config.algorithm === 'ganglia-v2'
        ? 'Build an immutable backbone from scene facts and declared landmarks before measurement. Suite training requests are recorded separately; no warmup or persistent backbone cache.'
        : 'Each authored scenario supplies ordered training IDs before measurement filtering; one solver config is shared by the run; no warmup.',
    rounds: 1,
    scenarioWorkers,
    queryCutoffMs: QUERY_CUTOFF_MS,
    cancellation: 'cooperative-checkpoints; no worker replacement',
    timing:
      config.algorithm === 'ganglia-v2'
        ? 'Serial solve attempts include cancellation tails. Scene loading and backbone construction are measured separately. Queries initialize fresh routes without runtime warmup.'
        : 'Serial solve attempts include cancellation tails. Preparation is measured separately; no runtime warmup. Scenario groups retain the same trained worker. Training overlaps scored queries and retains physical actions, never query answers.',
    populationTotal: suite.cases.length,
    selectedIds: selected.map((c) => c.id),
    preparations: [] as object[],
    results: [] as Row[],
    interrupted: false,
    executionError: undefined as string | undefined,
    sourceUnchanged: true,
  };
  const save = () => {
    writeFileSync(output + '.tmp', JSON.stringify({ ...report, summary: summary() }, null, 2));
    renameSync(output + '.tmp', output);
  };
  const controller = new AbortController();
  const stop = () => {
    report.interrupted = true;
    recording.interrupt();
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const recordFailure = (
    scenarioId: string,
    item: (typeof selected)[number],
    reason: string,
    phase: string,
  ) => {
    // Initialization and training both precede the first measured dispatch.
    if (phase !== 'measurement') recording.preparationError(scenarioId, item.id, reason);
    report.results.push({
      id: item.id,
      group: item.group,
      status: 'error',
      matchesExpectation: false,
      reason,
    });
  };
  const groups: {
    spec: (typeof suite.scenarios)[number];
    binding: Binding;
    items: typeof selected;
  }[] = [];
  for (const spec of suite.scenarios) {
    const binding = bindings.get(spec.id);
    if (!binding) continue;
    const scenarioIds = new Set(spec.cases.map((item) => item.id));
    const items = selected.filter((item) => scenarioIds.has(item.id));
    try {
      if (binding.preparationError) throw new Error(binding.preparationError);
      for (const item of items) checkSetup(item);
      groups.push({ spec, binding, items });
    } catch (error) {
      for (const item of items) recordFailure(spec.id, item, String(error), 'preparation');
    }
  }
  // Reserve the report itself so a compact run cannot replace viewer output or vice versa.
  writeFileSync(output, '', { flag: 'wx' });
  try {
    if (journal) writeFileSync(journal, '', { flag: 'wx' });
  } catch (error) {
    rmSync(output);
    throw error;
  }
  const artifacts = values.compact
    ? mkdtempSync(join(tmpdir(), 'ganglia-bindings-'))
    : output + '.artifacts';
  if (!values.compact) mkdirSync(artifacts, { recursive: true });
  let ordinal = 0;
  const runGroup = async ({ spec, binding, items }: (typeof groups)[number]) => {
    if (controller.signal.aborted) return;
    const scenario = ++ordinal;
    let servicePhase = 'preparation';
    const file = join(artifacts, `scenario-${scenario}.json`);
    try {
      record({ phase: 'scenario', ordinal: scenario, id: spec.id, ids: binding.ids });
      const startup = performance.now();
      const builder = scenarioBuilder({
        config,
        extractor: resolve(values.extractor),
        selected: selectedIds,
        writeBinding(_id, binding) {
          writeFileSync(file, JSON.stringify(binding));
          return file;
        },
        onInputError(item, error) {
          recordFailure(spec.id, item, `${error.status}: ${error.reason}`, 'preparation');
          save();
        },
        onResult(_query, result) {
          record({
            phase: 'request-finished',
            servicePhase,
            scenario,
            reason: result.reason,
            status: result.route.status,
            diagnostics: result.diagnostics,
          });
        },
      });
      for await (const loaded of builder.build(bindings, { ...suite, scenarios: [spec] })) {
        const recorded = recording.startScenario(loaded, binding.dataRoot);
        await runScenario(loaded, {
          signal: controller.signal,
          onPhase(phase) {
            servicePhase = phase === 'batch' ? 'measurement' : phase;
          },
          onReady(kernel) {
            const training = kernel.training;
            const preparation = {
              ordinal: scenario,
              scenarioId: spec.id,
              config,
              ids: binding.ids,
              metadata: loaded.input.metadata,
              training: training.ids,
              trainingMs: training.wallMs,
              trainingOutcomes: training.perWorker.map((worker) =>
                worker.results.map((r) => r.reason ?? r.route.status),
              ),
              catalog: training.perWorker.map((worker) => worker.stats),
              warmupMs: 0,
              warmupOutcomes: [],
              readyMs: performance.now() - startup,
            };
            report.preparations.push(preparation);
            record({ phase: 'ready', ...preparation });
            save();
          },
          onEvent(item, event) {
            if (event.type === 'progress') record({ phase: 'progress', id: item.id, event });
          },
          onResult(item, raw) {
            const original = byId.get(item.id)!;
            const result = raw as WorkerResult;
            const resultFile = values.compact ? undefined : join(artifacts, `${item.id}.json`);
            if (resultFile)
              writeFileSync(
                resultFile,
                JSON.stringify({
                  originalQuery: original.query,
                  query: item.query,
                  result,
                }),
              );
            const v2 = 'v2' in result.diagnostics ? result.diagnostics.v2 : null;
            const row = {
              id: item.id,
              scene: item.scene,
              group: item.group,
              scenario,
              status: classify(result),
              expectation: expectation(original),
              matchesExpectation: matchesExpectation(original, result),
              reason: result.reason,
              serviceMs: result.diagnostics.solveWallMs,
              timedOut: result.diagnostics.timedOut,
              delivery: result.diagnostics.delivery,
              partial: !!result.partial,
              cost:
                classify(result) === 'success' && result.route.status === 'complete'
                  ? result.route.cost
                  : undefined,
              diagnostics: values.compact
                ? {
                    truncated: result.diagnostics.truncated,
                    v2:
                      v2 && typeof v2 === 'object' && 'initializationMs' in v2
                        ? {
                            initializationMs: v2.initializationMs,
                            replay: 'replay' in v2 ? v2.replay : undefined,
                          }
                        : undefined,
                    cancellationMs: result.diagnostics.cancellationMs,
                    mechanism:
                      'mechanism' in result.diagnostics ? result.diagnostics.mechanism : undefined,
                  }
                : result.diagnostics,
              resultFile,
            };
            recorded.attempt(item, result, row.matchesExpectation);
            report.results.push(row);
            record({ phase: 'result', ...row });
            save();
            console.error(
              JSON.stringify({
                completed: report.results.length,
                total: selected.length,
                id: item.id,
                status: row.status,
                serviceMs: row.serviceMs,
              }),
            );
          },
        });
        recorded.finish();
      }
    } catch (error) {
      report.executionError = String(error);
      controller.abort();
      for (const item of items)
        if (!report.results.some((row) => row.id === item.id))
          recordFailure(spec.id, item, String(error), servicePhase);
      record({ phase: 'error', ordinal: scenario, error: String(error) });
      save();
    }
  };
  const pending = [...groups];
  try {
    save();
    await Promise.all(
      Array.from({ length: scenarioWorkers }, async () => {
        while (!controller.signal.aborted) {
          const items = pending.shift();
          if (!items) return;
          await runGroup(items);
        }
      }),
    );
  } finally {
    if (values.compact) rmSync(artifacts, { recursive: true, force: true });
  }
  report.sourceUnchanged = before === (await digest());
  const failure = report.sourceUnchanged
    ? report.executionError
    : 'Benchmark source changed during measurement';
  recording.finish(failure || undefined);
  save();
  console.log(output);
  if (!report.sourceUnchanged) throw new Error('Benchmark source changed during measurement');
  if (
    report.executionError ||
    report.results.length !== selected.length ||
    report.results.some((row) => !row.matchesExpectation)
  )
    process.exitCode = 1;
}
