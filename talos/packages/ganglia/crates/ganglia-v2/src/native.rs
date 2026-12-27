use crate::{
    Engine,
    types::{Arrival, Input, Physical, Placement, Point, Surface},
};
use napi::{
    Env, Result, Status, Task,
    bindgen_prelude::{AsyncTask, Buffer, Float64Array, Uint32Array},
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

use crate::{district::District, regional, regional_optimize};
use ganglia_model::{Rules, execute::Request, world::World};

fn geometry(
    physical: &mut Physical,
    surface_vertices: Float64Array,
    surface_ends: Uint32Array,
    positions: Float64Array,
    indices: Float64Array,
) -> Result<()> {
    let mut start = 0;
    for &end in surface_ends.iter() {
        let end = end as usize * 3;
        let Some(coords) = surface_vertices.get(start..end) else {
            return Err(napi::Error::from_reason("Invalid navigation surface"));
        };
        let mut vertices = Vec::with_capacity(coords.len() / 3);
        for xyz in coords.chunks_exact(3) {
            let [x, y, z] = [xyz[0], xyz[1], xyz[2]];
            if !x.is_finite() || !y.is_finite() || !z.is_finite() {
                return Err(napi::Error::from_reason("Invalid navigation vertex"));
            }
            vertices.push([x, y, z]);
        }
        physical.ground.surfaces.push(Surface { vertices });
        start = end;
    }
    if start != surface_vertices.len() {
        return Err(napi::Error::from_reason("Invalid navigation vertices"));
    }
    // Validate before casting so binary transport cannot silently repair
    // malformed geometry through truncation or integer saturation.
    if positions.iter().any(|value| !value.is_finite()) {
        return Err(napi::Error::from_reason("Invalid collision positions"));
    }
    let vertex_count = positions.len() / 3;
    if indices.iter().any(|value| {
        !value.is_finite() || *value < 0. || value.fract() != 0. || *value >= vertex_count as f64
    }) {
        return Err(napi::Error::from_reason("Invalid collision indices"));
    }
    physical.collision.positions = positions.to_vec();
    physical.collision.indices = indices.iter().map(|value| *value as usize).collect();
    Ok(())
}

fn parse<T: serde::de::DeserializeOwned>(input: &str) -> Result<T> {
    serde_json::from_str(input).map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi(object)]
pub struct CompiledDistrict {
    pub data: Buffer,
    pub nodes: u32,
    pub links: u32,
    pub seams: u32,
    pub arrivals: u32,
    pub terminals: u32,
}

#[napi]
pub struct DistrictBuilder {
    cancelled: Arc<AtomicBool>,
}

#[napi]
impl DistrictBuilder {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            cancelled: Arc::default(),
        }
    }
    #[napi]
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
    #[napi]
    pub fn compile(
        &self,
        input: String,
        surface_vertices: Float64Array,
        surface_ends: Uint32Array,
        positions: Float64Array,
        indices: Float64Array,
    ) -> Result<AsyncTask<Compile>> {
        let mut input: crate::district::Input = parse(&input)?;
        geometry(
            &mut input.physical,
            surface_vertices,
            surface_ends,
            positions,
            indices,
        )?;
        Ok(AsyncTask::new(Compile {
            input: Some(input),
            cancelled: self.cancelled.clone(),
        }))
    }
}

pub struct Compile {
    input: Option<crate::district::Input>,
    cancelled: Arc<AtomicBool>,
}
impl Task for Compile {
    type Output = CompiledDistrict;
    type JsValue = CompiledDistrict;
    fn compute(&mut self) -> Result<CompiledDistrict> {
        let graph = crate::district::compile(self.input.take().unwrap(), self.cancelled.clone())
            .map_err(napi::Error::from_reason)?;
        Ok(CompiledDistrict {
            nodes: graph.nodes.len() as u32,
            links: graph.outgoing.iter().map(|row| row.len() as u32).sum(),
            seams: graph.seams.len() as u32,
            arrivals: graph
                .entrances
                .iter()
                .filter(|e| matches!(e.contact, crate::district::Admission::Attached(_)))
                .count() as u32,
            terminals: graph
                .targets
                .iter()
                .filter(|t| !t.nodes.is_empty() || !t.flights.is_empty())
                .count() as u32,
            data: serde_json::to_vec(&graph)
                .map_err(|e| napi::Error::from_reason(e.to_string()))?
                .into(),
        })
    }

    fn resolve(&mut self, _env: Env, output: CompiledDistrict) -> Result<CompiledDistrict> {
        Ok(output)
    }
}

#[napi]
pub struct NativeNetwork {
    settings: Arc<regional::Settings>,
    districts: HashMap<String, Arc<District>>,
    cancelled: RefCell<Arc<AtomicBool>>,
}

#[napi]
impl NativeNetwork {
    #[napi(constructor)]
    pub fn new(settings: String) -> Result<Self> {
        let settings = parse(&settings)?;
        regional::validate(&settings).map_err(napi::Error::from_reason)?;
        Ok(Self {
            settings: Arc::new(settings),
            districts: HashMap::new(),
            cancelled: RefCell::default(),
        })
    }

    #[napi]
    pub fn install(&mut self, key: String, data: Buffer) -> Result<()> {
        let graph: District =
            serde_json::from_slice(&data).map_err(|e| napi::Error::from_reason(e.to_string()))?;
        graph.validate().map_err(napi::Error::from_reason)?;
        self.districts.insert(key, Arc::new(graph));
        Ok(())
    }

    #[napi]
    pub fn forget(&mut self, key: String) {
        self.districts.remove(&key);
    }

    #[napi]
    pub fn cancel(&self) {
        // A new request can arrive before the cancelled task has drained.
        // Never clear the flag still held by that task.
        self.cancelled.take().store(true, Ordering::Relaxed);
    }

    #[napi]
    pub fn refine(&self, access: &NativeMotion, request: String) -> Result<AsyncTask<Refine>> {
        Ok(AsyncTask::new(Refine {
            world: access.world.clone(),
            rules: access.rules,
            request: parse(&request)?,
            cancelled: self.cancelled.borrow().clone(),
        }))
    }

    #[napi]
    pub fn search(
        &self,
        keys: Vec<String>,
        request: String,
        access: Option<&NativeMotion>,
    ) -> Result<AsyncTask<RegionalSearch>> {
        let graphs =
            keys.into_iter()
                .map(|key| {
                    self.districts.get(&key).cloned().ok_or_else(|| {
                        napi::Error::from_reason(format!("District not loaded: {key}"))
                    })
                })
                .collect::<Result<_>>()?;
        Ok(AsyncTask::new(RegionalSearch {
            settings: self.settings.clone(),
            graphs,
            request: parse(&request)?,
            access: access.map(|motion| motion.world.layout(&[])),
            cancelled: self.cancelled.borrow().clone(),
        }))
    }
}

pub struct Refine {
    world: World,
    rules: Rules,
    request: regional_optimize::Request,
    cancelled: Arc<AtomicBool>,
}

impl Task for Refine {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<String> {
        let report =
            regional_optimize::refine(&self.world, self.rules, &self.request, &self.cancelled);
        serde_json::to_string(&report).map_err(|error| napi::Error::from_reason(error.to_string()))
    }
    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

pub struct RegionalSearch {
    access: Option<World>,
    settings: Arc<regional::Settings>,
    graphs: Vec<Arc<District>>,
    request: regional::Search,
    cancelled: Arc<AtomicBool>,
}

impl Task for RegionalSearch {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<String> {
        let result = regional::search(
            &self.graphs,
            &self.settings,
            &self.request,
            self.access.as_ref(),
            &self.cancelled,
        )
        .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&result).map_err(|e| napi::Error::from_reason(e.to_string()))
    }
    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

#[napi]
pub struct NativeMotion {
    world: World,
    rules: Rules,
}
#[napi]
impl NativeMotion {
    #[napi(constructor)]
    pub fn new(
        input: String,
        surface_vertices: Float64Array,
        surface_ends: Uint32Array,
        positions: Float64Array,
        indices: Float64Array,
    ) -> Result<Self> {
        #[derive(serde::Deserialize)]
        struct Setup {
            physical: Physical,
            rules: Rules,
        }
        let Setup {
            mut physical,
            rules,
        } = parse(&input)?;
        geometry(
            &mut physical,
            surface_vertices,
            surface_ends,
            positions,
            indices,
        )?;
        ganglia_model::locomotion::validate(&physical.locomotion)
            .map_err(napi::Error::from_reason)?;
        Ok(Self {
            world: World::new(physical).map_err(napi::Error::from_reason)?,
            rules,
        })
    }
    #[napi]
    pub fn contacts(&self, requests: String, placements: Option<String>) -> Result<String> {
        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum Contact {
            Start(Arrival),
            Standing(Point),
        }
        // Projection is only a proposal. Execution validates the joint layout
        // and all of its contacts independently before accepting a plan.
        let layout = placements
            .as_deref()
            .map(parse::<Vec<Placement>>)
            .transpose()?
            .map(|poses| self.world.layout(&poses));
        let world = layout.as_ref().unwrap_or(&self.world);
        let results = parse::<Vec<Contact>>(&requests)?
            .into_iter()
            .map(|request| match request {
                Contact::Start(arrival) => world.arrival(&arrival),
                Contact::Standing(point) => world.contact(point),
            })
            .map(|result| match result {
                Ok(feet) => serde_json::json!({ "feet": feet }),
                Err(reason) => serde_json::json!({ "reason": reason.as_str() }),
            })
            .collect::<Vec<_>>();
        serde_json::to_string(&results).map_err(|e| napi::Error::from_reason(e.to_string()))
    }
    #[napi]
    pub fn ride_endpoints(&self, connections: Vec<String>) -> Result<String> {
        let points = connections
            .iter()
            .map(|id| self.world.ride_endpoints(id))
            .collect::<Vec<_>>();
        serde_json::to_string(&points).map_err(|e| napi::Error::from_reason(e.to_string()))
    }
    #[napi]
    pub fn execute(&self, requests: String) -> Result<String> {
        // A malformed submission must not erase verdicts for its batch peers.
        let requests: Vec<serde_json::Value> = parse(&requests)?;
        let results: Vec<_> = requests
            .into_iter()
            .map(|value| match serde_json::from_value::<Request>(value) {
                Ok(request) => self.world.execute(&request, self.rules),
                Err(_) => ganglia_model::execute::Outcome::Rejected {
                    reason: "malformed-plan",
                    index: 0,
                },
            })
            .collect();
        serde_json::to_string(&results).map_err(|e| napi::Error::from_reason(e.to_string()))
    }
}

#[napi]
pub struct NativeEngine {
    engine: Arc<Engine>,
}
#[napi]
impl NativeEngine {
    #[napi(constructor)]
    pub fn new(
        input: String,
        surface_vertices: Float64Array,
        surface_ends: Uint32Array,
        positions: Float64Array,
        indices: Float64Array,
    ) -> Result<Self> {
        let started = Instant::now();
        let mut input: Input = parse(&input)?;
        geometry(
            &mut input.physical,
            surface_vertices,
            surface_ends,
            positions,
            indices,
        )?;
        Ok(Self {
            engine: Arc::new(Engine::from_input(input, started).map_err(napi::Error::from_reason)?),
        })
    }
    #[napi]
    pub fn stats(&self) -> String {
        self.engine.stats().to_string()
    }
    #[napi]
    pub fn cancel(&self) {
        self.engine.cancel();
    }
    #[napi]
    pub fn solve(&self, query: String, candidates: Option<Candidates>) -> AsyncTask<Solve> {
        // Reset before queueing: an abort received while the job waits for a
        // worker must not be erased when that worker eventually starts.
        self.engine.cancelled.store(false, Ordering::Relaxed);
        AsyncTask::new(Solve {
            engine: self.engine.clone(),
            query,
            candidates,
        })
    }
}
// Only the background Task may block on queue capacity. Limit the number of
// complete route payloads retained when a JS consumer is slower than refinement.
type Candidates = ThreadsafeFunction<Option<String>, (), Option<String>, Status, false, false, 8>;
pub struct Solve {
    engine: Arc<Engine>,
    query: String,
    candidates: Option<Candidates>,
}
impl Task for Solve {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<String> {
        let Some(stream) = &self.candidates else {
            return self
                .engine
                .solve(&self.query)
                .map(|v| v.to_string())
                .map_err(napi::Error::from_reason);
        };
        let send = |value| stream.call(value, ThreadsafeFunctionCallMode::Blocking);
        let mut status = Status::Ok;
        let result = self.engine.solve_with(&self.query, |candidate| {
            if status != Status::Ok || self.engine.cancelled.load(Ordering::Relaxed) {
                return;
            }
            let result = candidate.result(
                &self.engine.base.physical.locomotion,
                serde_json::json!({"truncated":false}),
            );
            status = send(Some(result.to_string()));
            if status != Status::Ok {
                self.engine.cancel();
            }
        });
        // AsyncTask resolution and TSFN callbacks use independent queues.
        // Mark completion on the same FIFO as candidates before JS reuses the engine.
        if status == Status::Ok {
            status = send(None);
        }
        if status != Status::Ok {
            return Err(napi::Error::new(status, "Candidate delivery failed"));
        }
        result
            .map(|v| v.to_string())
            .map_err(napi::Error::from_reason)
    }
    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}
