use super::*;
use std::collections::{BTreeMap, BTreeSet};

fn union(mut intervals: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    intervals.retain(|span| span[0] <= span[1]);
    intervals.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]));
    let mut result: Vec<[f64; 2]> = Vec::new();
    for [lo, hi] in intervals {
        if let Some(last) = result.last_mut()
            && lo <= last[1]
        {
            last[1] = last[1].max(hi);
        } else {
            result.push([lo, hi]);
        }
    }
    result
}

pub type Contact = Option<usize>;

#[derive(Default, PartialEq, Eq, PartialOrd, Ord)]
struct Step {
    next: Contact,
    used: Contact,
    required: Contact,
}

pub enum PoseTransition<'a> {
    Rigid {
        required: Option<(&'a str, usize)>,
        next: Option<(&'a str, usize)>,
    },
    Translated {
        device: &'a str,
        from: usize,
        to: usize,
        interval: [f64; 2],
    },
}
struct Cap {
    support: usize,
    pose: usize,
    triangles: Vec<[Point; 3]>,
    index: Index,
}
struct Translation {
    support: usize,
    from: usize,
    to: usize,
    delta: Point,
    triangles: Vec<[Point; 3]>,
    bounds: Bounds,
}
/// The reported displacement must carry the pose bounds and the actual
/// contact faces together. Matching bounds alone cannot exclude rotation.
fn translating_caps(
    support: &MovingSupport,
    from: usize,
    to: usize,
    body: usize,
    delta: Point,
) -> Vec<&Surface> {
    let (Some(a), Some(b)) = (support.poses.get(from), support.poses.get(to)) else {
        return vec![];
    };
    if distance(delta, [0.; 3]) < 1e-9
        || distance(add(a.min, delta), b.min) > 1e-6
        || distance(add(a.max, delta), b.max) > 1e-6
    {
        return vec![];
    }
    let caps = |pose| {
        support
            .surfaces
            .iter()
            .zip(&support.surface_poses)
            .filter(|(surface, spans)| {
                surface.vertices.len() >= 3
                    && spans
                        .iter()
                        .any(|s| s.body == body && s.from_pose == pose && s.to_pose == pose)
            })
            .map(|(surface, _)| surface)
            .collect::<Vec<_>>()
    };
    let first = caps(from);
    let last = caps(to);
    let matches = |a: &Surface, b: &Surface| {
        a.vertices.len() == b.vertices.len()
            && a.vertices.iter().all(|&p| {
                b.vertices
                    .iter()
                    .any(|&q| distance(add(p, delta), q) <= 1e-6)
            })
            && b.vertices.iter().all(|&q| {
                a.vertices
                    .iter()
                    .any(|&p| distance(add(p, delta), q) <= 1e-6)
            })
    };
    if first.iter().all(|a| last.iter().any(|b| matches(a, b)))
        && last.iter().all(|b| first.iter().any(|a| matches(a, b)))
    {
        first
    } else {
        vec![]
    }
}

impl MovingSupport {
    pub(crate) fn translates(&self, from: usize, to: usize, body: usize, delta: Point) -> bool {
        // An intermediate pose moves the whole support, including other bodies.
        let mut bodies = BTreeSet::from([body]);
        for span in self.surface_poses.iter().flatten() {
            if span.from_pose == span.to_pose && (span.from_pose == from || span.from_pose == to) {
                bodies.insert(span.body);
            }
        }
        bodies
            .into_iter()
            .all(|b| !translating_caps(self, from, to, b, delta).is_empty())
    }
}

impl Translation {
    fn prepare(support: usize, facts: &MovingSupport) -> Vec<Self> {
        // A conveyor may admit a fixed pose between its sampled endpoints even
        // when its speed is unknown. This certifies contact, never a timed ride.
        if facts.family != "conveyor" {
            return Vec::new();
        }
        let mut result = Vec::new();
        for transfer in &facts.transfers {
            let (Some(from), Some(to), Some(body)) =
                (transfer.from_pose, transfer.to_pose, transfer.body)
            else {
                continue;
            };
            let delta = sub(transfer.to, transfer.from);
            for face in translating_caps(facts, from, to, body, delta) {
                let triangles = (1..face.vertices.len() - 1)
                    .map(|k| [face.vertices[0], face.vertices[k], face.vertices[k + 1]])
                    .collect();
                let bounds = Bounds::points(
                    &face
                        .vertices
                        .iter()
                        .copied()
                        .chain(face.vertices.iter().map(|&p| add(p, delta)))
                        .collect::<Vec<_>>(),
                );
                result.push(Self {
                    support,
                    from,
                    to,
                    delta,
                    triangles,
                    bounds,
                });
            }
        }
        result
    }
}
pub(super) struct Catalog {
    caps: Vec<Cap>,
    translations: Vec<Translation>,
    enabled: bool,
    empty: Index,
}
impl Catalog {
    pub(super) fn new(devices: Option<&DeviceFacts>) -> Self {
        let mut caps = Vec::new();
        let mut translations = Vec::new();
        let mut enabled = false;
        for (support, facts) in devices.iter().flat_map(|d| &d.moving_supports).enumerate() {
            if facts.circular.is_some() || facts.assumption != "phase-free-swept-support" {
                continue;
            }
            enabled |= !facts.surfaces.is_empty();
            translations.extend(Translation::prepare(support, facts));
            let mut poses: BTreeMap<usize, Vec<[Point; 3]>> = BTreeMap::new();
            for (surface, face) in facts.surfaces.iter().enumerate() {
                let triangles: Vec<_> = (1..face.vertices.len().saturating_sub(1))
                    .map(|i| [face.vertices[0], face.vertices[i], face.vertices[i + 1]])
                    .collect();
                // Missing pose provenance cannot distinguish a rigid cap from
                // a swept hull. Only authored cap associations certify walking.
                for span in facts.surface_poses.get(surface).into_iter().flatten() {
                    if span.from_pose == span.to_pose && span.from_pose < facts.poses.len() {
                        poses
                            .entry(span.from_pose)
                            .or_default()
                            .extend(triangles.iter().copied());
                    }
                }
            }
            for (pose, triangles) in poses {
                caps.push(Cap {
                    support,
                    pose,
                    index: Index::new(
                        &triangles
                            .iter()
                            .map(|t| Bounds::points(t))
                            .collect::<Vec<_>>(),
                    ),
                    triangles,
                });
            }
        }
        Self {
            caps,
            translations,
            enabled,
            empty: Index::new(&[]),
        }
    }
}
impl World {
    fn translated_contacts<'a>(
        &'a self,
        segments: &[Segment],
        mut emit: impl FnMut(&'a Translation, [f64; 2]) -> bool,
    ) {
        // Keep one continuous parameter for the entire candidate, including
        // gait splits. Mixed walk/ride episodes require parameter-aware search
        // labels and remain outside this conservative whole-walk fallback.
        if segments.is_empty() || segments.iter().any(|s| s.mode != "walk") {
            return;
        }
        let points: Vec<_> = segments
            .iter()
            .flat_map(|s| s.points.iter().copied())
            .collect();
        let bounds = Bounds::points(&points);
        let radius = self.physical.ground.options.profile.radius;
        let up = self.physical.movement.max_slope.to_radians().cos();
        for translation in &self.devices.contacts.translations {
            let swept = translation.bounds.expand(radius + 0.03);
            if (0..3).any(|axis| {
                bounds.min[axis] < swept.min[axis] || bounds.max[axis] > swept.max[axis]
            }) {
                continue;
            }
            let faces: Vec<_> = translation
                .triangles
                .iter()
                .filter_map(|&triangle| {
                    support_normal(triangle, up, true).map(|normal| (triangle, normal))
                })
                .collect();
            let mut feasible: Vec<[f64; 2]> = vec![[0., 1.]];
            for &point in &points {
                // Moving the roof by t*delta is equivalent to moving the feet
                // by -t*delta against its original cap. The existing capsule
                // support envelope supplies continuous candidate intervals,
                // including finite edge contact and face-normal roundoff. The
                // selected concrete pose still needs the full chord proof.
                let mut intervals = Vec::new();
                for &(triangle, normal) in &faces {
                    support_intervals(
                        [point, sub(point, translation.delta)],
                        triangle,
                        normal,
                        radius,
                        0.02,
                        &mut intervals,
                    );
                }
                let intervals = union(intervals);
                feasible = union(
                    feasible
                        .iter()
                        .flat_map(|a| {
                            intervals
                                .iter()
                                .map(move |b| [a[0].max(b[0]), a[1].min(b[1])])
                        })
                        .collect(),
                );
                if feasible.is_empty() {
                    break;
                }
            }
            for [lo, hi] in feasible {
                let t = (lo + hi) * 0.5;
                let delta = scale(translation.delta, t);
                let triangles: Vec<_> = translation
                    .triangles
                    .iter()
                    .map(|face| face.map(|p| add(p, delta)))
                    .collect();
                let index = Index::new(
                    &triangles
                        .iter()
                        .map(|face| Bounds::points(face))
                        .collect::<Vec<_>>(),
                );
                // The interval proposes one concrete cap. Recheck every chord
                // with the ordinary continuous support proof before accepting it.
                if !segments.iter().all(|s| {
                    s.points
                        .windows(2)
                        .all(|p| self.contact_span_with([p[0], p[1]], &index, &triangles))
                }) {
                    continue;
                }
                if emit(translation, [lo, hi]) {
                    return;
                }
            }
        }
    }
    pub fn has_contacts(&self) -> bool {
        self.devices.contacts.enabled
    }

    fn walk_on_pose(&self, segment: &Segment, cap: Option<&Cap>) -> bool {
        let (index, triangles) = cap.map_or((&self.devices.contacts.empty, &[][..]), |c| {
            (&c.index, c.triangles.as_slice())
        });
        // A step has two standing contacts and a clearance corner. Validate
        // the sampled prefix itself. Rebuilding a walk to a clipped pickup
        // would move the samples and could change the step being checked.
        let mut points = segment.points.as_slice();
        while let [a, b, rest @ ..] = points {
            let corner = rest.first().filter(|c| {
                (horizontal(*a, *b) == 0. && b[1] > a[1] && b[1] == c[1])
                    || (horizontal(*b, **c) == 0. && b[1] > c[1] && b[1] == a[1])
            });
            let end = *corner.unwrap_or(b);
            points = &points[if corner.is_some() { 2 } else { 1 }..];
            if corner.is_none() && self.contact_span_with([*a, end], index, triangles) {
                continue;
            }
            // The configured footprint can follow a rounded rim between two samples.
            // Longer unsampled chords still require the ordinary tight proof.
            if (corner.is_none() && horizontal(*a, end) > self.walk_spacing() + 1e-9)
                || !self.contact_span_with([*a, *a], index, triangles)
                || !self.contact_span_with([end, end], index, triangles)
                || !self.support_span_with([*a, end], false, index, triangles, self.support_search)
            {
                return false;
            }
        }
        true
    }
    fn contact_span_with(&self, path: [Point; 2], index: &Index, triangles: &[[Point; 3]]) -> bool {
        if self.support_span_with(path, true, index, triangles, CONTACT_ENVELOPE) {
            return true;
        }
        if !self.support_span_with(path, false, index, triangles, CONTACT_ENVELOPE) {
            return false;
        }
        let radius = self.physical.ground.options.profile.radius;
        let up = self.physical.movement.max_slope.to_radians().cos();
        let count = (distance(path[0], path[1]) / (radius / 8.).max(WALK_SAMPLE_MIN))
            .ceil()
            .max(2.) as usize;
        (0..=count).all(|i| {
            let point = lerp(path[0], path[1], i as f64 / count as f64);
            let bounds = Bounds::points(&[point]).expand(radius + self.support_search);
            let mut supported = false;
            for (index, triangles) in [
                (&self.collision_index.probes, self.collision.as_slice()),
                (self.box_support_index.as_ref(), self.box_support.as_slice()),
                (
                    &self.devices.circular_index,
                    self.devices.circular.as_slice(),
                ),
                (index, triangles),
            ] {
                index.query(bounds, |j| {
                    let triangle = triangles[j];
                    if let Some(normal) = support_normal(triangle, up, true)
                        && let Some(height) = sphere_support(point, triangle, normal, radius)
                    {
                        let gap = point[1] - height;
                        if (-1e-6..=WALK_CLEARANCE + 1e-6).contains(&gap)
                            || (height + STANDING_OFFSET - point[1]).abs() <= WALK_TRACE_TOLERANCE
                        {
                            supported = true;
                            return true;
                        }
                    }
                    false
                });
                if supported {
                    break;
                }
            }
            supported
        })
    }
    fn triangle_contact(&self, point: Point, triangle: [Point; 3]) -> bool {
        let radius = self.physical.ground.options.profile.radius;
        let up = self.physical.movement.max_slope.to_radians().cos();
        let Some(normal) = support_normal(triangle, up, true) else {
            return false;
        };
        let Some(height) = sphere_support(point, triangle, normal, radius) else {
            return false;
        };
        (-1e-6..=WALK_CLEARANCE + 1e-6).contains(&(point[1] - height))
            || (height + STANDING_OFFSET - point[1]).abs() <= WALK_TRACE_TOLERANCE
    }

    /// A swept hull and a different body at the same pose cannot authorize boarding.
    pub(crate) fn ride_bodies(
        &self,
        support: &MovingSupport,
        pose: usize,
        point: Point,
    ) -> BTreeSet<usize> {
        let mut bodies = BTreeSet::new();
        for (face, spans) in support.surfaces.iter().zip(&support.surface_poses) {
            let mut caps = spans
                .iter()
                .filter(|span| span.from_pose == pose && span.to_pose == pose)
                .peekable();
            if caps.peek().is_none() {
                continue;
            }
            if (1..face.vertices.len().saturating_sub(1)).any(|i| {
                let triangle = [face.vertices[0], face.vertices[i], face.vertices[i + 1]];
                if support.circular.is_some() {
                    return triangle_height(point, triangle).is_some_and(|y| {
                        (point[1] - y - crate::circular::CLEARANCE).abs() <= 1e-6
                    });
                }
                self.triangle_contact(point, triangle)
            }) {
                bodies.extend(caps.map(|span| span.body));
            }
        }
        bodies
    }
    fn cap_contact(&self, point: Point, key: usize) -> bool {
        let cap = &self.devices.contacts.caps[key];
        let radius = self.physical.ground.options.profile.radius;
        cap.index
            .query(Bounds::points(&[point]).expand(radius + 0.03), |i| {
                self.triangle_contact(point, cap.triangles[i])
            })
    }
    pub(crate) fn static_contact(&self, point: Point) -> bool {
        self.contact_span_with([point, point], &self.devices.contacts.empty, &[])
    }

    /// Export the admissible bindings of a directed graph action. Local cap
    /// numbers are not portable across independently loaded districts, so a
    /// continuing pose is identified by its authored device and pose ordinal.
    /// A missing input constraint allows a new boarding. A missing output
    /// releases the pose. An empty list has no compatible continuation.
    pub fn pose_transitions(&self, segment: &Segment) -> Vec<PoseTransition<'_>> {
        let pose = |key: usize| {
            let cap = &self.devices.contacts.caps[key];
            let device = &self.physical.devices.as_ref().unwrap().moving_supports[cap.support];
            (device.id.as_str(), cap.pose)
        };
        let steps = self.contact_steps(None, segment);
        let mut choices: Vec<_> = steps
            .iter()
            .map(|step| PoseTransition::Rigid {
                required: step.required.map(pose),
                next: step.next.map(pose),
            })
            .collect();
        // An early walk can fit both a sampled cap and an intermediate
        // position. A later step may require the latter.
        if segment.mode == "walk" && !steps.iter().any(|s| s.used.is_none()) {
            self.translated_contacts(std::slice::from_ref(segment), |t, interval| {
                let facts = &self.physical.devices.as_ref().unwrap().moving_supports;
                choices.push(PoseTransition::Translated {
                    device: &facts[t.support].id,
                    from: t.from,
                    to: t.to,
                    interval,
                });
                false
            });
        }
        choices
    }

    pub fn contact_next(&self, active: Contact, segment: &Segment) -> Vec<Contact> {
        let mut next: Vec<_> = self
            .contact_steps(active, segment)
            .into_iter()
            .map(|step| step.next)
            .collect();
        next.sort_unstable();
        next.dedup();
        next
    }
    fn contact_steps(&self, active: Contact, segment: &Segment) -> Vec<Step> {
        if !self.has_contacts() {
            return vec![Step::default()];
        }
        if segment.traversal == Some("moving-support") {
            let Some(ride) = segment
                .connection
                .as_deref()
                .and_then(|id| crate::rides::Ride::resolve(self, id).ok())
            else {
                return vec![];
            };
            if ride.support.circular.is_some() {
                return vec![Step::default()];
            }
            let Ok([from, to]) = ride.poses() else {
                return vec![];
            };
            let cap_at = |pose| {
                self.devices
                    .contacts
                    .caps
                    .iter()
                    .position(|cap| cap.support == ride.support_index && cap.pose == pose)
            };
            let required = if ride.partial {
                if active.is_some() || !self.static_contact(segment.start()) {
                    return vec![];
                }
                None
            } else {
                let Some(source) = cap_at(from) else {
                    return vec![];
                };
                if active.is_some_and(|key| key != source)
                    || !self.cap_contact(segment.start(), source)
                {
                    return vec![];
                }
                Some(source)
            };
            if self.static_contact(segment.end()) {
                return vec![Step {
                    required,
                    ..Step::default()
                }];
            }
            let Some(target) = cap_at(to).filter(|&key| self.cap_contact(segment.end(), key))
            else {
                return vec![];
            };
            return vec![Step {
                next: Some(target),
                required,
                used: None,
            }];
        }
        if let Some(flight) = &segment.flight
            && flight.grounded > 1
        {
            // A run-off rolls around the lip, beyond the walking slope limit.
            // Its sampled foot contacts must still share one pose through takeoff.
            let approach = &segment.points[..flight.grounded];
            let moving: Vec<_> = approach
                .iter()
                .copied()
                .filter(|&p| !self.static_contact(p))
                .collect();
            if moving.is_empty() {
                return vec![Step::default()];
            }
            return (0..self.devices.contacts.caps.len())
                .filter(|&key| {
                    active.is_none_or(|k| key == k)
                        && moving.iter().all(|&p| self.cap_contact(p, key))
                })
                .map(|key| Step {
                    required: Some(key),
                    used: Some(key),
                    next: None,
                })
                .collect();
        }
        if segment.mode != "walk" {
            return vec![Step::default()];
        }
        let bounds = Bounds::points(&segment.points)
            .expand(self.physical.ground.options.profile.radius + 0.03);
        if !self.devices.moving_index.query(bounds, |_| true) {
            return vec![Step::default()];
        }
        if self.walk_on_pose(segment, None) {
            return vec![Step::default()];
        }
        let free_start = self.static_contact(segment.start());
        let end_static = self.static_contact(segment.end());
        let mut next = Vec::new();
        for (key, cap) in self.devices.contacts.caps.iter().enumerate() {
            if !free_start && active.is_some_and(|i| i != key) {
                continue;
            }
            if !cap.index.query(bounds, |_| true) {
                continue;
            }
            if self.walk_on_pose(segment, Some(cap)) {
                next.push(Step {
                    next: (!end_static).then_some(key),
                    used: Some(key),
                    required: (!free_start).then_some(key),
                });
            }
        }
        next.sort_unstable();
        next.dedup();
        next
    }

    pub fn contact_receipts(&self, segments: &[Segment]) -> Option<Vec<serde_json::Value>> {
        if !self.has_contacts() {
            return Some(Vec::new());
        }
        let mut states = BTreeMap::from([(None, BTreeSet::new())]);
        for segment in segments {
            let mut next = BTreeMap::new();
            for (&active, used) in &states {
                for step in self.contact_steps(active, segment) {
                    let mut used = used.clone();
                    if let Some(key) = step.used {
                        used.insert(key);
                    }
                    next.entry(step.next).or_insert(used);
                }
            }
            if next.is_empty() {
                let mut chosen = None;
                self.translated_contacts(segments, |translation, interval| {
                    chosen = Some((translation, interval));
                    true
                });
                let (translation, [lo, hi]) = chosen?;
                let t = (lo + hi) * 0.5;
                let source = &self.physical.devices.as_ref()?.moving_supports[translation.support];
                let a = &source.poses[translation.from];
                let b = &source.poses[translation.to];
                return Some(vec![
                    serde_json::json!({"device":source.id,"family":source.family,"min":lerp(a.min,b.min,t),"max":lerp(a.max,b.max,t),"role":"use"}),
                ]);
            }
            states = next;
        }
        let used = states.into_values().next()?;
        let facts: Vec<_> = self
            .physical
            .devices
            .iter()
            .flat_map(|d| &d.moving_supports)
            .collect();
        Some(used.into_iter().filter_map(|key|{
            let cap=&self.devices.contacts.caps[key];let source=facts[cap.support];let pose=source.poses.get(cap.pose)?;
            Some(serde_json::json!({"device":source.id,"family":source.family,"min":pose.min,"max":pose.max,"role":"use"}))
        }).collect())
    }
}
