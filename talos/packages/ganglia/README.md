# Ganglia

**Ganglia v1 and v2 are being phased out.** Develop new solvers, movement models
and benchmarks in [Ganglia Next](../ganglia-next/README.md).

We maintain this package for World's route planner and for the scene loaders,
geometry utilities and benchmark inputs that Ganglia Next reuses.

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

See [package exports](package.json) for supported entry points. Atlos consumes this
editable workspace package; generated noclip source is maintained through Atlos's
integration patches.

## Development

Install dependencies from the Talos workspace. Follow the [v1/v2 checks](AGENTS.md)
for the implementation you change. Keep private inputs and reports in the
repository's ignored `.local/` directory or a verified external location.
