use crate::{
    circular,
    devices::Failure::{self, *},
    geometry::{add, distance, dot, scale, sub},
    types::*,
    world::World,
};

fn path(
    world: &World,
    support: &MovingSupport,
    transfer: &Transfer,
    lane: Option<usize>,
) -> Option<(Point, Point, f64)> {
    if let Some(shape) = &support.circular {
        return circular::arc(world, shape, transfer, lane?);
    }
    if lane.is_some() {
        return None;
    }
    let start = world.moving_standing(support, transfer.from)?;
    let end = world.moving_standing(support, transfer.to)?;
    let length = distance(transfer.from, transfer.to);
    (length > 0. && !world.blocked(start, end, 0.)).then_some((start, end, length))
}

fn segment(from: Point, to: Point, duration: f64, connection: String) -> Segment {
    Segment {
        required_gait: None,
        boost: None,
        mode: "rope",
        traversal: Some("moving-support"),
        points: vec![from, to],
        times: vec![0., duration],
        connection: Some(connection),
        flight: None,
        gait: None,
    }
}

pub fn rides(world: &World) -> Vec<Segment> {
    let mut actions = Vec::new();
    for support in world
        .physical
        .devices
        .iter()
        .flat_map(|facts| &facts.moving_supports)
    {
        if support.assumption != "phase-free-swept-support" {
            continue;
        }
        let lanes = if support.circular.is_some() {
            circular::LANES.len()
        } else {
            1
        };
        for lane in 0..lanes {
            let lane = support.circular.as_ref().map(|_| lane);
            let suffix = lane.map_or(String::new(), |i| format!("/lane{i}"));
            for (index, transfer) in support.transfers.iter().enumerate() {
                let Some(speed) = transfer.speed.filter(|s| *s > 0.) else {
                    continue;
                };
                let Some((start, end, length)) = path(world, support, transfer, lane) else {
                    continue;
                };
                for (from, to, direction) in [(start, end, ""), (end, start, "/reverse")] {
                    actions.push(segment(
                        from,
                        to,
                        length / speed,
                        format!("moving-ride/{}/{index}{suffix}{direction}", support.id),
                    ));
                }
            }
        }
    }
    actions
}

pub(crate) struct Ride<'a> {
    pub support_index: usize,
    pub support: &'a MovingSupport,
    pub partial: bool,
    transfer: &'a Transfer,
    reverse: bool,
    lane: Option<usize>,
}

impl<'a> Ride<'a> {
    pub fn resolve(world: &'a World, connection: &str) -> Result<Self, Failure> {
        let path = connection
            .strip_prefix("moving-ride/")
            .ok_or(Rejected("ride"))?;
        let reverse = path.ends_with("/reverse");
        let path = path.strip_suffix("/reverse").unwrap_or(path);
        let partial = path.ends_with("/partial");
        let path = path.strip_suffix("/partial").unwrap_or(path);
        let (path, lane) = match path.rsplit_once("/lane") {
            Some((path, lane)) if !lane.contains('/') => (
                path,
                Some(lane.parse::<usize>().map_err(|_| Rejected("ride-lane"))?),
            ),
            _ => (path, None),
        };
        // Conveyor identities can themselves contain slashes.
        let (id, index) = path.rsplit_once('/').ok_or(Rejected("ride"))?;
        let index = index.parse::<usize>().map_err(|_| Rejected("ride"))?;
        let facts = world
            .physical
            .devices
            .as_ref()
            .ok_or(Missing("device-facts"))?;
        let mut matches = facts
            .moving_supports
            .iter()
            .enumerate()
            .filter(|(_, s)| s.id == id);
        let (support_index, support) = matches.next().ok_or(Rejected("device"))?;
        if matches.next().is_some() {
            return Err(Missing("device-facts"));
        }
        let transfer = support.transfers.get(index).ok_or(Rejected("ride"))?;
        Ok(Self {
            support_index,
            support,
            transfer,
            reverse,
            partial,
            lane,
        })
    }

    pub fn poses(&self) -> Result<[usize; 2], Failure> {
        let pose = |key: Option<usize>| {
            key.filter(|&i| i < self.support.poses.len())
                .ok_or(Missing("ride-pose"))
        };
        let from = pose(self.transfer.from_pose)?;
        let to = pose(self.transfer.to_pose)?;
        if from == to {
            return Err(Rejected("ride-pose"));
        }
        Ok(if self.reverse { [to, from] } else { [from, to] })
    }

    fn displacement(&self) -> Point {
        if self.reverse {
            sub(self.transfer.from, self.transfer.to)
        } else {
            sub(self.transfer.to, self.transfer.from)
        }
    }

    fn board_shift(&self, start: Point, end: Point) -> Point {
        sub(self.displacement(), sub(end, start))
    }

    // A partial connection fixes both feet positions. They determine a
    // unique phase of a rigid translation without trying alternative poses.
    fn partial_length(&self, world: &World, start: Point, end: Point) -> Result<f64, Failure> {
        if self.support.family == "seesaw" || self.support.circular.is_some() || self.lane.is_some()
        {
            return Err(Unsupported("partial-ride"));
        }
        let [board, leave] = self.poses()?;
        let body = self.transfer.body.ok_or(Missing("ride-body"))?;
        let delta = self.displacement();
        if !self.support.translates(board, leave, body, delta) {
            return Err(Missing("ride-translation"));
        }
        let shift = self.board_shift(start, end);
        let phase = dot(shift, delta) / dot(delta, delta);
        if !(phase > 0. && phase < 1.) || distance(scale(delta, phase), shift) > 1e-6 {
            return Err(Rejected("ride-endpoint"));
        }
        if !world.static_contact(start)
            || !world
                .ride_bodies(self.support, board, sub(start, shift))
                .contains(&body)
            || !world.ride_bodies(self.support, leave, end).contains(&body)
        {
            return Err(Rejected("ride-contact"));
        }
        if world.blocked(start, end, 0.) {
            return Err(Rejected("ride-clearance"));
        }
        Ok(distance(start, end))
    }
}

impl World {
    /// Propose the supported endpoints of a full authored transfer. A partial
    /// boarding needs the caller's phase witness. Replay checks joint poses,
    /// body identity, speed and all other actions in the chosen plan.
    pub fn ride_endpoints(&self, connection: &str) -> Option<[Point; 2]> {
        let ride = Ride::resolve(self, connection).ok()?;
        if ride.partial || ride.support.assumption != "phase-free-swept-support" {
            return None;
        }
        let (a, b, _) = path(self, ride.support, ride.transfer, ride.lane)?;
        Some(if ride.reverse { [b, a] } else { [a, b] })
    }
}

/// The authored transfer is available in either direction, without a wait for
/// phase. Only its own pose pair and source speed can price transportation.
pub(crate) fn replay(
    world: &World,
    connection: &str,
    start: Point,
    end: Point,
) -> Result<Segment, Failure> {
    let ride = Ride::resolve(world, connection)?;
    let support = ride.support;
    if support.assumption != "phase-free-swept-support" {
        return Err(Unsupported("ride-model"));
    }
    if support.family == "waterwheel" && support.circular.is_none() {
        return Err(Missing("ride-shape"));
    }
    let [board, leave] = ride.poses()?;
    let speed = ride
        .transfer
        .speed
        .filter(|v| *v > 0.)
        .ok_or(Missing("ride-speed"))?;
    if ride.partial {
        let length = ride.partial_length(world, start, end)?;
        return Ok(segment(start, end, length / speed, connection.to_owned()));
    }
    let (a, b, length) =
        path(world, support, ride.transfer, ride.lane).ok_or(Rejected("ride-clearance"))?;
    let (from, to) = if ride.reverse { (b, a) } else { (a, b) };
    if distance(start, from) > 1e-6 || distance(end, to) > 1e-6 {
        return Err(Rejected("ride-endpoint"));
    }
    if support.surface_poses.is_empty() {
        return Err(Missing("ride-pose"));
    }
    let mut bodies = world.ride_bodies(support, board, from);
    if let Some(body) = ride.transfer.body {
        bodies.retain(|&b| b == body);
    }
    if support.circular.is_some() || !world.static_contact(to) {
        let targets = world.ride_bodies(support, leave, to);
        bodies.retain(|b| targets.contains(b));
    }
    let mut bodies = bodies.into_iter();
    let body = bodies.next().ok_or(Rejected("ride-contact"))?;
    if bodies.next().is_some() {
        return Err(Missing("ride-body"));
    }
    if support.family == "conveyor" && !support.translates(board, leave, body, ride.displacement())
    {
        return Err(Missing("ride-translation"));
    }
    Ok(segment(from, to, length / speed, connection.to_owned()))
}

fn receipts(world: &World, segments: &[Segment]) -> Option<Vec<serde_json::Value>> {
    let mut boxes = world.contact_receipts(segments)?;
    for segment in segments
        .iter()
        .filter(|s| s.traversal == Some("moving-support"))
    {
        let ride = Ride::resolve(world, segment.connection.as_deref()?).ok()?;
        let support = ride.support;
        let [board, leave] = ride.poses().ok()?;
        let shift = if ride.partial {
            ride.board_shift(segment.start(), segment.end())
        } else {
            [0.; 3]
        };
        for (index, role, offset) in [(board, "board", shift), (leave, "leave", [0.; 3])] {
            let pose = &support.poses[index];
            boxes.push(serde_json::json!({"min":add(pose.min,offset),"max":add(pose.max,offset),"device":support.id,"family":support.family,"role":role}));
        }
    }
    Some(boxes)
}

pub(crate) fn execution_receipts(
    world: &World,
    start: Point,
    segments: &[Segment],
    airborne: bool,
) -> Option<Vec<serde_json::Value>> {
    if !world.has_contacts() {
        return receipts(world, segments);
    }
    // Only losing contact frees the phase. A walk into a ride must retain
    // its pose, while an independent landing can bind a new one.
    let mut boxes = Vec::new();
    let mut first = 0;
    for (i, segment) in segments.iter().enumerate() {
        if segment.mode == "walk" || segment.traversal == Some("moving-support") {
            continue;
        }
        let run_up = segment.flight.as_ref().is_some_and(|f| f.grounded > 1);
        let end = if run_up { i + 1 } else { i };
        boxes.extend(receipts(world, &segments[first..end])?);
        first = i + 1;
    }
    boxes.extend(receipts(world, &segments[first..])?);
    // Walks and rides already prove both ends. Isolated arrivals, takeoffs
    // and landings still need a concrete pose, even for a zero-action plan.
    let supported = |s: &Segment| s.mode == "walk" || s.traversal == Some("moving-support");
    for i in 0..=segments.len() {
        if (i == segments.len() && airborne)
            || (i > 0 && supported(&segments[i - 1]))
            || segments.get(i).is_some_and(supported)
        {
            continue;
        }
        let point = if i == 0 { start } else { segments[i - 1].end() };
        if !world.static_contact(point) {
            let rest = world.walk_segment(vec![point, point])?;
            boxes.extend(world.contact_receipts(&[rest])?);
        }
    }
    Some(boxes)
}

pub fn used_supports(world: &World, segments: &[Segment]) -> Vec<serde_json::Value> {
    receipts(world, segments).unwrap_or_default()
}
