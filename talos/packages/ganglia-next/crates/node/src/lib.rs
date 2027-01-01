mod indexed;

use ganglia_kernel::{
    Rules,
    execute::Request,
    types::{Arrival, Physical, Placement, Point, Surface},
    world::World,
};
use napi::{
    Result,
    bindgen_prelude::{Float64Array, Uint32Array},
};
use napi_derive::napi;

fn surfaces(surface_vertices: Float64Array, surface_ends: Uint32Array) -> Result<Vec<Surface>> {
    let mut surfaces = Vec::with_capacity(surface_ends.len());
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
        surfaces.push(Surface { vertices });
        start = end;
    }
    if start != surface_vertices.len() {
        return Err(napi::Error::from_reason("Invalid navigation vertices"));
    }
    Ok(surfaces)
}

fn geometry(
    physical: &mut Physical,
    surface_vertices: Float64Array,
    surface_ends: Uint32Array,
    positions: Float64Array,
    indices: Float64Array,
) -> Result<()> {
    physical
        .ground
        .surfaces
        .extend(surfaces(surface_vertices, surface_ends)?);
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

// The playback window is sparse. Device facts cover the entire map and
// are identical for all windows opened through a single scene.
#[napi]
pub struct NativeDevices {
    index: std::sync::Arc<ganglia_kernel::world::DeviceIndex>,
}
#[napi]
impl NativeDevices {
    #[napi(constructor)]
    pub fn new(input: String) -> Result<Self> {
        Ok(Self {
            index: std::sync::Arc::new(
                ganglia_kernel::world::DeviceIndex::new(Some(parse(&input)?))
                    .map_err(napi::Error::from_reason)?,
            ),
        })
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
        shared: Option<&NativeDevices>,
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
        ganglia_kernel::locomotion::validate(&physical.locomotion)
            .map_err(napi::Error::from_reason)?;
        Ok(Self {
            world: match shared {
                Some(shared) => shared.index.replay(physical),
                None => World::for_replay(physical),
            }
            .map_err(napi::Error::from_reason)?,
            rules,
        })
    }
    #[napi]
    pub fn used_navigation(&self) -> bool {
        self.world.used_navigation()
    }
    #[napi]
    pub fn with_navigation(&self, vertices: Float64Array, ends: Uint32Array) -> Result<Self> {
        let ground = surfaces(vertices, ends)?;
        Ok(Self {
            world: self.world.with_navigation(ground),
            rules: self.rules,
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
    pub fn sweeps(&self, paths: String) -> Result<String> {
        let paths: Vec<[Point; 2]> = parse(&paths)?;
        let result: Vec<_> = paths
            .into_iter()
            .map(|[a, b]| {
                self.world
                    .sweep(a, b, 0.)
                    .map_or_else(|err| err.as_str(), |_| "clear")
            })
            .collect();
        serde_json::to_string(&result).map_err(|e| napi::Error::from_reason(e.to_string()))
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
    pub fn execute(&self, requests: String, prefix: bool) -> Result<String> {
        // A malformed submission must not erase verdicts for its batch peers.
        let requests: Vec<serde_json::Value> = parse(&requests)?;
        let results: Vec<_> = requests
            .into_iter()
            .map(|value| match serde_json::from_value::<Request>(value) {
                Ok(request) if prefix => self.world.advance(&request, self.rules),
                Ok(request) => self.world.execute(&request, self.rules),
                Err(_) => ganglia_kernel::execute::Outcome::Rejected {
                    reason: "malformed-plan",
                    index: 0,
                },
            })
            .collect();
        serde_json::to_string(&results).map_err(|e| napi::Error::from_reason(e.to_string()))
    }
}
