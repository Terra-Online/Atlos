//! The first pass nominates a few disconnected neighbourhoods. The host
//! loads just these tiles. A short-lived district then exposes proven local
//! actions to the ordinary resource search, never a precomputed itinerary.
mod nominate;
pub(super) use nominate::{nominate, ordinary};

use super::{District, Seams, Vertex, identity};
use crate::{
    district::triggers,
    flight::FlightRequirement,
    geometry::{Bounds, distance},
    region_flight,
    types::*,
    world::World,
};
use serde::{Deserialize, Serialize};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[derive(Deserialize, Serialize)]
pub(super) struct Gap {
    // Only the centres cross into the tile selector. Every contact used for
    // motion is read back from the exact district and vertex.
    points: [Point; 2],
    source: Vec<Vertex>,
    target: Vec<Vertex>,
}

fn patch(p: Point) -> Bounds {
    let [x, y, z] = p;
    Bounds {
        min: [x - 1.8, y - 0.45, z - 1.8],
        max: [x + 1.8, y + 0.45, z + 1.8],
    }
}

fn attachment(world: &World, from: Point, to: Point) -> Option<Option<Segment>> {
    if from == to {
        Some(None)
    } else {
        world.walk(from, to).map(Some)
    }
}

struct Overlay<'a> {
    graph: District,
    number: usize,
    world: &'a World,
    triggers: Vec<&'a Mark>,
    seams: &'a mut Seams,
}

impl Overlay<'_> {
    fn node(&mut self, p: Point) -> usize {
        let node = self.graph.nodes.len();
        self.graph.nodes.push(p);
        self.graph.outgoing.push(Vec::new());
        node
    }

    fn join(&mut self, node: usize, peer: Vertex) {
        let members = self
            .seams
            .entry(identity(self.graph.nodes[node]))
            .or_default();
        if !members.contains(&peer) {
            members.push(peer);
        }
        members.push((self.number, node as u32));
    }

    fn insert(
        &mut self,
        from: Vertex,
        to: Vertex,
        parts: impl IntoIterator<Item = Segment>,
        requirement: Option<FlightRequirement>,
    ) -> bool {
        let mut parts = parts.into_iter();
        let Some(first) = parts.next() else {
            return false;
        };
        let start = self.node(first.start());
        let mut a = start;
        for action in std::iter::once(first).chain(parts) {
            let b = self.node(action.end());
            if !self
                .graph
                .connect(self.world, &self.triggers, a, b, &action, requirement)
            {
                self.graph.nodes.truncate(start);
                self.graph.outgoing.truncate(start);
                return false;
            }
            a = b;
        }
        // Neither endpoint is visible to the search until every approach,
        // flight and landing link was admitted.
        self.join(start, from);
        self.join(a, to);
        true
    }
}

pub(super) fn connect(
    graphs: &[Arc<District>],
    seams: &mut Seams,
    world: &World,
    gaps: &[Gap],
    cancelled: &AtomicBool,
    report: &mut super::Report,
) -> Result<District, String> {
    let mut overlay = Overlay {
        graph: District {
            air_cap: world.physical.movement.model.max_horizontal_speed,
            ..Default::default()
        },
        number: graphs.len(),
        triggers: triggers(world),
        world,
        seams,
    };
    let position = |(block, i): Vertex| {
        graphs
            .get(block)
            .and_then(|g| g.nodes.get(i as usize))
            .copied()
            .ok_or_else(|| "Unknown regional repair contact".to_string())
    };
    let boosts: Vec<_> = world
        .physical
        .devices
        .iter()
        .flat_map(|d| &d.devices)
        .filter_map(crate::devices::boost_usage)
        .collect();
    for gap in gaps {
        let mut pairs = Vec::new();
        for &from in &gap.source {
            let a = position(from)?;
            for &to in &gap.target {
                let b = position(to)?;
                pairs.push((distance(a, b), from, to, a, b));
            }
        }
        pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut connected = false;
        const TRIALS: usize = 64;
        const REFINEMENTS: usize = 2;
        report.limited |= pairs.len() > TRIALS;
        for &(_, from, to, a, b) in pairs.iter().take(TRIALS) {
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            if let Some(edge) = world.action(a, b)
                && overlay.insert(from, to, [edge], None)
            {
                report.bridges += 1;
                connected = true;
                break;
            }
            for flight in world
                .conditional_flights(a, b, &boosts)
                .into_iter()
                .flatten()
            {
                let requirement = flight.requirement();
                report.bridges +=
                    usize::from(overlay.insert(from, to, [flight.action], requirement));
            }
        }
        if connected {
            continue;
        }
        report.limited |= pairs.len() > REFINEMENTS;
        for &(_, from, to, a, b) in pairs.iter().take(REFINEMENTS) {
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            let (link, checks) =
                region_flight::find_attached(world, patch(a), patch(b), |flight| {
                    Some((
                        attachment(world, a, flight.start())?,
                        attachment(world, flight.end(), b)?,
                    ))
                });
            report.limited |= checks.limited();
            if let Some((flight, (left, right))) = link
                && overlay.insert(
                    from,
                    to,
                    left.into_iter().chain([flight]).chain(right),
                    None,
                )
            {
                report.bridges += 1;
                break;
            }
        }
    }
    Ok(overlay.graph)
}
