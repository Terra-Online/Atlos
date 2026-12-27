//! Search across immutable local graphs. Only controls cross the boundary back
//! to the caller. Estimated durations never authorize or price a route.
use crate::{
    district::{Admission, Choice, District, Link},
    geometry::distance,
    locomotion::{self, Controls, Timeline},
    search::Label,
    types::*,
};
use ganglia_model::{
    Rules,
    execute::{Action, Mode, Plan, Takeoff},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BinaryHeap, HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

type Vertex = (usize, u32);
type Key = [u64; 3];
fn identity(p: Point) -> Key {
    p.map(|v| if v == 0. { 0 } else { v.to_bits() })
}

#[derive(Deserialize)]
pub(super) struct Settings {
    pub locomotion: Locomotion,
    pub devices: Vec<Device>,
    pub rules: Rules,
}

#[derive(Deserialize)]
pub(super) struct Search {
    query: Query,
    limit: usize,
    count: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    plans: Vec<Plan>,
    attached: usize,
    rejected_starts: usize,
    terminals: usize,
    reaching_goal: usize,
    connected_starts: usize,
    expanded: usize,
    conditional: usize,
    resources: usize,
    joins: usize,
    truncated: bool,
}

struct Path<'a> {
    vertex: Vertex,
    source: usize,
    parent: Option<usize>,
    action: Option<Action>,
    clock: Timeline<'a>,
    cost: f64,
}

struct Frontier<'a> {
    paths: Vec<Path<'a>>,
    at: HashMap<Vertex, Vec<usize>>,
    queue: BinaryHeap<Label>,
}

impl<'a> Frontier<'a> {
    fn push(&mut self, path: Path<'a>, estimate: f64) {
        let alternatives = self.at.entry(path.vertex).or_default();
        if alternatives.iter().any(|&i| {
            let old = &self.paths[i];
            old.cost <= path.cost && old.clock.same_resources(&path.clock)
        }) {
            return;
        }
        alternatives.retain(|&i| !self.paths[i].clock.same_resources(&path.clock));
        // Bound the number of incomparable continuations. Keep the fastest
        // arrival and a reserve for a different gait, pickup or stamina state.
        // This is a search budget, never a proof of dominance or impossibility.
        if alternatives.len() >= 4 {
            let best = *alternatives
                .iter()
                .min_by(|&&a, &&b| self.paths[a].cost.total_cmp(&self.paths[b].cost))
                .unwrap();
            let expendable = alternatives
                .iter()
                .enumerate()
                .filter(|(_, i)| **i != best)
                .max_by(|(_, a), (_, b)| self.paths[**a].cost.total_cmp(&self.paths[**b].cost))
                .unwrap()
                .0;
            let prior = &self.paths[alternatives[expendable]];
            if path.cost >= prior.cost
                && !(path.clock.state.energy
                    > alternatives
                        .iter()
                        .map(|&i| self.paths[i].clock.state.energy)
                        .fold(0., f64::max)
                    || (path.clock.sprinting()
                        && !alternatives
                            .iter()
                            .any(|&i| self.paths[i].clock.sprinting()))
                    || (path.clock.active().is_some()
                        && !alternatives
                            .iter()
                            .any(|&i| self.paths[i].clock.active().is_some())))
            {
                return;
            }
            alternatives.swap_remove(expendable);
        }
        let id = self.paths.len();
        alternatives.push(id);
        self.queue.push(Label {
            node: id,
            cost: path.cost + estimate,
        });
        self.paths.push(path);
    }

    fn plan(&self, id: usize, query: &Query, terminal: Option<&Action>) -> Plan {
        let mut actions = Vec::new();
        let mut next = Some(id);
        while let Some(i) = next {
            let path = &self.paths[i];
            actions.extend(path.action.iter().cloned());
            next = path.parent;
        }
        actions.reverse();
        actions.extend(terminal.cloned());
        Plan {
            start: query.starts[self.paths[id].source].id.clone(),
            placements: vec![],
            actions,
        }
    }
}

fn step(graph: &District, edge: &Link, from: Point, to: Point, clock: &Timeline) -> Option<Action> {
    let mut boost = None;
    let (mode, takeoff) = match edge.choice {
        Choice::Walk => (Mode::Walk, None),
        Choice::Jump(gait) => (Mode::Jump, Some(gait)),
        Choice::Drop(gait) => (Mode::Drop, Some(gait)),
        Choice::Special(i) => return Some(graph.special[i as usize].clone()),
        Choice::Conditional(i) => {
            let (mode, requirement) = graph.conditions[i as usize];
            let pickup = if requirement.permits(None) {
                None
            } else {
                let (active, _) = clock.active()?;
                if !requirement.permits(Some(active)) {
                    return None;
                }
                boost = Some(active.id.clone());
                Some(active)
            };
            (
                mode,
                Some(if requirement.sprints(pickup) {
                    Takeoff::Sprint
                } else {
                    Takeoff::Run
                }),
            )
        }
    };
    Some(Action {
        from: Some(from),
        to,
        mode,
        connection: None,
        takeoff,
        control: None,
        boost,
        sprint: true,
        dash: true,
    })
}

// A chord and its nominal duration are enough for a resource *estimate*.
// The caller reconstructs the full geometry and actual pickups independently
// before any route is published.
fn advance<'a>(
    clock: &Timeline<'a>,
    action: &Action,
    from: Point,
    to: Point,
    seconds: f64,
) -> Option<Timeline<'a>> {
    let mut next = clock.branch();
    let mode = match action.mode {
        Mode::Walk => "walk",
        Mode::Jump => "jump",
        Mode::Drop | Mode::RunOff => "drop",
        Mode::Rope | Mode::Ride => "rope",
        Mode::Launch => "launch",
    };
    let boost = if let Some(id) = &action.boost {
        Some(clock.active().filter(|(b, _)| &b.id == id)?.0.clone())
    } else {
        None
    };
    let approx = Segment {
        mode,
        required_gait: matches!(action.takeoff, Some(Takeoff::Sprint)).then_some("sprint"),
        boost,
        points: vec![from, to],
        times: vec![0., seconds],
        connection: None,
        flight: None,
        gait: None,
        traversal: None,
    };
    next.advance(
        &approx,
        Controls {
            allow_sprint: action.sprint,
            allow_dash: action.dash,
        },
    )?;
    next.segments = Vec::new();
    Some(next)
}

impl District {
    pub(super) fn validate(&self) -> Result<(), String> {
        let n = self.nodes.len();
        let bad = |i: &u32| *i as usize >= n;
        if self.outgoing.len() != n
            || self.seams.iter().any(bad)
            || self
                .entrances
                .iter()
                .any(|e| matches!(e.contact,Admission::Attached(i) if bad(&i)))
            || self
                .targets
                .iter()
                .any(|t| t.nodes.iter().any(bad) || t.flights.iter().any(|(i, _, _)| bad(i)))
            || self.outgoing.iter().flatten().any(|e| {
                bad(&e.to)
                    || !e.seconds.is_finite()
                    || e.seconds < 0.
                    || match e.choice {
                        Choice::Special(i) => i as usize >= self.special.len(),
                        Choice::Conditional(i) => i as usize >= self.conditions.len(),
                        _ => false,
                    }
            })
        {
            return Err("Invalid district references".into());
        }
        Ok(())
    }
}

type Seams = HashMap<Key, Vec<Vertex>>;
type Goals = HashMap<Vertex, Vec<Option<Action>>>;

// Reverse costs are a guide, not a lower bound. They deliberately include
// conditional edges even when no current source can activate the boost.
// Infinity therefore rules out a walk on this loaded graph only.
fn guide(
    graphs: &[Arc<District>],
    seams: &Seams,
    goals: &Goals,
    cancelled: &AtomicBool,
) -> Result<Vec<Vec<f64>>, String> {
    let mut costs: Vec<_> = graphs
        .iter()
        .map(|g| vec![f64::INFINITY; g.nodes.len()])
        .collect();
    let stride = graphs
        .iter()
        .map(|g| g.nodes.len())
        .max()
        .unwrap_or(0)
        .max(1);
    let mut queue = BinaryHeap::new();
    let relax =
        |costs: &mut [Vec<f64>], queue: &mut BinaryHeap<Label>, (block, i): Vertex, cost: f64| {
            let best = &mut costs[block][i as usize];
            if cost < *best {
                *best = cost;
                queue.push(Label {
                    cost,
                    node: block * stride + i as usize,
                });
            }
        };
    for &key in goals.keys() {
        relax(&mut costs, &mut queue, key, 0.)
    }
    while let Some(Label { node, cost }) = queue.pop() {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Regional query cancelled".into());
        }
        let (block, i) = (node / stride, node % stride);
        if cost > costs[block][i] {
            continue;
        }
        let graph = &graphs[block];
        let incoming = graph.reverse.get_or_init(|| {
            let mut edges = vec![Vec::new(); graph.nodes.len()];
            for (from, row) in graph.outgoing.iter().enumerate() {
                for link in row {
                    edges[link.to as usize].push((from as u32, link.seconds));
                }
            }
            edges
        });
        for &(from, seconds) in &incoming[i] {
            relax(&mut costs, &mut queue, (block, from), cost + seconds as f64);
        }
        if let Some(peers) = seams.get(&identity(graph.nodes[i])) {
            for &peer in peers {
                if peer.0 != block {
                    relax(&mut costs, &mut queue, peer, cost);
                }
            }
        }
    }
    Ok(costs)
}

fn nearby(graphs: &[Arc<District>], position: Point) -> Vec<(Vertex, Point)> {
    let mut points = Vec::new();
    for (block, g) in graphs.iter().enumerate() {
        for (i, &p) in g.nodes.iter().enumerate() {
            let d = distance(p, position);
            if d <= crate::backbone::LOCAL_EDGE_RANGE {
                points.push((d, (block, i as u32), p));
            }
        }
    }
    points.sort_by(|a, b| a.0.total_cmp(&b.0));
    points
        .into_iter()
        .take(24)
        .map(|(_, v, p)| (v, p))
        .collect()
}

fn connector(world: &crate::world::World, from: Point, to: Point) -> Option<(Option<Action>, f64)> {
    if distance(from, to) <= 1e-6 {
        return Some((None, 0.));
    }
    let action = world.action(from, to)?;
    let controls = Controls {
        allow_dash: true,
        allow_sprint: true,
    };
    Some((Some(crate::plan_action(&action, controls)?), action.cost()))
}

pub(super) fn search(
    graphs: &[Arc<District>],
    settings: &Settings,
    request: &Search,
    access: Option<&crate::world::World>,
    cancelled: &AtomicBool,
) -> Result<Report, String> {
    let query = &request.query;
    let mut report = Report::default();
    let mut seams = Seams::new();
    let mut goals = Goals::new();
    let mut frontier = Frontier {
        paths: Vec::new(),
        at: HashMap::new(),
        queue: BinaryHeap::new(),
    };
    let mut attached = HashSet::new();
    let mut rejected = HashSet::new();
    let template = Timeline::from_sources(&settings.locomotion, &settings.devices, settings.rules);
    for (block, g) in graphs.iter().enumerate() {
        for e in &g.entrances {
            let Some((source, arrival)) = query.starts.iter().enumerate().find(|(_, a)| {
                a.id == e.anchor.id
                    && a.position == e.anchor.position
                    && a.ground_range == e.anchor.ground_range
                    && a.state == "available"
                    && a.cost >= 0.
            }) else {
                continue;
            };
            let Admission::Attached(node) = e.contact else {
                rejected.insert(source);
                continue;
            };
            let feet = g.nodes[node as usize];
            let mut clock = template.branch();
            clock.enter(feet);
            frontier.push(
                Path {
                    vertex: (block, node),
                    source,
                    parent: None,
                    action: None,
                    clock,
                    cost: arrival.cost,
                },
                0.,
            );
            attached.insert(source);
        }
        for target in &g.targets {
            if target.position != query.goal
                || Some(&target.interaction) != query.interaction.as_ref()
            {
                continue;
            }
            for &node in &target.nodes {
                goals.entry((block, node)).or_default().push(None)
            }
            for (node, action, _) in &target.flights {
                goals
                    .entry((block, *node))
                    .or_default()
                    .push(Some(action.clone()))
            }
        }
        if graphs.len() > 1 {
            for &i in &g.seams {
                seams
                    .entry(identity(g.nodes[i as usize]))
                    .or_default()
                    .push((block, i))
            }
        }
    }
    // Arbitrary coordinates are revealed online. Attach them with the same
    // standing and directed action checks used to build local graph edges.
    if let Some(world) = access {
        let endpoints = world.goals(query);
        if goals.is_empty() {
            for &end in endpoints.iter().take(8) {
                for (v, p) in nearby(graphs, end) {
                    if let Some((action, _)) = connector(world, p, end) {
                        goals.entry(v).or_default().push(action);
                    }
                }
            }
        }
        for (source, arrival) in query.starts.iter().enumerate() {
            if attached.contains(&source) || arrival.state != "available" {
                continue;
            }
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            let Ok(feet) = world.arrival(arrival) else {
                continue;
            };
            let mut start = template.branch();
            start.enter(feet);
            for (vertex, p) in nearby(graphs, feet) {
                let Some((action, seconds)) = connector(world, feet, p) else {
                    continue;
                };
                let clock = if let Some(a) = &action {
                    let Some(clock) = advance(&start, a, feet, p, seconds) else {
                        continue;
                    };
                    clock
                } else {
                    start.branch()
                };
                let cost = arrival.cost + clock.elapsed;
                frontier.push(
                    Path {
                        vertex,
                        source,
                        parent: None,
                        action,
                        clock,
                        cost,
                    },
                    0.,
                );
                attached.insert(source);
            }
            for &end in endpoints.iter().take(8) {
                if distance(feet, end) <= crate::backbone::LOCAL_EDGE_RANGE
                    && let Some((action, _)) = connector(world, feet, end)
                {
                    report.plans.push(Plan {
                        start: arrival.id.clone(),
                        placements: vec![],
                        actions: action.into_iter().collect(),
                    });
                    break;
                }
            }
        }
    }
    report.attached = attached.len();
    report.rejected_starts = rejected.difference(&attached).count();
    report.terminals = goals.len();
    if goals.is_empty() || frontier.queue.is_empty() {
        return Ok(report);
    }
    let reverse = guide(graphs, &seams, &goals, cancelled)?;
    let remaining = |(block, i): Vertex| reverse[block][i as usize];
    report.reaching_goal = reverse.iter().flatten().filter(|c| c.is_finite()).count();
    let mut connected = HashSet::new();
    frontier.queue = frontier
        .queue
        .drain()
        .filter_map(|mut item| {
            let start = &frontier.paths[item.node];
            item.cost += remaining(start.vertex);
            if !item.cost.is_finite() {
                return None;
            }
            connected.insert(start.source);
            Some(item)
        })
        .collect();
    report.connected_starts = connected.len();
    let mut used = HashSet::new();
    while let Some(Label { node: id, .. }) = frontier.queue.pop() {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Regional query cancelled".into());
        }
        let current = &frontier.paths[id];
        let (block, node) = current.vertex;
        if !frontier.at[&current.vertex].contains(&id) {
            continue;
        }
        if report.expanded >= request.limit
            || frontier.paths.len() >= request.limit.saturating_mul(6)
        {
            report.truncated = true;
            break;
        }
        report.expanded += 1;
        let graph = &graphs[block];
        let p = graph.nodes[node as usize];
        if let Some(terminals) = goals.get(&current.vertex) {
            for terminal in terminals {
                let plan = frontier.plan(id, query, terminal.as_ref());
                if used.insert(serde_json::to_vec(&plan).map_err(|e| e.to_string())?) {
                    report.plans.push(plan);
                    if report.plans.len() >= request.count {
                        return Ok(report);
                    }
                }
            }
            continue;
        }
        let source = current.source;
        if let Some(peers) = seams.get(&identity(p)) {
            for &vertex in peers {
                if vertex.0 == block {
                    continue;
                }
                let current = &frontier.paths[id];
                if current.action.is_none() && current.parent.is_some() {
                    continue;
                }
                let path = Path {
                    vertex,
                    source,
                    parent: Some(id),
                    action: None,
                    clock: current.clock.branch(),
                    cost: current.cost,
                };
                frontier.push(path, remaining(vertex));
                report.joins += 1;
            }
        }
        for edge in &graph.outgoing[node as usize] {
            let vertex = (block, edge.to);
            if !remaining(vertex).is_finite() {
                continue;
            }
            let to = graph.nodes[edge.to as usize];
            let Some(action) = step(graph, edge, p, to, &frontier.paths[id].clock) else {
                report.conditional += 1;
                continue;
            };
            let Some(clock) = advance(
                &frontier.paths[id].clock,
                &action,
                p,
                to,
                edge.seconds as f64,
            ) else {
                report.resources += 1;
                continue;
            };
            let cost = query.starts[source].cost + clock.elapsed;
            frontier.push(
                Path {
                    vertex,
                    source,
                    parent: Some(id),
                    action: Some(action),
                    clock,
                    cost,
                },
                remaining(vertex),
            );
        }
    }
    Ok(report)
}

pub(super) fn validate(settings: &Settings) -> Result<(), String> {
    locomotion::validate(&settings.locomotion)
}
