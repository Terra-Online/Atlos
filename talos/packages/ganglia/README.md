# Ganglia

Ganglia is an experimental route solver for Open Endfield Map. Atlos owns game-data
adaptation and visualization; Ganglia owns route feasibility, search and movement
scheduling.

**License notice:** current project-owned releases use the custom [Ganglia Source-Available
License](LICENSE), which excludes zmdmap.com, fz.wiki and the related operators and projects
defined there. For eligible recipients, it incorporates AGPL 3.0 copyleft obligations,
including the modified-version network source offer. Read the complete license before use.

## Solver interface

Choose an algorithm and its fixed policy when preparing a solver. Scene resources
and movement facts must belong to the same immutable game snapshot. Queries supply
starts, a goal and optional interaction conditions or discovery waypoints.

```ts
import {
  gangliaV1Defaults,
  prepareRouteSolver,
} from '@opendfieldmap/ganglia';

const solver = await prepareRouteSolver(
  { ...gangliaV1Defaults, maxCandidates: 4000 },
  { kind: 'scene', scene, resources, locomotion },
);
try {
  const results = await solver.solveBatch(queries);
} finally {
  await solver.close();
}
```

The factory also accepts prepared physical or surface inputs. Configuration fields,
units and policy constraints are defined in [GangliaV1Config](src/solver/ganglia-v1.ts).
The same policy applies to every query and batch lane. A result can contain a
complete route or a partial approach. If the search reaches its budget, further
search may find a route or improve the returned route.

See [package exports](package.json) for supported entry points. The
[World route adapters](../../apps/world/dev/routing) consume this workspace
package. The [World packer](../world-packer/src/game/physical-input.ts)
owns the physical extractor used by World and the benchmark tools.

## Development

From `talos/`, install with the pinned package manager and run the solver checks.

```bash
pnpm install --frozen-lockfile
pnpm --filter @opendfieldmap/ganglia check
```

For benchmark commands, input bindings and acceptance gates, read
[AGENTS.md](AGENTS.md). Keep private data and generated evidence in Atlos's ignored
root `.local/`, or select verified external inputs explicitly.
