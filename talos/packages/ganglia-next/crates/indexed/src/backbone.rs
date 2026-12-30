use crate::{flight::PreparedFlight, geometry::*, types::*, world::World};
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
}
pub(super) struct Proofs {
    pub cancelled: Arc<AtomicBool>,
    affected: Index,
    padding: f64,
    shards: Vec<Mutex<ProofShard>>,
}
impl Proofs {
    pub fn new(bounds: Vec<Bounds>, profile: &Profile, reuse: bool) -> Self {
        Self {
            cancelled: Arc::default(),
            affected: Index::new(&bounds),
            // Larger than the capsule sweep, support and projection margins.
            padding: profile.radius + 1.,
            shards: (0..if reuse { 64 } else { 0 })
                .map(|_| {
                    Mutex::new(ProofShard {
                        pairs: HashMap::new(),
                    })
                })
                .collect(),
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

    fn shard(&self, key: &Pair) -> &Mutex<ProofShard> {
        let mut hash = DefaultHasher::new();
        key.hash(&mut hash);
        &self.shards[hash.finish() as usize % self.shards.len()]
    }

    fn sprint_bridge(&self, world: &World, from: Point, to: Point) -> Flights {
        world
            .conditional_flights(from, to, &[])
            .map(|flight| flight.map(Arc::new))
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
            let saved = shard.lock().unwrap();
            if let Some(pair) = saved.pairs.get(&key) {
                let walks = std::array::from_fn(|i| match &pair[direction ^ i] {
                    Some(Actions::Ordinary(action)) if action.mode == "walk" => {
                        Some(action.clone())
                    }
                    _ => None,
                });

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
            let saved = shard.lock().unwrap();
            if let Some(actions) = saved
                .pairs
                .get(&key)
                .and_then(|pair| pair[direction].clone())
            {
                return (actions, false);
            }
        }
        let actions = prove();
        shard.lock().unwrap().pairs.entry(key).or_default()[direction] = Some(actions.clone());
        (actions, true)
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
    pub local_graph: local_graph::Stats,
    pub conditional: Vec<Vec<ConditionalEdge>>,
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
        proofs: &Proofs,
    ) -> Result<Self, String> {
        proofs.checkpoint()?;
        // Sparse interior representatives plus ledge samples. The lattice is a
        // discovery heuristic, not a completeness claim: missed connectivity is
        // deliberately left unavailable until the next construction strategy.
        let vertex_key = |p: Point| p.map(|v| (v * 10000.).round() as i64);
        let mut interior = BTreeMap::new();
        type Boundary = ([i64; 3], [i64; 3]);
        let mut boundaries: HashMap<Boundary, (usize, Point, Point, Point)> = HashMap::new();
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
        let standing = |p| world.standing(p);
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
        // A pickup has to be reachable as an ordinary contact before it
        // can supply a later conditional edge.
        for p in crate::devices::boost_contacts(world) {
            port(p);
        }
        let boost_uses: Vec<_> = world
            .physical
            .devices
            .iter()
            .flat_map(|facts| &facts.devices)
            .filter_map(crate::devices::boost_usage)
            .collect();
        let index = Index::new(
            &nodes
                .iter()
                .map(|p| Bounds::points(&[*p]))
                .collect::<Vec<_>>(),
        );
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
        let mut automatic_bridges =
            bridges::discover(world, &nodes, &mut edges, &ledge_nodes, support_count);
        proofs.checkpoint()?;
        automatic_bridges.discover_sprint(
            world,
            &nodes[..support_count],
            &edges,
            &mut conditional,
            &index,
            proofs,
        );
        proofs.checkpoint()?;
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

        local_graph::terminal_runups(
            world,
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
            automatic_bridges,
            local_graph,
            conditional,
        })
    }
}
