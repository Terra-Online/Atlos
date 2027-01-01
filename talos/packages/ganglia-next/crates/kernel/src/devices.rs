use crate::{
    flight::{drop_duration, hit},
    geometry::{distance, dot, horizontal, sub},
    types::*,
    world::{MotionError, World},
};

fn endpoints(world: &World, device: &Device, goal: &Mark) -> Vec<Point> {
    // A trigger can straddle coverage or a ledge. Its nearest navigation edge
    // may leave the body outside coverage even though an interior contact fits.
    let radial = [0.5, 0.85, 0.98].into_iter().flat_map(|fraction| {
        (0..32).map(move |i| {
            let angle = std::f64::consts::TAU * i as f64 / 32.;
            [
                goal.position[0] + angle.cos() * goal.interaction.radius * fraction,
                goal.position[1],
                goal.position[2] + angle.sin() * goal.interaction.radius * fraction,
            ]
        })
    });
    let mut points: Vec<_> = std::iter::once(goal.position)
        .chain(device.seeds.iter().copied())
        .chain(radial)
        .filter_map(|seed| world.project(seed, world.physical.ground.options.max_vertical))
        .filter(|&point| {
            hit(point, point, goal.position, &goal.interaction).is_some()
                && !world.blocked(point, point, 0.)
        })
        .collect();
    points.extend(world.goals(&Query {
        initial: None,
        starts: Vec::new(),
        goal: goal.position,
        interaction: Some(goal.interaction.clone()),
    }));
    points.sort_by(|a, b| distance(*a, goal.position).total_cmp(&distance(*b, goal.position)));
    points.dedup_by(|a, b| distance(*a, *b) <= 1e-6);
    points
}

pub fn boost_usage(device: &Device) -> Option<BoostUse> {
    if device.kind != "accelerate" {
        return None;
    }
    Some(BoostUse {
        id: device.id.clone(),
        duration: device
            .duration
            .as_ref()?
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.)?,
        multiplier: device
            .boost_multiplier
            .filter(|v| v.is_finite() && *v > 1.)?,
    })
}

pub fn boost_contacts(world: &World) -> Vec<Point> {
    world
        .physical
        .devices
        .iter()
        .flat_map(|facts| &facts.devices)
        .filter(|device| boost_usage(device).is_some())
        .filter_map(|device| {
            endpoints(world, device, device.goal.as_ref()?)
                .into_iter()
                .next()
        })
        .collect()
}

#[derive(Clone)]
pub(crate) enum Failure {
    Motion(MotionError),
    Missing(&'static str),
    Unsupported(&'static str),
    Rejected(&'static str),
}
use Failure::*;

fn device(facts: &DeviceFacts, matches: impl Fn(&Device) -> bool) -> Result<&Device, Failure> {
    let mut matches = facts.devices.iter().filter(|d| matches(d));
    let source = matches.next().ok_or(Rejected("device"))?;
    if matches.next().is_some() || !source.resolved {
        return Err(Missing("device-facts"));
    }
    if !source.unit_scale {
        return Err(Unsupported("device-scale"));
    }
    Ok(source)
}

fn trigger(device: &Device, point: Point) -> Result<(), Failure> {
    let goal = device.goal.as_ref().ok_or(Missing("device-trigger"))?;
    hit(point, point, goal.position, &goal.interaction).ok_or(Rejected("device-contact"))?;
    Ok(())
}

pub(crate) fn replay_rope(
    world: &World,
    connection: &str,
    start: Point,
    end: Point,
) -> Result<Segment, Failure> {
    let facts = world
        .physical
        .devices
        .as_ref()
        .ok_or(Missing("device-facts"))?;
    let mut pairs = facts
        .ropes
        .iter()
        .filter(|r| connection == format!("rope/{}/{}", r.bottom, r.top));
    let pair = pairs.next().ok_or(Rejected("rope"))?;
    if pairs.next().is_some() {
        return Err(Missing("rope-pair"));
    }
    let lower = device(facts, |d| d.id == pair.bottom)?;
    let upper = device(facts, |d| d.id == pair.top)?;
    if lower.kind != "rope" || upper.kind != "rope" || end[1] <= start[1] {
        return Err(Rejected("rope"));
    }
    trigger(lower, start)?;
    let end = world.landing(end).map_err(Motion)?;
    trigger(upper, end)?;
    climb_segment(world, lower, upper, start, end)
}

fn climb_segment(
    world: &World,
    lower: &Device,
    upper: &Device,
    start: Point,
    end: Point,
) -> Result<Segment, Failure> {
    let speed = lower
        .speed
        .filter(|s| *s > 0.)
        .ok_or(Missing("rope-speed"))?;
    let overhead = lower
        .overhead
        .filter(|s| *s >= 0.)
        .ok_or(Missing("rope-overhead"))?;
    // The authored ascent pauses on entry, clears the upper support,
    // then crosses above it before stepping down onto the exit.
    let clear = end[1] + 0.1;
    let points = vec![
        start,
        start,
        [start[0], clear, start[2]],
        [end[0], clear, end[2]],
        end,
    ];
    for p in points.windows(2) {
        world.sweep(p[0], p[1], 0.).map_err(|e| match e {
            MotionError::Collision => Rejected("rope-clearance"),
            _ => Motion(e),
        })?;
    }
    let mut elapsed = overhead;
    let mut times = vec![0., elapsed];
    for pair in points[1..].windows(2) {
        elapsed += distance(pair[0], pair[1]) / speed;
        times.push(elapsed);
    }
    Ok(Segment {
        required_gait: None,
        boost: None,
        mode: "rope",
        points,
        times,
        connection: Some(format!("rope/{}/{}", lower.id, upper.id)),
        flight: None,
        gait: None,
        traversal: None,
    })
}

fn climb(world: &World, lower: &Device, upper: &Device) -> Option<Segment> {
    if !lower.resolved || !upper.resolved || !lower.unit_scale || !upper.unit_scale {
        return None;
    }
    let starts = endpoints(world, lower, lower.goal.as_ref()?);
    let ends = endpoints(world, upper, upper.goal.as_ref()?);
    starts.into_iter().find_map(|a| {
        ends.iter()
            .find_map(|&b| climb_segment(world, lower, upper, a, b).ok())
    })
}

pub fn ropes(world: &World) -> Vec<Segment> {
    let Some(facts) = &world.physical.devices else {
        return Vec::new();
    };
    facts
        .ropes
        .iter()
        .filter_map(|rope| {
            let lower = facts.devices.iter().find(|d| d.id == rope.bottom)?;
            let upper = facts.devices.iter().find(|d| d.id == rope.top)?;
            climb(world, lower, upper)
        })
        .collect()
}

pub(super) struct RopeDrop {
    lower: Mark,
    upper: Mark,
    connection: String,
}

impl RopeDrop {
    pub(super) fn catalog(devices: Option<&DeviceFacts>) -> Vec<Self> {
        devices
            .iter()
            .flat_map(|facts| {
                facts.ropes.iter().filter_map(|rope| {
                    let goal = |id: &str| facts.devices.iter().find(|d| d.id == id)?.goal.clone();
                    Some(Self {
                        lower: goal(&rope.bottom)?,
                        upper: goal(&rope.top)?,
                        connection: format!("drop/{}/{}", rope.bottom, rope.top),
                    })
                })
            })
            .collect()
    }

    pub(super) fn source(&self, start: Point, end: Point) -> Option<&str> {
        let inside = |point, mark: &Mark| {
            let offset = sub(point, mark.position);
            dot(offset, offset) <= mark.interaction.radius * mark.interaction.radius
                && hit(point, point, mark.position, &mark.interaction).is_some()
        };
        (inside(start, &self.upper) && inside(end, &self.lower)).then_some(self.connection.as_str())
    }
}

// Rope pairs are discovery hints for independently swept falls, never reverse climbs.
pub fn rope_drops(world: &World) -> Vec<Segment> {
    let Some(facts) = &world.physical.devices else {
        return Vec::new();
    };
    let mut result = Vec::new();
    for rope in &facts.ropes {
        let Some(lower) = facts.devices.iter().find(|d| d.id == rope.bottom) else {
            continue;
        };
        let Some(upper) = facts.devices.iter().find(|d| d.id == rope.top) else {
            continue;
        };
        let (Some(bottom), Some(top)) = (&lower.goal, &upper.goal) else {
            continue;
        };
        let starts = endpoints(world, upper, top);
        let ends = endpoints(world, lower, bottom);
        let model = &world.physical.movement.model;
        let speed = model
            .max_horizontal_speed
            .min(world.physical.movement.run_air_speed);
        let mut pairs = Vec::new();
        for (i, &start) in starts.iter().enumerate() {
            for (j, &end) in ends.iter().enumerate() {
                if let Some(time) = drop_duration(model, start[1], end[1])
                    && time <= 60.
                    && horizontal(start, end) <= time * speed + 1e-9
                {
                    pairs.push((time, i, j));
                }
            }
        }
        pairs.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then((a.1, a.2).cmp(&(b.1, b.2))));
        let mut best: Option<(Segment, usize, usize)> = None;
        for (time, i, j) in pairs {
            // The drop's end height fixes its duration. Keep ties out to the
            // rounding tolerance because the sampled trace stores its own clock.
            if best
                .as_ref()
                .is_some_and(|(action, ..)| time > action.cost() + 1e-9)
            {
                break;
            }
            if let Some(mut action) = world.drop(starts[i], ends[j])
                && best.as_ref().is_none_or(|(other, a, b)| {
                    action.cost() < other.cost()
                        || (action.cost() == other.cost() && (i, j) < (*a, *b))
                })
            {
                action.connection = Some(format!("drop/{}/{}", lower.id, upper.id));
                best = Some((action, i, j));
            }
        }
        result.extend(best.map(|(action, ..)| action));
    }
    result
}

pub struct Launches {
    pub edges: Vec<Segment>,
    pub terminals: Vec<(usize, Segment)>,
}

fn launch_model(world: &World, height: f64) -> Model {
    let mut model = world.physical.movement.model.clone();
    model.max_jump_height = height;
    model.start_horizontal_speed = None;
    model.air_acceleration = None;
    model.air_deceleration = None;
    model.air_overspeed_deceleration = None;
    model
}

fn launch_action(mut action: Segment, device: &Device, suffix: &str) -> Segment {
    action.mode = "launch";
    action.connection = Some(format!("launch/{}{suffix}", device.id));
    action
}

// A fixed pad sets velocity through its projected landing or through an
// airborne aim. An airborne aim fixes the ray even when the goal is elsewhere.
fn fixed_ray(
    world: &World,
    start: Point,
    aim: Point,
    height: f64,
    clearance: f64,
) -> Option<(Model, [f64; 2])> {
    let mut model = launch_model(world, height.max(aim[1] + clearance - start[1]));
    let time = crate::flight::duration(&model, start[1], aim[1])?;
    let velocity = [(aim[0] - start[0]) / time, (aim[2] - start[2]) / time];
    model.max_horizontal_speed = velocity[0].hypot(velocity[1]);
    Some((model, velocity))
}

fn ray_point(model: &Model, start: Point, velocity: [f64; 2], y: f64) -> Option<Point> {
    let time = crate::flight::duration(model, start[1], y)?;
    Some([
        start[0] + velocity[0] * time,
        y,
        start[2] + velocity[1] * time,
    ])
}

pub(crate) fn replay_launch(
    world: &World,
    connection: &str,
    start: Point,
    end: Point,
    collection: Option<(&Point, &Interaction)>,
) -> Result<(Segment, bool), Failure> {
    let facts = world
        .physical
        .devices
        .as_ref()
        .ok_or(Missing("device-facts"))?;
    let source = connection
        .strip_prefix("launch/")
        .ok_or(Rejected("launch"))?;
    let device = device(facts, |d| {
        source == d.id
            || (d.free_launch
                && source
                    .strip_prefix(&d.id)
                    .and_then(|s| s.strip_prefix('/'))
                    .is_some_and(|s| {
                        s.strip_prefix("terminal/")
                            .unwrap_or(s)
                            .parse::<usize>()
                            .is_ok()
                    }))
    })?;
    if device.kind != "launch" {
        return Err(Rejected("launch"));
    }
    trigger(device, start)?;
    let height = device
        .height
        .filter(|h| *h > 0.)
        .ok_or(Missing("launch-height"))?;
    let model = match (device.fixed_launch, device.free_launch) {
        (true, false) => {
            let aim = device.aim.ok_or(Missing("launch-aim"))?;
            let clearance = device
                .aim_clearance
                .filter(|v| *v >= 0.)
                .ok_or(Missing("launch-clearance"))?;
            let target = world
                .project(aim, 0.5)
                .filter(|p| distance(*p, end) <= 1e-6)
                .unwrap_or(aim);
            let (model, velocity) =
                fixed_ray(world, start, target, height, clearance).ok_or(Rejected("launch-aim"))?;
            let expected =
                ray_point(&model, start, velocity, end[1]).ok_or(Rejected("launch-aim"))?;
            if distance(expected, end) > 1e-6 {
                return Err(Rejected("launch-aim"));
            }
            model
        }
        (false, true) => {
            let mut model = launch_model(world, height);
            model.max_horizontal_speed = world.physical.movement.run_air_speed;
            model
        }
        _ => return Err(Missing("launch-mode")),
    };
    let control = Control {
        mode: "jump",
        steering: None,
        expiry: None,
    };
    let (segment, collected) = world
        .trace_flight(start, end, collection, model, control, None)
        .map_err(Motion)?;
    // Free-pad candidate ordinals are solver-local. Only the source ID carries authority.
    Ok((launch_action(segment, device, ""), collected))
}

/// Resolve device actions before queries. Free pads select supported landing
/// candidates; fixed pads preserve the horizontal velocity through their aim.
pub fn launches(world: &World, nodes: &[Point], marks: &[Mark]) -> Launches {
    let mut result = Launches {
        edges: Vec::new(),
        terminals: Vec::new(),
    };
    for device in world
        .physical
        .devices
        .iter()
        .flat_map(|facts| &facts.devices)
    {
        if !device.unit_scale || (!device.fixed_launch && !device.free_launch) {
            continue;
        }
        let Some(height) = device.height.filter(|h| *h > 0.) else {
            continue;
        };
        let Some(goal) = &device.goal else {
            continue;
        };
        let starts = endpoints(world, device, goal);
        if starts.is_empty() {
            continue;
        }
        if device.fixed_launch {
            let Some(aim) = device.aim else {
                continue;
            };
            let Some(clearance) = device.aim_clearance.filter(|c| *c >= 0.) else {
                continue;
            };
            if let Some(end) = world
                .project(aim, 0.5)
                .filter(|&end| !world.blocked(end, end, 0.))
            {
                if let Some(action) = starts.iter().find_map(|&start| {
                    let (model, _) = fixed_ray(world, start, end, height, clearance)?;
                    world.flight(start, end, None, model)
                }) {
                    result.edges.push(launch_action(action, device, ""));
                }
            }
            // A target can be above empty space. Infer possible landing heights
            // from nearby prepared supports, then intersect the authored ray
            // with actual support instead of treating the aim as a platform.
            for &start in starts.iter().take(16) {
                let Some((model, velocity)) = fixed_ray(world, start, aim, height, clearance)
                else {
                    continue;
                };
                let at_height = |y| ray_point(&model, start, velocity, y);
                let mut heights = std::collections::BTreeMap::new();
                for &node in nodes {
                    if let Some(point) = at_height(node[1]) {
                        if horizontal(point, node) < 3. {
                            heights
                                .entry((node[1] * 2.).floor() as i64)
                                .or_insert(node[1]);
                        }
                    }
                }
                for y in heights.into_values() {
                    let Some(mut end) = at_height(y) else {
                        continue;
                    };
                    let mut landed = false;
                    for _ in 0..6 {
                        let Some(feet) = world.project(end, 0.5) else {
                            break;
                        };
                        if (feet[1] - end[1]).abs() < 1e-6 {
                            landed = true;
                            break;
                        }
                        let Some(next) = at_height(feet[1]) else {
                            break;
                        };
                        end = next;
                    }
                    if !landed || world.blocked(end, end, 0.) {
                        continue;
                    }
                    if result.edges.iter().any(|edge| {
                        edge.connection.as_deref() == Some(&format!("launch/{}", device.id))
                            && distance(edge.end(), end) < 0.25
                    }) {
                        continue;
                    }
                    if let Some(action) = world.flight(start, end, None, model.clone()) {
                        result.edges.push(launch_action(action, device, ""));
                    }
                }
                for (index, mark) in marks.iter().enumerate() {
                    let y = (mark.position[1] - mark.interaction.radius).min(aim[1]);
                    let Some(end) = at_height(y) else {
                        continue;
                    };
                    if let Some(action) = world.flight(
                        start,
                        end,
                        Some((&mark.position, &mark.interaction)),
                        model.clone(),
                    ) {
                        if !result.terminals.iter().any(|(i, a)| {
                            *i == index
                                && a.connection.as_deref() == Some(&format!("launch/{}", device.id))
                        }) {
                            result
                                .terminals
                                .push((index, launch_action(action, device, "")));
                        }
                    }
                }
            }
        } else if device.resolved {
            let mut model = launch_model(world, height);
            model.max_horizontal_speed = world.physical.movement.run_air_speed;
            let mut landings = std::collections::BTreeMap::new();
            for &end in nodes {
                let start = starts[0];
                let Some(time) = crate::flight::duration(&model, start[1], end[1]) else {
                    continue;
                };
                if horizontal(start, end)
                    <= time * model.max_horizontal_speed + goal.interaction.radius
                    && time <= 60.
                {
                    let key = [
                        (end[0] / 2.).floor() as i64,
                        (end[1] * 2.).floor() as i64,
                        (end[2] / 2.).floor() as i64,
                    ];
                    landings.entry(key).or_insert(end);
                }
            }
            for (index, end) in landings.into_values().enumerate() {
                if let Some(action) = starts
                    .iter()
                    .take(16)
                    .find_map(|&start| world.flight(start, end, None, model.clone()))
                {
                    result
                        .edges
                        .push(launch_action(action, device, &format!("/{index}")));
                }
            }
            for (index, mark) in marks.iter().enumerate() {
                if let Some(action) = starts.iter().take(16).find_map(|&start| {
                    world.collect_with_model(start, mark.position, &mark.interaction, model.clone())
                }) {
                    result.terminals.push((
                        index,
                        launch_action(action, device, &format!("/terminal/{index}")),
                    ));
                }
            }
        }
    }
    result
}

pub use crate::rides::{rides, used_supports};
