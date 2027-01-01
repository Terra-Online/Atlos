#[path = "contacts.rs"]
mod contacts;
use crate::{devices::RopeDrop, geometry::*, types::*, walls::Walls};
pub use contacts::{Contact, PoseTransition};
use std::{
    collections::HashSet,
    sync::{Arc, OnceLock},
    thread,
};

pub(crate) const STANDING_OFFSET: f64 = 0.005;
const CONTACT_ENVELOPE: f64 = 0.02;
const STEP_EPSILON: f64 = 1e-6;
const WALK_CLEARANCE: f64 = 0.01;
const WALK_TRACE_TOLERANCE: f64 = 0.025;
const WALK_SAMPLE_MIN: f64 = 0.025;

#[derive(Clone)]
pub struct World {
    pub physical: Arc<Physical>,
    support_search: f64,
    devices: Arc<DeviceIndex>,
    ground: Arc<Vec<[Point; 3]>>,
    ground_index: Arc<OnceLock<Index>>,
    collision: Arc<Vec<[Point; 3]>>,
    collision_index: Arc<CollisionIndex>,
    static_support_index: Arc<Index>,
    static_support_normals: Arc<Vec<Option<Point>>>,
    static_boxes: Arc<Vec<[Point; 8]>>,
    static_box_index: Arc<Index>,
    coverage: Option<Arc<TileCoverage>>,
    walls: Arc<Walls>,
    boxes: Arc<Vec<[Point; 3]>>,
    box_index: Arc<Index>,
    pub roofs: Arc<Vec<Surface>>,
    box_support: Arc<Vec<[Point; 3]>>,
    box_support_index: Arc<Index>,
    box_bodies: Arc<Vec<[Point; 8]>>,
    box_body_index: Arc<Index>,
}

struct TileCoverage {
    span: f64,
    tiles: HashSet<(i64, i64)>,
    missing: HashSet<(i64, i64)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MotionError {
    Unloaded,
    SourceMissing,
    Collision,
    Support,
    Start,
    Flight,
    Step,
    UnstableHit,
}

impl MotionError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unloaded => "unloaded",
            Self::SourceMissing => "source-missing",
            Self::Collision => "collision",
            Self::Support => "support",
            Self::Start => "start",
            Self::Flight => "flight",
            Self::Step => "step",
            Self::UnstableHit => "unstable-hit",
        }
    }
}

// Exported primitive boxes include their entire solid volume. A triangle-only
// sweep can otherwise accept a stationary capsule enclosed by their faces.
fn static_boxes(collision: &Collision) -> Vec<[Point; 8]> {
    collision
        .box_starts
        .iter()
        .filter_map(|first| {
            let start = first.checked_mul(3)?;
            let indices = collision.indices.get(start..start.checked_add(36)?)?;
            let mut vertices = indices.to_vec();
            vertices.sort_unstable();
            vertices.dedup();
            if vertices.len() != 8 {
                return None;
            }
            // The collision export lists corners around each Z face. Rearrange
            // them so each bit corresponds to an edge from the first corner.
            let body = [0, 1, 3, 2, 4, 5, 7, 6].map(|i| {
                let at = vertices[i] * 3;
                std::array::from_fn(|j| collision.positions[at + j])
            });
            let axes = [1, 2, 4].map(|i| sub(body[i], body[0]));
            let lengths = axes.map(|a| dot(a, a).sqrt());
            if lengths.into_iter().any(|len| len < 1e-6)
                || [(0, 1), (0, 2), (1, 2)]
                    .into_iter()
                    .any(|(i, j)| dot(axes[i], axes[j]).abs() > 1e-6 * lengths[i] * lengths[j])
            {
                return None;
            }
            for (bits, &p) in body.iter().enumerate() {
                let expected = axes.iter().enumerate().fold(body[0], |old, (i, &axis)| {
                    if bits & (1 << i) == 0 {
                        old
                    } else {
                        add(old, axis)
                    }
                });
                if distance(p, expected) > 1e-5 {
                    return None;
                }
            }
            Some(body)
        })
        .collect()
}

fn triangulate(surfaces: &[Surface]) -> Vec<[Point; 3]> {
    surfaces
        .iter()
        .flat_map(|s| {
            (1..s.vertices.len().saturating_sub(1))
                .map(|i| [s.vertices[0], s.vertices[i], s.vertices[i + 1]])
        })
        .collect()
}

/// Geometry and contacts attached to devices cover the entire scene.
/// They are independent of sparse terrain selection and the movement clock.
pub struct DeviceIndex {
    facts: Option<Arc<DeviceFacts>>,
    surfaces: Vec<Surface>,
    contacts: contacts::Catalog,
    rope_drops: Vec<RopeDrop>,
    moving: Vec<[Point; 3]>,
    moving_index: Index,
    circular: Vec<[Point; 3]>,
    circular_index: Index,
}
impl DeviceIndex {
    pub fn new(facts: Option<Arc<DeviceFacts>>) -> Result<Self, String> {
        let mut surfaces = Vec::new();
        for support in facts.iter().flat_map(|facts| &facts.moving_supports) {
            if support.assumption != "phase-free-swept-support" {
                continue;
            }
            if let Some(shape) = &support.circular {
                crate::circular::validate(shape)?;
                if support.family != "waterwheel" {
                    return Err("Invalid circular support family".into());
                }
                surfaces.extend(support.surfaces.iter().cloned());
            }
        }
        let circular = triangulate(&surfaces);
        let circular_index = Index::new(
            &circular
                .iter()
                .map(|t| Bounds::points(t))
                .collect::<Vec<_>>(),
        );

        let moving_surfaces: Vec<_> = facts
            .iter()
            .flat_map(|facts| &facts.moving_supports)
            .filter(|support| {
                support.assumption == "phase-free-swept-support" && support.circular.is_none()
            })
            .flat_map(|support| support.surfaces.iter().cloned())
            .collect();
        // Possible support poses are mutually exclusive. Including every pose
        // in the collision sweep would block passage under moving platforms.
        let moving = triangulate(&moving_surfaces);
        let moving_index =
            Index::new(&moving.iter().map(|t| Bounds::points(t)).collect::<Vec<_>>());
        surfaces.extend(moving_surfaces);

        Ok(Self {
            contacts: contacts::Catalog::new(facts.as_deref()),
            rope_drops: RopeDrop::catalog(facts.as_deref()),
            moving,
            moving_index,
            circular,
            circular_index,
            surfaces,
            facts,
        })
    }

    pub fn replay(self: &Arc<Self>, mut physical: Physical) -> Result<World, String> {
        physical.devices = self.facts.clone();
        let fast_probes = physical.ground.options.profile.radius > 0.;
        World::build(physical, fast_probes, self.clone())
    }
}

impl World {
    pub fn new(physical: Physical) -> Result<Self, String> {
        let devices = Arc::new(DeviceIndex::new(physical.devices.clone())?);
        Self::build(physical, false, devices)
    }

    pub fn for_replay(physical: Physical) -> Result<Self, String> {
        Arc::new(DeviceIndex::new(physical.devices.clone())?).replay(physical)
    }

    fn build(
        mut physical: Physical,
        fast_probes: bool,
        devices: Arc<DeviceIndex>,
    ) -> Result<Self, String> {
        let cell_height = physical
            .ground
            .build
            .as_ref()
            .and_then(|build| build.cell_height);
        if cell_height.is_some_and(|height| height <= 0.)
            || physical.movement.step_up < 0.
            || physical.movement.step_down < 0.
            || physical.movement.max_slope <= 0.
            || physical.movement.max_slope >= 90.
        {
            return Err("Invalid ground movement limits".into());
        }
        if physical.locomotion.speed <= 0.
            || physical.ground.options.profile.radius < 0.
            || physical.ground.options.profile.height <= 0.
            || physical.ground.options.profile.height < 2. * physical.ground.options.profile.radius
        {
            return Err("Invalid movement profile".into());
        }
        let model = &physical.movement.model;
        if model.gravity <= 0.
            || model.falling_gravity <= 0.
            || model.max_falling_speed <= 0.
            || model.max_jump_height < 0.
            || model.apex_time < 0.
            || physical.movement.run_air_speed < 0.
            || model.max_horizontal_speed < 0.
        {
            return Err("Invalid jump model".into());
        }
        let coverage = physical
            .ground
            .tiles
            .as_ref()
            .or_else(|| {
                physical
                    .ground
                    .build
                    .as_ref()
                    .and_then(|build| build.tiles.as_ref())
            })
            .map(|tiles| {
                let span = physical.ground.build.as_ref().map_or(0., |build| {
                    build.cell_size.unwrap_or(0.) * build.tile_cells.unwrap_or(0) as f64
                });
                if !span.is_finite() || span <= 0. {
                    return Err(
                        "Sparse coverage requires positive cellSize and tileCells".to_string()
                    );
                }
                let tiles: HashSet<_> = tiles.iter().map(|t| (t.x, t.z)).collect();
                let missing = physical
                    .ground
                    .missing_tiles
                    .iter()
                    .map(|t| (t.x, t.z))
                    .collect();
                if !tiles.is_disjoint(&missing) {
                    return Err("Loaded tile also declared missing".into());
                }
                Ok(TileCoverage {
                    span,
                    tiles,
                    missing,
                })
            })
            .transpose()?;
        if coverage.is_none() && !physical.ground.missing_tiles.is_empty() {
            return Err("Source holes require explicit loaded tiles".into());
        }
        let walls = Walls::new(
            physical
                .rounded_walls
                .take()
                .unwrap_or_else(|| std::mem::take(&mut physical.ground.options.walls)),
        )?;
        physical
            .ground
            .surfaces
            .extend_from_slice(&devices.surfaces);
        let ground = triangulate(&physical.ground.surfaces);
        let positions = &physical.collision.positions;
        if positions.len() % 3 != 0
            || physical.collision.indices.len() % 3 != 0
            || physical
                .collision
                .indices
                .iter()
                .any(|i| *i >= positions.len() / 3)
        {
            return Err("Invalid collision indices".into());
        }
        let collision: Vec<_> = physical
            .collision
            .indices
            .chunks_exact(3)
            .map(|ids| {
                std::array::from_fn(|i| {
                    [
                        positions[ids[i] * 3],
                        positions[ids[i] * 3 + 1],
                        positions[ids[i] * 3 + 2],
                    ]
                })
            })
            .collect();
        let static_boxes = static_boxes(&physical.collision);
        let static_box_index = Index::new(
            &static_boxes
                .iter()
                .map(|body| Bounds::points(body))
                .collect::<Vec<_>>(),
        );
        physical.collision.box_starts = Vec::new();
        // The spatial index owns decoded triangles; retaining the serialized
        // buffers here would keep a second full collision mesh alive.
        physical.collision.positions = Vec::new();
        physical.collision.indices = Vec::new();
        let collision_bounds: Arc<[Bounds]> = collision.iter().map(|t| Bounds::points(t)).collect();
        let ground_index = OnceLock::new();
        let build_ground = || ground_index.get_or_init(|| Self::navigation(&ground));
        let build_collision = || CollisionIndex::new(collision_bounds.clone(), fast_probes);
        let build_support = || {
            let minimum_up = physical.movement.max_slope.to_radians().cos();
            let normals: Vec<_> = collision
                .iter()
                .map(|&triangle| support_normal(triangle, minimum_up, true))
                .collect();
            let items = normals
                .iter()
                .enumerate()
                .filter_map(|(i, normal)| normal.is_some().then_some(i))
                .collect();
            let index = Index::with_items(collision_bounds.clone(), items);
            (index, normals)
        };
        let (collision_index, (static_support_index, static_support_normals)) =
            if ground.len() + collision.len() >= 20_000 {
                thread::scope(|scope| {
                    if !fast_probes {
                        scope.spawn(build_ground);
                    }
                    let collision = scope.spawn(build_collision);
                    let support = build_support();
                    (collision.join().unwrap(), support)
                })
            } else {
                if !fast_probes {
                    build_ground();
                }
                (build_collision(), build_support())
            };

        Ok(Self {
            support_search: (cell_height.unwrap_or(0.1) * 3. + WALK_CLEARANCE).max(0.02),
            devices,
            physical: Arc::new(physical),
            ground: Arc::new(ground),
            ground_index: Arc::new(ground_index),
            collision: Arc::new(collision),
            collision_index: Arc::new(collision_index),
            static_support_index: Arc::new(static_support_index),
            static_support_normals: Arc::new(static_support_normals),
            static_boxes: Arc::new(static_boxes),
            static_box_index: Arc::new(static_box_index),

            coverage: coverage.map(Arc::new),
            boxes: Arc::new(Vec::new()),
            box_index: Arc::new(Index::new(&[])),
            roofs: Arc::new(Vec::new()),
            box_support: Arc::new(Vec::new()),
            box_support_index: Arc::new(Index::new(&[])),
            box_bodies: Arc::new(Vec::new()),
            box_body_index: Arc::new(Index::new(&[])),
            walls: Arc::new(walls),
        })
    }
    pub fn layout(&self, placements: &[Placement]) -> Self {
        let (boxes, roofs, bodies) = crate::placement::geometry(&self.physical, placements);
        let mut result = self.clone();
        result.box_index = Arc::new(Index::new(
            &boxes.iter().map(|t| Bounds::points(t)).collect::<Vec<_>>(),
        ));
        result.boxes = Arc::new(boxes);
        let support: Vec<_> = roofs
            .iter()
            .flat_map(|s| {
                (1..s.vertices.len() - 1).map(|i| [s.vertices[0], s.vertices[i], s.vertices[i + 1]])
            })
            .collect();
        result.box_support_index = Arc::new(Index::new(
            &support
                .iter()
                .map(|t| Bounds::points(t))
                .collect::<Vec<_>>(),
        ));
        result.box_support = Arc::new(support);
        result.box_body_index = Arc::new(Index::new(
            &bodies.iter().map(|b| Bounds::points(b)).collect::<Vec<_>>(),
        ));
        result.box_bodies = Arc::new(bodies);
        result.roofs = Arc::new(roofs);
        result
    }
    pub fn has_static_collision(&self) -> bool {
        !self.collision.is_empty()
    }
    pub fn drop_source(&self, start: Point, end: Point) -> Option<String> {
        self.devices
            .rope_drops
            .iter()
            .find_map(|rope| rope.source(start, end))
            .map(str::to_owned)
    }
    pub fn box_bounds(&self) -> Vec<Bounds> {
        self.box_bodies
            .iter()
            .map(|body| Bounds::points(body))
            .collect()
    }
    pub fn box_contacts(&self) -> Vec<Point> {
        let margin = self.physical.ground.options.profile.radius + 0.5;
        self.box_bodies
            .iter()
            .flat_map(|body| {
                let b = Bounds::points(body);
                let x = (b.min[0] + b.max[0]) / 2.;
                let z = (b.min[2] + b.max[2]) / 2.;
                [
                    [b.min[0] - margin, b.min[1], z],
                    [b.max[0] + margin, b.min[1], z],
                    [x, b.min[1], b.min[2] - margin],
                    [x, b.min[1], b.max[2] + margin],
                ]
            })
            .collect()
    }
    pub fn excluded(&self, bounds: Bounds) -> bool {
        self.walls.overlaps(bounds)
    }
    pub fn static_triangles(&self, bounds: Bounds) -> Vec<[Point; 3]> {
        let mut result = Vec::new();
        self.collision_index.ordered().query(bounds, |i| {
            result.push(self.collision[i]);
            false
        });
        result
    }
    pub fn coverage_contains(&self, bounds: Bounds) -> bool {
        self.coverage(bounds).is_ok()
    }
    fn coverage(&self, bounds: Bounds) -> Result<(), MotionError> {
        if let Some(window) = self
            .physical
            .ground
            .build
            .as_ref()
            .and_then(|b| b.bounds.as_ref())
            && (bounds.min[0] < window.min[0]
                || bounds.max[0] > window.max[0]
                || bounds.min[2] < window.min[1]
                || bounds.max[2] > window.max[1])
        {
            return Err(MotionError::Unloaded);
        }
        if let Some(coverage) = &self.coverage {
            for x in (bounds.min[0] / coverage.span).floor() as i64
                ..=(bounds.max[0] / coverage.span).floor() as i64
            {
                for z in (bounds.min[2] / coverage.span).floor() as i64
                    ..=(bounds.max[2] / coverage.span).floor() as i64
                {
                    if !coverage.tiles.contains(&(x, z)) {
                        return Err(if coverage.missing.contains(&(x, z)) {
                            MotionError::SourceMissing
                        } else {
                            MotionError::Unloaded
                        });
                    }
                }
            }
        }
        Ok(())
    }
    fn contact_coverage(&self, point: Point) -> Result<(), MotionError> {
        self.coverage(Bounds::points(&[point]).expand(self.physical.ground.options.profile.radius))
    }
    pub fn standing_height_drift(&self) -> f64 {
        self.support_search + crate::circular::CLEARANCE
    }

    // Only arrivals receive a settling allowance. An ordinary contact or
    // landing cannot borrow a teleport's downward correction.
    pub fn arrival(&self, start: &Arrival) -> Result<Point, MotionError> {
        if start.state != "available" || start.cost < 0. {
            return Err(MotionError::Start);
        }
        let p = start.position;
        self.contact_coverage(p)?;
        let ground = &self.physical.ground;
        let [min, max] = start.ground_range.unwrap_or_else(|| {
            let cell = ground
                .build
                .as_ref()
                .and_then(|b| b.cell_height)
                .unwrap_or(0.);
            let down = (self.physical.movement.step_down + cell).max(0.5);
            [p[1] - down, p[1] + 0.5]
        });
        if min > max {
            return Err(MotionError::Start);
        }
        // Ordinary projection measures the displacement to clear feet, even
        // for a physical contact omitted by navigation. Extra settling applies
        // to support heights. An explicit volume always selects its own floor.
        let mut failure = MotionError::Support;
        if start.ground_range.is_none() {
            let tolerance = ground.options.max_vertical.min(0.5);
            match self.project_range(p, p[1] - tolerance, p[1] + tolerance) {
                Err(MotionError::Support) => (),
                Err(MotionError::Collision) => failure = MotionError::Collision,
                result => return result,
            }
        }
        let mut floor = self.nearest_ground(p, min, max).ok_or(failure)?;
        // A navigation vertex names the surface, not an already settled foot.
        floor[1] += STANDING_OFFSET;
        let (feet, height) = self.supported_feet(floor).ok_or(failure)?;
        // A teleport can be authored inside a raised floor. The nearest
        // navigation face must identify a higher physical support. Never
        // duck below an obstruction by dropping the original clearance.
        if height < min - 1e-6
            || height > max + 1e-6
            || (failure == MotionError::Collision && height <= p[1] + 1e-6)
            || (start.ground_range.is_none() && feet[1] > max + 1e-6)
        {
            return Err(failure);
        }
        self.sweep(feet, feet, 0.).map(|()| feet)
    }

    pub fn project(&self, p: Point, tolerance: f64) -> Option<Point> {
        self.project_range(p, p[1] - tolerance, p[1] + tolerance)
            .ok()
    }

    fn project_range(&self, p: Point, min: f64, max: f64) -> Result<Point, MotionError> {
        let within = |feet: Point| feet[1] >= min - 1e-6 && feet[1] <= max + 1e-6;
        // Available arrivals and authored device ports can rest on collision
        // faces omitted by the navigation mesh. Prove that contact directly.
        if let Some((feet, _)) = self.supported_feet(p)
            && within(feet)
        {
            return self.sweep(feet, feet, 0.).map(|()| feet);
        }
        // Arrival projection uses its public tolerance, independently of the
        // tighter support envelope used by continuous walking. Navigation can
        // be lower than the physical capsule contact at the same XZ position.
        if let Some(contact) = self.support_in(
            p,
            min - STANDING_OFFSET - 1e-9,
            max - STANDING_OFFSET + 1e-9,
        ) {
            let feet = [p[0], contact.height + STANDING_OFFSET, p[2]];
            if within(feet) {
                return self.sweep(feet, feet, 0.).map(|()| feet);
            }
        }
        let seed = self
            .nearest_ground(p, min, max)
            .ok_or(MotionError::Support)?;
        let feet = self.contact(seed)?;
        within(feet).then_some(feet).ok_or(MotionError::Support)
    }

    // All access to navigation triangles in replay goes through this
    // shared index, including joint layouts derived from this world.
    pub fn used_navigation(&self) -> bool {
        self.ground_index.get().is_some()
    }

    /// Restore the omitted static surfaces before the circular and moving
    /// supports, matching the combined index and projection tie order exactly.
    pub fn with_navigation(&self, mut surfaces: Vec<Surface>) -> Self {
        let mut world = self.clone();
        let physical = Arc::make_mut(&mut world.physical);
        surfaces.append(&mut physical.ground.surfaces);
        world.ground = Arc::new(triangulate(&surfaces));
        physical.ground.surfaces = surfaces;
        world.ground_index = Arc::default();
        world
    }

    /// A failed shortcut may consult the navigation fallback. Do not
    /// attribute those speculative probes to a later proof of the winner.
    pub fn for_search(&self) -> Self {
        let mut world = self.clone();
        if !self.used_navigation() {
            world.ground_index = Arc::default();
        }
        world
    }

    fn navigation(ground: &[[Point; 3]]) -> Index {
        Index::new(&ground.iter().map(|t| Bounds::points(t)).collect::<Vec<_>>())
    }

    // Capsule motion normally obtains support from collision triangles.
    // Build the ordered navigation fallback on the first projection that
    // needs it, preserving the same tie order as district compilation.
    fn navigation_index(&self) -> &Index {
        self.ground_index
            .get_or_init(|| Self::navigation(&self.ground))
    }

    fn nearest_ground(&self, p: Point, min: f64, max: f64) -> Option<Point> {
        let mut best = None;
        let mut delta = f64::INFINITY;
        self.navigation_index().query(
            Bounds {
                min: [p[0] - 1e-8, min, p[2] - 1e-8],
                max: [p[0] + 1e-8, max, p[2] + 1e-8],
            },
            |i| {
                if let Some(y) = triangle_height(p, self.ground[i]) {
                    let d = (y - p[1]).abs();
                    if (min..=max).contains(&y) && d < delta {
                        delta = d;
                        best = Some([p[0], y, p[2]]);
                    }
                }
                false
            },
        );
        best
    }
    pub fn standing(&self, p: Point) -> Option<Point> {
        self.contact(p).ok()
    }
    pub fn contact(&self, p: Point) -> Result<Point, MotionError> {
        self.floor_contact(p).map(|(feet, _)| feet)
    }
    fn floor_contact(&self, p: Point) -> Result<(Point, f64), MotionError> {
        self.contact_coverage(p)?;
        let (feet, height) = self.supported_feet(p).ok_or(MotionError::Support)?;
        self.sweep(feet, feet, 0.)?;
        Ok((feet, height))
    }
    // A landing is an endpoint of a swept trajectory. Only a small contact
    // correction is admissible, independent of the initial support search.
    pub fn landing(&self, p: Point) -> Result<Point, MotionError> {
        let feet = self.contact(p)?;
        (distance(feet, p) <= WALK_TRACE_TOLERANCE)
            .then_some(feet)
            .ok_or(MotionError::Support)
    }
    // A synthetic navigation-only scene has no tile inventory. Once a physical
    // tile is loaded, an empty collision block means it provides no floor.
    fn navigation_only(&self) -> bool {
        self.coverage.is_none()
            && self.collision.is_empty()
            && self.devices.moving.is_empty()
            && self.devices.circular.is_empty()
            && self.boxes.is_empty()
    }
    // The source band applies to the supporting face, even when we retain
    // a small existing clearance instead of adding a new standing offset.
    fn supported_feet(&self, p: Point) -> Option<(Point, f64)> {
        if let Some(height) = self.circular_height(p) {
            let feet = if p[1] - height >= STANDING_OFFSET - 1e-6 {
                p
            } else {
                [p[0], height + crate::circular::CLEARANCE, p[2]]
            };
            return Some((feet, height));
        }
        if self.navigation_only() {
            let feet = self.nearest_ground(p, p[1] - WALK_CLEARANCE, p[1] + WALK_CLEARANCE)?;
            return Some((feet, feet[1]));
        }
        self.support(p).map(|contact| {
            let height = contact.height;
            let gap = p[1] - height;
            // Preserve an authored pose only on the moving face that supplied
            // it. An unrelated platform cannot remove static floor clearance.
            let feet = if (gap > 1e-6 || contact.moving)
                && (-1e-6..=WALK_CLEARANCE + 1e-6).contains(&gap)
            {
                p
            } else {
                [p[0], height + STANDING_OFFSET, p[2]]
            };
            (feet, contact.surface)
        })
    }
    pub fn moving_standing(&self, support: &MovingSupport, p: Point) -> Option<Point> {
        let radius = self.physical.ground.options.profile.radius;
        let up = self.physical.movement.max_slope.to_radians().cos();
        let height = support
            .surfaces
            .iter()
            .flat_map(|s| {
                (1..s.vertices.len().saturating_sub(1))
                    .map(|i| [s.vertices[0], s.vertices[i], s.vertices[i + 1]])
            })
            .filter_map(|triangle| {
                let normal = support_normal(triangle, up, true)?;
                sphere_support(p, triangle, normal, radius)
            })
            .filter(|height| (height - p[1]).abs() <= self.support_search)
            .min_by(|a, b| (a - p[1]).abs().total_cmp(&(b - p[1]).abs()))?;
        let feet = if (-1e-6..=WALK_CLEARANCE + 1e-6).contains(&(p[1] - height)) {
            p
        } else {
            [p[0], height + STANDING_OFFSET, p[2]]
        };
        (!self.blocked(feet, feet, 0.)).then_some(feet)
    }
    fn circular_height(&self, p: Point) -> Option<f64> {
        // A neighbouring higher rim patch must not lift this contact. Circular
        // contacts use their explicit horizontal footprint and authored height.
        let mut circular = None;
        self.devices
            .circular_index
            .query(Bounds::points(&[p]).expand(0.02), |i| {
                if let Some(y) = triangle_height(p, self.devices.circular[i])
                    && (-1e-6..=0.02).contains(&(p[1] - y))
                    && circular.is_none_or(|old: f64| (p[1] - y).abs() < (p[1] - old).abs())
                {
                    circular = Some(y);
                }
                false
            });
        circular
    }
    fn support(&self, p: Point) -> Option<SphereContact> {
        self.support_in(p, p[1] - self.support_search, p[1] + self.support_search)
    }
    pub(crate) fn support_in(&self, p: Point, minimum: f64, maximum: f64) -> Option<SphereContact> {
        if let Some(height) = self.circular_height(p) {
            return Some(SphereContact {
                height,
                surface: height,
                moving: true,
            });
        }
        let radius = self.physical.ground.options.profile.radius;
        let minimum_up = self.physical.movement.max_slope.to_radians().cos();
        let mut best = None;
        let mut moving_contact: Option<SphereContact> = None;
        let bounds = Bounds {
            min: [p[0] - radius - 1e-8, minimum - radius, p[2] - radius - 1e-8],
            max: [p[0] + radius + 1e-8, maximum + radius, p[2] + radius + 1e-8],
        };
        // A point body chooses nearest height. Preserve the original index's
        // tie order for that degenerate profile; a capsule picks highest.
        let static_index = if radius == 0. {
            self.collision_index.ordered()
        } else {
            self.static_support_index.as_ref()
        };
        for (index, triangles, moving, normals) in [
            (
                static_index,
                self.collision.as_slice(),
                false,
                Some(&self.static_support_normals),
            ),
            (
                &self.devices.moving_index,
                self.devices.moving.as_slice(),
                true,
                None,
            ),
            (
                &self.box_support_index,
                self.box_support.as_slice(),
                false,
                None,
            ),
        ] {
            index.query(bounds, |i| {
                let triangle = triangles[i];
                let normal = normals.map_or_else(
                    || support_normal(triangle, minimum_up, true),
                    |normals| normals[i],
                );
                if let Some(normal) = normal
                    && let Some(mut contact) = sphere_contact(p, triangle, normal, radius)
                    && (minimum..=maximum).contains(&contact.height)
                {
                    contact.moving = moving;
                    let height = contact.height;
                    // Only an existing moving contact selects an alternative
                    // pose. Static feet still use the highest nearby support.
                    if moving
                        && (-1e-6..=WALK_CLEARANCE + 1e-6).contains(&(p[1] - height))
                        && moving_contact.is_none_or(|old| height > old.height)
                    {
                        moving_contact = Some(contact);
                    }
                    if best.is_none_or(|old: SphereContact| {
                        if radius > 0. {
                            height > old.height
                        } else {
                            (height - p[1]).abs() < (old.height - p[1]).abs()
                        }
                    }) {
                        best = Some(contact);
                    }
                }
                false
            });
        }
        moving_contact.or(best)
    }
    pub fn blocked(&self, a: Point, b: Point, inflation: f64) -> bool {
        self.sweep(a, b, inflation).is_err()
    }
    pub fn sweep(&self, a: Point, b: Point, inflation: f64) -> Result<(), MotionError> {
        let profile = &self.physical.ground.options.profile;
        let radius = profile.radius + inflation;
        let axis = [
            add(a, [0., profile.radius, 0.]),
            add(a, [0., profile.height - profile.radius, 0.]),
            add(b, [0., profile.height - profile.radius, 0.]),
            add(b, [0., profile.radius, 0.]),
        ];
        let axis_bounds = Bounds::points(&axis);
        let bounds = axis_bounds.expand(radius);
        // A loaded empty tile can be clear. An omitted tile cannot certify a sweep.
        self.coverage(bounds)?;
        if self.static_box_index.query(axis_bounds, |i| {
            axis.iter()
                .any(|p| crate::placement::contains(self.static_boxes[i], *p))
        }) {
            return Err(MotionError::Collision);
        }
        if self.box_body_index.query(bounds, |i| {
            axis.iter()
                .any(|p| crate::placement::contains(self.box_bodies[i], *p))
        }) {
            return Err(MotionError::Collision);
        }
        if self.walls.blocked(axis, bounds, radius) {
            return Err(MotionError::Collision);
        }
        let intersects = swept_band([a, b], bounds, radius);
        let collision = [
            (&self.collision_index.probes, &self.collision),
            (self.box_index.as_ref(), &self.boxes),
        ]
        .into_iter()
        .any(|(index, triangles)| {
            index.query_where(intersects, |i| {
                let t = triangles[i];
                let limit = radius;
                let normal = cross(sub(t[1], t[0]), sub(t[2], t[0]));
                let normal_squared = dot(normal, normal);
                if normal_squared > 1e-20 {
                    // A triangle lies within its plane. If the entire capsule
                    // axis sweep is farther from that plane than the radius,
                    // the exact triangle distance cannot obstruct the motion.
                    let span = axis.map(|p| dot(sub(p, t[0]), normal));
                    let limit = (limit + 1e-8) * normal_squared.sqrt();
                    if span.iter().all(|&d| d > limit) || span.iter().all(|&d| d < -limit) {
                        return false;
                    }
                }
                triangles_within([axis[0], axis[1], axis[2]], t, limit)
                    || triangles_within([axis[0], axis[2], axis[3]], t, limit)
            })
        });
        if collision {
            Err(MotionError::Collision)
        } else {
            Ok(())
        }
    }
    fn support_span(&self, path: [Point; 2], faces_only: bool) -> bool {
        self.support_span_with(
            path,
            faces_only,
            &self.devices.moving_index,
            &self.devices.moving,
            CONTACT_ENVELOPE,
        )
    }
    fn support_span_with(
        &self,
        path: [Point; 2],
        faces_only: bool,
        moving_index: &Index,
        moving: &[[Point; 3]],
        envelope: f64,
    ) -> bool {
        let physical = !self.navigation_only();
        let mut intervals = Vec::new();
        let radius = if physical {
            self.physical.ground.options.profile.radius
        } else {
            0.
        };
        let static_source = if physical {
            (
                self.static_support_index.as_ref(),
                self.collision.as_slice(),
                true,
                Some(self.static_support_normals.as_slice()),
            )
        } else {
            (self.navigation_index(), self.ground.as_slice(), false, None)
        };
        let minimum_up = self.physical.movement.max_slope.to_radians().cos();
        let mut bounds = Bounds::points(&path).expand(radius + envelope);
        bounds.min[1] += radius;
        bounds.max[1] += radius;
        let intersects = swept_band(path, bounds, radius + envelope);
        for (index, triangles, physical, normals) in [
            static_source,
            (moving_index, moving, true, None),
            (
                &self.devices.circular_index,
                self.devices.circular.as_slice(),
                true,
                None,
            ),
            (
                self.box_support_index.as_ref(),
                self.box_support.as_slice(),
                true,
                None,
            ),
        ] {
            if index.query_where(intersects, |i| {
                let triangle = triangles[i];
                let normal = normals.map_or_else(
                    || support_normal(triangle, minimum_up, physical),
                    |normals| normals[i],
                );
                let Some(normal) = normal else {
                    return false;
                };
                if faces_only {
                    let span =
                        face_support_interval(path, triangle, normal, radius, WALK_CLEARANCE);
                    if span == [0., 1.] {
                        return true;
                    }
                    if span[0] <= span[1] {
                        intervals.push(span);
                    }
                    false
                } else {
                    let first = intervals.len();
                    support_intervals(path, triangle, normal, radius, envelope, &mut intervals);
                    intervals[first..].contains(&[0., 1.])
                }
            }) {
                return true;
            }
        }
        intervals.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]));
        let mut end: f64 = 0.;
        for [lo, hi] in intervals {
            if lo > end + 1e-8 {
                return false;
            }
            end = end.max(hi);
            if end >= 1. - 1e-8 {
                return true;
            }
        }
        false
    }
    // Only synthetic navigation fixtures lack physical faces to sample.
    fn navigation_chord(&self, a: Point, b: Point) -> bool {
        (self.support_span([a, b], true) || self.support_span([a, b], false))
            && !self.blocked(a, b, 0.)
    }
    fn navigation_projection(&self, point: Point) -> Result<Point, MotionError> {
        self.project_range(
            point,
            point[1] - self.support_search,
            point[1] + self.support_search,
        )
    }
    fn append_navigation_span(
        &self,
        a: Point,
        b: Point,
        points: &mut Vec<Point>,
    ) -> Result<(), MotionError> {
        if self.navigation_chord(a, b) {
            points.push(b);
        } else if self.blocked(a, b, 0.)
            && let Some(corner) = self.step_corner(a, b)
        {
            points.extend([corner, b]);
        } else {
            if horizontal(a, b) <= WALK_SAMPLE_MIN {
                self.sweep(a, b, 0.)?;
                return Err(MotionError::Support);
            }
            let middle = self.navigation_projection(lerp(a, b, 0.5))?;
            self.append_navigation_span(a, middle, points)?;
            self.append_navigation_span(middle, b, points)?;
        }
        Ok(())
    }
    fn step_allowed(&self, rise: f64) -> bool {
        let movement = &self.physical.movement;
        rise <= movement.step_up + STEP_EPSILON && -rise <= movement.step_down + STEP_EPSILON
    }
    fn step_corner(&self, a: Point, b: Point) -> Option<Point> {
        let rise = b[1] - a[1];
        if rise.abs() <= STEP_EPSILON
            || !self.support_span_with(
                [a, b],
                false,
                &self.devices.moving_index,
                &self.devices.moving,
                self.support_search,
            )
            || distance(self.standing(a)?, a) > 1e-5
            || distance(self.standing(b)?, b) > 1e-5
        {
            return None;
        }
        // Lift on the lower side of the riser. The two body sweeps include
        // headroom above that side, even when both standing poses are clear.
        let corner = if rise > 0. {
            [a[0], b[1], a[2]]
        } else {
            [b[0], a[1], b[2]]
        };
        (!self.blocked(a, corner, 0.) && !self.blocked(corner, b, 0.)).then_some(corner)
    }
    fn walk_spacing(&self) -> f64 {
        (self.physical.ground.options.profile.radius / 4.).max(WALK_SAMPLE_MIN)
    }
    pub fn walk_to(&self, from: Point, target: Point) -> Result<Segment, MotionError> {
        let to = self.contact(target)?;
        self.walk_between(from, to)
    }
    fn walk_between(&self, from: Point, to: Point) -> Result<Segment, MotionError> {
        if self.navigation_only() {
            return self
                .walk_segment(self.navigation_trace(from, to)?)
                .ok_or(MotionError::Step);
        }
        if horizontal(from, to) < 1e-9 && (from[1] - to[1]).abs() > 1e-7 {
            return Err(MotionError::Step);
        }
        if self.straight_walk(from, to) {
            return self.walk_segment(vec![from, to]).ok_or(MotionError::Step);
        }
        let continuous = self.walk_support(from, to);
        // A hole is conclusive only with full coverage. Otherwise sample the
        // actual swept path so unobserved tiles keep their own verdict.
        if !continuous
            && self.coverage_contains(
                Bounds::points(&[from, to]).expand(self.physical.ground.options.profile.radius),
            )
        {
            return Err(MotionError::Support);
        }
        let segment = self.sample_walk(from, to)?;
        continuous.then_some(segment).ok_or(MotionError::Support)
    }
    fn straight_walk(&self, from: Point, to: Point) -> bool {
        self.support_span([from, to], true) && !self.blocked(from, to, 0.)
    }
    fn walk_support(&self, from: Point, to: Point) -> bool {
        self.support_span_with(
            [from, to],
            false,
            &self.devices.moving_index,
            &self.devices.moving,
            self.support_search,
        )
    }
    // At a slope junction the capsule can switch tangent faces well ahead
    // of its centre. Certify a continuous chain of face contacts there.
    // A rounded ledge without those faces still needs the full step limit.
    fn joined_faces(&self, a: Point, b: Point) -> bool {
        if self.support_span([a, b], true) {
            return true;
        }
        if horizontal(a, b) <= STANDING_OFFSET {
            return false;
        }
        let Some(mid) = self.standing(lerp(a, b, 0.5)) else {
            return false;
        };
        self.joined_faces(a, mid) && self.joined_faces(mid, b)
    }
    fn sample_walk(&self, from: Point, to: Point) -> Result<Segment, MotionError> {
        let (_, top) = self.supported_feet(to).ok_or(MotionError::Support)?;
        // Sample at the configured footprint spacing. The rounded contact at a low rim
        // affects distance, acceleration, stamina and the first goal hit.
        let count = (distance(from, to) / self.walk_spacing()).ceil().max(1.) as usize;
        let (_, mut surface) = self.supported_feet(from).ok_or(MotionError::Support)?;
        let mut points = vec![from];
        let mut previous = from;
        for i in 1..=count {
            let (feet, height) = if i == count {
                (to, top)
            } else {
                self.floor_contact(lerp(from, to, i as f64 / count as f64))?
            };
            // The foot sphere can touch the higher surface before a vertical
            // correction. Check the actual ledge even when its lip is rounded.
            if !self.step_allowed(height - surface) && !self.joined_faces(previous, feet) {
                return Err(MotionError::Step);
            }
            surface = height;
            if let Err(error) = self.sweep(previous, feet, 0.) {
                if error != MotionError::Collision {
                    return Err(error);
                }
                points.push(self.step_corner(previous, feet).ok_or(error)?);
            }
            while points.len() > 1 {
                let a = points[points.len() - 2];
                let b = points[points.len() - 1];
                if distance(a, b) + distance(b, feet) - distance(a, feet) >= 1e-10 {
                    break;
                }
                points.pop();
            }
            points.push(feet);
            previous = feet;
        }
        self.walk_segment(points).ok_or(MotionError::Step)
    }
    fn navigation_trace(&self, a: Point, b: Point) -> Result<Vec<Point>, MotionError> {
        let distance_xz = horizontal(a, b);
        if distance_xz < 1e-9 && (a[1] - b[1]).abs() > 1e-7 {
            return Err(MotionError::Step);
        }
        let mut points = vec![a];
        if self.navigation_chord(a, b) {
            points.push(b);
        } else {
            // Start with coarse projections and subdivide where a straight
            // span cannot follow the standing height around a slope or edge.
            let count = (distance_xz / 0.4).ceil().max(1.) as usize;
            // A longer chord over a gap can spend many support and collision
            // checks reaching the first hole. Probe one of the same mandatory
            // samples out of order, then reuse it during the trace build.
            let middle = count / 2;
            let midpoint = if count >= 8 {
                Some(self.navigation_projection(lerp(a, b, middle as f64 / count as f64))?)
            } else {
                None
            };
            for i in 1..=count {
                let point = if i == count {
                    b
                } else if i == middle
                    && let Some(midpoint) = midpoint
                {
                    midpoint
                } else {
                    self.navigation_projection(lerp(a, b, i as f64 / count as f64))?
                };
                self.append_navigation_span(*points.last().unwrap(), point, &mut points)?;
            }
        }
        Ok(points)
    }
    // Graph vertices already name contacts. Moving the destination to
    // another floor here would disconnect the following action.
    pub fn walk(&self, a: Point, b: Point) -> Option<Segment> {
        self.walk_between(a, b).ok()
    }
    pub fn walk_pair(&self, a: Point, b: Point) -> [Option<Segment>; 2] {
        if self.navigation_only() {
            let Ok(points) = self.navigation_trace(a, b) else {
                return [None, None];
            };
            let reverse = self.walk_segment(points.iter().rev().copied().collect());
            return [self.walk_segment(points), reverse];
        }
        if horizontal(a, b) < 1e-9 && (a[1] - b[1]).abs() > 1e-7 {
            return [None, None];
        }
        // Straight sweeps and gaps are symmetric. A sampled riser must meet the
        // independent step limits in the direction the edge will be used.
        if self.straight_walk(a, b) {
            return [self.walk_segment(vec![a, b]), self.walk_segment(vec![b, a])];
        }
        if !self.walk_support(a, b) {
            return [None, None];
        }
        [self.sample_walk(a, b).ok(), self.sample_walk(b, a).ok()]
    }
    pub(crate) fn walk_segment(&self, points: Vec<Point>) -> Option<Segment> {
        let mut times = vec![0.];
        for (i, pair) in points.windows(2).enumerate() {
            let rise = pair[1][1] - pair[0][1];
            if pair[0][0] == pair[1][0] && pair[0][2] == pair[1][2] && rise.abs() > STEP_EPSILON {
                // A lift changes height at the low end of the step. Check the
                // two actual surfaces too, so a sample on the rounded capsule
                // edge cannot split one riser into several smaller steps.
                let (from, to) = if rise > 0. {
                    (pair[0], *points.get(i + 2)?)
                } else {
                    (*points.get(i.checked_sub(1)?)?, pair[1])
                };
                if !self.step_allowed(rise)
                    || !self.step_allowed(self.support(to)?.surface - self.support(from)?.surface)
                {
                    return None;
                }
            }
            let length = distance(pair[0], pair[1]);
            // Resource scheduling drops sub-nanometre walk spans. Preserve the
            // same zero-duration representation after support projection rounds.
            let duration = if length <= 1e-9 {
                0.
            } else {
                length / self.physical.locomotion.speed
            };
            times.push(times.last().unwrap() + duration);
        }
        Some(Segment {
            required_gait: None,
            boost: None,
            mode: "walk",
            points,
            times,
            connection: None,
            flight: None,
            gait: Some("run"),
            traversal: None,
        })
    }
    pub fn action(&self, a: Point, b: Point) -> Option<Segment> {
        self.walk(a, b)
            .or_else(|| self.drop(a, b))
            .or_else(|| self.jump(a, b, None))
    }
    pub fn goals(&self, query: &Query) -> Vec<Point> {
        let Some(interaction) = &query.interaction else {
            return self
                .project(query.goal, self.physical.ground.options.max_vertical)
                .into_iter()
                .collect();
        };
        // Airborne permission extends the admissible contacts to flight.
        let mut result = Vec::new();
        // Authored static supports can be absent from navigation. Query their
        // local collision faces as terminal contacts without adding query nodes
        // to the prepared backbone. Standing and obstruction proofs still apply.
        for (index, triangles, physical) in [
            (self.navigation_index(), &self.ground, false),
            (self.box_support_index.as_ref(), &self.box_support, false),
            (self.collision_index.ordered(), &self.collision, true),
        ] {
            index.query(
                Bounds::points(&[query.goal]).expand(interaction.radius),
                |i| {
                    let triangle = triangles[i];
                    if physical
                        && support_normal(
                            triangle,
                            self.physical.movement.max_slope.to_radians().cos(),
                            true,
                        )
                        .is_none()
                    {
                        return false;
                    }
                    let mut candidates = triangle.to_vec();
                    if let Some(y) = triangle_height(query.goal, triangle) {
                        candidates.push([query.goal[0], y, query.goal[2]]);
                    }
                    for j in 0..3 {
                        let a = triangle[j];
                        let b = triangle[(j + 1) % 3];
                        let d = sub(b, a);
                        let denominator = dot(d, d);
                        if denominator > 0. {
                            candidates.push(lerp(
                                a,
                                b,
                                (dot(sub(query.goal, a), d) / denominator).clamp(0., 1.),
                            ));
                        }
                    }
                    if let Some(point) = candidates
                        .into_iter()
                        .filter(|p| crate::flight::hit(*p, *p, query.goal, interaction).is_some())
                        .min_by(|a, b| {
                            distance(*a, query.goal).total_cmp(&distance(*b, query.goal))
                        })
                    {
                        if let Some(point) = self.standing(point) {
                            if crate::flight::hit(point, point, query.goal, interaction).is_some() {
                                result.push(point);
                            }
                        }
                    }
                    false
                },
            );
        }
        result.sort_by(|a, b| distance(*a, query.goal).total_cmp(&distance(*b, query.goal)));
        result.dedup_by(|a, b| distance(*a, *b) < 1e-6);
        result
    }
}

fn swept_band([a, b]: [Point; 2], bounds: Bounds, radius: f64) -> impl Fn(Bounds) -> bool + Copy {
    let [dx, _, dz] = sub(b, a);
    let span = (dx * dx + dz * dz).sqrt();
    // A chord's AABB can include large pockets outside its capsule or
    // support footprint. Reject them before visiting individual triangles.
    let nx = dz;
    let nz = -dx;
    let limit = (radius + 1e-8) * span;
    move |candidate: Bounds| {
        if !candidate.overlaps(bounds) {
            return false;
        }
        let (x0, x1) = if nx >= 0. {
            (candidate.min[0], candidate.max[0])
        } else {
            (candidate.max[0], candidate.min[0])
        };
        let (z0, z1) = if nz >= 0. {
            (candidate.min[2], candidate.max[2])
        } else {
            (candidate.max[2], candidate.min[2])
        };
        (x0 - a[0]) * nx + (z0 - a[2]) * nz <= limit
            && (x1 - a[0]) * nx + (z1 - a[2]) * nz >= -limit
    }
}

fn support_normal(triangle: [Point; 3], minimum_up: f64, physical: bool) -> Option<Point> {
    let normal = cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]));
    if normal[1] == 0. || (physical && normal[1] < 0.) {
        return None;
    }
    // Navigation polygons can be wound either way. Collision triangles must
    // face upward so the underside of a platform cannot be used as floor.
    let unit = scale(normal, normal[1].signum() / dot(normal, normal).sqrt());
    (unit[1] >= minimum_up - 1e-12).then_some(unit)
}
