//! A district stores directed local proofs. Continued motion, resource choices
//! and the paths between these proofs belong to each online request.
use crate::{
    backbone::{Backbone, Proofs, bin, centroid},
    locomotion::{self, Controls},
    placement, plan_action,
    types::*,
    world::World,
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

#[derive(Serialize, Deserialize)]
pub(super) enum Admission {
    Attached(u32),
    Rejected(String),
    Unattached,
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
#[derive(Serialize, Deserialize)]
pub(super) enum Choice {
    Walk,
    Jump(Takeoff),
    Drop(Takeoff),
    Special(u32),
    Conditional(u32),
}

#[derive(Serialize, Deserialize)]
pub(super) struct Link {
    pub to: u32,
    // Nominal cost ranks proposals. It is never a lower bound or a score.
    pub seconds: f32,
    pub choice: Choice,
}

#[derive(Serialize, Deserialize)]
pub(super) struct District {
    #[serde(skip)]
    pub reverse: std::sync::OnceLock<Vec<Vec<(u32, f32)>>>,
    pub nodes: Vec<Point>,
    pub outgoing: Vec<Vec<Link>>,
    pub special: Vec<Action>,
    pub conditions: Vec<(Mode, crate::flight::FlightRequirement)>,
    pub entrances: Vec<Entrance>,
    pub targets: Vec<Target>,
    pub seams: Vec<u32>,
}

const BASE: Controls = Controls {
    allow_sprint: true,
    allow_dash: true,
};

fn link(segment: &Segment, to: usize, special: &mut Vec<Action>) -> Option<Link> {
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
    Some(Link {
        to: to as u32,
        seconds: segment.cost() as f32,
        choice,
    })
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
    proofs.cancelled = cancelled;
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
                Err(reason) => Admission::Rejected(reason.as_str().into()),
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
    let mut special = Vec::new();
    let mut conditions = Vec::new();
    let mut outgoing = Vec::with_capacity(graph.nodes.len());
    for (ordinary, conditional) in graph.edges.iter().zip(&graph.conditional) {
        let mut row = Vec::with_capacity(ordinary.len() + conditional.len());
        row.extend(
            ordinary
                .iter()
                .filter_map(|edge| link(&edge.action, edge.to, &mut special)),
        );
        for edge in conditional {
            let action = &edge.flight.action;
            if let Some(requirement) = edge.flight.requirement() {
                // Store one condition per arc. Bind the actual pickup and
                // remaining lifetime when the player reaches this takeoff.
                let index = conditions.len() as u32;
                conditions.push((
                    if action.mode == "jump" {
                        Mode::Jump
                    } else {
                        Mode::Drop
                    },
                    requirement,
                ));
                row.push(Link {
                    to: edge.to as u32,
                    seconds: action.cost() as f32,
                    choice: Choice::Conditional(index),
                });
            } else if let Some(edge) = link(action, edge.to, &mut special) {
                row.push(edge);
            }
        }
        outgoing.push(row);
    }
    // A device can span the overlap. Its two exact contacts are also
    // handoff points when both districts independently proved the action.
    for action in &special {
        if matches!(action.mode, Mode::Launch | Mode::Ride | Mode::Rope) {
            seams.extend(action.from.and_then(lookup));
            seams.extend(lookup(action.to));
        }
    }
    seams.sort_unstable();
    seams.dedup();
    Ok(District {
        reverse: Default::default(),
        nodes: graph.nodes,
        outgoing,
        special,
        conditions,
        entrances,
        targets,
        seams,
    })
}
