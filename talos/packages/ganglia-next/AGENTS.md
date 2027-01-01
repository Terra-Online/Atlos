# Ganglia Next

<!-- start formulation -->
## Problem formulation

This section defines the core model and terminology for the kernel, solvers and
harness. Submit substantive changes to this formulation in a separate PR.

### Motion

Let $W$ be the world geometry and devices, and $\theta$ the movement rules and
physical parameters. State $x$ includes position, velocity, movement mode,
resources and any device state affecting future motion. For control $a$, the
kernel evaluates the partial transition

$$
F_\theta(W,x,a)=(x',\tau,\gamma).
$$

Here $x'$ is the resulting state, $\tau$ the elapsed game time and $\gamma$ the
timed trajectory. Check constraints throughout $\gamma$. Preserve state
across actions. Distinguish physical rejection, missing geometry, unsupported
rules and execution errors. Numerical tolerances for comparing implementations
cannot change legality.

### Request and objective

A request $q$ specifies available starts $S_q=\{(x_i,c_i)\}$, goal predicate
$g_q$ and scenario conditions. Each start has a one-time cost $c_i$ in game
seconds. Collection selects an unlocked start for a target interaction.
Navigation fixes one initial state and a destination.

A plan $\pi$ selects a start, any joint device placement and a sequence of
controls. Let $\Pi_\theta(W,q)$ contain the plans whose replay satisfies the
request. Let $T_{\mathrm{hit}}$ be the first goal satisfaction time along the
trajectory, including within an action. Minimize game time alone.

$$
J(\pi)=c_i+T_{\mathrm{hit}}(\pi),\qquad
J^*(W,\theta,q)=\inf_{\pi\in\Pi_\theta(W,q)} J(\pi).
$$

An empty feasible set gives $+\infty$. A finite search failure leaves feasibility
unknown.

### Information and budgets

A solver may prepare an index $I$ under offline budget $B_{\mathrm{off}}$.
Without preparation, $I$ is empty.
Online search under budget $B_{\mathrm{on}}$ may deliver successive plans.

$$
I=P(W,\theta,C;B_{\mathrm{off}}),\qquad
A(W,\theta,I,q;B_{\mathrm{on}})\to ((t_j,\pi_j))_{j=1}^m.
$$

The public catalog $C$ includes potential starts and known collectible locations.
Preparation may store any data derived from $W,\theta,C$, including complete
routes. Declare what the index stores and how search uses it. Account for the
entire index in preparation and storage costs.

Freeze the index before revealing the selected target, actual unlocks, start
costs, initial state and scenario conditions. Reveal only the current request.
Solvers must not access hidden benchmark data, future requests, private seeds
or reference plans, or carry query answers between independent trials.
Every delivered plan must satisfy the live request under the same deadline
and replay rules, regardless of how it was obtained.

### Delivery and scoring

The harness measures wall time $t_j$ from dispatch to receipt, including
on-demand loading and solver validation. Independently replay controls with a
common scoring kernel. Exclude this replay from solver time and withhold its
results from search. A later timeout preserves earlier valid deliveries.
The best delivered cost at wall-time budget $b$ is

$$
J_A(q,b)=\min\left(\{J(\pi_j)\mid t_j\le b,\ \pi_j\in\Pi_\theta(W,q)\}
\cup\{+\infty\}\right).
$$

For routing requests $Q$ excluding negative controls, let $Q_R$ be the subset
with frozen best-known costs $R(q)$. Each reference is an upper bound
$J^*(W,\theta,q)\le R(q)$.

$$
\mathrm{Completion}(b)=\frac{|\{q\in Q\mid J_A(q,b)<\infty\}|}{|Q|}
$$

$$
\mathrm{Quality}(b,\varepsilon)=
\frac{|\{q\in Q_R\mid J_A(q,b)\le(1+\varepsilon)R(q)\}|}{|Q_R|}.
$$

Report reference coverage $|Q_R|/|Q|$. Keep misses in the relevant denominators.
Report empty denominators as unavailable.
<!-- end formulation -->

<!-- start evaluation -->
## Evaluation protocol

- Generate references offline with a separate, larger budget. [Replay and freeze](bench/reference.ts)
  the cheapest valid candidate per request before comparison. Retain improvements
  for the next reference pool.
- Fix world, movement rules, requests, scoring kernel, protocol, references and
  resource limits across entrants. Report completion and quality at one second
  with $\varepsilon=0.10$, plus coverage. Distinguish a prefix of a longer run
  from a run launched with a shorter deadline.
- Report build time, peak memory, persistent bytes and load time separately from
  online latency and memory. Record hardware, concurrency, cache conditions and
  cancellation tails. Report invalid deliveries, missing inputs and negative
  controls separately.
- Choose tasks for the research question and record their source, seed and selection.
  Collection development samples overlap the census. Do not infer generalization
  from another public catalog target alone. For Navigation, distinguish sampled
  endpoints from requests with verified witnesses.

Changes to scoring, timing, validation, reference selection or workload definitions
that affect comparability require a separate PR from solver changes. Evaluate an
unchanged solver under both protocols first. Reuse recorded plans only if the
change cannot affect search or delivery.
<!-- end evaluation -->

<!-- start development -->
## Development

Use Node 26, the workspace pnpm and Rust with edition 2024 support. Run commands
from this package. `pnpm check` builds the native module and runs fixed checks
without game data.

| Change | Validation |
| --- | --- |
| Solver | Use a minimal reproducer, focused tests and `pnpm check`. Select affected map cases as needed. |
| Kernel | Run `pnpm check`. Compare TypeScript and Rust at action and plan execution. Run `pnpm stress --seed 1 --count 32768` and map probes separately for affected rules. Revalidate affected references. |
| Harness | Check controlled deliveries and known plans. Verify denominators and outcomes against the protocol. |

Implement the [solver adapter](src/solver.ts) and publish complete controls as
soon as available. Apply request conditions during search. Partial results are
diagnostic. Keep harness output outside solver indexes.

For real maps, run `pnpm --dir ../ganglia-data status` to see registered PC
clients, supported builds and cached scenes. To register an installation,
set `GAME_VERSION` to its version and `GANGLIA_CONFIG` to the private noclip
configuration file (absolute gameData path and keys).

```sh
pnpm --dir ../ganglia-data client add "$GAME_VERSION" --config "$GANGLIA_CONFIG"
pnpm --dir ../ganglia-data status
```

Set `GAME` to the value shown after `--game` for a supported build. If several
clients share a version, the command shows the exact build ID. Leave
`GANGLIA_PACK`, `GANGLIA_EXTRACTOR` and `GANGLIA_TRAVEL` unset. The first
run prepares only the selected map. Set `GANGLIA_HOME` to share a store
across checkouts.

The selected catalog and physics stay fixed across toolchain and source
changes. Keep the client registration. Reading a prepared map works without
the installation. Extraction needs the matching installation and Node 26.
Commands can use a single Node 26 distribution in the checkout's
`.local/toolchain/` and report the switch on stderr. Keep the runtime fixed
when comparing timings.

Use `prepare-world --refresh --dry-run` to estimate the space required by
the current build recipe. Remove `--dry-run` to prepare changed stages and
switch after validation. Managed Indexed runs discover existing indexes by
world, catalog, solver and rules. An explicit `--index` takes precedence.
District compatibility is a manual recipe in the [index store](src/indexed/store.ts).
Change it when graph construction, movement semantics or the stored format
become incompatible. Retire any incompatible producer identities at the same
time. Experiments separately bind the actual native build and scoring sources.
Revalidate reference controls when either changes.

```sh
pnpm --dir ../ganglia-data prepare-world --game "$GAME" --scene map01 --dry-run
pnpm benchmark --game "$GAME" --scene map01 --solver local --options '{"backend":"rust"}' --limit 1
```

Indexed `--build` prepares districts and a compact guide to crossings between
them. The guide estimates a corridor for each public anchor and interaction,
including detours around gaps. It orders district reads using current unlocks
and prices. Online search still checks movement and resources and verifies
the route in the requested scene. An existing set of matching districts
can be extended in place with `--build`. Without the guide, loading uses
geometric coverage. Set `--options '{"corridors":false}'` to skip the guide
or `{"corridors":true}` to require it.

Indexed can optionally solve the public collection catalog offline. Add
`--build --options '{"routes":true}'` to an Indexed benchmark command. This
uses existing matching districts or builds them first. It stores one verified
plan and trajectory per solved interaction, using all public teleports at
zero cost. Count all prepared stages in offline time and storage. Use a new
`--index` destination to repeat preparation.

With default settings, both the benchmark and the World server use matching
prepared routes. The recorded teleport must be available, with no cheaper
alternative arrival, and its one-time cost is charged at dispatch. Different
positions, projection ranges, interactions, initial states or scenario rules
can require a fresh search. A prepared route is feasible without a guarantee
of optimality. The benchmark independently replays every delivery. Use
`--options '{"routes":false}'` to measure graph search alone. Custom search
limits also select graph search unless routes are explicitly enabled.

Data commands and the Next research scripts print a terminal summary by
default. Use `pnpm -s <command> --json` in pipelines. For example,
`pnpm -s status --json` in the data package includes full build IDs and cache
keys. Use `--jsonl` with `study` or `probe` to stream individual events.
Benchmark `--output FILE` saves the full report in either display mode.
A timeout can follow a valid delivery. Check the replay verdict separately.

In the data package, `pnpm clean --apply` preserves selected objects unless
you explicitly choose a `--key`. Removing a selected object requires a refresh
before reuse. Use `prepare-world --pin` to protect a pair even after switching.
Inspect `pnpm clean --dry-run` first. Use `--deep` on prepare-world to check whole
files. For optional selective installation, use `pnpm client versions --links FILE`
on a trusted saved launcher response. Only `client install` downloads game files,
with Python 3.10+, the matching response digest and an explicit file list.
See `pnpm benchmark --help` and `pnpm study --help` for [studies](bench/study.ts).

For comparisons, report first delivery, quality, gained and lost cases and resource
costs on the selected requests. Limit claims to measured cases.
Reserve the full two-map study, including the census, generated queries, cold
and warm runs and time curves, for new solvers or formal baselines. Cold runs
restart the solver process and retain OS file caches.
<!-- end development -->
