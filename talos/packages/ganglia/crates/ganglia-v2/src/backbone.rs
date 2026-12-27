use crate::{flight::PreparedFlight, geometry::*, region_flight, types::*, world::World};
#[path = "bridges.rs"]
mod bridges;
#[path = "local_graph.rs"]
mod local_graph;
use std::{
    collections::{BTreeMap, HashMap},
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Instant,
};

type Pair = [[u64; 3]; 2];
type Flights = [Option<Arc<PreparedFlight>>; 3];

#[derive(Clone)]
enum Actions {
    Ordinary(Arc<Segment>),
    Conditional(Flights),
}

struct ProofShard {
    pairs: HashMap<Pair, [Option<Actions>; 2]>,
    sprint_bridges: HashMap<Pair, Flights>,
    hits: usize,
}

// Layouts share exact proofs, including misses, if their only varying geometry
// cannot affect the motion. Even recursive walk projection keeps XZ between
// the endpoints. Ignore Y in this check so elevated jumps cannot evade it.
pub(super) struct Proofs {
    pub cancelled: Arc<AtomicBool>,
    affected: Index,
    padding: f64,
    shards: Vec<Mutex<ProofShard>>,
    projections: Option<Mutex<HashMap<[u64; 3], Option<Point>>>>,
}
impl Proofs {
    pub fn new(bounds: Vec<Bounds>, profile: &Profile, reuse: bool, layouts: usize) -> Self {
        Self {
            cancelled: Arc::default(),
            affected: Index::new(&bounds),
            // Larger than the capsule sweep, support and projection margins.
            padding: profile.radius + 1.,
            shards: (0..if reuse { 64 } else { 0 })
                .map(|_| {
                    Mutex::new(ProofShard {
                        pairs: HashMap::new(),
                        sprint_bridges: HashMap::new(),
                        hits: 0,
                    })
                })
                .collect(),
            projections: (reuse && layouts > 1).then(|| Mutex::new(HashMap::new())),
        }
    }

    fn checkpoint(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err("District construction cancelled".into());
        }
        Ok(())
    }

    fn varies(&self, points: &[Point]) -> bool {
        let mut bounds = Bounds::points(points).expand(self.padding);
        bounds.min[1] = f64::NEG_INFINITY;
        bounds.max[1] = f64::INFINITY;
        self.affected.query(bounds, |_| true)
    }

    fn standing(&self, world: &World, point: Point) -> Option<Point> {
        let prove = || world.standing(point);
        let Some(projections) = &self.projections else {
            return prove();
        };
        if self.varies(&[point]) {
            return prove();
        }
        *projections
            .lock()
            .unwrap()
            .entry(point.map(f64::to_bits))
            .or_insert_with(prove)
    }

    fn shard(&self, key: &Pair) -> &Mutex<ProofShard> {
        let mut hash = DefaultHasher::new();
        key.hash(&mut hash);
        &self.shards[hash.finish() as usize % self.shards.len()]
    }

    fn sprint_bridge(&self, world: &World, from: Point, to: Point) -> Flights {
        let prove = || {
            world
                .conditional_flights(from, to, &[])
                .map(|flight| flight.map(Arc::new))
        };
        if self.projections.is_none() || self.varies(&[from, to]) {
            return prove();
        }
        let key = [from.map(f64::to_bits), to.map(f64::to_bits)];
        let shard = self.shard(&key);
        if let Some(flights) = shard.lock().unwrap().sprint_bridges.get(&key).cloned() {
            return flights;
        }
        let flights = prove();
        shard
            .lock()
            .unwrap()
            .sprint_bridges
            .insert(key, flights.clone());
        flights
    }

    fn walk(&self, world: &World, from: Point, to: Point) -> (Option<Arc<Segment>>, bool) {
        let ([walk, _], checked) = self.walk_pair(world, from, to);
        (walk, checked)
    }

    fn walk_pair(
        &self,
        world: &World,
        from: Point,
        to: Point,
    ) -> ([Option<Arc<Segment>>; 2], bool) {
        if self.shards.is_empty() || self.varies(&[from, to]) {
            return (
                world.walk_pair(from, to).map(|walk| walk.map(Arc::new)),
                true,
            );
        }
        let mut key = [from.map(f64::to_bits), to.map(f64::to_bits)];
        let direction = usize::from(key[0] > key[1]);
        if direction == 1 {
            key.swap(0, 1);
        }
        let shard = self.shard(&key);
        {
            let mut saved = shard.lock().unwrap();
            if let Some(pair) = saved.pairs.get(&key) {
                let walks = std::array::from_fn(|i| match &pair[direction ^ i] {
                    Some(Actions::Ordinary(action)) if action.mode == "walk" => {
                        Some(action.clone())
                    }
                    _ => None,
                });
                saved.hits += 1;
                return (walks, false);
            }
        }
        let mut pair = world
            .walk_pair(key[0].map(f64::from_bits), key[1].map(f64::from_bits))
            .map(|walk| walk.map(Arc::new));
        shard
            .lock()
            .unwrap()
            .pairs
            .entry(key)
            .or_insert_with(|| pair.clone().map(|action| action.map(Actions::Ordinary)));
        pair.swap(0, direction);
        (pair, true)
    }

    fn flying(
        &self,
        world: &World,
        from: Point,
        to: Point,
        boosts: &[BoostUse],
    ) -> (Actions, bool) {
        let prove = || match world.drop(from, to).or_else(|| world.jump(from, to, None)) {
            Some(action) => Actions::Ordinary(Arc::new(action)),
            None => Actions::Conditional(
                world
                    .conditional_flights(from, to, boosts)
                    .map(|a| a.map(Arc::new)),
            ),
        };
        if self.shards.is_empty() || self.varies(&[from, to]) {
            return (prove(), true);
        }
        let mut key = [from.map(f64::to_bits), to.map(f64::to_bits)];
        let direction = usize::from(key[0] > key[1]);
        if direction == 1 {
            key.swap(0, 1);
        }
        let shard = self.shard(&key);
        {
            let mut saved = shard.lock().unwrap();
            if let Some(actions) = saved
                .pairs
                .get(&key)
                .and_then(|pair| pair[direction].clone())
            {
                saved.hits += 1;
                return (actions, false);
            }
        }
        let actions = prove();
        shard.lock().unwrap().pairs.entry(key).or_default()[direction] = Some(actions.clone());
        (actions, true)
    }

    fn actions(&self, world: &World, from: Point, to: Point, boosts: &[BoostUse]) -> Actions {
        match self.walk(world, from, to).0 {
            Some(action) => Actions::Ordinary(action),
            None => self.flying(world, from, to, boosts).0,
        }
    }

    pub fn stats(&self) -> (usize, usize) {
        self.shards.iter().fold((0, 0), |(count, hits), shard| {
            let saved = shard.lock().unwrap();
            (count + saved.pairs.len(), hits + saved.hits)
        })
    }
}

pub(super) struct Edge {
    pub to: usize,
    pub action: Arc<Segment>,
}
pub(super) struct ConditionalEdge {
    pub to: usize,
    pub flight: Arc<PreparedFlight>,
}

#[derive(Default)]
struct LocalEdges {
    ordinary: Vec<Edge>,
    conditional: Vec<ConditionalEdge>,
}

impl LocalEdges {
    fn push(&mut self, to: usize, actions: Actions) {
        match actions {
            Actions::Ordinary(action) => self.ordinary.push(Edge { to, action }),
            Actions::Conditional(flights) => self.conditional.extend(
                flights
                    .into_iter()
                    .flatten()
                    .map(|flight| ConditionalEdge { to, flight }),
            ),
        }
    }
}

fn parallel_rows<T: Send>(proofs: &Proofs, rows: &mut [T], visit: impl Fn(usize, &mut T) + Sync) {
    const CHUNK: usize = 256;
    let workers = thread::available_parallelism()
        .map_or(1, |count| (count.get() / 2).clamp(1, 6))
        .min(rows.len().div_ceil(CHUNK));
    let chunks = Mutex::new(rows.chunks_mut(CHUNK).enumerate());
    thread::scope(|scope| {
        for _ in 0..workers {
            let chunks = &chunks;
            let visit = &visit;
            scope.spawn(move || {
                loop {
                    if proofs.cancelled.load(Ordering::Relaxed) {
                        break;
                    }
                    let Some((chunk, rows)) = chunks.lock().unwrap().next() else {
                        break;
                    };
                    for (offset, row) in rows.iter_mut().enumerate() {
                        visit(chunk * CHUNK + offset, row);
                    }
                }
            });
        }
    });
}

pub(super) const LOCAL_EDGE_RANGE: f64 = 12.;
pub(super) struct Backbone {
    pub nodes: Vec<Point>,
    pub edges: Vec<Vec<Edge>>,
    pub boosts: Vec<usize>,
    pub sample_candidates: usize,
    pub spacing_scale: f64,
    pub local_graph: local_graph::Stats,
    pub conditional: Vec<Vec<ConditionalEdge>>,
    pub boost_uses: Vec<BoostUse>,
    pub preparation_ms: [f64; 4],
    pub proved_link_count: usize,
    pub region_flights: Vec<region_flight::Search>,
    pub automatic_bridges: bridges::Discovery,
    pub terminals: Vec<(Mark, Vec<(usize, Segment)>)>,
}
pub(super) fn bin(p: Point, size: f64) -> [i64; 3] {
    [
        (p[0] / size).floor() as i64,
        p[1].floor() as i64,
        (p[2] / size).floor() as i64,
    ]
}

pub(super) fn centroid(surface: &Surface) -> Point {
    scale(
        surface.vertices.iter().copied().fold([0.; 3], add),
        1. / surface.vertices.len() as f64,
    )
}

impl Backbone {
    pub fn build(
        world: &World,
        marks: Vec<Mark>,
        anchors: Vec<Point>,
        links: &[Link],
        proofs: &Proofs,
        placements: &[Placement],
    ) -> Result<Self, String> {
        proofs.checkpoint()?;
        let profile = std::env::var_os("GANGLIA_PROFILE").is_some();
        let started = std::time::Instant::now();
        // Sparse interior representatives plus ledge samples. The lattice is a
        // discovery heuristic, not a completeness claim: missed connectivity is
        // deliberately left unavailable until the next construction strategy.
        let vertex_key = |p: Point| p.map(|v| (v * 10000.).round() as i64);
        let mut interior = BTreeMap::new();
        let mut boundaries: HashMap<([i64; 3], [i64; 3]), (usize, Point, Point, Point)> =
            HashMap::new();
        for surface in world
            .physical
            .ground
            .surfaces
            .iter()
            .chain(world.roofs.iter())
        {
            if surface.vertices.len() < 3 {
                continue;
            }
            let center = centroid(surface);
            interior.entry(bin(center, 4.)).or_insert(center);
            for (i, &a) in surface.vertices.iter().enumerate() {
                let b = surface.vertices[(i + 1) % surface.vertices.len()];
                let ka = vertex_key(a);
                let kb = vertex_key(b);
                let edge = if ka < kb { (ka, kb) } else { (kb, ka) };
                boundaries
                    .entry(edge)
                    .and_modify(|entry| entry.0 += 1)
                    .or_insert((1, a, b, center));
            }
        }
        let mut ledges = BTreeMap::new();
        // Shared mesh edges never supply ledge samples. Sort only the
        // remaining boundary edges to preserve representative selection.
        let mut boundaries: Vec<_> = boundaries
            .into_iter()
            .filter(|(_, edge)| edge.0 == 1)
            .collect();
        boundaries.sort_unstable_by_key(|(key, _)| *key);
        for (_, (_, a, b, center)) in boundaries {
            let steps = (horizontal(a, b) / 3.).ceil().max(1.) as usize;
            for i in 0..steps {
                let edge = lerp(a, b, (i as f64 + 0.5) / steps as f64);
                let point = lerp(edge, center, 0.05);
                ledges.entry(bin(point, 2.)).or_insert(point);
            }
        }
        // Reduce work on large windows. Height bins and the separate, denser
        // ledge lattice preserve samples for stacked floors and takeoffs.
        const SAMPLE_TARGET: f64 = 56_000.;
        let sample_candidates = interior.len() + ledges.len();
        let pressure = sample_candidates as f64 / SAMPLE_TARGET;
        // More samples also crowd the local proof neighbourhoods. Scale
        // more rapidly on the largest snapshots where both effects compound.
        let spacing_scale =
            (pressure.sqrt() * (pressure / 3.).max(1.).powf(2. / 3.)).clamp(1., 3.5);
        let standing = |p| proofs.standing(world, p);
        let representatives = |samples: BTreeMap<_, Point>, spacing| {
            let mut retained = BTreeMap::new();
            for (cell, sample) in samples {
                if spacing_scale > 1. {
                    // Standing preserves XZ. A sample cannot introduce a new
                    // representative if all its possible height bins are full.
                    let drift = world.standing_height_drift();
                    let [x, low, z] = bin(add(sample, [0., -drift, 0.]), spacing);
                    let high = (sample[1] + drift).floor() as i64;
                    if (low..=high).all(|y| retained.contains_key(&[x, y, z])) {
                        continue;
                    }
                }
                let Some(feet) = standing(sample) else {
                    continue;
                };
                let group = if spacing_scale > 1. {
                    bin(feet, spacing)
                } else {
                    cell
                };
                retained.entry(group).or_insert(feet);
            }
            retained.into_values()
        };
        let interiors = representatives(interior, 4. * spacing_scale);
        let ledges = representatives(ledges, 2. * spacing_scale);
        let ledge_nodes: Vec<_> = (interiors.len()..interiors.len() + ledges.len()).collect();
        let first_port = interiors.len() + ledges.len();
        let mut nodes: Vec<_> = interiors
            .chain(ledges)
            .chain(
                anchors
                    .into_iter()
                    .chain(world.box_contacts())
                    .filter_map(standing),
            )
            .collect();
        let neighbour_count = (24. / spacing_scale).round() as usize;
        let support_count = nodes.len();
        let samples_ms = started.elapsed().as_secs_f64() * 1000.;
        let ports_started = Instant::now();
        // Authored traversal ports are critical nodes even when lattice
        // representatives omit their small interaction volumes.
        proofs.checkpoint()?;
        let launches = crate::devices::launches(world, &nodes, &marks);
        let devices: Vec<_> = crate::devices::ropes(world)
            .into_iter()
            .chain(crate::devices::rope_drops(world))
            .chain(launches.edges)
            .chain(crate::devices::rides(world))
            .collect();
        // A free pad can have many outgoing flights from the same launch point.
        // Share that port so duplicate coordinates cannot consume its neighbours.
        let mut ports: BTreeMap<_, _> = nodes
            .iter()
            .enumerate()
            .map(|(index, point)| (point.map(f64::to_bits), index))
            .collect();
        let mut port = |point: Point| {
            *ports.entry(point.map(f64::to_bits)).or_insert_with(|| {
                let index = nodes.len();
                nodes.push(point);
                index
            })
        };
        let devices: Vec<_> = devices
            .into_iter()
            .map(|action| (port(action.start()), port(action.end()), action))
            .collect();
        let launch_terminals: Vec<_> = launches
            .terminals
            .into_iter()
            .map(|(mark, action)| (mark, port(action.start()), action))
            .collect();
        let boosts: Vec<_> = crate::devices::boost_contacts(world)
            .into_iter()
            .map(&mut port)
            .collect();
        let boost_uses: Vec<_> = world
            .physical
            .devices
            .iter()
            .flat_map(|facts| &facts.devices)
            .filter_map(crate::devices::boost_usage)
            .collect();
        // Landmarks can still be crowded out by nearby generated samples.
        // Authored links nominate a pair directly, with the same standing and
        // resource-aware motion proofs as automatically discovered edges.
        let mut region_flights = Vec::new();
        let annotated: Vec<_> = links
            .iter()
            .filter_map(|link| {
                let (from, to) = match *link {
                    Link::Points { from, to } => (from, to),
                    Link::FlightRegions { from, to } => {
                        let (action, search) = region_flight::find(world, from, to);
                        region_flights.push(search);
                        let action = action?;
                        return Some((
                            port(action.start()),
                            port(action.end()),
                            Actions::Ordinary(Arc::new(action)),
                        ));
                    }
                };
                let prove = || {
                    let from = world.standing(from)?;
                    let to = world.standing(to)?;
                    let actions = proofs.actions(world, from, to, &boost_uses);
                    if matches!(&actions, Actions::Conditional(flights) if flights.iter().all(Option::is_none))
                    {
                        return None;
                    }
                    Some((from, to, actions))
                };
                let proof = prove();
                if profile && proof.is_none() {
                    eprintln!("ganglia-v2 rejected link {from:?} to {to:?}");
                }
                let (from, to, actions) = proof?;
                Some((port(from), port(to), actions))
            })
            .collect();
        let index = Index::new(
            &nodes
                .iter()
                .map(|p| Bounds::points(&[*p]))
                .collect::<Vec<_>>(),
        );
        let ports_ms = ports_started.elapsed().as_secs_f64() * 1000.;
        let edges_started = Instant::now();
        if profile {
            eprintln!(
                "ganglia-v2 backbone: {} nodes, {} device actions",
                nodes.len(),
                devices.len()
            );
        }

        proofs.checkpoint()?;
        let local_graph::Graph {
            mut edges,
            mut conditional,
            stats: mut local_graph,
        } = local_graph::build(
            world,
            &nodes,
            &index,
            neighbour_count,
            first_port,
            proofs,
            &boost_uses,
        );
        proofs.checkpoint()?;
        let edges_ms = edges_started.elapsed().as_secs_f64() * 1000.;
        let count_before_bridges = nodes.len();
        let mut automatic_bridges = bridges::discover(
            world,
            placements,
            &mut nodes,
            &mut edges,
            &index,
            &ledge_nodes,
            support_count,
        );
        conditional.resize_with(nodes.len(), Vec::new);
        proofs.checkpoint()?;
        automatic_bridges.discover_sprint(
            world,
            &nodes[..support_count],
            &edges,
            &mut conditional,
            &index,
            proofs,
        );
        let index = if !marks.is_empty() && nodes.len() != count_before_bridges {
            Index::new(
                &nodes
                    .iter()
                    .map(|p| Bounds::points(&[*p]))
                    .collect::<Vec<_>>(),
            )
        } else {
            index
        };
        proofs.checkpoint()?;
        let terminals_started = Instant::now();
        let proved_link_count = annotated.len();
        for (from, to, actions) in annotated {
            match actions {
                Actions::Ordinary(action) if !edges[from].iter().any(|edge| edge.to == to) => {
                    edges[from].push(Edge { to, action });
                }
                Actions::Conditional(flights)
                    if !conditional[from].iter().any(|edge| edge.to == to) =>
                {
                    conditional[from].extend(
                        flights
                            .into_iter()
                            .flatten()
                            .map(|flight| ConditionalEdge { to, flight }),
                    );
                }
                _ => {}
            }
        }
        for (from, to, action) in devices {
            edges[from].push(Edge {
                to,
                action: Arc::new(action),
            });
        }
        let terminals: Vec<_> = marks
            .into_iter()
            .enumerate()
            .map(|(mark_index, mark)| {
                let mut connections = Vec::new();
                for (index, node, action) in &launch_terminals {
                    if *index == mark_index {
                        connections.push((*node, action.clone()));
                    }
                }
                index.query(Bounds::points(&[mark.position]).expand(12.), |i| {
                    if let Some(action) = world.collect(nodes[i], mark.position, &mark.interaction)
                    {
                        connections.push((i, action));
                    }
                    false
                });
                if connections.is_empty() {
                    index.query(Bounds::points(&[mark.position]).expand(12.), |i| {
                        if let Some(action) =
                            world.collect_sprinting(nodes[i], mark.position, &mark.interaction)
                        {
                            connections.push((i, action));
                        }
                        false
                    });
                }
                (mark, connections)
            })
            .collect();
        let terminals_ms = terminals_started.elapsed().as_secs_f64() * 1000.;
        local_graph::terminal_runups(
            &world,
            &nodes,
            &index,
            &terminals,
            proofs,
            &mut edges,
            &mut local_graph,
        );
        proofs.checkpoint()?;
        local_graph.measure(&nodes, &edges, &conditional);
        Ok(Self {
            nodes,
            edges,
            terminals,
            boosts,
            sample_candidates,
            spacing_scale,
            local_graph,
            conditional,
            boost_uses,
            proved_link_count,
            region_flights,
            automatic_bridges,
            preparation_ms: [samples_ms, ports_ms, edges_ms, terminals_ms],
        })
    }
}
