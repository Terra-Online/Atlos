# Ganglia Next

Ganglia Next is Atlos's framework for developing and evaluating real-time route
planners. The objective is to minimize in-game travel time within an online
search budget. A request can specify a fixed starting state or a choice of
unlocked teleports for reaching a collectible.

The motion kernel validates actions. Solvers propose plans. The evaluation
harness times delivery and independently replays each plan. [Local](src/local/index.ts)
searches on demand in TypeScript. [Indexed](src/indexed/index.ts) searches a
precomputed regional index in Rust.

[Problem formulation](AGENTS.md#problem-formulation) ·
[Evaluation protocol](AGENTS.md#evaluation-protocol) ·
[Development](AGENTS.md#development)
