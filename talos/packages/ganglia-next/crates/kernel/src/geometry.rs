use crate::types::Point;
use std::sync::{Arc, OnceLock};

pub fn add(a: Point, b: Point) -> Point {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
pub fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
pub fn scale(a: Point, s: f64) -> Point {
    [a[0] * s, a[1] * s, a[2] * s]
}
pub fn dot(a: Point, b: Point) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn cross(a: Point, b: Point) -> Point {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
pub fn distance(a: Point, b: Point) -> f64 {
    dot(sub(a, b), sub(a, b)).sqrt()
}
pub fn lerp(a: Point, b: Point, t: f64) -> Point {
    add(a, scale(sub(b, a), t))
}
pub fn horizontal(a: Point, b: Point) -> f64 {
    (a[0] - b[0]).hypot(a[2] - b[2])
}

#[derive(Clone, Copy, serde::Deserialize)]
pub struct Bounds {
    pub min: Point,
    pub max: Point,
}
impl Bounds {
    pub fn points(points: &[Point]) -> Self {
        let mut bounds = Self {
            min: [f64::INFINITY; 3],
            max: [f64::NEG_INFINITY; 3],
        };
        for p in points {
            for (axis, value) in p.iter().enumerate() {
                bounds.min[axis] = bounds.min[axis].min(*value);
                bounds.max[axis] = bounds.max[axis].max(*value);
            }
        }
        bounds
    }
    fn union(self, other: Self) -> Self {
        Self {
            min: std::array::from_fn(|i| self.min[i].min(other.min[i])),
            max: std::array::from_fn(|i| self.max[i].max(other.max[i])),
        }
    }
    pub fn expand(self, r: f64) -> Self {
        Self {
            min: self.min.map(|v| v - r),
            max: self.max.map(|v| v + r),
        }
    }
    pub fn overlaps(self, other: Self) -> bool {
        (0..3).all(|i| self.min[i] <= other.max[i] && self.max[i] >= other.min[i])
    }
}
// Boolean collision tests are indifferent to triangle order. Goals, contact
// ties and footprint clipping can depend on it. A replay window normally
// needs only probes, whereas a district enumerates faces while compiling.
pub(crate) struct CollisionIndex {
    pub probes: Index,
    ordered: Option<OnceLock<Index>>,
}

impl CollisionIndex {
    pub fn new(bounds: Arc<[Bounds]>, fast_probes: bool) -> Self {
        let items = (0..bounds.len()).collect();
        Self {
            probes: Index::construct(bounds, items, fast_probes),
            ordered: fast_probes.then(OnceLock::new),
        }
    }

    pub fn ordered(&self) -> &Index {
        match &self.ordered {
            None => &self.probes,
            Some(index) => index.get_or_init(|| Index::all(self.probes.item_bounds.clone())),
        }
    }
}

pub struct Index {
    nodes: Vec<Node>,
    item_bounds: Arc<[Bounds]>,
    items: Vec<usize>,
}
struct Node {
    bounds: Bounds,
    next: usize,
    item_start: usize,
    item_count: usize,
}
impl Index {
    pub fn new(bounds: &[Bounds]) -> Self {
        Self::all(Arc::from(bounds))
    }

    pub fn all(bounds: Arc<[Bounds]>) -> Self {
        let items = (0..bounds.len()).collect();
        Self::with_items(bounds, items)
    }

    pub fn with_items(bounds: Arc<[Bounds]>, items: Vec<usize>) -> Self {
        Self::construct(bounds, items, false)
    }

    fn construct(bounds: Arc<[Bounds]>, mut items: Vec<usize>, partition: bool) -> Self {
        // A window can construct three independent trees at once. Share
        // the available cores and avoid spawning threads for short branches.
        let lanes = if items.len() < 60_000 {
            1
        } else {
            (std::thread::available_parallelism().map_or(1, usize::from) / 3)
                .clamp(1, 4)
                .min(items.len() / 30_000)
        };
        Self::subtree(&mut items, &bounds, partition, lanes)
    }

    fn subtree(items: &mut [usize], bounds: &Arc<[Bounds]>, partition: bool, lanes: usize) -> Self {
        let mut tree = Self {
            nodes: Vec::new(),
            item_bounds: bounds.clone(),
            items: Vec::with_capacity(items.len()),
        };
        if !items.is_empty() {
            tree.build(items, bounds, partition, lanes);
        }
        tree
    }

    fn build(
        &mut self,
        items: &mut [usize],
        bounds: &Arc<[Bounds]>,
        partition: bool,
        lanes: usize,
    ) {
        let envelope = items
            .iter()
            .fold(bounds[items[0]], |a, &i| a.union(bounds[i]));
        let id = self.nodes.len();
        self.nodes.push(Node {
            bounds: envelope,
            next: 0,
            item_start: self.items.len(),
            item_count: 0,
        });
        if items.len() <= 8 {
            self.nodes[id].item_count = items.len();
            self.items.extend_from_slice(items);
        } else {
            let axis = (0..3)
                .max_by(|&a, &b| {
                    (envelope.max[a] - envelope.min[a])
                        .total_cmp(&(envelope.max[b] - envelope.min[b]))
                })
                .unwrap();
            let compare = |&a: &usize, &b: &usize| {
                (bounds[a].min[axis] + bounds[a].max[axis])
                    .total_cmp(&(bounds[b].min[axis] + bounds[b].max[axis]))
            };
            let mid = items.len() / 2;
            if partition {
                items.select_nth_unstable_by(mid, compare);
            } else {
                items.sort_unstable_by(compare);
            }
            let (left, right) = items.split_at_mut(mid);
            // Keep the established right-first query order, including ties in
            // support projection. Write a subtree in the order it is visited.
            if lanes == 1 {
                self.build(right, bounds, partition, 1);
                self.build(left, bounds, partition, 1);
            } else {
                let other = std::thread::scope(|scope| {
                    let job = scope.spawn(|| Self::subtree(left, bounds, partition, lanes / 2));
                    self.build(right, bounds, partition, lanes - lanes / 2);
                    job.join().unwrap()
                });
                // Subtree offsets are local. Relocate them at the same
                // point in traversal order as the serial builder.
                let next = self.nodes.len();
                let start = self.items.len();
                self.items.extend(other.items);
                self.nodes.extend(other.nodes.into_iter().map(|node| Node {
                    next: next + node.next,
                    item_start: start + node.item_start,
                    ..node
                }));
            }
        }
        self.nodes[id].next = self.nodes.len();
    }
    pub fn query(&self, bounds: Bounds, visit: impl FnMut(usize) -> bool) -> bool {
        self.query_where(|candidate| candidate.overlaps(bounds), visit)
    }

    /// A rejected bounds test must exclude every item enclosed by those bounds.
    pub fn query_where(
        &self,
        mut intersects: impl FnMut(Bounds) -> bool,
        mut visit: impl FnMut(usize) -> bool,
    ) -> bool {
        let mut id = 0;
        while let Some(node) = self.nodes.get(id) {
            if !intersects(node.bounds) {
                id = node.next;
                continue;
            }
            if self.items[node.item_start..node.item_start + node.item_count]
                .iter()
                .any(|&item| intersects(self.item_bounds[item]) && visit(item))
            {
                return true;
            }
            id += 1;
        }
        false
    }
}
pub fn triangle_height(p: Point, t: [Point; 3]) -> Option<f64> {
    let [a, b, c] = t;
    let det = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
    if det.abs() < 1e-12 {
        return None;
    }
    let u = ((b[2] - c[2]) * (p[0] - c[0]) + (c[0] - b[0]) * (p[2] - c[2])) / det;
    let v = ((c[2] - a[2]) * (p[0] - c[0]) + (a[0] - c[0]) * (p[2] - c[2])) / det;
    (u >= -1e-8 && v >= -1e-8 && u + v <= 1. + 1e-8)
        .then_some(u * a[1] + v * b[1] + (1. - u - v) * c[1])
}

pub fn sphere_support(p: Point, triangle: [Point; 3], normal: Point, radius: f64) -> Option<f64> {
    sphere_contact(p, triangle, normal, radius).map(|contact| contact.height)
}

#[derive(Clone, Copy)]
pub(crate) struct SphereContact {
    // At a rim the capsule's lowest point lies below the surface it touches.
    pub height: f64,
    pub surface: f64,
    pub moving: bool,
}

pub(crate) fn sphere_contact(
    p: Point,
    triangle: [Point; 3],
    normal: Point,
    radius: f64,
) -> Option<SphereContact> {
    let contact = sub(p, scale(normal, radius));
    if let Some(surface) = triangle_height(contact, triangle) {
        return Some(SphereContact {
            height: surface + radius * (normal[1] - 1.),
            surface,
            moving: false,
        });
    }
    // Outside the face, the highest sphere contact lies on an edge or corner.
    // The contact height along an edge is concave, so clamp its stationary point
    // to the edge and let the endpoints account for the corners.
    let radius_squared = radius * radius;
    (0..3)
        .filter_map(|i| {
            let a = triangle[i];
            let [dx, dy, dz] = sub(triangle[(i + 1) % 3], a);
            let [x, _, z] = sub(p, a);
            let length_squared = dx * dx + dz * dz;
            let projection = (x * dx + z * dz) / length_squared;
            let distance_squared = (x - projection * dx).powi(2) + (z - projection * dz).powi(2);
            let reach_squared = radius_squared - distance_squared;
            if reach_squared < 0. {
                return None;
            }
            let fraction = (projection
                + dy * (reach_squared / (length_squared * (length_squared + dy * dy))).sqrt())
            .clamp(0., 1.);
            let distance_squared = (x - fraction * dx).powi(2) + (z - fraction * dz).powi(2);
            let surface = a[1] + fraction * dy;
            (distance_squared <= radius_squared).then(|| SphereContact {
                height: surface + (radius_squared - distance_squared).sqrt() - radius,
                surface,
                moving: false,
            })
        })
        .max_by(|a, b| a.height.total_cmp(&b.height))
}

pub type Interval = [f64; 2];
const SPAN: Interval = [0., 1.];
const EMPTY: Interval = [1., 0.];

fn clip_positive(interval: &mut Interval, first: f64, last: f64) {
    if first < 0. && last < 0. {
        *interval = EMPTY;
    } else if first < 0. {
        interval[0] = interval[0].max(first / (first - last));
    } else if last < 0. {
        interval[1] = interval[1].min(first / (first - last));
    }
}

fn face_interval([a, b]: [Point; 2], triangle: [Point; 3]) -> Interval {
    let winding = cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]))[1];
    let mut interval = SPAN;
    for i in 0..3 {
        let p = triangle[i];
        let edge = sub(triangle[(i + 1) % 3], p);
        let side = |point| cross(edge, sub(point, p))[1] / winding + 1e-9;
        clip_positive(&mut interval, side(a), side(b));
    }
    interval
}

pub fn face_support_interval(
    path: [Point; 2],
    triangle: [Point; 3],
    normal: Point,
    radius: f64,
    clearance: f64,
) -> Interval {
    let [first, last] = path.map(|point| {
        let center = add(point, [0., radius, 0.]);
        dot(sub(center, triangle[0]), normal) - radius
    });
    // The signed normal gap is the vertical feet gap scaled by normal.y.
    // At the supported height, the sphere touches the face at this tangent XZ.
    let upper = clearance * normal[1];
    if (first < 0. && last < 0.) || (first > upper && last > upper) {
        return EMPTY;
    }
    let tangent = path.map(|point| sub(point, scale(normal, radius)));
    let mut interval = face_interval(tangent, triangle);
    clip_positive(&mut interval, first, last);
    clip_positive(&mut interval, upper - first, upper - last);
    interval
}

fn ball_interval(offset: Point, velocity: Point, radius: f64) -> Interval {
    let speed_squared = dot(velocity, velocity);
    let along = dot(offset, velocity);
    let separation = dot(offset, offset) - radius * radius;
    if speed_squared == 0. {
        return if separation <= 0. { SPAN } else { EMPTY };
    }
    let discriminant = along * along - speed_squared * separation;
    if discriminant < 0. {
        return EMPTY;
    }
    let root = discriminant.sqrt();
    [
        ((-along - root) / speed_squared).max(0.),
        ((-along + root) / speed_squared).min(1.),
    ]
}

// A finite edge's radius neighbourhood is a cylinder and two end balls.
fn edge_intervals(path: [Point; 2], edge: [Point; 2], radius: f64) -> [Interval; 3] {
    let [a, b] = path;
    let [p, q] = edge;
    let velocity = sub(b, a);
    let direction = sub(q, p);
    let offset = sub(a, p);
    let squared = dot(direction, direction);
    let mut cylinder = EMPTY;
    if squared > 0. {
        let start = dot(offset, direction) / squared;
        let change = dot(velocity, direction) / squared;
        cylinder = ball_interval(
            sub(offset, scale(direction, start)),
            sub(velocity, scale(direction, change)),
            radius,
        );
        clip_positive(&mut cylinder, start, start + change);
        clip_positive(&mut cylinder, 1. - start, 1. - start - change);
    }
    [
        cylinder,
        ball_interval(offset, velocity, radius),
        ball_interval(sub(a, q), velocity, radius),
    ]
}

pub fn support_intervals(
    path: [Point; 2],
    triangle: [Point; 3],
    normal: Point,
    radius: f64,
    tolerance: f64,
    intervals: &mut Vec<Interval>,
) {
    let edge = |i| [triangle[i], triangle[(i + 1) % 3]];
    let flat = |[x, _, z]: Point| [x, 0., z];
    let centers = path.map(|p| add(p, [0., radius, 0.]));
    let distances = centers.map(|p| dot(sub(p, triangle[0]), normal));
    let [first, last] = distances;
    let reach = radius + tolerance;
    // Every face, edge and vertex is in the same plane. Its nearest
    // feature is out of reach when the whole span stays outside the band.
    if first.min(last) > reach + 1e-9 || first.max(last) < -reach - 1e-9 {
        return;
    }
    let projected = std::array::from_fn(|i| sub(centers[i], scale(normal, distances[i])));
    let mut plane = face_interval(projected, triangle);
    clip_positive(&mut plane, first, last);
    clip_positive(&mut plane, reach - first, reach - last);
    let projected_path = face_interval(path, triangle);
    if projected_path == SPAN && plane == SPAN {
        intervals.push(SPAN);
        return;
    }

    // Height tolerance applies to contact, while horizontal reach stays at the
    // physical radius. Intersect the intervals so tolerance cannot bridge a gap.
    let footprint = std::iter::once(projected_path)
        .chain((0..3).flat_map(|i| edge_intervals(path.map(flat), edge(i).map(flat), radius)));
    let mut contact = [EMPTY; 10];
    contact[0] = plane;
    for i in 0..3 {
        contact[1 + i * 3..4 + i * 3].copy_from_slice(&edge_intervals(centers, edge(i), reach));
    }
    for [near, far] in footprint.filter(|interval| interval[0] <= interval[1]) {
        for [start, end] in contact {
            let overlap = [near.max(start), far.min(end)];
            if overlap[0] <= overlap[1] {
                intervals.push(overlap);
            }
        }
    }
}

pub fn point_segment(p: Point, a: Point, b: Point) -> f64 {
    let d = sub(b, a);
    let den = dot(d, d);
    distance(
        p,
        lerp(
            a,
            b,
            if den > 0. {
                (dot(sub(p, a), d) / den).clamp(0., 1.)
            } else {
                0.
            },
        ),
    )
}
fn edge_interiors_within(a: Point, b: Point, c: Point, d: Point, limit: f64) -> bool {
    let u = sub(b, a);
    let v = sub(d, c);
    let w = sub(a, c);
    let aa = dot(u, u);
    let bb = dot(u, v);
    let cc = dot(v, v);
    let dd = dot(u, w);
    let ee = dot(v, w);
    let den = aa * cc - bb * bb;
    if den > 1e-20 {
        let s = (bb * ee - cc * dd) / den;
        let t = (aa * ee - bb * dd) / den;
        if (0. ..=1.).contains(&s) && (0. ..=1.).contains(&t) {
            return distance(lerp(a, b, s), lerp(c, d, t)) <= limit;
        }
    }
    false
}
pub fn point_triangle(p: Point, t: [Point; 3]) -> f64 {
    let [a, b, c] = t;
    let n = cross(sub(b, a), sub(c, a));
    let nn = dot(n, n);
    if nn > 1e-20 {
        let q = sub(p, scale(n, dot(sub(p, a), n) / nn));
        let signs = [
            dot(cross(sub(b, a), sub(q, a)), n),
            dot(cross(sub(c, b), sub(q, b)), n),
            dot(cross(sub(a, c), sub(q, c)), n),
        ];
        if signs.iter().all(|v| *v >= -1e-12) {
            return distance(p, q);
        }
    }
    point_segment(p, a, b)
        .min(point_segment(p, b, c))
        .min(point_segment(p, c, a))
}
fn pierces_triangle(a: Point, b: Point, t: [Point; 3]) -> bool {
    let n = cross(sub(t[1], t[0]), sub(t[2], t[0]));
    let den = dot(sub(b, a), n);
    if den.abs() > 1e-15 {
        let f = dot(sub(t[0], a), n) / den;
        return (0. ..=1.).contains(&f) && point_triangle(lerp(a, b, f), t) < 1e-9;
    }
    false
}
pub fn triangles_within(a: [Point; 3], b: [Point; 3], limit: f64) -> bool {
    // Each vertex and edge pair contributes to the same minimum from either
    // direction. Evaluate it once and stop as soon as the body is obstructed.
    for i in 0..3 {
        if pierces_triangle(a[i], a[(i + 1) % 3], b)
            || pierces_triangle(b[i], b[(i + 1) % 3], a)
            || point_triangle(a[i], b) <= limit
            || point_triangle(b[i], a) <= limit
        {
            return true;
        }
    }
    // The vertex-to-triangle checks already cover all edge endpoints.
    // Only a closest pair in the interiors of both edges can add a hit.
    (0..3).any(|i| {
        (0..3).any(|j| edge_interiors_within(a[i], a[(i + 1) % 3], b[j], b[(j + 1) % 3], limit))
    })
}
