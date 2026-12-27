//! Motion proofs over an immutable physical snapshot. Search, scene loading
//! and the choice of controls live with the callers.
mod circular;
pub mod devices;
pub mod execute;
pub mod flight;
pub mod geometry;
pub mod locomotion;
pub mod placement;
mod rides;
mod runoff;
mod steering;
pub mod types;
mod walls;
pub mod world;

use serde::{Deserialize, Serialize};

/// The default and the frozen v1 profile share effective semantics. A separate
/// experiment additionally requires actual horizontal entry speed and direction.
#[derive(Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Rules {
    #[default]
    #[serde(alias = "default")]
    V1Reference,
    ApproachSpeed,
}
