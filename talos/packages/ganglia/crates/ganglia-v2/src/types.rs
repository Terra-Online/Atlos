pub use ganglia_model::types::*;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
pub struct Input {
    pub physical: Physical,
    #[serde(default)]
    pub marks: Vec<Mark>,
    #[serde(default)]
    pub anchors: Vec<Point>,
    #[serde(default)]
    pub layouts: Vec<Vec<Placement>>,
    #[serde(default)]
    pub links: Vec<Link>,
    #[serde(default)]
    pub config: Config,
}
#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum Link {
    Points {
        from: Point,
        to: Point,
    },
    FlightRegions {
        from: crate::geometry::Bounds,
        to: crate::geometry::Bounds,
    },
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub rules: ganglia_model::Rules,
    pub seed: u64,
    pub population_size: usize,
    pub attempts_per_round: usize,
    pub stagnant_rounds: usize,
    pub improvement_threshold: f64,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            rules: ganglia_model::Rules::ApproachSpeed,
            seed: 1,
            population_size: 4,
            attempts_per_round: 100,
            stagnant_rounds: 3,
            improvement_threshold: 0.001,
        }
    }
}
