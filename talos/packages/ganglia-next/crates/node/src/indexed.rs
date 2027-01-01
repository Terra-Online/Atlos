use super::{geometry, parse};
use ganglia_indexed::district;
use napi::{
    Env, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer, Float64Array, Uint32Array},
};
use napi_derive::napi;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
#[napi(object)]
pub struct CompiledDistrict {
    pub data: Buffer,
    pub nodes: u32,
    pub links: u32,
    pub seams: u32,
    pub arrivals: u32,
    pub terminals: u32,
    pub walk_checks: u32,
    pub flight_checks: u32,
    pub bridges: u32,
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
        let mut input: district::Input = parse(&input)?;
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
    input: Option<district::Input>,
    cancelled: Arc<AtomicBool>,
}
impl Task for Compile {
    type Output = CompiledDistrict;
    type JsValue = CompiledDistrict;
    fn compute(&mut self) -> Result<CompiledDistrict> {
        let build = district::compile(self.input.take().unwrap(), self.cancelled.clone())
            .map_err(napi::Error::from_reason)?;
        let graph = build.district;
        Ok(CompiledDistrict {
            walk_checks: build.walk_checks as u32,
            flight_checks: build.flight_checks as u32,
            bridges: build.bridges as u32,
            nodes: graph.nodes.len() as u32,
            links: graph.outgoing.iter().map(|row| row.len() as u32).sum(),
            seams: graph.seams.len() as u32,
            arrivals: graph
                .entrances
                .iter()
                .filter(|e| matches!(e.contact, district::Admission::Attached(_)))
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

use super::NativeMotion;
use ganglia_indexed::{district::District, regional, regional_optimize};
use ganglia_kernel::{Rules, world::World};
use std::{cell::RefCell, collections::HashMap};
// Only preparation needs the full graph. Release its scratch
// graph before a separate trajectory pass begins in the same process.
#[napi]
pub struct CorridorBuilder {
    inner: regional::corridors::Corridors,
}

#[napi]
impl CorridorBuilder {
    #[napi(constructor)]
    pub fn new(marks: String) -> Result<Self> {
        Ok(Self {
            inner: regional::corridors::Corridors::new(parse(&marks)?),
        })
    }
    #[napi]
    pub fn add(&mut self, region: u32, data: Buffer) -> Result<()> {
        let graph =
            serde_json::from_slice(&data).map_err(|e| napi::Error::from_reason(e.to_string()))?;
        self.inner
            .add(region, graph)
            .map_err(napi::Error::from_reason)
    }
    #[napi]
    pub fn finish(&mut self) -> Result<Vec<String>> {
        let hints = std::mem::take(&mut self.inner).finish();
        hints
            .into_iter()
            .map(|row| {
                serde_json::to_string(&row).map_err(|e| napi::Error::from_reason(e.to_string()))
            })
            .collect()
    }
}

#[napi(object)]
pub struct DistrictBytes {
    pub key: String,
    pub data: Buffer,
}

fn decode(block: &DistrictBytes) -> std::result::Result<District, String> {
    let graph: District =
        serde_json::from_slice(&block.data).map_err(|e| format!("{}: {e}", block.key))?;
    graph
        .validate()
        .map_err(|e| format!("{}: {e}", block.key))?;
    Ok(graph)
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
    pub fn install(&mut self, blocks: Vec<DistrictBytes>) -> Result<()> {
        // The host stages a small group at a time. Decode independent graphs
        // in parallel but expose none until the whole group validates.
        let Some((first, others)) = blocks.split_first() else {
            return Ok(());
        };
        let graphs = std::thread::scope(|scope| {
            let tasks: Vec<_> = others
                .iter()
                .map(|b| scope.spawn(move || decode(b)))
                .collect();
            std::iter::once(decode(first))
                .chain(tasks.into_iter().map(|t| t.join().unwrap()))
                .collect::<std::result::Result<Vec<_>, _>>()
        })
        .map_err(napi::Error::from_reason)?;
        for (block, graph) in blocks.into_iter().zip(graphs) {
            self.districts.insert(block.key, Arc::new(graph));
        }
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
            world: access.world.for_search(),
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
