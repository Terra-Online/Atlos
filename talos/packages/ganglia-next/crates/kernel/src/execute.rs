use crate::{
    Rules,
    devices::{self, Failure},
    flight::{duration, entry, hit},
    geometry::distance,
    locomotion::{Controls, Pickup, State, Timeline},
    placement, rides,
    types::{Arrival, Control, Expiry, Interaction, Placement, Point, Query, Segment, Steering},
    world::{MotionError, World},
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A plan specifies intent. Times, samples, resource balances and movement
/// parameters cannot be supplied by the caller.
#[derive(Deserialize)]
pub struct Request {
    pub query: Query,
    pub plan: Plan,
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Plan {
    pub start: String,
    #[serde(default)]
    pub placements: Vec<Placement>,
    pub actions: Vec<Action>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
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
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Takeoff {
    Run,
    Sprint,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Action {
    pub mode: Mode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<Point>,
    pub to: Point,
    pub sprint: bool,
    pub dash: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub takeoff: Option<Takeoff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control: Option<Steering>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boost: Option<String>,
}

impl Action {
    fn sprint_takeoff(&self) -> bool {
        self.takeoff
            .map_or(self.sprint, |gait| matches!(gait, Takeoff::Sprint))
    }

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
    Error {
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
            MotionError::UnstableHit => Self::Error { reason, index },
            _ => Self::Rejected { reason, index },
        }
    }
}

// A query fixes the collection volume. A terminal flight may collect
// before reaching its aim, while an intermediate flight must land.
#[derive(PartialEq, Eq, Hash)]
enum Sweep {
    Walk,
    Flight {
        jump: bool,
        sprint: bool,
        last: bool,
    },
}

type Trace = Result<(Segment, bool), Failure>;

#[derive(Default)]
struct Sweeps {
    traces: HashMap<(Sweep, [[u64; 3]; 2]), Trace>,
    samples: usize,
}

impl Sweeps {
    fn get(
        &mut self,
        kind: Sweep,
        from: Point,
        to: Point,
        compute: impl FnOnce() -> Trace,
    ) -> Trace {
        // A cross-map route alone can have a thousand sweeps. Evicting
        // its prefix every pass defeats reuse on the very next replay.
        const MAX_TRACES: usize = 4096;
        const MAX_SAMPLES: usize = 131072; // 4 MiB of point and time buffers.
        let key = (kind, [from.map(f64::to_bits), to.map(f64::to_bits)]);
        if let Some(segment) = self.traces.get(&key) {
            return segment.clone();
        }
        let segment = compute();
        let samples = segment.as_ref().map_or(0, |(s, _)| s.points.len());
        if samples <= MAX_SAMPLES {
            if self.traces.len() == MAX_TRACES || self.samples + samples > MAX_SAMPLES {
                self.traces.clear();
                self.samples = 0;
            }
            self.traces.insert(key, segment.clone());
            self.samples += samples;
        }
        segment
    }
}

impl World {
    /// Trim a proven sweep only at a supported foot, never inside the lift
    /// over a riser. Reprice the prefix on the resource clock. Callers ranking
    /// graph proposals must still submit the original controls for execution.
    pub fn ground_entry(
        &self,
        segment: &mut Segment,
        target: Point,
        g: &Interaction,
    ) -> Result<bool, MotionError> {
        let count = if segment.mode == "walk" {
            segment.points.len()
        } else {
            segment.flight.as_ref().map_or(0, |f| f.grounded)
        };
        for i in 1..count {
            let (a, b) = (segment.points[i - 1], segment.points[i]);
            let Some((fraction, point)) = entry(a, b, target, g)? else {
                continue;
            };
            if !self
                .standing(point)
                .is_some_and(|feet| distance(point, feet) <= 1e-5)
            {
                continue;
            }
            if let Some(flight) = &mut segment.flight {
                flight.grounded = i + 1;
            }
            segment.points.truncate(i + 1);
            segment.points[i] = point;
            segment.times.truncate(i + 1);
            segment.times[i] =
                segment.times[i - 1] + fraction * (segment.times[i] - segment.times[i - 1]);
            return Ok(true);
        }
        Ok(false)
    }

    fn replay_flight(
        &self,
        position: Point,
        action: &Action,
        timeline: &Timeline<'_>,
        collection: Option<(&Point, &Interaction)>,
        last: bool,
    ) -> Result<(Segment, bool), Failure> {
        let mode = if matches!(action.mode, Mode::Jump) {
            "jump"
        } else {
            "drop"
        };
        let sprint = action.sprint_takeoff();
        let mut model = if sprint {
            self.physical.movement.model.clone()
        } else {
            self.run_model()
        };
        // Airborne collection can finish before an unsupported aim.
        // A ground landing must sweep to the corrected contact itself.
        let aim = if collection.is_some() && last {
            action.to
        } else {
            self.landing(action.to).map_err(Failure::Motion)?
        };
        let mut expiry = None;
        let boost = if let Some(id) = &action.boost {
            let Some((boost, remaining)) = timeline.active().filter(|(b, _)| &b.id == id) else {
                return Err(Failure::Rejected("boost"));
            };
            if mode == "jump"
                && duration(&model, position[1], aim[1]).is_some_and(|t| t > remaining + 1e-9)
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
                .filter(|(flight, hit)| *hit && flight.cost() <= expiry.expire_after + 1e-9);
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
        let (mut segment, collected) = arc.map_err(Failure::Motion)?;
        segment.boost = boost;
        if sprint {
            segment.required_gait = Some("sprint");
        }
        Ok((segment, collected))
    }

    fn step(
        &self,
        position: Point,
        action: &Action,
        timeline: &mut Timeline<'_>,
        query: &Query,
        last: bool,
        cache: Option<&mut Sweeps>,
    ) -> Result<(Checkpoint, Segment), Failure> {
        use Failure::{Motion, Rejected};
        if let Some(from) = action.from
            && distance(position, from) > 1e-6
            && !self
                .landing(from)
                .is_ok_and(|feet| distance(feet, position) <= 1e-6)
        {
            return Err(Rejected("seam"));
        }
        if action.takeoff.is_some()
            && !matches!(action.mode, Mode::Jump | Mode::Drop | Mode::RunOff)
        {
            return Err(Rejected("control"));
        }
        if !matches!(action.mode, Mode::Rope | Mode::Ride | Mode::Launch)
            && action.connection.is_some()
        {
            return Err(Rejected("connection"));
        }
        let collection = query
            .interaction
            .as_ref()
            .filter(|g| g.airborne)
            .map(|g| (&query.goal, g));
        let (mut segment, mut airborne) = match action.mode {
            Mode::Walk => {
                if action.control.is_some() || action.boost.is_some() {
                    return Err(Rejected("control"));
                }
                // A direct hit ends the sweep before an obstacle or missing
                // tile further along the requested heading. Curved ground
                // traces are clipped again at their actual supported samples.
                let mut to = action.to;
                if let Some(g) = &query.interaction
                    && let Some((_, p)) = entry(position, to, query.goal, g).map_err(Motion)?
                    && self
                        .standing(p)
                        .is_some_and(|feet| distance(feet, p) <= 1e-6)
                {
                    to = p;
                }
                let trace = || {
                    self.walk_to(position, to)
                        .map(|s| (s, false))
                        .map_err(Motion)
                };
                match cache {
                    Some(cache) => cache.get(Sweep::Walk, position, to, trace)?,
                    None => trace()?,
                }
            }
            Mode::Jump | Mode::Drop | Mode::RunOff => {
                let trace = || self.replay_flight(position, action, timeline, collection, last);
                // Boost expiry depends on the current resource clock. Leave
                // steered and run-off trajectories on the full path as well.
                if let Some(cache) = cache
                    && action.control.is_none()
                    && action.boost.is_none()
                    && !matches!(action.mode, Mode::RunOff)
                {
                    cache.get(
                        Sweep::Flight {
                            jump: matches!(action.mode, Mode::Jump),
                            sprint: action.sprint_takeoff(),
                            last,
                        },
                        position,
                        action.to,
                        trace,
                    )?
                } else {
                    trace()?
                }
            }
            Mode::Rope => (
                devices::replay_rope(self, action.device()?, position, action.to)?,
                false,
            ),
            Mode::Ride => (
                rides::replay(self, action.device()?, position, action.to)?,
                false,
            ),
            Mode::Launch => {
                devices::replay_launch(self, action.device()?, position, action.to, collection)?
            }
        };
        if let Some(g) = &query.interaction
            && self
                .ground_entry(&mut segment, query.goal, g)
                .map_err(Motion)?
        {
            airborne = false;
        } else if segment.flight.is_some() && !airborne {
            if collection.is_some() && last {
                return Err(Rejected("goal"));
            }
            if matches!(action.mode, Mode::Launch) {
                self.landing(segment.end()).map_err(Motion)?;
            }
        }
        let controls = Controls {
            allow_sprint: action.sprint,
            allow_dash: action.dash,
        };
        timeline
            .advance(&segment, controls)
            .ok_or(Rejected("gait"))?;
        let checkpoint = Checkpoint {
            position: segment.end(),
            elapsed: timeline.elapsed,
            state: timeline.state.clone(),
            contact: if airborne { "air" } else { "ground" },
            consumed: timeline.consumed().map(str::to_owned).collect(),
            remaining: timeline.active().map_or(0., |(_, remaining)| remaining),
        };
        Ok((checkpoint, segment))
    }

    pub fn execute(&self, request: &Request, rules: Rules) -> Outcome {
        self.execute_plan(&request.query, &request.plan, rules, None, true)
    }
    pub fn advance(&self, request: &Request, rules: Rules) -> Outcome {
        self.execute_plan(&request.query, &request.plan, rules, None, false)
    }

    /// Alternative plans for one query can share immutable sweeps. Each
    /// plan still clips ground entries and starts a fresh resource clock.
    pub fn replay<'a>(
        &'a self,
        query: &'a Query,
        rules: Rules,
    ) -> impl FnMut(&Plan) -> Outcome + 'a {
        let mut cache = Sweeps::default();
        let mut placements = Vec::new();
        move |plan| {
            // Keep only the current joint layout, even when search alternates
            // between the same small set of box placements.
            if placements != plan.placements {
                placements.clone_from(&plan.placements);
                cache = Sweeps::default();
            }
            self.execute_plan(query, plan, rules, Some(&mut cache), true)
        }
    }

    fn execute_plan(
        &self,
        query: &Query,
        plan: &Plan,
        rules: Rules,
        cache: Option<&mut Sweeps>,
        require_goal: bool,
    ) -> Outcome {
        let placements = &plan.placements;
        let Ok(sources) = placement::sources(self) else {
            return Outcome::Missing {
                reason: "placement-facts",
                index: 0,
            };
        };
        if sources.is_empty() && placements.is_empty() {
            return self.execute_layout(query, plan, rules, cache, require_goal);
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
        self.layout(placements)
            .execute_layout(query, plan, rules, cache, require_goal)
    }

    fn execute_layout(
        &self,
        query: &Query,
        plan: &Plan,
        rules: Rules,
        mut cache: Option<&mut Sweeps>,
        require_goal: bool,
    ) -> Outcome {
        if query.interaction.as_ref().is_some_and(|g| !g.valid()) {
            return Outcome::Rejected {
                reason: "interaction",
                index: 0,
            };
        }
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
        if timeline.initialize(query.initial.as_ref()).is_none() {
            return Outcome::Rejected {
                reason: "initial",
                index: 0,
            };
        }
        timeline.enter(position);
        let mut steps = Vec::with_capacity(plan.actions.len());
        // A dash or boost can split a step in mid-air. Check each original
        // sweep against one pose before looking at the timed playback.
        let needs_poses = self
            .physical
            .devices
            .as_ref()
            .is_some_and(|d| !d.moving_supports.is_empty());
        let mut sweeps = Vec::new();
        let at_goal = |p| {
            query
                .interaction
                .as_ref()
                .is_some_and(|g| hit(p, p, query.goal, g).is_some())
        };
        if !plan.actions.is_empty() && at_goal(position) {
            return Outcome::Rejected {
                reason: "after-goal",
                index: 0,
            };
        }
        let mut failure = None;
        for (index, action) in plan.actions.iter().enumerate() {
            let last = index + 1 == plan.actions.len();
            let step = self.step(
                position,
                action,
                &mut timeline,
                query,
                last && require_goal,
                cache.as_deref_mut(),
            );
            match step {
                Ok((checkpoint, sweep)) => {
                    position = checkpoint.position;
                    steps.push(checkpoint);
                    if needs_poses {
                        sweeps.push(sweep);
                    }
                    if !last && at_goal(position) {
                        failure = Some(Outcome::Rejected {
                            reason: "after-goal",
                            index,
                        });
                        break;
                    }
                }
                Err(error) => {
                    failure = Some(match error {
                        Failure::Motion(error) => Outcome::motion(error, index),
                        Failure::Rejected(reason) => Outcome::Rejected { reason, index },
                        Failure::Missing(reason) => Outcome::Missing { reason, index },
                        Failure::Unsupported(reason) => Outcome::Unsupported { reason, index },
                    });
                    break;
                }
            }
        }
        // Failure can interrupt scheduling partway through an action. Only
        // the already executed prefix can have an earlier contact failure.
        let Some(support_boxes) = rides::execution_receipts(
            self,
            origin,
            &sweeps,
            steps.last().is_some_and(|s| s.contact == "air"),
        ) else {
            // The failing action can precede the final one. Only diagnose
            // rejected plans, keeping valid replays linear in the route size.
            let index = steps
                .iter()
                .enumerate()
                .position(|(i, step)| {
                    rides::execution_receipts(self, origin, &sweeps[..=i], step.contact == "air")
                        .is_none()
                })
                .unwrap_or(0);
            return Outcome::Rejected {
                reason: "contact",
                index,
            };
        };
        if let Some(error) = failure {
            return error;
        }
        let reached = match &query.interaction {
            Some(_) => at_goal(position),
            None => self
                .project(query.goal, self.physical.ground.options.max_vertical)
                .is_some_and(|goal| distance(position, goal) <= 1e-6),
        };
        if require_goal && !reached {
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
