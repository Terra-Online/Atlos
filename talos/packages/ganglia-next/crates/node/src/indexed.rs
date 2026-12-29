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
