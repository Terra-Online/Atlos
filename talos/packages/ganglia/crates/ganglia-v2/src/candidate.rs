use crate::{
    Engine,
    geometry::distance,
    locomotion::{Controls, Pickup, State, Timeline},
    types::*,
};
use ganglia_model::execute::{Action, Mode, Outcome, Plan, Request, Takeoff};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Failure {
    Rejected,
    Missing,
    Unsupported,
    Error,
}

#[derive(Clone, Copy)]
pub(super) enum Limit {
    Conditional(f64),
    Mutation(f64),
}
impl Limit {
    fn accepts(self, cost: f64) -> bool {
        match self {
            Self::Conditional(previous) => cost < previous,
            Self::Mutation(previous) => cost + 1e-9 < previous,
        }
    }
}

#[derive(Default, serde::Serialize)]
pub(super) struct Replays {
    valid: usize,
    failures: BTreeMap<Failure, BTreeMap<&'static str, usize>>,
}

impl Replays {
    pub fn error(&self) -> Option<&'static str> {
        self.failures.get(&Failure::Error)?.keys().next().copied()
    }
}

pub(super) struct Proposals<'a> {
    pub query: &'a Query,
    pub replay: Replays,
    pub publish: &'a mut dyn FnMut(&Candidate),
    pub best: f64,
}
impl Proposals<'_> {
    fn failed(&mut self, status: Failure, reason: &'static str) {
        *self
            .replay
            .failures
            .entry(status)
            .or_default()
            .entry(reason)
            .or_default() += 1;
    }
}

pub(super) struct Candidate {
    pub layout: usize,
    pub arrival: Arrival,
    // Preserve the selected graph actions for the next mutation. Playback
    // samples may have been split by the resource clock or clipped at a hit.
    pub segments: Vec<Segment>,
    plan: Plan,
    controls: Controls,
    cost: f64,
    trace: Vec<Segment>,
    boosts: Vec<Pickup>,
    support_boxes: Vec<Value>,
    state: State,
}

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

impl Engine {
    pub(super) fn candidate(
        &self,
        proposals: &mut Proposals,
        layout: usize,
        arrival: &Arrival,
        mut segments: Vec<Segment>,
        limit: Option<Limit>,
    ) -> Option<Candidate> {
        // The path through overlapping swept surfaces is only a candidate.
        // Reject incompatible contact chains before trying resource schedules.
        let world = self.world_for(layout);
        world.contact_receipts(&segments)?;
        // Retain the original graph decisions for mutation and execution.
        // For ranking, price only the prefix through the first supported hit.
        let mut prefix = segments.as_slice();
        let mut terminal = None;
        let mut comparable = true;
        if let Some(goal) = &proposals.query.interaction {
            let target = proposals.query.goal;
            for (i, segment) in segments.iter().enumerate() {
                if segment.mode == "walk" {
                    let mut clipped = segment.clone();
                    match world.ground_entry(&mut clipped, target, goal) {
                        Ok(true) => {
                            prefix = &segments[..i];
                            terminal = Some(clipped);
                            break;
                        }
                        Ok(false) => {}
                        Err(_) => {
                            comparable = false;
                            break;
                        }
                    }
                } else if goal.airborne && segment.flight.is_some() {
                    // Only execution can establish the actual in-flight hit.
                    comparable = false;
                    break;
                } else if crate::flight::hit(segment.end(), segment.end(), target, goal).is_some() {
                    prefix = &segments[..=i];
                    break;
                }
            }
        }
        // Use the prepared proofs to rank the same three resource policies.
        // Only a complete competitive proposal pays for independent replay.
        let (controls, estimate) = [(false, false), (true, false), (true, true)]
            .into_iter()
            .filter_map(|(allow_sprint, allow_dash)| {
                let controls = Controls {
                    allow_sprint,
                    allow_dash,
                };
                let mut timeline = Timeline::new(&self.base.physical, self.config.rules);
                if let Some(first) = segments.first() {
                    timeline.enter(first.start());
                }
                for segment in prefix.iter().chain(terminal.as_ref()) {
                    timeline.advance(segment, controls)?;
                }
                Some((controls, arrival.cost + timeline.elapsed))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))?;
        if comparable && limit.is_some_and(|bound| !bound.accepts(estimate)) {
            return None;
        }
        let mut request = Request {
            query: proposals.query.clone(),
            plan: Plan {
                start: arrival.id.clone(),
                placements: self.layouts[layout].placements.clone(),
                actions: segments
                    .iter()
                    .map(|s| plan_action(s, controls))
                    .collect::<Option<_>>()?,
            },
        };
        let mut proof = self.base.execute(&request, self.config.rules);
        if let Outcome::Rejected {
            reason: "after-goal",
            index,
        } = proof
        {
            // Submit the prefix as a new proposal. Index zero can also mean
            // the initial contact satisfied the interaction before any action.
            request.plan.actions.truncate(index + 1);
            proof = self.base.execute(&request, self.config.rules);
            if matches!(
                proof,
                Outcome::Rejected {
                    reason: "after-goal",
                    index: 0
                }
            ) {
                request.plan.actions.clear();
                proof = self.base.execute(&request, self.config.rules);
            }
            segments.truncate(request.plan.actions.len());
        }
        let (arrival, cost, steps, mut trace, boosts, support_boxes) = match proof {
            Outcome::Valid {
                arrival,
                cost,
                steps,
                segments,
                boosts,
                support_boxes,
                ..
            } => (arrival, cost, steps, segments, boosts, support_boxes),
            Outcome::Rejected { reason, .. } => {
                proposals.failed(Failure::Rejected, reason);
                return None;
            }
            Outcome::Missing { reason, .. } => {
                proposals.failed(Failure::Missing, reason);
                return None;
            }
            Outcome::Error { reason, .. } => {
                proposals.failed(Failure::Error, reason);
                return None;
            }
            Outcome::Unsupported { reason, .. } => {
                proposals.failed(Failure::Unsupported, reason);
                return None;
            }
        };
        proposals.replay.valid += 1;
        if limit.is_some_and(|bound| !bound.accepts(cost)) {
            return None;
        }
        let state = steps.into_iter().last().map_or_else(
            || Timeline::new(&self.base.physical, self.config.rules).state,
            |step| step.state,
        );
        // Preserve the presentation identity of a proved fall or a free-pad
        // candidate. Neither the ordinal nor the rope hint defines its motion.
        for step in &mut trace {
            if step.mode == "drop" {
                step.connection = self.base.drop_source(step.start(), step.end());
            }
        }
        for (launch, source) in trace
            .iter_mut()
            .filter(|s| s.mode == "launch")
            .zip(segments.iter().filter(|s| s.mode == "launch"))
        {
            launch.connection.clone_from(&source.connection);
        }
        let candidate = Candidate {
            layout,
            arrival,
            segments,
            plan: request.plan,
            cost,
            controls,
            trace,
            boosts,
            support_boxes,
            state,
        };
        if cost < proposals.best {
            proposals.best = cost;
            (proposals.publish)(&candidate);
        }
        Some(candidate)
    }
}

impl Candidate {
    pub fn cost(&self) -> f64 {
        self.cost
    }

    pub fn result(&self, policy: &Locomotion, diagnostics: Value) -> Value {
        let points: Vec<_> = std::iter::once(self.arrival.position)
            .chain(
                self.trace
                    .iter()
                    .flat_map(|s| s.points.iter().skip(1).copied()),
            )
            .collect();
        let length: f64 = points.windows(2).map(|p| distance(p[0], p[1])).sum();
        let mut route = json!({
            "status":"complete","placements":self.plan.placements,"start":self.arrival.id,
            "arrivalCost":self.arrival.cost,"cost":self.cost,"length":length,"points":points,
            "segments":self.trace,"boosts":self.boosts,
            "schedule":[{"segments":self.trace,"allowSprint":self.controls.allow_sprint,"allowDash":self.controls.allow_dash}],
            "locomotion":{"initial":policy.stamina.as_ref().map_or(0.,|s|s.initial),"final":self.state.energy,
                "minimum":self.state.minimum,"dashes":self.state.dashes,"dash":policy.dash}
        });
        if let Some(last) = self.trace.last() {
            route["goalHit"] =
                json!({"segment":self.trace.len()-1,"time":last.cost(),"position":last.end()});
        }
        json!({"route":route,"plan":self.plan,"arrival":self.arrival,"supportBoxes":self.support_boxes,"connections":[],"diagnostics":diagnostics})
    }
}
