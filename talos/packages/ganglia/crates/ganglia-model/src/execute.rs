use crate::{
    Rules,
    devices::{self, Failure},
    flight::{duration, hit},
    geometry::distance,
    locomotion::{Controls, Pickup, State, Timeline},
    placement, rides,
    types::{Arrival, Control, Expiry, Placement, Point, Query, Segment, Steering},
    world::{MotionError, World},
};
use serde::{Deserialize, Serialize};

/// A plan specifies intent. Times, samples, resource balances and movement
/// parameters cannot be supplied by the caller.
#[derive(Deserialize)]
pub struct Request {
    pub query: Query,
    pub plan: Plan,
}
#[derive(Deserialize)]
pub struct Plan {
    pub start: String,
    #[serde(default)]
    pub placements: Vec<Placement>,
    pub actions: Vec<Action>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    Walk,
    Jump,
    Drop,
    RunOff,
    Rope,
    Launch,
    Ride,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Action {
    pub mode: Mode,
    pub connection: Option<String>,
    pub to: Point,
    pub sprint: bool,
    pub dash: bool,
    pub control: Option<Steering>,
    pub boost: Option<String>,
}

impl Action {
    fn device(&self) -> Result<&str, Failure> {
        if self.control.is_some() || self.boost.is_some() {
            return Err(Failure::Rejected("control"));
        }
        self.connection
            .as_deref()
            .ok_or(Failure::Missing("connection"))
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum Outcome {
    Valid {
        placements: Vec<Placement>,
        boosts: Vec<Pickup>,
        #[serde(rename = "supportBoxes")]
        support_boxes: Vec<serde_json::Value>,
        arrival: Arrival,
        cost: f64,
        steps: Vec<Checkpoint>,
        segments: Vec<Segment>,
    },
    Rejected {
        reason: &'static str,
        index: usize,
    },
    Missing {
        reason: &'static str,
        index: usize,
    },
    Unsupported {
        reason: &'static str,
        index: usize,
    },
}
#[derive(Serialize)]
pub struct Checkpoint {
    pub position: Point,
    pub elapsed: f64,
    pub state: State,
    pub contact: &'static str,
    pub consumed: Vec<String>,
    pub remaining: f64,
}

impl Outcome {
    fn motion(error: MotionError, index: usize) -> Self {
        let reason = error.as_str();
        match error {
            MotionError::Unloaded | MotionError::SourceMissing => Self::Missing { reason, index },
            _ => Self::Rejected { reason, index },
        }
    }
}

impl World {
    pub fn execute(&self, request: &Request, rules: Rules) -> Outcome {
        let placements = &request.plan.placements;
        let Ok(sources) = placement::sources(self) else {
            return Outcome::Missing {
                reason: "placement-facts",
                index: 0,
            };
        };
        if sources.is_empty() && placements.is_empty() {
            return self.execute_layout(request, rules);
        }
        if placements.iter().any(|p| {
            sources
                .iter()
                .any(|s| s.id == p.device && s.geometry_kind != "box")
        }) {
            return Outcome::Unsupported {
                reason: "placement-shape",
                index: 0,
            };
        }
        if !placement::valid(self, placements) {
            return Outcome::Rejected {
                reason: "placement",
                index: 0,
            };
        }
        // Unselected bodies remain at spawn. Never reuse the previous request's geometry.
        self.layout(placements).execute_layout(request, rules)
    }

    fn execute_layout(&self, request: &Request, rules: Rules) -> Outcome {
        let Request { query, plan } = request;
        let mut starts = query.starts.iter().filter(|start| start.id == plan.start);
        let Some(start) = starts.next() else {
            return Outcome::Rejected {
                reason: "start",
                index: 0,
            };
        };
        if starts.next().is_some() {
            return Outcome::Rejected {
                reason: "start",
                index: 0,
            };
        }
        let mut position = match self.arrival(start) {
            Ok(feet) => feet,
            Err(error) => return Outcome::motion(error, 0),
        };
        let arrival = Arrival {
            position,
            ..start.clone()
        };
        let mut timeline = Timeline::new(&self.physical, rules);
        let origin = position;
        timeline.enter(position);
        let mut steps = Vec::with_capacity(plan.actions.len());
        let air = query.interaction.as_ref().filter(|g| g.airborne);
        for (index, action) in plan.actions.iter().enumerate() {
            let last = index + 1 == plan.actions.len();
            let collection = air.map(|g| (&query.goal, g));
            if !matches!(action.mode, Mode::Rope | Mode::Ride | Mode::Launch)
                && action.connection.is_some()
            {
                return Outcome::Rejected {
                    reason: "connection",
                    index,
                };
            }
            let result = match action.mode {
                Mode::Walk => {
                    if action.control.is_some() || action.boost.is_some() {
                        return Outcome::Rejected {
                            reason: "control",
                            index,
                        };
                    }
                    match self.walk_to(position, action.to) {
                        Ok(step) => Ok((step, false)),
                        Err(error) => return Outcome::motion(error, index),
                    }
                }
                Mode::Jump | Mode::Drop | Mode::RunOff => {
                    let mode = if matches!(action.mode, Mode::Jump) {
                        "jump"
                    } else {
                        "drop"
                    };
                    let mut model = self.physical.movement.model.clone();
                    if !action.sprint {
                        model.max_horizontal_speed = model
                            .max_horizontal_speed
                            .min(self.physical.movement.run_air_speed);
                        model.start_horizontal_speed = model
                            .start_horizontal_speed
                            .map(|v| v.min(model.max_horizontal_speed));
                    }
                    // Airborne collection can finish before an unsupported aim.
                    // A ground landing must sweep to the corrected contact itself.
                    let aim = if collection.is_some() && last {
                        action.to
                    } else {
                        match self.landing(action.to) {
                            Ok(feet) => feet,
                            Err(error) => return Outcome::motion(error, index),
                        }
                    };
                    let mut expiry = None;
                    let boost = if let Some(id) = &action.boost {
                        let Some((boost, remaining)) =
                            timeline.active().filter(|(b, _)| &b.id == id)
                        else {
                            return Outcome::Rejected {
                                reason: "boost",
                                index,
                            };
                        };
                        if mode == "jump"
                            && duration(&model, position[1], aim[1])
                                .is_some_and(|t| t > remaining + 1e-9)
                        {
                            expiry = Some(Expiry {
                                expire_after: remaining,
                                expired_horizontal_speed: model.max_horizontal_speed,
                            });
                        }
                        model.max_horizontal_speed *= boost.multiplier;
                        model.start_horizontal_speed = model
                            .start_horizontal_speed
                            .map(|speed| speed * boost.multiplier);
                        Some(boost.clone())
                    } else {
                        None
                    };
                    let control = Control {
                        mode,
                        steering: action.control,
                        expiry: None,
                    };
                    let arc = if matches!(action.mode, Mode::RunOff) {
                        self.run_off(position, aim, collection, model, control)
                    } else if let Some(expiry) = expiry {
                        // A goal reached before expiry completes this action.
                        // Recompute the arc only when it actually needs the
                        // lower speed cap beyond the clock boundary.
                        let early = collection
                            .and_then(|target| {
                                self.trace_flight(
                                    position,
                                    aim,
                                    Some(target),
                                    model.clone(),
                                    control.clone(),
                                    None,
                                )
                                .ok()
                            })
                            .filter(|(flight, hit)| {
                                *hit && flight.cost() <= expiry.expire_after + 1e-9
                            });
                        early.map(Ok).unwrap_or_else(|| {
                            self.trace_flight(
                                position,
                                aim,
                                collection,
                                model,
                                Control {
                                    expiry: Some(expiry),
                                    ..control
                                },
                                None,
                            )
                        })
                    } else {
                        self.trace_flight(position, aim, collection, model, control, None)
                    };
                    let (mut segment, collected) = match arc {
                        Ok(result) => result,
                        Err(error) => return Outcome::motion(error, index),
                    };
                    segment.boost = boost;
                    if action.sprint {
                        segment.required_gait = Some("sprint");
                    }
                    Ok((segment, collected))
                }
                Mode::Rope => action
                    .device()
                    .and_then(|id| devices::replay_rope(self, id, position, action.to))
                    .map(|segment| (segment, false)),
                Mode::Ride => action
                    .device()
                    .and_then(|id| rides::replay(self, id, position, action.to))
                    .map(|segment| (segment, false)),
                Mode::Launch => action.device().and_then(|id| {
                    devices::replay_launch(self, id, position, action.to, collection)
                }),
            };
            let (segment, airborne) = match result {
                Ok(step) => step,
                Err(Failure::Motion(error)) => return Outcome::motion(error, index),
                Err(Failure::Rejected(reason)) => return Outcome::Rejected { reason, index },
                Err(Failure::Missing(reason)) => return Outcome::Missing { reason, index },
                Err(Failure::Unsupported(reason)) => return Outcome::Unsupported { reason, index },
            };
            if segment.flight.is_some() {
                if airborne && !last {
                    return Outcome::Rejected {
                        reason: "after-goal",
                        index,
                    };
                }
                if !airborne && air.is_some() && last {
                    return Outcome::Rejected {
                        reason: "goal",
                        index,
                    };
                }
                if !airborne
                    && matches!(action.mode, Mode::Launch)
                    && let Err(error) = self.landing(segment.end())
                {
                    return Outcome::motion(error, index);
                }
            }
            let controls = Controls {
                allow_sprint: action.sprint,
                allow_dash: action.dash,
            };
            if timeline.advance(&segment, controls).is_none() {
                return Outcome::Rejected {
                    reason: "gait",
                    index,
                };
            }
            position = segment.end();

            steps.push(Checkpoint {
                position,
                elapsed: timeline.elapsed,
                state: timeline.state.clone(),
                contact: if airborne { "air" } else { "ground" },
                consumed: timeline.consumed().map(str::to_owned).collect(),
                remaining: timeline.active().map_or(0., |(_, remaining)| remaining),
            });
        }
        let Some(support_boxes) = rides::execution_receipts(
            self,
            origin,
            &timeline.segments,
            steps.last().is_some_and(|s| s.contact == "air"),
        ) else {
            return Outcome::Rejected {
                reason: "contact",
                index: plan.actions.len().saturating_sub(1),
            };
        };
        let reached = match &query.interaction {
            Some(g) => {
                (!g.airborne || steps.last().is_some_and(|s| s.contact == "air"))
                    && hit(position, position, query.goal, g).is_some()
            }
            None => self
                .project(query.goal, self.physical.ground.options.max_vertical)
                .is_some_and(|goal| distance(position, goal) <= 1e-6),
        };
        if !reached {
            return Outcome::Rejected {
                reason: "goal",
                index: plan.actions.len().saturating_sub(1),
            };
        }
        let cost = start.cost + timeline.elapsed;
        let (segments, boosts) = timeline.into_trace();
        Outcome::Valid {
            placements: plan.placements.clone(),
            support_boxes,
            arrival,
            cost,
            steps,
            segments,
            boosts,
        }
    }
}
