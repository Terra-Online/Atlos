# Mechanism cases

[The suite](suite.json) binds queries to scenario setup, source geometry,
training and mechanism assertions. Use Node 26. Run commands from
`talos/packages/ganglia` unless specified otherwise.

## Scene packs

Reuse a matching pack for both solvers and all comparison runs. Match the game
build, extractor, movement profile, progression and physical coverage. A new
export needs its own source binding even if the coordinates match. Keep game
assets, keys and private configuration local.

To prepare a pack from the repository root, set `GANGLIA_CONFIG` to the private
configuration path. Choose a new output directory. Add `--plan` to check paths
without reading game data or writing outputs.

```sh
pnpm --dir talos/packages/ganglia benchmark:prepare-mechanisms \
  --config "$GANGLIA_CONFIG" --extractor "$PWD/talos/integrations/noclip/source" \
  --output "$PWD/.local/data/mechanisms-266-pack"
```

The pack root contains `input-index.json` and the scene directories. Frozen
windows use the declared region bounds. Dynamic corridors use exported coverage.
The loader memory budget is shared across workers and excludes solver memory.

## Run selected cases

```sh
pnpm benchmark:mechanisms --ids 121-0lgj7hC \
  --output ../../../.local/research/ganglia-121.json
```

Use a fresh report path. The default is TypeScript v1. Add `--adapter ganglia-v2`
for Rust. Omitting `--ids` measures the whole suite. Filtering preserves scenario
training. Use the mechanism runner to retain setup and assertions. A plain query
array loses both.

Match `GANGLIA_BENCHMARK_QUERY_CUTOFF_MS` and include cancellation tails in
timeout measurements. Compare matching reports with `pnpm benchmark:report`.
For v2 inspection, set `GANGLIA_V2_INSPECT_BOUNDS` to a JSON array of world-space
`{min, max}` windows and pass the case artifact to [the viewer](../../../scripts/inspect/view.ts).

## Physical diagnostics

The [diagnostic runner](../../mechanism-run.ts) needs inputs beyond the scene
pack. Resolve `exports/` and `retained/` through `--exports` and `--retained`.
Use `--audit` to check paths and setup only.

- Frozen cases require the exact ground and collision files specified by the
  suite and any retained request it references.
- Expandable cases need matching scene inputs under `<scene-data-root>/<caseId>/routing/`.

Use `--device-exports` only for an explicit change of device source. For expandable
cases, the routing and override paths must resolve to the same device file.

## Maintain the suite

- Preserve case IDs, point tokens and selection provenance. A changed query,
  setup, source or scoring rule needs a new workload revision and binding.
  Keep development controls separate from holdouts.
- Add a case to the scenario with matching world setup. Include its ID in
  `training` only if the scenario should train on it. After editing the
  [runtime schema](../../mechanisms/suite-schema.ts), regenerate the
  [editor schema](suite.schema.json) with `pnpm benchmark:mechanism-schema`.
- Apply merged locomotion settings before preparation. Preserve start states
  and costs, contact support, interaction volumes, facing and airborne rules.
  Waypoints guide discovery without imposing visits. Reject unsupported setups.
- Judge complete timed arrival and mechanism use independently. Keep valid
  detours. Report partials, timeouts and physical failures separately.
- Preserve source collisions and box activity ranges. Multi-box credit requires
  one joint placement and observed use of every counted box. A conveyor contact
  pose may vary if it supports the complete contact run.
- Waterwheels require a traversable circular domain with entry and obstacle
  checks. A terminal pose alone is insufficient. Phase and waiting are excluded.
