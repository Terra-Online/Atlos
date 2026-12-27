mod backbone;
mod candidate;
mod conditional;
mod contact_search;
#[cfg(feature = "napi")]
mod district;
mod graph;
mod inspect;
mod layouts;
#[cfg(feature = "napi")]
mod native;
mod optimize;
mod region_flight;
#[cfg(feature = "napi")]
mod regional;
#[cfg(feature = "napi")]
mod regional_optimize;
mod search;
mod types;

pub use candidate::plan_action;
use candidate::{Candidate, Proposals};
use ganglia_model::{devices, flight, geometry, locomotion, placement, world};
use geometry::*;
use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};
use types::*;
use world::World;

pub struct Engine {
    base: World,
    layouts: Vec<PreparedLayout>,
    config: Config,
    stats: Value,
    cancelled: AtomicBool,
}
struct PreparedLayout {
    world: World,
    backbone: backbone::Backbone,
    placements: Vec<Placement>,
}
impl Engine {
    fn world_for(&self, layout: usize) -> &World {
        &self.layouts[layout].world
    }
    fn backbone_for(&self, layout: usize) -> &backbone::Backbone {
        &self.layouts[layout].backbone
    }
    pub fn new(input: &str) -> Result<Self, String> {
        let started = Instant::now();
        let input: Input = serde_json::from_str(input).map_err(|e| e.to_string())?;
        Self::from_input(input, started)
    }
    fn from_input(input: Input, started: Instant) -> Result<Self, String> {
        let config = input.config;
        if config.population_size == 0
            || config.attempts_per_round == 0
            || config.stagnant_rounds == 0
            || !(0. ..1.).contains(&config.improvement_threshold)
        {
            return Err("Invalid optimization policy".into());
        }
        locomotion::validate(&input.physical.locomotion)?;
        let base = World::new(input.physical)?;
        let placements = layouts::prepare(&base, input.layouts)?;
        let worlds: Vec<_> = placements
            .into_iter()
            .map(|picks| (base.layout(&picks), picks))
            .collect();
        let proofs = backbone::Proofs::new(
            worlds
                .iter()
                .flat_map(|(world, _)| world.box_bounds())
                .collect(),
            &base.physical.ground.options.profile,
            base.has_static_collision(),
            worlds.len(),
        );
        let anchor_supports: Vec<_> = input
            .anchors
            .iter()
            .map(|&position| {
                let world = &worlds[0].0;
                let feet = world.standing(position);
                json!({"position":position,"feet":feet})
            })
            .collect();
        let mut layout_stats = Vec::new();
        let mut layouts = Vec::new();
        for (world, picks) in worlds {
            let layout_started = Instant::now();
            let before = proofs.stats();
            let backbone = backbone::Backbone::build(
                &world,
                input.marks.clone(),
                input.anchors.clone(),
                &input.links,
                &proofs,
                &picks,
            )?;
            let after = proofs.stats();
            layout_stats.push(json!({"layout":layouts.len(),"placements":picks,"nodeCount":backbone.nodes.len(),"edgeCount":backbone.edges.iter().map(Vec::len).sum::<usize>(),"conditionalEdgeCount":backbone.conditional.iter().map(Vec::len).sum::<usize>(),"provedLinkCount":backbone.proved_link_count,"regionFlightSearches":backbone.region_flights,"automaticBridges":backbone.automatic_bridges,"buildMs":layout_started.elapsed().as_secs_f64()*1000.,"phasesMs":{"samples":backbone.preparation_ms[0],"portsAndIndex":backbone.preparation_ms[1],"edges":backbone.preparation_ms[2],"terminals":backbone.preparation_ms[3]},"localGraph":backbone.local_graph,"sampleCandidates":backbone.sample_candidates,"sampleSpacingScale":backbone.spacing_scale,"pairProofsStored":after.0-before.0,"pairProofHits":after.1-before.1}));
            layouts.push(PreparedLayout {
                world,
                backbone,
                placements: picks,
            });
        }
        let (pair_proofs, pair_hits) = proofs.stats();
        // The key table is construction-only; shared segment proofs remain in edges.
        drop(proofs);
        let backbone = &layouts[0].backbone;
        let bounds = (!backbone.nodes.is_empty()).then(|| Bounds::points(&backbone.nodes));
        let stats = json!({"pairProofCount":pair_proofs,"pairProofHits":pair_hits,"layouts":layout_stats,"totalNodeCount":layouts.iter().map(|l|l.backbone.nodes.len()).sum::<usize>(),"totalEdgeCount":layouts.iter().flat_map(|l|&l.backbone.edges).map(Vec::len).sum::<usize>(),"backboneBuildMs":started.elapsed().as_secs_f64()*1000.,"nodeCount":backbone.nodes.len(),"edgeCount":backbone.edges.iter().map(Vec::len).sum::<usize>(),
            "conditionalEdgeCount":layouts.iter().flat_map(|layout| &layout.backbone.conditional).map(Vec::len).sum::<usize>(),
            "anchorSupports":anchor_supports,
            "nodeBounds":bounds.map(|b|json!({"min":b.min,"max":b.max})),
            "markedTargets":backbone.terminals.iter().map(|(mark,edges)|json!({"position":mark.position,"connections":edges.len()})).collect::<Vec<_>>(),
            "ropeConnections":backbone.edges.iter().flatten().filter(|edge|edge.action.mode=="rope" && edge.action.traversal.is_none()).filter_map(|edge|edge.action.connection.as_ref()).collect::<Vec<_>>(),
            "movingConnections":backbone.edges.iter().flatten().filter(|edge|edge.action.traversal.is_some()).filter_map(|edge|edge.action.connection.as_ref()).collect::<Vec<_>>(),
            "launchConnections":backbone.edges.iter().flatten().filter(|edge|edge.action.mode=="launch").filter_map(|edge|edge.action.connection.as_ref()).collect::<Vec<_>>()});
        Ok(Self {
            base,
            layouts,
            config,
            stats,
            cancelled: AtomicBool::new(false),
        })
    }
    pub fn stats(&self) -> Value {
        self.stats.clone()
    }
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
    pub fn solve(&self, query: &str) -> Result<Value, String> {
        self.solve_with(query, |_| {})
    }
    fn solve_with(
        &self,
        query: &str,
        mut publish: impl FnMut(&Candidate),
    ) -> Result<Value, String> {
        let query: Query = serde_json::from_str(query).map_err(|e| e.to_string())?;
        let inspection = inspect::windows()?;
        let started = Instant::now();
        let mut initialization = json!({});
        let mut execute = self.base.replay(&query, self.config.rules);
        let mut proposals = Proposals {
            query: &query,
            execute: &mut execute,
            replay: Default::default(),
            publish: &mut publish,
            best: f64::INFINITY,
        };
        let mut population = self.initialize(&mut proposals, &mut initialization, &inspection);
        let initialization_ms = started.elapsed().as_secs_f64() * 1000.;
        optimize::select(&mut population, self.config.population_size);
        let initial_cost = population.first().map(Candidate::cost);
        let rounds = self.optimize(&mut population, &mut proposals);
        let diagnostics = json!({"truncated":self.cancelled.load(Ordering::Relaxed),"v2":{"backboneBuildMs":self.stats["backboneBuildMs"],"nodeCount":self.stats["totalNodeCount"],"edgeCount":self.stats["totalEdgeCount"],"initializationMs":initialization_ms,"initialization":initialization,"initialCost":initial_cost,"rounds":rounds,"replay":proposals.replay,"seed":self.config.seed}});
        let Some(best) = population.first() else {
            let reason = proposals.replay.error().map_or_else(
                || "No feasible route in the prepared backbone".to_owned(),
                |error| format!("execution-error:{error}"),
            );
            return Ok(
                json!({"route":{"status":"no-verified-route"},"connections":[],"diagnostics":diagnostics,"reason":reason}),
            );
        };
        Ok(best.result(&self.base.physical.locomotion, diagnostics))
    }
}
