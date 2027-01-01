//! Search across immutable local graphs. Only controls cross the boundary back
//! to the caller. Estimated durations never authorize or price a route.
pub mod corridors;
mod placement;
mod repair;
use crate::{
    Label,
    district::{Admission, BASE, Choice, District, Pose, Trace, Transition, transitions},
    geometry::distance,
    locomotion::{self, Controls, Timeline},
    types::*,
};
use ganglia_kernel::{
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
pub struct Settings {
    pub locomotion: Locomotion,
    pub devices: Vec<Device>,
    pub rules: Rules,
}

#[derive(Deserialize)]
pub struct Search {
    query: Query,
    limit: usize,
    count: usize,
    #[serde(default)]
    probe: usize,
    #[serde(default)]
    overlap: bool,
    #[serde(default)]
    avoid: Vec<Point>,
    #[serde(default)]
    gaps: Vec<repair::Gap>,
    #[serde(default)]
    layouts: usize,
    movable: Option<Vec<String>>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    plans: Vec<Plan>,
    gaps: Vec<repair::Gap>,
    bridges: usize,
    layouts: usize,
    valid_layouts: usize,
    roof_launches: usize,
    roof_goals: usize,
    forward_nodes: usize,
    ordinary_path: Option<bool>,
    attached: usize,
    rejected_starts: usize,
    missing_starts: usize,
    unattached_starts: usize,
    limited: bool,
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
    // A boosted trajectory and an ordinary one can have identical clocks
    // yet different replay outcomes. Retain the fork through later seams.
    boosted_from: Option<(usize, bool)>,
    pose: Option<Pose>,
    vertex: Vertex,
    source: usize,
    parent: Option<usize>,
    action: Option<Action>,
    clock: Timeline<'a>,
    cost: f64,
}

impl Path<'_> {
    fn same_state(&self, other: &Self) -> bool {
        self.source == other.source
            && self.pose == other.pose
            && self.boosted_from == other.boosted_from
            && self.clock.same_resources(&other.clock)
    }
}

#[derive(Default)]
struct Visits {
    labels: Vec<usize>,
    expanded: usize,
}

struct Frontier<'a> {
    paths: Vec<Path<'a>>,
    at: HashMap<Vertex, Visits>,
    queue: BinaryHeap<Label>,
}

impl<'a> Frontier<'a> {
    fn push(&mut self, path: Path<'a>, estimate: f64, report: &mut Report) {
        let visits = self.at.entry(path.vertex).or_default();
        let alternatives = &mut visits.labels;
        if alternatives.iter().any(|&i| {
            let old = &self.paths[i];
            old.cost <= path.cost && old.same_state(&path)
        }) {
            return;
        }
        alternatives.retain(|&i| !self.paths[i].same_state(&path));
        // This is a budget, never dominance. Keep the fastest arrival and
        // reserve room for a continuation only a later state can supply.
        const LABELS: usize = 4;
        if alternatives.len() == LABELS {
            report.limited = true;
            let get = |i: usize| {
                if i == LABELS {
                    &path
                } else {
                    &self.paths[alternatives[i]]
                }
            };
            let fastest = (0..=LABELS)
                .min_by(|&a, &b| get(a).cost.total_cmp(&get(b).cost))
                .unwrap();
            let priority = |i: usize| {
                let candidate = get(i);
                let others = || (0..=LABELS).filter(move |&j| j != i).map(get);
                (
                    others().all(|p| p.clock.state.energy < candidate.clock.state.energy),
                    candidate.pose.is_some() && others().all(|p| p.pose != candidate.pose),
                    candidate.clock.active().is_some()
                        && others().all(|p| p.clock.active().is_none()),
                    candidate.clock.sprinting() && others().all(|p| !p.clock.sprinting()),
                )
            };
            let evict = (0..=LABELS)
                .filter(|&i| i != fastest)
                .min_by(|&a, &b| {
                    priority(a)
                        .cmp(&priority(b))
                        .then_with(|| get(b).cost.total_cmp(&get(a).cost))
                        .then_with(|| b.cmp(&a))
                })
                .unwrap();
            if evict == LABELS {
                return;
            }
            alternatives.swap_remove(evict);
        }
        let id = self.paths.len();
        alternatives.push(id);
        // Very short walks can repeatedly replenish a tiny amount of
        // stamina. Once each slot has expanded, give fresh vertices a turn
        // by deferring successive revisits in the queue. This never changes
        // the clock, merges states or forbids a return for a run-up.
        let defer = visits.expanded.saturating_sub(LABELS) as f64;
        self.queue.push(Label {
            node: id,
            cost: path.cost + estimate + defer,
        });
        self.paths.push(path);
    }

    fn extend(
        &mut self,
        path: Path<'a>,
        contacts: Option<&[Transition]>,
        estimate: f64,
        report: &mut Report,
    ) {
        let Some(contacts) = contacts else {
            self.push(path, estimate, report);
            return;
        };
        // A static contact or independent landing starts a new episode.
        // A moving joint may admit several device-specific poses.
        let active = path
            .parent
            .and_then(|i| self.paths[i].pose.as_ref())
            .cloned();
        for step in contacts {
            let Some(pose) = step.follow(active.as_ref()) else {
                continue;
            };
            self.push(
                Path {
                    pose,
                    action: path.action.clone(),
                    clock: path.clock.branch(),
                    ..path
                },
                estimate,
                report,
            );
        }
    }

    fn plan(&self, id: usize, query: &Query, terminal: &Terminal) -> Plan {
        let mut actions = Vec::new();
        let mut next = Some(id);
        while let Some(i) = next {
            let path = &self.paths[i];
            actions.extend(path.action.iter().cloned());
            next = path.parent;
        }
        actions.reverse();
        actions.extend_from_slice(&terminal.actions);
        Plan {
            start: query.starts[self.paths[id].source].id.clone(),
            placements: terminal.placements.clone(),
            actions,
        }
    }
}

fn controls(action: Action, settings: &Settings) -> impl Iterator<Item = Action> + use<> {
    let walk = matches!(action.mode, Mode::Walk);
    let without_dash = (walk && settings.locomotion.dash.is_some()).then(|| Action {
        dash: false,
        ..action.clone()
    });
    let run = (walk && settings.locomotion.stamina.is_some()).then(|| Action {
        sprint: false,
        dash: false,
        ..action.clone()
    });
    std::iter::once(action).chain(without_dash).chain(run)
}

fn steps(
    graph: &District,
    choice: &Choice,
    from: Point,
    to: Point,
    clock: &Timeline,
) -> impl Iterator<Item = Action> + use<> {
    let build = |mode, takeoff, boost| Action {
        from: Some(from),
        to,
        mode,
        connection: None,
        takeoff,
        control: None,
        boost,
        sprint: true,
        dash: true,
    };
    let mut powered = None;
    let mut impulse = None;
    let base = match *choice {
        Choice::Detailed(_) => unreachable!("validated flat edge detail"),
        Choice::Walk => Some(build(Mode::Walk, None, None)),
        Choice::Jump(gait) => Some(build(Mode::Jump, Some(gait), None)),
        Choice::Drop(gait) => Some(build(Mode::Drop, Some(gait), None)),
        Choice::Special(i) => Some(graph.special[i as usize].clone()),
        Choice::Conditional(i) => {
            let (mode, requirement) = graph.conditions[i as usize];
            let variant = |pickup: Option<&BoostUse>| {
                let gait = if requirement.sprints(pickup) {
                    Takeoff::Sprint
                } else {
                    Takeoff::Run
                };
                build(mode, Some(gait), pickup.map(|u| u.id.clone()))
            };
            // A powered run can cross the same gap without the stamina or
            // approach needed by the ordinary sprint.
            if let Some((active, remaining)) = clock.active()
                && (if matches!(mode, Mode::Jump) {
                    requirement.permits_takeoff(Some(active))
                } else {
                    requirement.permits(Some(active))
                })
            {
                powered = Some(variant(Some(active)));
                // A run can fit the nominal cap but fall short while
                // braking after expiry. Try the available sprint impulse too.
                if matches!(mode, Mode::Jump)
                    && requirement.outlasts(remaining)
                    && !requirement.sprints(Some(active))
                    && clock.sprinting()
                {
                    impulse = Some(build(mode, Some(Takeoff::Sprint), Some(active.id.clone())));
                }
            }
            requirement.permits(None).then(|| variant(None))
        }
    };
    base.into_iter().chain(impulse).chain(powered)
}

// Chords approximate movement away from pickup triggers.
// The caller reconstructs the full geometry and actual pickups independently
// before any route is published.
fn advance<'a>(
    clock: &Timeline<'a>,
    action: &Action,
    from: Point,
    to: Point,
    seconds: f64,
    trace: Option<&Trace>,
    air_cap: f64,
) -> Option<Timeline<'a>> {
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
        points: trace.map_or_else(|| vec![from, to], |t| t.points.clone()),
        times: trace.map_or_else(|| vec![0., seconds], |t| t.times.clone()),
        connection: None,
        flight: None,
        gait: None,
        traversal: None,
    };
    clock.estimate(&approx, schedule(action), air_cap)
}

fn schedule(action: &Action) -> Controls {
    Controls {
        allow_sprint: action.sprint,
        allow_dash: action.dash,
    }
}

type Seams = HashMap<Key, Vec<Vertex>>;

// If a narrow approach exhausts its budget, a detour can hand off at an
// identical foot outside the seam band. Reuse the normal seam transition
// so pose, velocity, stamina and pickups stay on the same clock.
fn join_overlaps(
    graphs: &[Arc<District>],
    seams: &mut Seams,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    let mut last_seen = HashMap::with_capacity(graphs.iter().map(|g| g.nodes.len()).sum());
    for (block, g) in graphs.iter().enumerate() {
        for (i, &point) in g.nodes.iter().enumerate() {
            if i % 4096 == 0 && cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            let vertex = (block, i as u32);
            let key = identity(point);
            if let Some(previous) = last_seen.insert(key, vertex) {
                let peers = seams.entry(key).or_default();
                if !peers.contains(&previous) {
                    peers.push(previous);
                }
                if !peers.contains(&vertex) {
                    peers.push(vertex);
                }
            }
        }
    }
    Ok(())
}

#[derive(Default)]
struct Terminal {
    actions: Vec<Action>,
    placements: Vec<Placement>,
    seconds: f64,
    contacts: Option<Vec<Transition>>,
}
type Goals = HashMap<Vertex, Vec<Terminal>>;

// Reverse costs rank proposals. The first pass includes conditional edges,
// while the fallback also checks reachability without boosts and sprint.
// Infinity describes the selected topology only.
// The reverse guide often visits almost every junction in a district.
// Store incoming edges together so it can stream the costs without chasing
// an outgoing adjacency list in a different neighbourhood for each arc.
#[derive(Clone, Copy, Default)]
struct IncomingEdge {
    from: u32,
    seconds: f32,
    ordinary: bool,
}

pub(crate) struct Incoming {
    offsets: Vec<usize>,
    edges: Vec<IncomingEdge>,
}

impl Incoming {
    fn new(graph: &District) -> Self {
        let mut offsets = vec![0; graph.nodes.len() + 1];
        for link in graph.outgoing.iter().flatten() {
            offsets[link.to as usize] += 1;
        }
        let mut count = 0;
        for end in &mut offsets {
            count += *end;
            *end = count;
        }
        let mut edges = vec![IncomingEdge::default(); count];
        // Fill from the back. Each end becomes the start of that row.
        for (from, row) in graph.outgoing.iter().enumerate().rev() {
            for link in row.iter().rev() {
                let offset = &mut offsets[link.to as usize];
                *offset -= 1;
                edges[*offset] = IncomingEdge {
                    from: from as u32,
                    seconds: link.seconds,
                    ordinary: repair::ordinary(graph, link.choice),
                };
            }
        }
        Self { offsets, edges }
    }
    fn at(&self, node: usize) -> &[IncomingEdge] {
        &self.edges[self.offsets[node]..self.offsets[node + 1]]
    }
}

fn guide(
    graphs: &[Arc<District>],
    seams: &Seams,
    goals: &Goals,
    avoid: &[Point],
    plain: bool,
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
            if cost < *best && !avoid.contains(&graphs[block].nodes[i as usize]) {
                *best = cost;
                queue.push(Label {
                    cost,
                    node: block * stride + i as usize,
                });
            }
        };
    for (&key, endings) in goals {
        if let Some(ending) = endings.iter().find(|ending| {
            !plain
                || ending.actions.iter().all(|action| {
                    action.boost.is_none() && !matches!(action.takeoff, Some(Takeoff::Sprint))
                })
        }) {
            relax(&mut costs, &mut queue, key, ending.seconds)
        }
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
        let incoming = graph.reverse.get_or_init(|| Incoming::new(graph));
        for link in incoming.at(i) {
            if !plain || link.ordinary {
                relax(
                    &mut costs,
                    &mut queue,
                    (block, link.from),
                    cost + link.seconds as f64,
                );
            }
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

fn nearby(graphs: &[Arc<District>], position: Point, report: &mut Report) -> Vec<(Vertex, Point)> {
    const MAX_NEARBY: usize = 24;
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
    report.limited |= points.len() > MAX_NEARBY;
    points
        .into_iter()
        .take(MAX_NEARBY)
        .map(|(_, v, p)| (v, p))
        .collect()
}

fn connector(world: &crate::world::World, from: Point, to: Point) -> Option<Terminal> {
    if distance(from, to) <= 1e-6 {
        return Some(Terminal::default());
    }
    let segment = world.action(from, to)?;
    Some(Terminal {
        actions: vec![crate::plan_action(&segment, BASE)?],
        placements: vec![],
        seconds: segment.cost(),
        contacts: transitions(world, &segment),
    })
}

fn attach_goals(
    graphs: &[Arc<District>],
    world: &crate::world::World,
    query: &Query,
    endpoints: &[Point],
    goals: &mut Goals,
    report: &mut Report,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    for &end in endpoints {
        for (v, p) in nearby(graphs, end, report) {
            if let Some(terminal) = connector(world, p, end) {
                goals.entry(v).or_default().push(terminal);
            }
        }
    }
    if let Some(interaction) = query.interaction.as_ref().filter(|g| g.airborne) {
        for (v, p) in nearby(graphs, query.goal, report) {
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            for segment in [
                world.collect(p, query.goal, interaction),
                world.collect_sprinting(p, query.goal, interaction),
            ]
            .into_iter()
            .flatten()
            {
                if let Some(action) = crate::plan_action(&segment, BASE) {
                    goals.entry(v).or_default().push(Terminal {
                        actions: vec![action],
                        seconds: segment.cost(),
                        ..Terminal::default()
                    });
                }
            }
        }
    }
    Ok(())
}

pub fn search(
    graphs: &[Arc<District>],
    settings: &Settings,
    request: &Search,
    access: Option<&crate::world::World>,
    cancelled: &AtomicBool,
) -> Result<Report, String> {
    if request.layouts == 0 {
        return explore(
            graphs,
            settings,
            request,
            access,
            cancelled,
            None,
            request.limit,
        );
    }
    let world = access.ok_or("Missing placement terrain")?;
    let mut layouts = Vec::new();
    let mut report = Report::default();
    placement::attach(
        graphs,
        world,
        request,
        &mut layouts,
        request.layouts,
        &mut report,
        cancelled,
    )?;
    // Each layout has its own approach graph. Divide one expansion budget
    // among them and interleave alternatives before imposing the plan cap.
    let mut solutions = Vec::new();
    let n = layouts.len();
    for (i, layout) in layouts.into_iter().enumerate() {
        let limit = (request.limit - report.expanded).div_ceil(n - i);
        if limit == 0 {
            report.truncated = true;
            break;
        }
        let trial = explore(
            graphs,
            settings,
            request,
            access,
            cancelled,
            Some(layout),
            limit,
        )?;
        report.attached = trial.attached;
        report.rejected_starts = trial.rejected_starts;
        report.unattached_starts = trial.unattached_starts;
        report.missing_starts = trial.missing_starts;
        report.terminals += trial.terminals;
        report.reaching_goal = report.reaching_goal.max(trial.reaching_goal);
        report.connected_starts = report.connected_starts.max(trial.connected_starts);
        report.expanded += trial.expanded;
        report.conditional += trial.conditional;
        report.resources += trial.resources;
        report.joins += trial.joins;
        report.limited |= trial.limited || trial.truncated;
        solutions.extend(trial.plans.into_iter().enumerate());
    }
    report.limited |= solutions.len() > request.count;
    solutions.sort_by_key(|(rank, _)| *rank);
    report.plans = solutions
        .into_iter()
        .take(request.count)
        .map(|(_, p)| p)
        .collect();
    report.truncated |= report.expanded >= request.limit;
    Ok(report)
}

fn explore<'a>(
    graphs: &[Arc<District>],
    settings: &'a Settings,
    request: &Search,
    access: Option<&crate::world::World>,
    cancelled: &AtomicBool,
    mut layout: Option<placement::Layout>,
    limit: usize,
) -> Result<Report, String> {
    let query = &request.query;
    let mut report = Report::default();
    let mut direct = Vec::new();
    let mut seams = Seams::new();
    let augmented;
    let graphs = if !request.gaps.is_empty() {
        let world = access.ok_or("Missing repair terrain")?;
        let graph = repair::connect(
            graphs,
            &mut seams,
            world,
            &request.gaps,
            cancelled,
            &mut report,
        )?;
        if report.bridges == 0 {
            return Ok(report);
        }
        augmented = graphs
            .iter()
            .cloned()
            .chain([Arc::new(graph)])
            .collect::<Vec<_>>();
        augmented.as_slice()
    } else {
        graphs
    };
    let mut goals = layout
        .as_mut()
        .map(|l| std::mem::take(&mut l.goals))
        .unwrap_or_default();
    let access = layout.as_ref().map(|l| &l.world).or(access);
    let mut frontier = Frontier {
        paths: Vec::new(),
        at: HashMap::new(),
        queue: BinaryHeap::new(),
    };
    let mut admissions: Vec<_> = query
        .starts
        .iter()
        .map(|start| {
            if start.cost < 0. {
                Admission::Rejected
            } else {
                Admission::Missing
            }
        })
        .collect();
    let mut template =
        Timeline::from_sources(&settings.locomotion, &settings.devices, settings.rules);
    template
        .initialize(query.initial.as_ref())
        .ok_or("Invalid initial resources")?;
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
            admissions[source] = admissions[source].max(e.contact);
            let Admission::Attached(node) = e.contact else {
                continue;
            };
            let feet = g.nodes[node as usize];
            let mut clock = template.branch();
            clock.enter(feet);
            frontier.push(
                Path {
                    boosted_from: None,
                    pose: None,
                    vertex: (block, node),
                    source,
                    parent: None,
                    action: None,
                    clock,
                    cost: arrival.cost,
                },
                0.,
                &mut report,
            );
        }
        for target in g.targets.iter().filter(|_| layout.is_none()) {
            if target.position != query.goal
                || Some(&target.interaction) != query.interaction.as_ref()
            {
                continue;
            }
            for &node in &target.nodes {
                goals
                    .entry((block, node))
                    .or_default()
                    .push(Terminal::default())
            }
            for (node, action, seconds) in &target.flights {
                goals.entry((block, *node)).or_default().push(Terminal {
                    actions: vec![action.clone()],
                    seconds: *seconds,
                    ..Terminal::default()
                })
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
    if request.overlap && graphs.len() > 1 {
        join_overlaps(graphs, &mut seams, cancelled)?;
    }
    // Arbitrary coordinates are revealed online. Attach them with the same
    // standing and directed action checks used to build local graph edges.
    if let Some(world) = access {
        let pending = |i: usize| {
            query.starts[i].state == "available" && !matches!(admissions[i], Admission::Attached(_))
        };
        let starts: Vec<_> = (0..query.starts.len()).filter(|&i| pending(i)).collect();
        let mut endpoints = if layout.is_none() && (goals.is_empty() || !starts.is_empty()) {
            world.goals(query)
        } else {
            Vec::new()
        };
        const MAX_ENDPOINTS: usize = 8;
        report.limited |= endpoints.len() > MAX_ENDPOINTS;
        endpoints.truncate(MAX_ENDPOINTS);
        if goals.is_empty() {
            attach_goals(
                graphs,
                world,
                query,
                &endpoints,
                &mut goals,
                &mut report,
                cancelled,
            )?;
        }
        for source in starts {
            let arrival = &query.starts[source];
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            let feet = match world.arrival(arrival) {
                Ok(feet) => feet,
                Err(err) => {
                    admissions[source] = admissions[source].max(Admission::failure(err));
                    continue;
                }
            };
            admissions[source] = Admission::Unattached;
            let mut start = template.branch();
            start.enter(feet);
            for (vertex, p) in nearby(graphs, feet, &mut report) {
                let mut attach = |action, clock: Timeline<'a>, contacts: Option<&[Transition]>| {
                    let cost = arrival.cost + clock.elapsed;
                    frontier.extend(
                        Path {
                            vertex,
                            boosted_from: None,
                            pose: None,
                            source,
                            parent: None,
                            action,
                            clock,
                            cost,
                        },
                        contacts,
                        0.,
                        &mut report,
                    );
                    admissions[source] = Admission::Attached(vertex.1);
                };
                if distance(feet, p) <= 1e-6 {
                    attach(None, start.branch(), None);
                } else if let Some(segment) = world.action(feet, p)
                    && let Some(action) = crate::plan_action(&segment, BASE)
                {
                    let contacts = transitions(world, &segment);
                    if contacts.as_ref().is_some_and(Vec::is_empty) {
                        continue;
                    }
                    for action in controls(action, settings) {
                        if let Some(clock) = start.estimate(
                            &segment,
                            schedule(&action),
                            world.physical.movement.model.max_horizontal_speed,
                        ) {
                            attach(Some(action), clock, contacts.as_deref());
                        }
                    }
                }
            }
            let nearest = endpoints
                .iter()
                .filter(|&&end| distance(feet, end) <= crate::backbone::LOCAL_EDGE_RANGE)
                .filter_map(|&end| connector(world, feet, end))
                .filter(|terminal| !terminal.contacts.as_ref().is_some_and(Vec::is_empty))
                .min_by(|a, b| a.seconds.total_cmp(&b.seconds));
            if let Some(terminal) = nearest {
                direct.push((
                    arrival.cost + terminal.seconds,
                    Plan {
                        start: arrival.id.clone(),
                        placements: vec![],
                        actions: terminal.actions,
                    },
                ));
            }
        }
    }
    for (source, admission) in admissions.into_iter().enumerate() {
        if query.starts[source].state != "available" {
            continue;
        }
        match admission {
            Admission::Attached(_) => report.attached += 1,
            Admission::Rejected => report.rejected_starts += 1,
            Admission::Unattached => report.unattached_starts += 1,
            Admission::Missing => report.missing_starts += 1,
        }
    }
    for endings in goals.values_mut() {
        endings.sort_by(|a, b| a.seconds.total_cmp(&b.seconds));
    }
    report.terminals = goals.len();
    if direct.is_empty() && (goals.is_empty() || frontier.queue.is_empty()) {
        return Ok(report);
    }
    if request.count == 0 {
        report.limited = true;
        return Ok(report);
    }
    let reverse = guide(graphs, &seams, &goals, &request.avoid, false, cancelled)?;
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
    if request.probe > 0 && direct.is_empty() && connected.is_empty() {
        report.ordinary_path = Some(false);
        report.gaps = repair::nominate(
            graphs,
            &seams,
            &reverse,
            frontier.paths.iter().map(|p| p.vertex),
            request.probe,
            cancelled,
            &mut report,
        )?;
        return Ok(report);
    }
    let probe = |frontier: &Frontier<'_>, report: &mut Report| -> Result<(), String> {
        // An optimistic connection may depend entirely on a pickup,
        // a sprint approach or a remaining reserve that no label can supply.
        let plain = guide(graphs, &seams, &goals, &request.avoid, true, cancelled)?;
        let starts = frontier
            .paths
            .iter()
            .filter(|p| p.parent.is_none())
            .map(|p| p.vertex);
        let ordinary = starts
            .clone()
            .any(|(b, i)| plain[b][i as usize].is_finite());
        report.ordinary_path = Some(ordinary);
        if !ordinary && plain.iter().flatten().any(|c| c.is_finite()) {
            report.gaps = repair::nominate(
                graphs,
                &seams,
                &plain,
                starts,
                request.probe,
                cancelled,
                report,
            )?;
        }
        Ok(())
    };
    // A narrower search already exhausted its share. When all paths
    // depend on conditional motion, try to bridge the gap before
    // spending the last expansions on the same approach.
    let early_probe = request.probe > 0 && request.overlap && direct.is_empty();
    if early_probe {
        probe(&frontier, &mut report)?;
        if !report.gaps.is_empty() {
            return Ok(report);
        }
    }
    // Direct connectors have no graph vertex. Merge them by estimated
    // arrival time so input order cannot consume the proposal quota.
    direct.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut direct = direct.into_iter().peekable();
    let mut used = HashSet::new();
    let mut offer = |report: &mut Report, plan: Plan| -> Result<bool, String> {
        if used.insert(serde_json::to_vec(&plan).map_err(|e| e.to_string())?) {
            report.plans.push(plan);
        }
        let full = report.plans.len() >= request.count;
        report.limited |= full;
        Ok(full)
    };
    loop {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Regional query cancelled".into());
        }
        if direct
            .peek()
            .is_some_and(|(cost, _)| frontier.queue.peek().is_none_or(|next| *cost <= next.cost))
        {
            if offer(&mut report, direct.next().unwrap().1)? {
                return Ok(report);
            }
            continue;
        }
        let Some(Label { node: id, .. }) = frontier.queue.pop() else {
            break;
        };
        let current = &frontier.paths[id];
        let (block, node) = current.vertex;
        let visits = frontier.at.get_mut(&current.vertex).unwrap();
        if !visits.labels.contains(&id) {
            continue;
        }
        if report.expanded >= limit || frontier.paths.len() >= limit.saturating_mul(6) {
            report.truncated = true;
            break;
        }
        report.expanded += 1;
        visits.expanded += 1;
        let graph = &graphs[block];
        let p = graph.nodes[node as usize];
        if let Some(terminals) = goals.get(&current.vertex) {
            for terminal in terminals {
                if terminal
                    .actions
                    .first()
                    .is_some_and(|a| matches!(a.takeoff, Some(Takeoff::Sprint)))
                    && !current.clock.sprinting()
                {
                    report.resources += 1;
                    continue;
                }
                if terminal.contacts.as_ref().is_some_and(|options| {
                    options
                        .iter()
                        .all(|step| step.follow(current.pose.as_ref()).is_none())
                }) {
                    continue;
                }
                let plan = frontier.plan(id, query, terminal);
                if offer(&mut report, plan)? {
                    return Ok(report);
                }
            }
            // A standing hit already ends this path. An unproved flight
            // can require leaving for a run-up and revisiting the same port.
            if terminals.iter().any(|t| t.actions.is_empty()) {
                continue;
            }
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
                    boosted_from: current.boosted_from,
                    pose: current.pose.clone(),
                    vertex,
                    source,
                    parent: Some(id),
                    action: None,
                    clock: current.clock.branch(),
                    cost: current.cost,
                };
                frontier.push(path, remaining(vertex), &mut report);
                report.joins += 1;
            }
        }
        for edge in &graph.outgoing[node as usize] {
            let vertex = (block, edge.to);
            if !remaining(vertex).is_finite() {
                continue;
            }
            let to = graph.nodes[edge.to as usize];
            let (choice, trace, contacts) = match edge.choice {
                Choice::Detailed(i) => {
                    let detail = &graph.details[i as usize];
                    (
                        detail.choice,
                        detail.trace.as_ref(),
                        detail.contacts.as_deref(),
                    )
                }
                choice => (choice, None, None),
            };
            if matches!(choice, Choice::Walk)
                && layout.as_ref().is_some_and(|l| !l.allows_walk(p, to))
            {
                continue;
            }
            let mut actions = steps(graph, &choice, p, to, &frontier.paths[id].clock).peekable();
            if actions.peek().is_none() {
                report.conditional += 1;
            }
            for action in actions.flat_map(|a| controls(a, settings)) {
                let Some(clock) = advance(
                    &frontier.paths[id].clock,
                    &action,
                    p,
                    to,
                    edge.seconds as f64,
                    trace,
                    graph.air_cap,
                ) else {
                    report.resources += 1;
                    continue;
                };
                let cost = query.starts[source].cost + clock.elapsed;
                frontier.extend(
                    Path {
                        boosted_from: if action.boost.is_some() {
                            Some((id, matches!(action.takeoff, Some(Takeoff::Sprint))))
                        } else {
                            frontier.paths[id].boosted_from
                        },
                        pose: None,
                        vertex,
                        source,
                        parent: Some(id),
                        action: Some(action),
                        clock,
                        cost,
                    },
                    contacts,
                    remaining(vertex),
                    &mut report,
                );
            }
        }
    }
    if request.probe > 0 && !early_probe && report.plans.is_empty() && !report.truncated {
        probe(&frontier, &mut report)?;
    }
    Ok(report)
}

pub fn validate(settings: &Settings) -> Result<(), String> {
    locomotion::validate(&settings.locomotion)
}
