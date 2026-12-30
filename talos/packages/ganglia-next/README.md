# Ganglia Next

Ganglia Next is a framework for real-time motion planning in a known game world. Given a set of available starts and a goal, **find the fastest executable trip you can deliver before the player has to stop waiting**.

Two clocks matter. The player might wait 200 milliseconds for a plan that takes 18 seconds to execute. A solver that spends another 500 milliseconds searching might find a 12-second trip from a more distant teleport. We measure both answers at the time they arrive.

## Who decides what?

| Module | Responsibility | Example decision |
| --- | --- | --- |
| **Kernel** | Execute controls under a specified movement model | Can the character clear this ledge with the remaining stamina? |
| **Solver** | Discover, combine and improve plans | Is it worth searching for a drop from the upper floor? |
| **Harness** | Supply inputs, enforce the experiment protocol, time deliveries and independently score plans | Did the caller receive a legal plan within one second? |

The kernel has independent TypeScript and Rust implementations. The solver chooses which implementation to query during search. The harness fixes one implementation for scoring every entrant in a run, initially Rust. A disagreement between implementations is resolved against the movement rules and a reproducible example.

Two solvers illustrate different design choices. **Local** explores physical windows on demand in TypeScript. **Indexed** builds a regional index and searches it in Rust. Neither representation is required of a new solver.

Indexed divides the world into blocks of five by five tiles with overlapping margins. It stores directed motion options, attachment points, cross-block contacts and conditional actions in compressed files. A query loads a bounded set of blocks and propagates alternatives with different arrival costs, energy, boosts and platform contacts. It can try a local repair or a box layout, then refine a verified incumbent. Resource limits, sampling and a finite number of alternatives per vertex can all miss a feasible route. Inspect the reported attachments, connectivity, replay failures and truncation before interpreting a miss.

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

Preparation may build spatial indexes, movement connections, shortcuts or a reverse search tree for every known collectible. The harness permits target-specific indexes. Declare what they store and how the online query uses them. Do not precompute a table of complete request answers or replay a cache of completed queries.

Report preparation time, peak memory, persistent bytes and loading time. Measure online latency and memory separately. Declare the machine, worker count, cache conditions and resource limits. Expensive preparation is a visible trade-off.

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

Local ranks available origins by estimated travel time and prepares terrain along short corridors. It explores walks, jumps, drops and device transfers from verified contacts, retaining the controls needed to replay each prefix. Wider windows can retry a partial route. The search caps windows and expansions, so it can miss a distant shortcut or detour. It builds no persistent index. Its default backend is TypeScript. Use `--options '{"backend":"rust"}'` for batched kernel calls or `rust-single` to measure the same binding one call at a time.

Export an `Adapter` from [the solver contract](src/solver.ts) as the default export of a TypeScript module and pass its path to `--solver`. The optional `build` method receives a map, a movement profile, a directory and the full offline catalog. It runs in a separate process. The `load` method opens a solver with `solve` and `close`. For each request, `solve` receives the query, scenario conditions, a monotonic deadline and an abort signal. Apply the conditions to local geometry with `snapshot`. Send complete controls with `publish`. Use `partial` for diagnostic progress. Return once the search is exhausted or cancelled. Solvers can call `advance` for prefix validation and `execute` for a complete plan. Only complete plans can score. Start with a tiny world where the expected trip time is known. Send the harness executable controls and verify that it can reproduce the trip without access to solver internals.

### What to run

| Change | Evidence to collect |
| --- | --- |
| During development | Focused tests and the smallest reproducing case. Use Local 50 for quick feedback. |
| Solver PR | Package checks, Local 50, Mechanisms 266 and negative controls, the 128-target Collection sample, and the Navigation set. Compare first delivery, quality, gained and lost cases, and relevant resource costs. |
| New solver or formal baseline | Add the full static census, unlock variants, generated navigation, cold and warm queries, index costs and independent short runs. Sample longer runs at 100 ms, 500 ms, 1 s, 5 s, 30 s and 60 s where available. |
| Kernel change | Run fixed action and plan comparisons in the ordinary test suite. Run seeded differential tests and real-map probes separately for affected rules. Revalidate affected references. |
| Harness change | Use controlled delivery times and known plans. Run an unchanged solver under both protocols to measure the effect of the change. |

Choose diagnostics by failure. Check action discovery for a missing jump, connectivity and loaded coverage for a broken corridor, and kernel microbenchmarks for execution cost. Inspect one case before collecting large traces.

For solver comparisons, hold the world, movement rules, requests, scoring kernel, harness protocol, frozen references and resource conditions fixed. Report trade-offs. Faster first answers, shorter trips and smaller indexes can compete.

### When to open a separate PR

**Review changes to the problem or the meaning of a score separately from solver optimizations.** This includes changes to information access, movement legality, deadlines, validation strictness, reference selection and scoring denominators. An adapter or additional diagnostics can accompany a solver when they leave those rules intact.

Measure the old solver under the new rules first. Then compare both solvers under those rules. Rescore saved plans only when the change could not have affected search or delivery. Otherwise rerun the queries.

## Quick start

Run from this package with Node 24.12 or newer, pnpm and a Rust toolchain supporting edition 2024. The fixed suite needs no map data. It builds the native module before exercising the two kernel implementations. Use `pnpm check` for formatting, lint, types, the default tests and Rust checks. Use `pnpm stress --seed 1 --count 32768` for the separate randomized experiment.

For real workloads set `GANGLIA_PACK` to the scene pack containing `input-index.json` and `routing/`, `GANGLIA_EXTRACTOR` to the compatible noclip checkout, and `GANGLIA_TRAVEL` to the matching `travel-points.json`. The two maps run separately. `GANGLIA_RUNS` defaults to `.local/runs` inside this package. Store results outside solver index directories. Run `pnpm benchmark --help` for input overrides and experiment options.

```sh
pnpm test
pnpm benchmark --list --workload mechanisms --scene map01
pnpm benchmark --solver local --workload local-50
pnpm benchmark --solver indexed --build --scene map02
pnpm benchmark --solver indexed --workload collection --sample development --budget-ms 1000
```

To try a standalone adapter, run `pnpm benchmark --solver ./test/participant.ts --workload local-50 --limit 1`. This test participant attempts a direct walk and can fail on real terrain. A run without a reference library measures completion and delivery times only. The harness can export candidate plans with `--evidence`. Use `--freeze` on independent candidates for the selected workload and `--output` for the resulting library. For multi-source generation, register the time limits and sampling order with [the reference builder](bench/reference.ts). Load the frozen library with `--reference` and write a trial ledger with `--output`. The `--compare` option checks a previous ledger against this run's conditions. A request key binds all candidate starts, including locked starts, player state, conditions, movement rules and the scoring implementation. Changing a price or unlocking another start requires fresh validation.

The two-map study runs one scene at a time using `pnpm study --config FILE --scene MAP --stage STAGE`. Use [the study registration](bench/study.ts) to specify solver modules, index roots, source quotas, memory limits, samples and budgets. Build both indexes before `prepare`, then run `freeze`, `measure`, `compare` and `research`. Only independent offline plans enter the library. Generation checkpoints are resumable and separate from the frozen file. The one-second census supplies the all-unlocked development and holdout subsets. The separate development run with a sixty-second budget provides the time curve. Run `pnpm study --help` to restrict a measurement.

For a local diagnosis, pass `--case ID --inspect view.html` or `--inspect view.png` to the benchmark command. Add `--plan FILE` to show matching controls, their verified trace or the first failure. The HTML is standalone. The PNG renderer uses the existing workspace Playwright dependency and Chrome. A coverage expansion is an independent diagnostic experiment, excluded from the official ledger. The cold mode resets the solver process only. Operating system file caches remain shared.
