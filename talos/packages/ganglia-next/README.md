# Ganglia Next

Ganglia Next is the framework for developing and evaluating new real-time motion planners in Atlos. Given a known world, a set of available starts and a goal, **find the fastest executable trip you can deliver before the player has to stop waiting**.

Two clocks matter. The player might wait 200 milliseconds for a plan that takes 18 seconds to execute. A solver that spends another 500 milliseconds searching might find a 12-second trip from a more distant teleport. We measure both answers at the time they arrive.

## Quick start

Use Node 26, the workspace's pinned pnpm and a Rust toolchain supporting edition 2024. After installing the Talos workspace, run from the Atlos root.

```sh
cd talos/packages/ganglia-next
pnpm check
```

This builds the native module and runs the fixed suite without game data. See [what to run](#what-to-run) for a change or [real-map runs](#real-map-runs) for benchmarks.

## Who decides what?

| Module | Responsibility | Example decision |
| --- | --- | --- |
| **Kernel** | Execute controls under a specified movement model | Can the character clear this ledge with the remaining stamina? |
| **Solver** | Discover, combine and improve plans | Is it worth searching for a drop from the upper floor? |
| **Harness** | Supply requests, time deliveries and independently score plans | Did the caller receive a legal plan within one second? |

The kernel has independent TypeScript and Rust implementations. A solver chooses its search backend. The harness fixes one scoring backend for all entrants, initially Rust. Resolve disagreements by replaying the same controls against the movement rules.

- [Indexed](src/indexed/index.ts) builds compressed districts with overlapping margins. Its Rust search loads a bounded corridor and considers different costs, resources and platform contacts at each vertex. Limited coverage or pruning can hide a connection.
- [Local](src/local/index.ts) builds corridors on demand in TypeScript. It explores from verified contacts and can replay a prefix in a wider window. It has no persistent index. Its window and expansion limits can miss a distant shortcut. The default kernel is TypeScript. Use `--options '{"backend":"rust"}'` for batched calls or `rust-single` for individual calls.

## The planning problem

### World and movement

The world $W$ contains geometry, devices, potential starts and a catalog of known interactions. A movement profile $\theta$ specifies the character's physical parameters and the rules for applying them.

For example, a profile can limit step height to 0.30 m and measure the rise between supporting surfaces. The height is a parameter. The choice of surfaces is a rule. The numerical tolerance used to compare two implementations cannot turn a rejected step into an accepted one.

A state $x$ includes position, velocity, movement mode, resources and relevant device state. Include everything that can affect what happens next. Two arrivals at the same position can have different futures if only one has enough stamina to jump.

Given a state and a control $a$, the kernel evaluates

$$
F_\theta(W,x,a) = (x',\tau,\gamma).
$$

A successful transition produces the next state, elapsed game time and a trajectory with timed events. The trajectory matters. A character may collect an item halfway through a jump or lose a speed boost before landing. Collision and resource checks apply throughout the motion.

An illegal action is a physical rejection. Missing geometry, an unsupported rule and an execution error have distinct outcomes. None proves that the destination is unreachable.

### Requests and plans

A request $q=(S_q,g_q)$ provides available starts $S_q=\{(x_i,c_i)\}$ and a goal condition $g_q$. Each start has an initial state and a one-time cost in game seconds.

- **Collection** asks the solver to choose among unlocked teleports and reach a valid interaction with a collectible. The closest teleport may be on the wrong floor.
- **Navigation** supplies one player state and a destination. A route down a cliff says little about the return trip.

A plan $\pi=(i,a_1,\ldots,a_k)$ chooses a start and specifies controls, including any device and placement choices. The kernel replays them from $x_i$, carrying the actual state across action boundaries. A polyline and a claimed cost are insufficient to reproduce a plan.

Let $\Pi_\theta(W,q)$ contain the legal plans that satisfy the request. For a plan in this set, let $T_{\mathrm{hit}}$ be the first time the goal is satisfied during execution. The objective is

$$
J(\pi)=c_i+T_{\mathrm{hit}}(\pi),
\qquad
J^*(W,\theta,q)=\inf_{\pi\in\Pi_\theta(W,q)}J(\pi).
$$

The infimum of an empty set is $+\infty$. A finite search that returns no plan leaves this value unknown. The objective excludes input difficulty and tolerance to player error.

## What a solver may know

A solver consists of optional preparation $I=P(W,\theta;B_{\mathrm{off}})$ and an online search that receives $W,\theta,I,q$ and an online budget $B_{\mathrm{on}}$. A solver without preparation starts with an empty index.

| Information | During preparation | During a query |
| --- | --- | --- |
| World, movement profile, all potential teleports and known collectible locations | Available | Available |
| Selected goal, actual unlocks, start costs and initial player state | Hidden | Available for this query |
| Future requests, hidden generation seeds and reference plans | Hidden | Hidden |

Preparation may build shortcuts or a reverse search tree for every known collectible. Declare what the index stores and how online search uses it. Do not precompute a table of complete request answers or replay a cache of completed queries.

Report preparation time, peak memory, persistent bytes and loading time. Measure online latency and memory separately. Declare the machine, worker count, cache conditions and resource limits.

To test generalization, freeze the index before revealing **unseen queries**. These can vary the starting pose, available teleports, resources or goal region. Report them separately from ordinary collection. Choosing another item from the known catalog alone does not test an unseen destination.

## How scoring works

### Delivery deadlines

A solver may publish one plan or a sequence of improvements. The harness records each complete plan $\pi_j$ at wall time $t_j$ when the caller receives it, measured from dispatch. On-demand loading, solver-side validation and delivery count toward the deadline. Independent scoring replay is timed separately and never feeds hints back to the solver.

For a fixed run, the best delivered cost by time $b$ is

$$
J_S(q,b)=\min\left(\{J(\pi_j)\mid t_j\le b,\ \pi_j\in\Pi_\theta(W,q)\}\cup\{+\infty\}\right).
$$

In the opening example the score is 18 game seconds at 500 ms and 12 at one second. If search subsequently times out, both deliveries stand. Record the search outcome and cancellation delay separately. A one-second prefix of a long search and a search launched with a one-second deadline are distinct experiments.

### References and metrics

The harness builds a **best-known solution (BKS)** pool offline with a separate, larger budget. It can combine plans from multiple solvers, research runs and independently supplied controls. Replay each plan under the exact world, rules and request. Freeze the cheapest valid cost $R(q)$ for each covered request before timing any entrant.

A valid reference gives an upper bound $J^*\le R(q)$. A solver can beat it. Keep that improvement for the next reference pool so every entrant faces the same threshold.

For a fixed set of routing requests $Q$ and its subset $Q_R$ with frozen references, report

$$
\mathrm{Completion}(b)=
\frac{|\{q\in Q\mid J_S(q,b)<\infty\}|}{|Q|}
$$

$$
\mathrm{Quality}(b,\varepsilon)=
\frac{|\{q\in Q_R\mid J_S(q,b)\le(1+\varepsilon)R(q)\}|}{|Q_R|}.
$$

Lead with completion at one second, quality within 10% at one second, and reference coverage $|Q_R|/|Q|$. A missed request with a reference counts against quality. A request without one still counts toward completion. Report an empty denominator as unavailable. Report invalid deliveries, missing inputs and negative controls separately.

### Workloads

| Workload | What it reveals |
| --- | --- |
| **Collection** | Choosing a start for real targets. Report the static census, development sample and holdout separately. Test all teleports, added bases, half unlocked, three unlocked, one unlocked and nearest disabled. |
| **Navigation** | Directed travel from a fixed position. Separate open-world attempts, verified reachable cases and generated requests. The 14 long-range and detour requests are part of the 76-case set. |
| **Mechanisms** | Translate the 266 scenarios and retain their constraints. Score arrival and observed device use separately. A valid detour can reach the goal without demonstrating the intended mechanic. |
| **Local 50** | A quick check of short trips across difficult terrain for any solver. |

## Developing a solver

Export an [`Adapter`](src/solver.ts) as the default export of a TypeScript module. Try the [minimal participant](test/participant.ts) with `--solver ./test/participant.ts`.

1. Optionally `build` an index in a separate process from the map, movement profile and offline catalog.
2. In `load`, open the resources shared across requests. Release them in `close`.
3. In `solve`, apply the request conditions with `snapshot`. Use `advance` to validate prefixes and `execute` to check full plans. Respect the deadline and abort signal.
4. Call `publish` as soon as a complete plan is available. Use `partial` for diagnostics. First verify on a small world with a known cost that the harness can reproduce the trip from controls alone.

### What to run

| Change | Evidence to collect |
| --- | --- |
| Routine solver change | Run focused tests and `pnpm check`. For a map-specific issue, reproduce the affected cases. Local 50 gives quick feedback on real terrain. |
| General solver comparison | Use Local 50, Mechanisms 266 and negative controls, the 128-target Collection sample, and the Navigation set. Compare first delivery, quality, gained and lost cases, and relevant resource costs. |
| New solver or formal baseline | Add the full static census, unlock variants, generated navigation, cold and warm queries, index costs and independent short runs. Sample longer runs at 100 ms, 500 ms, 1 s, 5 s, 30 s and 60 s where available. |
| Kernel change | Run `pnpm check` for fixed action and plan comparisons. For affected rules, add `pnpm stress --seed 1 --count 32768`, real-map probes and reference revalidation. |
| Harness change | Use controlled delivery times and known plans. Run an unchanged solver under both protocols to measure the effect of the change. |

Limit conclusions to the cases measured. Reserve the full two-map study for a new solver or formal baseline. Reuse compatible indexes and frozen references.

For solver comparisons, hold the world, movement rules, requests, scoring kernel, harness protocol, frozen references and resource conditions fixed.

### When to open a separate PR

**Review changes to the problem or the meaning of a score separately from solver optimizations.** This includes changes to information access, movement legality, deadlines, validation strictness, reference selection and scoring denominators. An adapter or additional diagnostics can accompany a solver when they leave those rules intact.

Measure the old solver under the new rules first. Then compare both solvers under those rules. Rescore saved plans only when the change could not have affected search or delivery. Otherwise rerun the queries.

## Real-map runs

Set `GANGLIA_PACK` to an existing [scene pack](../ganglia/bench/scenes/mechanisms/README.md#generate-service-inputs) containing `input-index.json` and `routing/`, `GANGLIA_EXTRACTOR` to the compatible noclip checkout and `GANGLIA_TRAVEL` to the matching `travel-points.json`. Keep results outside index directories. `GANGLIA_RUNS` defaults to `.local/runs` in this package.

```sh
pnpm benchmark --list --workload mechanisms --scene map01
pnpm benchmark --solver local --workload local-50
# Build once per map. Skip this step if a compatible index exists.
pnpm benchmark --solver indexed --build --scene map02
pnpm benchmark --solver indexed --scene map02 --workload collection --sample development --budget-ms 1000
```

- **Diagnose one case.** Pass `--case ID --inspect view.html` and optionally `--plan FILE` for verified controls or the first failure. PNG output requires Playwright and Chrome. See `pnpm benchmark --help` for discovery, connectivity and cache experiments. Coverage expansion stays separate from official scores. Cold runs reset the solver process only.
- **Compare runs.** Use `--output` for the trial ledger and `--evidence` for candidate plans. Use `--freeze` on independent candidates with `--output` to save a reference library. Supply it via `--reference` for quality scores. `--compare` checks a previous ledger against the current conditions. A change to unlocks, prices or initial state requires fresh validation.
- **Establish a baseline.** Register solver modules, index roots, quotas, samples and budgets in a [study config](bench/study.ts). Run `pnpm study --config FILE --scene MAP --stage STAGE` per map. Build indexes before `prepare`, then run `freeze`, `measure`, `compare` and `research`. The one-second census includes development and holdout. A separate 60-second development run supplies the time curve. See `pnpm study --help` for selecting a subset.
