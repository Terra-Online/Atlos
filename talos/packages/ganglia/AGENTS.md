# Ganglia v1 and v2

These rules cover changes in `talos/packages/ganglia`, the solver package used by World.
Maintain noclip adapters and renderer extensions in `talos/integrations/noclip` patches.
The `.cache/noclip` tree is generated.

## Code changes

Start with the smallest reproducer. Before merging, run the checks for the
affected implementation from this package using Node 26.

| Implementation | Checks |
| --- | --- |
| v1 TypeScript | `pnpm check` |
| v2 Rust | `pnpm rust:v2:build`, `pnpm rust:v2:test`, `node --test test/rust/v2*.test.ts` |

## Optional benchmarks

Use [selected mechanism cases](bench/scenes/mechanisms/README.md#choose-the-runner)
when a real map is needed to reproduce a problem. Reserve full runs for an explicit
baseline or a question that needs the whole workload.

For performance claims, compare matching inputs, settings, cutoffs and resources.
Report the measured scope, gained and lost cases, route costs and timings.
Investigate regressions and repeat only where noise could change the conclusion.
