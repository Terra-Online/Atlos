//! Refine a published incumbent within its prepared physical window.
//! Candidate ordering is heuristic. Only whole-plan execution can improve cost.
use crate::{
    flight::hit,
    geometry::{distance, lerp},
    locomotion::Controls,
    plan_action,
    types::{Point, Query},
};
use ganglia_kernel::{
    Rules,
    execute::{Mode, Outcome, Plan},
    world::World,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

// Bound each strategy independently, including unsuccessful geometric probes.
const MAX_ATTEMPTS: usize = 256;

fn default_shortcuts() -> usize {
    32
}

#[derive(Deserialize)]
pub struct Request {
    query: Query,
    plan: Plan,
    #[serde(default = "default_shortcuts")]
    shortcuts: usize,
    #[serde(default)]
    joins: usize,
    #[serde(default)]
    gaits: usize,
}

#[derive(Default, Serialize)]
struct Stats {
    attempts: usize,
    accepted: usize,
    limited: bool,
}

impl Stats {
    // A successful last probe can also exhaust the useful work. Only
    // report truncation when the budget prevents an actual next attempt.
    fn charge(&mut self, budget: usize) -> bool {
        if self.attempts == budget {
            self.limited = true;
            return false;
        }
        self.attempts += 1;
        true
    }
}

#[derive(Default, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Verification {
    #[default]
    Unverified,
    Verified {
        initial_cost: f64,
        best_cost: f64,
    },
}

#[derive(Serialize)]
struct Failure {
    reason: &'static str,
    index: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    plans: Vec<Plan>,
    verification: Verification,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Failure>,
    shortcuts: Stats,
    joins: Stats,
    gaits: Stats,
    replays: usize,
    cancelled: bool,
}

struct Boundary {
    position: Point,
    elapsed: f64,
}

type Chord = ([u64; 3], [u64; 3], bool);

struct Route {
    plan: Plan,
    cost: f64,
    boundaries: Vec<Boundary>,
    airborne: bool,
}

impl Route {
    fn verified(
        plan: Plan,
        outcome: Outcome,
        incumbent: f64,
        error: &mut Option<Failure>,
    ) -> Option<Self> {
        if let Outcome::Error { reason, index } = outcome {
            *error = Some(Failure { reason, index });
            return None;
        }
        let Outcome::Valid {
            arrival,
            cost,
            steps,
            ..
        } = outcome
        else {
            return None;
        };
        if cost + 1e-9 >= incumbent {
            return None;
        }
        // Intent endpoints can differ from supported feet and the first hit.
        // The model returns one boundary per action even when gait changes
        // produce several playback segments.
        let airborne = steps.last().is_some_and(|s| s.contact == "air");
        let boundaries = std::iter::once(Boundary {
            position: arrival.position,
            elapsed: 0.,
        })
        .chain(steps.into_iter().map(|s| Boundary {
            position: s.position,
            elapsed: s.elapsed,
        }))
        .collect();
        Some(Self {
            plan,
            cost,
            boundaries,
            airborne,
        })
    }

    fn join_target(&self, i: usize) -> Option<(Point, f64)> {
        let pair = self.plan.actions.get(i - 1..=i)?;
        let a = &self.boundaries[i - 1];
        let b = &self.boundaries[i];
        let c = &self.boundaries[i + 1];
        // Move a takeoff back toward its approach or a landing toward the
        // following walk. Device endpoints and steering remain model-bound.
        let flight = |mode| matches!(mode, Mode::Jump | Mode::Drop | Mode::RunOff | Mode::Launch);
        let (mut target, weight) = match (pair[0].mode, pair[1].mode) {
            (Mode::Walk, Mode::Walk) => {
                let before = distance(a.position, b.position);
                let length = before + distance(b.position, c.position);
                let excess = length - distance(a.position, c.position);
                if excess <= 1e-6 {
                    return None;
                }
                (lerp(a.position, c.position, before / length), excess)
            }
            (first, Mode::Walk) if flight(first) => (c.position, distance(b.position, c.position)),
            (Mode::Walk, second) if flight(second) => {
                (a.position, distance(a.position, b.position))
            }
            _ => return None,
        };
        target[1] = b.position[1];
        (distance(target, b.position) > 1e-6).then_some((target, weight))
    }
}

struct Search<'a> {
    best: Route,
    world: &'a World,
    query: &'a Query,
    execute: &'a mut dyn FnMut(&Plan) -> Outcome,
    cancelled: &'a AtomicBool,
    improvements: Vec<Plan>,
    error: Option<Failure>,
    replays: usize,
}

impl Search<'_> {
    fn stopped(&self) -> bool {
        self.error.is_some() || self.cancelled.load(Ordering::Relaxed)
    }

    fn consider(&mut self, mut plan: Plan, stats: &mut Stats) -> bool {
        if self.stopped() {
            return false;
        }
        self.replays += 1;
        let mut proof = (self.execute)(&plan);
        if let Outcome::Rejected {
            reason: "after-goal",
            index,
        } = proof
        {
            // A changed prefix may end the route. Submit that prefix on its
            // own since terminal flight and contact rules can differ.
            if self.stopped() {
                return false;
            }
            plan.actions.truncate(index + 1);
            self.replays += 1;
            proof = (self.execute)(&plan);
        }
        if self.stopped() {
            return false;
        }
        let Some(route) = Route::verified(plan, proof, self.best.cost, &mut self.error) else {
            return false;
        };
        stats.accepted += 1;
        self.improvements.push(route.plan.clone());
        self.best = route;
        true
    }

    fn chord(&self, i: usize, j: usize) -> Chord {
        (
            self.best.boundaries[i].position.map(f64::to_bits),
            self.best.boundaries[j].position.map(f64::to_bits),
            self.best.airborne && j == self.best.plan.actions.len(),
        )
    }

    fn spans(&self, remaining: usize, polish: bool) -> Vec<(usize, usize, f64)> {
        let n = self.best.plan.actions.len();
        let movement = &self.world.physical.locomotion;
        let speed = movement.sprint_speed.unwrap_or(movement.speed);
        let mut spans = Vec::new();
        // Overlapping long windows and every short bend keep enumeration
        // linear in action count. Prioritize time saved over distance alone.
        for width in (2..=n).rev() {
            if width != n && width > 6 && !width.is_power_of_two() {
                continue;
            }
            for i in (0..n - width)
                .step_by((width / 4).max(1))
                .chain([n - width])
            {
                let j = i + width;
                let a = &self.best.boundaries[i];
                let b = &self.best.boundaries[j];
                let duration = b.elapsed - a.elapsed;
                let saving = duration - distance(a.position, b.position) / speed;
                // Look for large detours first, then for expensive local
                // bends. One second of slack keeps tiny steps from winning
                // on percentage alone.
                let score = if polish {
                    saving / (1. + duration)
                } else {
                    saving
                };
                spans.push((i, j, score));
            }
        }
        let order =
            |&(start, end, score): &(usize, usize, f64),
             &(other_start, other_end, other_score): &(usize, usize, f64)| {
                other_score
                    .total_cmp(&score)
                    .then_with(|| (other_end - other_start).cmp(&(end - start)))
                    .then_with(|| start.cmp(&other_start))
            };
        if spans.len() > remaining {
            spans.select_nth_unstable_by(remaining, order);
            spans.truncate(remaining);
        }
        spans.sort_unstable_by(order);
        spans
    }

    fn shortcut(&self, i: usize, j: usize) -> Option<Plan> {
        let a = self.best.boundaries[i].position;
        let b = self.best.boundaries[j].position;
        let old = &self.best.plan.actions[i];
        // An obstacle beyond an early hit need not admit a full walk to b.
        // Probe only the prefix, preserving the heading for exact replay.
        let early_walk = || {
            let goal = self.query.interaction.as_ref()?;
            let (_, entry) = hit(a, b, self.query.goal, goal)?;
            if distance(entry, b) <= 1e-6 {
                return None;
            }
            self.world.walk(a, entry)
        };
        let segment = if self.best.airborne && j == self.best.plan.actions.len() {
            let goal = self.query.interaction.as_ref()?;
            self.world
                .collect(a, self.query.goal, goal)
                .or_else(|| self.world.collect_sprinting(a, self.query.goal, goal))?
        } else if let Some(walk) = early_walk() {
            walk
        } else {
            self.world.action(a, b).or_else(|| {
                self.world
                    .conditional_flights(a, b, &[])
                    .into_iter()
                    .flatten()
                    .find_map(|flight| {
                        flight
                            .variants(&self.world.physical.movement.model, &[])
                            .next()
                    })
            })?
        };
        let controls = Controls {
            // A sprint takeoff must retain the approach's gait. Execution
            // still checks that the approach actually supplied it.
            allow_sprint: old.sprint || segment.required_gait == Some("sprint"),
            allow_dash: old.dash,
        };
        let mut action = plan_action(&segment, controls)?;
        if matches!(action.mode, Mode::Walk) {
            action.to = b;
        }
        let mut plan = self.best.plan.clone();
        plan.actions.splice(i..j, [action]);
        Some(plan)
    }

    fn joins(&mut self, budget: usize) -> Stats {
        let mut stats = Stats::default();
        if budget == 0 || self.stopped() {
            return stats;
        }
        let mut order: Vec<_> = (1..self.best.plan.actions.len())
            .filter_map(|i| self.best.join_target(i).map(|(_, score)| (i, score)))
            .collect();
        order.sort_by(|a, b| b.1.total_cmp(&a.1));
        for level in 0..7 {
            let fraction = 0.5_f64.powi(level);
            for &(i, _) in &order {
                if self.stopped() {
                    return stats;
                }
                let Some((target, _)) = self.best.join_target(i) else {
                    continue;
                };
                if !stats.charge(budget) {
                    return stats;
                }
                let at = self.best.boundaries[i].position;
                let Some(join) = self.world.project(lerp(at, target, fraction), 0.5) else {
                    continue;
                };
                let mut plan = self.best.plan.clone();
                plan.actions[i - 1].to = join;
                plan.actions[i].from = Some(join);
                self.consider(plan, &mut stats);
            }
        }
        stats
    }

    fn gaits(&mut self, budget: usize) -> Stats {
        let mut stats = Stats::default();
        if budget == 0 || self.stopped() {
            return stats;
        }
        let dash = self.world.physical.locomotion.dash.is_some();
        let n = self.best.plan.actions.len();
        // A global change can destroy the approach to a later jump. Also
        // vary individual walks, beginning with the shortest remaining suffix.
        let separate = self
            .best
            .plan
            .actions
            .iter()
            .filter(|a| matches!(a.mode, Mode::Walk))
            .nth(1)
            .is_some();
        let local = (0..if separate { n } else { 0 }).rev().map(|i| i..i + 1);
        for range in std::iter::once(0..n).chain(local) {
            for (sprint, use_dash) in [(true, true), (true, false), (false, false)] {
                if self.stopped() {
                    return stats;
                }
                if use_dash && !dash {
                    continue;
                }
                let Some(actions) = self.best.plan.actions.get(range.clone()) else {
                    continue;
                };
                if !actions.iter().any(|a| {
                    matches!(a.mode, Mode::Walk)
                        && (a.sprint != sprint || (dash && a.dash != use_dash))
                }) {
                    continue;
                }
                if !stats.charge(budget) {
                    return stats;
                }
                let mut plan = self.best.plan.clone();
                for action in &mut plan.actions[range.clone()] {
                    if matches!(action.mode, Mode::Walk) {
                        action.sprint = sprint;
                        action.dash = use_dash;
                    }
                }
                self.consider(plan, &mut stats);
            }
        }
        stats
    }

    fn shortcuts(&mut self, budget: usize, blocked: &mut HashSet<Chord>, polish: bool) -> Stats {
        let mut stats = Stats::default();
        // Cap visits on the first pass to leave room for adjusting
        // junctions. On the last pass spend the remaining probe budget
        // on new chords, looking past known obstructions.
        let mut visits = 0;
        'pass: while budget > 0 && !self.stopped() {
            // Include one more span to distinguish a fully explored bend
            // from a pass cut short by the attempt budget.
            let extra = if polish { blocked.len() } else { 0 };
            for (i, j, _) in self.spans(budget - visits + extra + 1, polish) {
                if self.stopped() || visits == budget {
                    stats.limited = visits == budget;
                    break 'pass;
                }
                let chord = self.chord(i, j);
                if blocked.contains(&chord) {
                    if !polish {
                        visits += 1;
                    }
                    continue;
                }
                visits += 1;
                stats.attempts += 1;
                let Some(plan) = self.shortcut(i, j) else {
                    blocked.insert(chord);
                    continue;
                };
                if self.consider(plan, &mut stats) {
                    continue 'pass;
                }
            }
            break;
        }
        stats
    }
}

pub fn refine(world: &World, rules: Rules, request: &Request, cancelled: &AtomicBool) -> Report {
    if cancelled.load(Ordering::Relaxed) {
        return Report {
            cancelled: true,
            ..Report::default()
        };
    }
    let mut execute = world.replay(&request.query, rules);
    let mut error = None;
    let Some(best) = Route::verified(
        request.plan.clone(),
        execute(&request.plan),
        f64::INFINITY,
        &mut error,
    ) else {
        return Report {
            error,
            replays: 1,
            cancelled: cancelled.load(Ordering::Relaxed),
            ..Report::default()
        };
    };
    let initial_cost = best.cost;
    let layout = world.layout(&request.plan.placements);
    let mut search = Search {
        best,
        world: &layout,
        query: &request.query,
        execute: &mut execute,
        cancelled,
        improvements: Vec::new(),
        error: None,
        replays: 1,
    };
    let budget = request.shortcuts.min(MAX_ATTEMPTS);
    let mut blocked = HashSet::new();
    let mut shortcuts = search.shortcuts(budget, &mut blocked, false);
    let joins = search.joins(request.joins.min(MAX_ATTEMPTS));
    let gaits = search.gaits(request.gaits.min(MAX_ATTEMPTS));
    if shortcuts.attempts < budget
        && (shortcuts.limited || joins.accepted > 0 || gaits.accepted > 0)
    {
        let extra = search.shortcuts(budget - shortcuts.attempts, &mut blocked, true);
        shortcuts.attempts += extra.attempts;
        shortcuts.accepted += extra.accepted;
        shortcuts.limited = extra.limited;
    }
    Report {
        verification: Verification::Verified {
            initial_cost,
            best_cost: search.best.cost,
        },
        error: search.error,
        plans: search.improvements,
        shortcuts,
        joins,
        gaits,
        replays: search.replays,
        cancelled: cancelled.load(Ordering::Relaxed),
    }
}
