//! Query-local finish proposals for elevated pickups. A proposal contains
//! one joint layout. Replay rechecks the entire approach with those boxes
//! in place, including the ground vacated at each spawn.
use super::{BASE, District, Goals, Report, Terminal, Vertex};
use crate::{
    backbone::LOCAL_EDGE_RANGE, flight, geometry::*, placement, plan_action, types::*, world::World,
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

struct BoxSource<'a> {
    source: &'a FollowingSupport,
    base: f64,
    height: f64,
    half: f64,
}

impl BoxSource<'_> {
    fn positions(&self, world: &World, centre: Point, radius: f64) -> Vec<Placement> {
        let mut result = Vec::new();
        for i in 0..if radius == 0. { 1 } else { 8 } {
            let angle = i as f64 * std::f64::consts::FRAC_PI_4;
            let x = centre[0] + angle.cos() * radius;
            let z = centre[2] + angle.sin() * radius;
            for position in positions(world, self.source, self.base, x, z) {
                if distance(position, self.source.spawn) <= self.source.max_distance {
                    result.push(Placement {
                        device: self.source.id.clone(),
                        position,
                    });
                }
            }
        }
        result
    }

    fn top(&self, position: Point) -> f64 {
        position[1] + self.base - self.source.spawn[1] + self.height
    }
}

pub(super) struct Layout {
    pub goals: Goals,
    pub world: World,
    changed: Vec<Bounds>,
}

impl Layout {
    // A moved box can invalidate the fast approach that made its own
    // landing look cheap. Recheck nearby walks before they monopolise the
    // proposal budget. Every action still goes through whole-plan replay.
    pub fn allows_walk(&self, a: Point, b: Point) -> bool {
        let bounds = Bounds::points(&[a, b]);
        !self.changed.iter().any(|area| area.overlaps(bounds)) || self.world.walk(a, b).is_some()
    }
}

struct Finish<'a> {
    world: &'a World,
    query: &'a Query,
    approaches: Vec<(Vertex, Point)>,
    layouts: &'a mut Vec<Layout>,
    report: &'a mut Report,
    limit: usize,
    cancelled: &'a AtomicBool,
}

fn roofs(world: &World, pick: &Placement, goal: Point) -> Vec<Point> {
    let mut points = Vec::new();
    for bounds in placement::placed_bounds(&world.physical, std::slice::from_ref(pick)) {
        let mut centre = lerp(bounds.min, bounds.max, 0.5);
        centre[1] = bounds.max[1];
        let edge = [
            goal[0].clamp(bounds.min[0], bounds.max[0]),
            centre[1],
            goal[2].clamp(bounds.min[2], bounds.max[2]),
        ];
        for p in [centre, lerp(centre, edge, 0.85)] {
            if let Some(p) = world.project(p, 0.03)
                && !points.contains(&p)
            {
                points.push(p);
            }
        }
    }
    points
}

impl Finish<'_> {
    fn full(&self) -> bool {
        self.report.layouts >= self.limit || self.report.roof_goals >= 24
    }

    fn propose(&mut self, picks: &[Placement]) -> Result<(), String> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err("Regional query cancelled".into());
        }
        if self.full() {
            return Ok(());
        }
        self.report.layouts += 1;
        if !placement::valid(self.world, picks) {
            return Ok(());
        }
        self.report.valid_layouts += 1;
        let world = self.world.layout(picks);
        let query = self.query;
        let interaction = query.interaction.as_ref().unwrap();
        let upper = &picks[0];
        for top in roofs(&world, upper, query.goal) {
            let last = if flight::hit(top, top, query.goal, interaction).is_some() {
                None
            } else {
                let Some(s) = world
                    .collect(top, query.goal, interaction)
                    .or_else(|| world.collect_sprinting(top, query.goal, interaction))
                else {
                    continue;
                };
                Some(s)
            };
            self.report.roof_launches += 1;
            let entries = if let Some(lower) = picks.get(1) {
                roofs(&world, lower, top)
            } else {
                vec![top]
            };
            for entry in entries {
                let step = if entry == top {
                    None
                } else {
                    let Some(edge) = world.action(entry, top) else {
                        continue;
                    };
                    Some(edge)
                };
                let mut nearby: Vec<_> = self
                    .approaches
                    .iter()
                    .filter_map(|&(v, p)| {
                        let d = distance(p, entry);
                        (d <= LOCAL_EDGE_RANGE).then_some((d, v, p))
                    })
                    .collect();
                nearby.sort_by(|a, b| a.0.total_cmp(&b.0));
                self.report.limited |= nearby.len() > 32;
                let mut goals = Goals::new();
                let mut accepted = 0;
                for (_, v, p) in nearby.into_iter().take(32) {
                    let Some(first) = world.action(p, entry) else {
                        continue;
                    };
                    let mut terminal = Terminal {
                        placements: picks.to_vec(),
                        ..Default::default()
                    };
                    let mut parts = std::iter::once(&first)
                        .chain(step.iter())
                        .chain(last.iter());
                    if !parts.all(|s| {
                        let Some(action) = plan_action(s, BASE) else {
                            return false;
                        };
                        terminal.seconds += s.cost();
                        terminal.actions.push(action);
                        true
                    }) {
                        continue;
                    }
                    goals.entry(v).or_default().push(terminal);
                    accepted += 1;
                    self.report.roof_goals += 1;
                    if accepted >= 4 || self.full() {
                        self.report.limited = true;
                        break;
                    }
                }
                if accepted > 0 {
                    self.report.limited = true;
                    let mut changed = placement::placed_bounds(&world.physical, picks);
                    let sources = placement::sources(&world)?;
                    for p in picks {
                        if let Some(source) = sources.iter().find(|s| s.id == p.device) {
                            changed.extend(source.bodies.iter().map(|b| Bounds::points(b)));
                        }
                    }
                    let margin = world.physical.ground.options.profile.radius + 1.;
                    let changed = changed.into_iter().map(|b| b.expand(margin)).collect();
                    self.layouts.push(Layout {
                        goals,
                        world,
                        changed,
                    });
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

pub(super) fn attach(
    graphs: &[Arc<District>],
    world: &World,
    request: &super::Search,
    layouts: &mut Vec<Layout>,
    limit: usize,
    report: &mut Report,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    let query = &request.query;
    let Some(interaction) = query.interaction.as_ref().filter(|g| g.airborne) else {
        return Ok(());
    };
    let mut boxes: Vec<_> = placement::sources(world)?
        .iter()
        .filter(|s| {
            request
                .movable
                .as_ref()
                .is_none_or(|ids| ids.contains(&s.id))
        })
        .filter_map(|source| {
            let base = placement::base_height(source)?;
            if distance(source.spawn, query.goal) > source.max_distance + LOCAL_EDGE_RANGE {
                return None;
            }
            let bounds =
                Bounds::points(&source.bodies.iter().flatten().copied().collect::<Vec<_>>());
            Some(BoxSource {
                source,
                base,
                height: bounds.max[1] - base,
                half: ((bounds.max[0] - bounds.min[0]).max(bounds.max[2] - bounds.min[2])) * 0.5,
            })
        })
        .collect();
    boxes.sort_by(|a, b| b.height.total_cmp(&a.height));
    report.limited |= boxes.len() > 4;
    boxes.truncate(4);
    if boxes.is_empty() {
        return Ok(());
    }
    let mut approaches = Vec::new();
    for (block, g) in graphs.iter().enumerate() {
        for (i, &p) in g.nodes.iter().enumerate() {
            if i % 1024 == 0 && cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            if distance(p, query.goal) <= LOCAL_EDGE_RANGE * 2. {
                approaches.push(((block, i as u32), p));
            }
        }
    }
    let mut finish = Finish {
        world,
        query,
        approaches,
        layouts,
        report,
        limit,
        cancelled,
    };
    let jump = world.physical.movement.model.max_jump_height;
    for radius in [0., 1.5, 3., 4.5, 5.5, 6.5, 8.] {
        for high in &boxes {
            for upper in high.positions(world, query.goal, radius) {
                let delta = query.goal[1] - high.top(upper.position);
                if delta > jump + interaction.radius || delta < -interaction.radius {
                    continue;
                }
                // Explore a second step only after proving a launch from
                // the upper box, before spending the joint layout budget.
                let before = finish.report.roof_launches;
                finish.propose(std::slice::from_ref(&upper))?;
                if high.height > jump && finish.report.roof_launches > before {
                    for low in &boxes {
                        if low.source.id == high.source.id {
                            continue;
                        }
                        let spacing = high.half
                            + low.half
                            + 2. * world.physical.ground.options.profile.radius;
                        for lower in low.positions(world, upper.position, spacing) {
                            if high.top(upper.position) - low.top(lower.position) > jump {
                                continue;
                            }
                            finish.propose(&[upper.clone(), lower])?;
                            if finish.full() {
                                break;
                            }
                        }
                        if finish.full() {
                            break;
                        }
                    }
                }
                if finish.full() {
                    finish.report.limited = true;
                    return Ok(());
                }
            }
        }
    }
    Ok(())
}

const EPS: f64 = 1e-5;
/// A candidate rests on an upward collision face under its origin. The
/// caller checks the entire footprint and every other box in the layout.
fn positions(
    world: &World,
    support: &FollowingSupport,
    base: f64,
    x: f64,
    z: f64,
) -> impl Iterator<Item = Point> {
    let bounds = Bounds {
        min: [x - EPS, support.spawn[1] - support.max_distance, z - EPS],
        max: [x + EPS, support.spawn[1] + support.max_distance, z + EPS],
    };
    let mut heights: Vec<_> = world
        .static_triangles(bounds)
        .into_iter()
        .filter(|t| cross(sub(t[1], t[0]), sub(t[2], t[0]))[1] > EPS)
        .filter_map(|t| triangle_height([x, 0., z], t))
        .collect();
    heights.sort_by(|a, b| (a - base).abs().total_cmp(&(b - base).abs()));
    let offset = base - support.spawn[1];
    heights
        .into_iter()
        .take(4)
        .map(move |floor| [x, floor - offset, z])
}
