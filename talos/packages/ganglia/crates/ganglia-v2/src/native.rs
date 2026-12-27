use crate::{
    Engine,
    types::{Input, Physical, Surface},
};
use napi::{
    Env, Result, Task,
    bindgen_prelude::{AsyncTask, Float64Array, Uint32Array},
};
use napi_derive::napi;
use std::{
    sync::{Arc, atomic::Ordering},
    time::Instant,
};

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
    pub fn solve(&self, query: String) -> AsyncTask<Solve> {
        // Reset before queueing: an abort received while the job waits for a
        // worker must not be erased when that worker eventually starts.
        self.engine.cancelled.store(false, Ordering::Relaxed);
        AsyncTask::new(Solve {
            engine: self.engine.clone(),
            query,
        })
    }
}
pub struct Solve {
    engine: Arc<Engine>,
    query: String,
}
impl Task for Solve {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<String> {
        self.engine
            .solve(&self.query)
            .map(|v| v.to_string())
            .map_err(napi::Error::from_reason)
    }
    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}
