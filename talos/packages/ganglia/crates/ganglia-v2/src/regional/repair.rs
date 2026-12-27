//! The first pass nominates a few disconnected neighbourhoods. The host
//! loads just these tiles. A short-lived district then exposes proven local
//! actions to the ordinary resource search, never a precomputed itinerary.
mod nominate;
pub(super) use nominate::{nominate, ordinary_path};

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
    fn node(&mut self, p: Point, peer: Option<Vertex>) -> usize {
        let node = self.graph.nodes.len();
        self.graph.nodes.push(p);
        self.graph.outgoing.push(Vec::new());
        if let Some(peer) = peer {
            let members = self.seams.entry(identity(p)).or_default();
            if !members.contains(&peer) {
                members.push(peer);
            }
            members.push((self.number, node as u32));
        }
        node
    }

    fn link(
        &mut self,
        a: usize,
        b: usize,
        segment: &Segment,
        requirement: Option<FlightRequirement>,
    ) {
        self.graph
            .connect(self.world, &self.triggers, a, b, segment, requirement);
    }

    fn insert(
        &mut self,
        from: Vertex,
        to: Vertex,
        parts: impl IntoIterator<Item = Segment>,
        requirement: Option<FlightRequirement>,
    ) {
        let mut parts = parts.into_iter().peekable();
        let mut a = self.node(parts.peek().unwrap().start(), Some(from));
        while let Some(action) = parts.next() {
            let b = self.node(action.end(), parts.peek().is_none().then_some(to));
            self.link(a, b, &action, requirement);
            a = b;
        }
    }
}

pub(super) fn connect(
    graphs: &[Arc<District>],
    seams: &mut Seams,
    world: &World,
    gaps: &[Gap],
    cancelled: &AtomicBool,
) -> Result<(District, usize), String> {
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
    let mut proved = 0;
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
        for &(_, from, to, a, b) in pairs.iter().take(64) {
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            if let Some(edge) = world.action(a, b) {
                overlay.insert(from, to, [edge], None);
                proved += 1;
                connected = true;
                break;
            }
            for flight in world
                .conditional_flights(a, b, &boosts)
                .into_iter()
                .flatten()
            {
                let requirement = flight.requirement();
                overlay.insert(from, to, [flight.action], requirement);
                proved += 1;
            }
        }
        if connected {
            continue;
        }
        for &(_, from, to, a, b) in pairs.iter().take(2) {
            if cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            let (link, _) = region_flight::find_attached(world, patch(a), patch(b), |flight| {
                Some((
                    attachment(world, a, flight.start())?,
                    attachment(world, flight.end(), b)?,
                ))
            });
            if let Some((flight, (left, right))) = link {
                overlay.insert(
                    from,
                    to,
                    left.into_iter().chain([flight]).chain(right),
                    None,
                );
                proved += 1;
                break;
            }
        }
    }
    Ok((overlay.graph, proved))
}
