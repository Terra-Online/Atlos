//! A district stores directed local proofs. Continued motion, resource choices
//! and the paths between these proofs belong to each online request.
use crate::{
    backbone::{Backbone, Proofs, bin, centroid},
    locomotion::{self, Controls},
    placement, plan_action,
    types::*,
    world::{MotionError, World},
};
use ganglia_model::execute::{Action, Mode, Takeoff};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, atomic::AtomicBool},
};

#[derive(Deserialize)]
pub(super) struct Input {
    pub physical: Physical,
    core: CoverageBounds,
    arrivals: Vec<Anchor>,
    marks: Vec<Mark>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Anchor {
    pub id: String,
    pub position: Point,
    #[serde(rename = "groundRange")]
    pub ground_range: Option<[f64; 2]>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Entrance {
    pub anchor: Anchor,
    pub contact: Admission,
}

// When districts overlap, a concrete support or collision is stronger
// evidence than a missing tile from the edge of a neighbouring window.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(super) enum Admission {
    Missing,
    Rejected,
    Unattached,
    Attached(u32),
}

impl Admission {
    pub fn failure(error: MotionError) -> Self {
        match error {
            MotionError::Unloaded | MotionError::SourceMissing => Self::Missing,
            _ => Self::Rejected,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct Target {
    pub position: Point,
    pub interaction: Interaction,
    pub nodes: Vec<u32>,
    pub flights: Vec<(u32, Action, f64)>,
}

// The common cases have no additional control parameters. Do not duplicate
// the endpoints or retain thousands of timed trajectory samples on disk.
#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) enum Choice {
    Walk,
    Jump(Takeoff),
    Drop(Takeoff),
    Special(u32),
    Conditional(u32),
    Detailed(u32),
}

#[derive(Serialize, Deserialize)]
pub(super) struct Trace {
    pub points: Vec<Point>,
    pub times: Vec<f64>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) enum Pose {
    Rigid(String, usize),
    Translated(String, usize, usize, [f64; 2]),
}

#[derive(Serialize, Deserialize)]
pub(super) struct Transition {
    pub required: Option<Pose>,
    pub next: Option<Pose>,
}

impl Transition {
    // The model verifies one continuous conveyor pose per walk episode.
    // Intersect possible phases at joins, including across district seams.
    pub(super) fn follow(&self, active: Option<&Pose>) -> Option<Option<Pose>> {
        match (active, self.required.as_ref()) {
            (Some(Pose::Translated(id, from, to, a)), Some(Pose::Translated(other, x, y, b)))
                if id == other && from == x && to == y =>
            {
                let interval = [a[0].max(b[0]), a[1].min(b[1])];
                (interval[0] <= interval[1])
                    .then(|| Some(Pose::Translated(id.clone(), *from, *to, interval)))
            }
            (Some(a), Some(b)) if a != b => None,
            _ => Some(self.next.clone()),
        }
    }
}

pub(super) fn transitions(world: &World, segment: &Segment) -> Option<Vec<Transition>> {
    if !world.has_contacts()
        || (segment.mode != "walk"
            && segment.traversal != Some("moving-support")
            && segment.flight.as_ref().is_none_or(|f| f.kind != "run-off"))
    {
        return None;
    }
    use crate::world::PoseTransition;
    let steps = world.pose_transitions(segment);
    if matches!(
        steps.as_slice(),
        [PoseTransition::Rigid {
            required: None,
            next: None
        }]
    ) {
        return None;
    }
    let owned = |(id, pose): (&str, usize)| Pose::Rigid(id.to_owned(), pose);
    Some(
        steps
            .into_iter()
            .map(|step| match step {
                PoseTransition::Rigid { required, next } => Transition {
                    required: required.map(owned),
                    next: next.map(owned),
                },
                PoseTransition::Translated {
                    device,
                    from,
                    to,
                    interval,
                } => {
                    let phase = Some(Pose::Translated(device.to_owned(), from, to, interval));
                    Transition {
                        required: phase.clone(),
                        next: phase,
                    }
                }
            })
            .collect(),
    )
}

#[derive(Serialize, Deserialize)]
pub(super) struct Detail {
    pub contacts: Option<Vec<Transition>>,
    pub choice: Choice,
    pub trace: Option<Trace>,
}

fn pickup_trace(segment: &Segment, triggers: &[&Mark]) -> Option<Trace> {
    if segment.points.len() <= 2 || triggers.is_empty() {
        return None;
    }
    // A chord may invent a pickup as well as miss one. Retain the actual
    // timed sweep only where it can change a trigger decision.
    let bounds = crate::geometry::Bounds::points(&segment.points);
    let touch = triggers.iter().any(|goal| {
        if !bounds
            .expand(goal.interaction.radius)
            .overlaps(crate::geometry::Bounds::points(&[goal.position]))
        {
            return false;
        }
        let hit = |a, b| crate::flight::hit(a, b, goal.position, &goal.interaction).is_some();
        hit(segment.start(), segment.end()) || segment.points.windows(2).any(|p| hit(p[0], p[1]))
    });
    touch.then(|| Trace {
        points: segment.points.clone(),
        times: segment.times.clone(),
    })
}

#[derive(Serialize, Deserialize)]
pub(super) struct Link {
    pub to: u32,
    // Nominal cost ranks proposals. It is never a lower bound or a score.
    pub seconds: f32,
    pub choice: Choice,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct District {
    #[serde(skip)]
    pub reverse: std::sync::OnceLock<Vec<Vec<(u32, u32)>>>,
    pub air_cap: f64,
    pub nodes: Vec<Point>,
    pub outgoing: Vec<Vec<Link>>,
    pub special: Vec<Action>,
    pub details: Vec<Detail>,
    pub conditions: Vec<(Mode, crate::flight::FlightRequirement)>,
    pub entrances: Vec<Entrance>,
    pub targets: Vec<Target>,
    pub seams: Vec<u32>,
}

pub(super) const BASE: Controls = Controls {
    allow_sprint: true,
    allow_dash: true,
};

fn ordinary_choice(segment: &Segment, special: &mut Vec<Action>) -> Option<Choice> {
    let action = plan_action(segment, BASE)?;
    let choice = match action.mode {
        Mode::Walk => Choice::Walk,
        Mode::Jump if action.boost.is_none() && action.control.is_none() => {
            Choice::Jump(action.takeoff?)
        }
        Mode::Drop if action.boost.is_none() && action.control.is_none() => {
            Choice::Drop(action.takeoff?)
        }
        _ => {
            let index = special.len() as u32;
            special.push(action);
            Choice::Special(index)
        }
    };
    Some(choice)
}

// Both snapshots contain this band. Generate the same additional ports even
// if local pressure changes the spacing of the ordinary backbone samples.
fn seam(point: Point, core: &CoverageBounds) -> bool {
    [core.min, core.max]
        .iter()
        .any(|edge| (point[0] - edge[0]).abs() <= 3. || (point[2] - edge[1]).abs() <= 3.)
}

fn port_samples(world: &World, core: &CoverageBounds) -> Vec<Point> {
    let mut ports = BTreeMap::new();
    for surface in &world.physical.ground.surfaces {
        if surface.vertices.len() < 3 {
            continue;
        }
        let center = centroid(surface);
        if seam(center, core) {
            ports.entry(bin(center, 3.)).or_insert(center);
        }
    }
    ports.into_values().collect()
}

pub(super) fn compile(input: Input, cancelled: Arc<AtomicBool>) -> Result<District, String> {
    let Input {
        physical,
        core,
        arrivals,
        marks,
    } = input;
    locomotion::validate(&physical.locomotion)?;
    let base = World::new(physical)?;
    placement::sources(&base)?;
    // The reusable map represents the source layout. A moved box invalidates
    // local proofs and must be checked against the entire submitted plan.
    let world = base.layout(&[]);
    let mut ports = port_samples(&world, &core);
    let admitted: Vec<_> = arrivals
        .into_iter()
        .map(|anchor| {
            let start = Arrival {
                id: anchor.id.clone(),
                position: anchor.position,
                ground_range: anchor.ground_range,
                cost: 0.,
                state: "available".into(),
            };
            let feet = world.arrival(&start);
            if let Ok(p) = feet {
                ports.push(p);
            }
            (anchor, feet)
        })
        .collect();
    let mut contacts = Vec::new();
    for mark in &marks {
        if !mark.interaction.valid() {
            return Err("Invalid target interaction".into());
        }
        let mut cells = BTreeMap::new();
        for p in world.goals(&Query {
            starts: vec![],
            goal: mark.position,
            interaction: Some(mark.interaction.clone()),
        }) {
            cells.entry(bin(p, 3.)).or_insert(p);
        }
        let candidates: Vec<_> = cells.into_values().collect();
        ports.extend(&candidates);
        contacts.push(candidates);
    }
    let mut proofs = Proofs::new(
        vec![],
        &world.physical.ground.options.profile,
        world.has_static_collision(),
        1,
    );
    proofs.cancelled = cancelled.clone();
    let graph = Backbone::build(
        &world,
        marks
            .iter()
            .filter(|m| m.interaction.airborne)
            .cloned()
            .collect(),
        ports,
        &[],
        &proofs,
        &[],
    )?;
    drop(proofs);
    let index: HashMap<_, _> = graph
        .nodes
        .iter()
        .enumerate()
        .map(|(i, p)| (p.map(f64::to_bits), i as u32))
        .collect();
    let lookup = |p: Point| index.get(&p.map(f64::to_bits)).copied();
    let entrances = admitted
        .into_iter()
        .map(|(anchor, feet)| Entrance {
            anchor,
            contact: match feet {
                Ok(position) => lookup(position).map_or(Admission::Unattached, Admission::Attached),
                Err(reason) => Admission::failure(reason),
            },
        })
        .collect();
    let targets = marks
        .into_iter()
        .zip(contacts)
        .map(|(mark, points)| {
            let flights = graph
                .terminals
                .iter()
                .filter(|(m, _)| m.position == mark.position && m.interaction == mark.interaction)
                .flat_map(|(_, links)| links)
                .filter_map(|(node, action)| {
                    Some((*node as u32, plan_action(action, BASE)?, action.cost()))
                })
                .collect();
            Target {
                position: mark.position,
                interaction: mark.interaction,
                nodes: points.into_iter().filter_map(lookup).collect(),
                flights,
            }
        })
        .collect();
    let mut seams: Vec<_> = graph
        .nodes
        .iter()
        .enumerate()
        .filter_map(|(i, &p)| seam(p, &core).then_some(i as u32))
        .collect();
    let triggers = triggers(&world);
    let mut district = District {
        air_cap: world.physical.movement.model.max_horizontal_speed,
        outgoing: Vec::with_capacity(graph.nodes.len()),
        entrances,
        targets,
        ..Default::default()
    };
    for (from, (ordinary, conditional)) in graph.edges.iter().zip(&graph.conditional).enumerate() {
        if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("District compilation cancelled".into());
        }
        district
            .outgoing
            .push(Vec::with_capacity(ordinary.len() + conditional.len()));
        for edge in ordinary {
            district.connect(&world, &triggers, from, edge.to, &edge.action, None);
        }
        for edge in conditional {
            district.connect(
                &world,
                &triggers,
                from,
                edge.to,
                &edge.flight.action,
                edge.flight.requirement(),
            );
        }
    }
    // A device can span the overlap. Its two exact contacts are also
    // handoff points when both districts independently proved the action.
    for action in &district.special {
        if matches!(action.mode, Mode::Launch | Mode::Ride | Mode::Rope) {
            seams.extend(action.from.and_then(lookup));
            seams.extend(lookup(action.to));
        }
    }
    seams.sort_unstable();
    seams.dedup();
    district.nodes = graph.nodes;
    district.seams = seams;
    Ok(district)
}

pub(super) fn triggers(world: &World) -> Vec<&Mark> {
    world
        .physical
        .devices
        .iter()
        .flat_map(|d| &d.devices)
        .filter(|d| crate::devices::boost_usage(d).is_some())
        .filter_map(|d| d.goal.as_ref())
        .collect()
}

impl District {
    pub(super) fn connect(
        &mut self,
        world: &World,
        triggers: &[&Mark],
        from: usize,
        to: usize,
        segment: &Segment,
        requirement: Option<crate::flight::FlightRequirement>,
    ) -> bool {
        let mut choice = if let Some(requirement) = requirement {
            let index = self.conditions.len() as u32;
            self.conditions.push((
                if segment.mode == "jump" {
                    Mode::Jump
                } else {
                    Mode::Drop
                },
                requirement,
            ));
            Choice::Conditional(index)
        } else if let Some(choice) = ordinary_choice(segment, &mut self.special) {
            choice
        } else {
            return false;
        };
        let contacts = transitions(world, segment);
        if let Some(steps) = &contacts {
            // A surface swept by a moving cap can guide a walk but may
            // require incompatible poses on the next edge. A proven jump
            // releases the contact and can bind a new pose on landing.
            let alternate = segment.mode == "walk"
                && steps
                    .iter()
                    .all(|s| matches!(s.required, Some(Pose::Translated(..))))
                && world
                    .jump(segment.start(), segment.end(), None)
                    .is_some_and(|jump| self.connect(world, triggers, from, to, &jump, None));
            if steps.is_empty() {
                return alternate;
            }
        }
        let trace = pickup_trace(segment, triggers);
        if trace.is_some() || contacts.is_some() {
            let i = self.details.len() as u32;
            self.details.push(Detail {
                choice,
                trace,
                contacts,
            });
            choice = Choice::Detailed(i);
        }
        self.outgoing[from].push(Link {
            to: to as u32,
            seconds: segment.cost() as f32,
            choice,
        });
        true
    }
}
