//! Regional planning over the shared physical kernel. A block stores local
//! transitions and attachments, never a plan between a requested pair.
mod backbone;
pub mod district;
mod graph;
mod region_flight;
pub mod regional;
pub mod regional_optimize;
use ganglia_kernel::{devices, flight, geometry, locomotion, placement, types, world};
use ganglia_kernel::{
    execute::{Action, Mode, Takeoff},
    locomotion::Controls,
    types::Segment,
};
/// Convert one unscheduled graph action, retaining the original flight aim
/// and independently selected takeoff gait. The base world verifies the plan.
pub fn plan_action(segment: &Segment, controls: Controls) -> Option<Action> {
    let flight = segment.flight.as_ref();
    let mode = match segment.mode {
        "walk" => Mode::Walk,
        "rope" if segment.traversal == Some("moving-support") => Mode::Ride,
        "rope" => Mode::Rope,
        "launch" => Mode::Launch,
        "jump" => Mode::Jump,
        "drop" if flight?.kind == "run-off" => Mode::RunOff,
        "drop" => Mode::Drop,
        _ => return None,
    };
    let jump = matches!(mode, Mode::Jump | Mode::Drop | Mode::RunOff);
    let device = matches!(mode, Mode::Launch | Mode::Rope | Mode::Ride);
    Some(Action {
        mode,
        from: Some(segment.start()),
        to: if jump || matches!(mode, Mode::Launch) {
            flight?.end
        } else {
            segment.end()
        },
        sprint: controls.allow_sprint,
        dash: controls.allow_dash,
        connection: if device {
            Some(segment.connection.clone()?)
        } else {
            None
        },
        takeoff: jump.then_some(if segment.required_gait == Some("sprint") {
            Takeoff::Sprint
        } else {
            Takeoff::Run
        }),
        boost: segment.boost.as_ref().map(|b| b.id.clone()),
        control: flight.and_then(|f| f.control.steering),
    })
}

pub(crate) struct Label {
    pub cost: f64,
    pub node: usize,
}
impl PartialEq for Label {
    fn eq(&self, other: &Self) -> bool {
        self.node == other.node && self.cost == other.cost
    }
}
impl Eq for Label {}
impl PartialOrd for Label {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Label {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        other
            .cost
            .total_cmp(&self.cost)
            .then_with(|| other.node.cmp(&self.node))
    }
}
