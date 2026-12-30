use crate::{Rules, flight::hit, geometry::*, types::*};
use serde::Serialize;
use std::sync::Arc;

const EPSILON: f64 = 1e-9;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Controls {
    pub allow_sprint: bool,
    pub allow_dash: bool,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub energy: f64,
    pub minimum: f64,
    delay: f64,
    sprinting: bool,
    #[serde(rename = "hasActivated")]
    activated: bool,
    velocity: f64,
    #[serde(rename = "previousDirection")]
    direction: Option<Point>,
    #[serde(rename = "dashCooldown")]
    cooldown: f64,
    dash_remaining: f64,
    #[serde(rename = "dashCount")]
    pub dashes: usize,
}

#[derive(Clone)]
pub struct Scheduled {
    pub segments: Vec<Segment>,
    pub controls: Controls,
    pub state: State,
    pub duration: f64,
    pub boosts: Vec<Pickup>,
}

#[derive(Clone, Serialize)]
pub struct Pickup {
    #[serde(flatten)]
    usage: BoostUse,
    position: Point,
    elapsed: f64,
}

struct Boost {
    goal: Mark,
    usage: BoostUse,
}

#[derive(Clone)]
struct BoostClock {
    sources: Arc<[Boost]>,
    consumed: Vec<bool>,
    active: Option<(BoostUse, f64)>,
    pickups: Vec<Pickup>,
}
impl BoostClock {
    fn next(&self, a: Point, b: Point) -> Option<(usize, f64, Point)> {
        self.sources
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.consumed[*i])
            .filter_map(|(i, boost)| {
                hit(a, b, boost.goal.position, &boost.goal.interaction).map(|(t, p)| (i, t, p))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
    }
    fn pickup(&mut self, index: usize, position: Point, elapsed: f64) {
        let usage = self.sources[index].usage.clone();
        self.consumed[index] = true;
        self.active = Some((usage.clone(), elapsed + usage.duration));
        self.pickups.push(Pickup {
            usage,
            position,
            elapsed,
        });
    }
    fn expire(&mut self, elapsed: f64) {
        if self
            .active
            .as_ref()
            .is_some_and(|(_, end)| *end - elapsed <= EPSILON)
        {
            self.active = None;
        }
    }
    fn multiplier(&self) -> f64 {
        self.active
            .as_ref()
            .map_or(1., |(usage, _)| usage.multiplier)
    }
    fn remaining(&self, elapsed: f64) -> f64 {
        self.active
            .as_ref()
            .map_or(f64::INFINITY, |(_, end)| end - elapsed)
    }
    fn crossing(&mut self, segment: &Segment, elapsed: f64) -> Option<()> {
        let mut events = Vec::new();
        for (index, boost) in self.sources.iter().enumerate() {
            if self.consumed[index] {
                continue;
            }
            for (chord, pair) in segment.points.windows(2).enumerate() {
                if let Some((fraction, point)) = hit(
                    pair[0],
                    pair[1],
                    boost.goal.position,
                    &boost.goal.interaction,
                ) {
                    events.push((
                        segment.times[chord]
                            + fraction * (segment.times[chord + 1] - segment.times[chord]),
                        index,
                        point,
                    ));
                    break;
                }
            }
        }
        events.sort_by(|a, b| a.0.total_cmp(&b.0));
        let until = self
            .active
            .as_ref()
            .map_or(0., |(_, end)| (*end - elapsed).min(segment.cost()));
        for (i, &(time, index, point)) in events.iter().enumerate() {
            // Only the interval up to the next event needs this modifier.
            // Simultaneous pickups are consumed in source order, with the
            // last one setting the speed over the next nonempty interval.
            let until = events.get(i + 1).map_or(until, |(at, _, _)| at.min(until));
            let next = &self.sources[index].usage;
            if let Some(required) = &segment.boost
                && time + EPSILON < until
                && (next.multiplier < required.multiplier || time + next.duration + EPSILON < until)
            {
                return None;
            }
            self.pickup(index, point, elapsed + time);
        }
        Some(())
    }
}

pub fn validate(model: &Locomotion) -> Result<(), String> {
    let sprint = model.sprint_speed.unwrap_or(model.speed);
    let acceleration = model.sprint_acceleration.unwrap_or(1.);
    if !model.speed.is_finite()
        || model.speed <= 0.
        || !sprint.is_finite()
        || sprint < model.speed
        || !acceleration.is_finite()
        || acceleration <= 0.
    {
        return Err("Invalid locomotion speeds".into());
    }
    if let Some(stamina) = &model.stamina {
        if ![
            stamina.capacity,
            stamina.initial,
            stamina.activation_cost,
            stamina.sprint_drain,
            stamina.recovery_rate,
            stamina.recovery_delay,
            stamina.reserve,
        ]
        .iter()
        .all(|x| x.is_finite())
            || stamina.capacity <= 0.
            || stamina.initial < 0.
            || stamina.initial > stamina.capacity
            || stamina.activation_cost < 0.
            || stamina.sprint_drain < 0.
            || stamina.recovery_rate < 0.
            || stamina.recovery_delay < 0.
            || stamina.reserve < 0.
            || stamina.reserve > stamina.capacity
        {
            return Err("Invalid stamina policy".into());
        }
    }
    if let Some(dash) = &model.dash {
        if model.stamina.is_none()
            || ![dash.speed, dash.duration, dash.cooldown, dash.cost]
                .iter()
                .all(|x| x.is_finite() && *x > 0.)
            || dash.speed < sprint
            || dash.cooldown < dash.duration
        {
            return Err("Invalid dash policy".into());
        }
    }
    Ok(())
}

fn sprint_time(length: f64, speed: f64, cap: f64, acceleration: f64) -> f64 {
    let time = ((cap - speed) / acceleration).max(0.);
    let accelerated = (speed + cap) * time / 2.;
    if length <= accelerated {
        2. * length / ((speed * speed + 2. * acceleration * length).sqrt() + speed)
    } else {
        time + (length - accelerated) / cap
    }
}

fn sprint_distance(time: f64, speed: f64, cap: f64, acceleration: f64) -> f64 {
    let accelerated = time.min(((cap - speed) / acceleration).max(0.));
    speed * accelerated + acceleration * accelerated * accelerated / 2. + cap * (time - accelerated)
}

fn append(
    output: &mut Vec<Segment>,
    current: &mut Option<usize>,
    source: &Segment,
    gait: &'static str,
    a: Point,
    b: Point,
    elapsed: f64,
    boost: Option<&BoostUse>,
) {
    if current.is_none_or(|i| output[i].gait != Some(gait) || output[i].boost.as_ref() != boost) {
        let mut next = source.clone();
        next.gait = Some(gait);
        next.points = vec![a];
        next.times = vec![0.];
        next.boost = boost.cloned();
        *current = Some(output.len());
        output.push(next);
    }
    let active = &mut output[current.unwrap()];
    active.points.push(b);
    active.times.push(active.cost() + elapsed);
}

/// One clock for the chosen controls. Splitting a walk or changing controls
/// must not replenish stamina, restart a dash or consume a device twice.
pub struct Timeline<'a> {
    model: &'a Locomotion,
    boosts: BoostClock,
    rules: Rules,
    pub state: State,
    pub segments: Vec<Segment>,
    pub elapsed: f64,
}

impl<'a> Timeline<'a> {
    pub fn new(physical: &'a Physical, rules: Rules) -> Self {
        let devices = physical
            .devices
            .as_ref()
            .map_or(&[][..], |facts| facts.devices.as_slice());
        Self::from_sources(&physical.locomotion, devices, rules)
    }

    /// A resource schedule needs only movement settings and pickup triggers.
    /// Geometry and the final execution proof remain with the physical world.
    pub fn from_sources(model: &'a Locomotion, devices: &[Device], rules: Rules) -> Self {
        let sources: Arc<[_]> = devices
            .iter()
            .filter_map(|device| {
                Some(Boost {
                    goal: device.goal.clone()?,
                    usage: crate::devices::boost_usage(device)?,
                })
            })
            .collect();
        let energy = model.stamina.as_ref().map_or(0., |s| s.initial);
        let state = State {
            energy,
            minimum: energy,
            delay: 0.,
            sprinting: false,
            activated: false,
            velocity: model.speed,
            direction: None,
            cooldown: 0.,
            dash_remaining: 0.,
            dashes: 0,
        };

        let boosts = BoostClock {
            consumed: vec![false; sources.len()],
            sources,
            active: None,
            pickups: Vec::new(),
        };
        Self {
            model,
            boosts,
            rules,
            state,
            segments: Vec::new(),
            elapsed: 0.,
        }
    }

    // State belongs to the online request. A plan cannot supply energy or grant
    // itself a boost without the corresponding authored source.
    pub fn initialize(&mut self, initial: Option<&Initial>) -> Option<()> {
        let Some(initial) = initial else {
            return Some(());
        };
        if let Some(energy) = initial.energy {
            if !(0.0..=self.model.stamina.as_ref()?.capacity).contains(&energy) {
                return None;
            }
            self.state.energy = energy;
            self.state.minimum = energy;
        }
        if let Some(active) = &initial.boost {
            let index = self
                .boosts
                .sources
                .iter()
                .position(|s| s.usage.id == active.id)?;
            let boost = self.boosts.sources[index].usage.clone();
            if active.remaining <= 0. || active.remaining > boost.duration {
                return None;
            }
            self.boosts.active = Some((boost, active.remaining));
            self.boosts.consumed[index] = true;
        }
        if let Some(v) = initial.velocity {
            let speed = dot(v, v).sqrt();
            let base = self.model.speed * self.boosts.multiplier();
            if speed
                > self.model.sprint_speed.unwrap_or(self.model.speed) * self.boosts.multiplier()
                    + EPSILON
            {
                return None;
            }
            self.state.direction = (speed > EPSILON).then(|| scale(v, 1. / speed));
            self.state.sprinting = speed > base + EPSILON;
            self.state.activated = self.state.sprinting;
            self.state.velocity = speed.max(base);
        }
        Some(())
    }

    /// Branch at an action boundary. Prior playback samples cannot change
    /// later movement; pickup consumption and the running clock can.
    pub fn branch(&self) -> Self {
        Self {
            model: self.model,
            boosts: self.boosts.clone(),
            rules: self.rules,
            state: self.state.clone(),
            segments: Vec::new(),
            elapsed: self.elapsed,
        }
    }

    pub fn same_resources(&self, other: &Self) -> bool {
        self.state == other.state
            && self.active() == other.active()
            && self.boosts.consumed == other.boosts.consumed
    }

    pub fn sprinting(&self) -> bool {
        self.state.sprinting
    }

    /// Expire before applying simultaneous triggers in source order. Consumed
    /// devices stay spent even when walking back over an earlier trigger.
    pub fn enter(&mut self, position: Point) {
        self.boosts.expire(self.elapsed);
        while let Some((i, _, p)) = self.boosts.next(position, position) {
            self.boosts.pickup(i, p, self.elapsed);
        }
    }

    pub fn consumed(&self) -> impl Iterator<Item = &str> {
        self.boosts.pickups.iter().map(|p| p.usage.id.as_str())
    }
    pub fn active(&self) -> Option<(&BoostUse, f64)> {
        self.boosts.active.as_ref().and_then(|(usage, until)| {
            (*until - self.elapsed > EPSILON).then_some((usage, *until - self.elapsed))
        })
    }

    /// Discard this timeline if a control fails. No alternative gait is tried.
    pub fn advance(&mut self, segment: &Segment, controls: Controls) -> Option<()> {
        self.apply(segment, controls, None)
    }

    /// Branch a search clock without retaining playback. The district
    /// records the sustained air cap, while the execution model must still
    /// reconstruct the launch impulse and any braking after boost expiry.
    pub fn estimate(&self, segment: &Segment, controls: Controls, air_cap: f64) -> Option<Self> {
        let mut next = self.branch();
        next.apply(segment, controls, Some(air_cap))?;
        next.segments = Vec::new();
        Some(next)
    }

    fn apply(
        &mut self,
        segment: &Segment,
        controls: Controls,
        estimated_cap: Option<f64>,
    ) -> Option<()> {
        let (model, state, boosts, output) = (
            self.model,
            &mut self.state,
            &mut self.boosts,
            &mut self.segments,
        );
        let mut elapsed = self.elapsed;
        let speed = model.speed;
        let acceleration = model.sprint_acceleration.unwrap_or(1.);
        let stamina = model.stamina.as_ref();
        let drain = stamina.map_or(0., |s| s.sprint_drain);
        let activation = stamina.map_or(0., |s| s.activation_cost);
        let recovery = stamina.map_or(0., |s| s.recovery_rate);
        let reserve = stamina.map_or(0., |s| s.reserve);
        let delay = stamina.map_or(0., |s| s.recovery_delay);
        let capacity = stamina.map_or(0., |s| s.capacity);
        let recovering_sprint = stamina.is_some_and(|s| s.recovery_during_sprint);
        boosts.expire(elapsed);
        if !controls.allow_sprint {
            if state.dash_remaining > EPSILON {
                return None;
            }
            if state.sprinting && drain > 0. {
                state.delay = delay;
            }
            state.sprinting = false;
            state.velocity = speed * boosts.multiplier();
        }
        if segment.mode != "walk" {
            let duration = segment.cost();
            if segment.required_gait.is_some() || segment.boost.is_some() {
                if segment.required_gait == Some("sprint") && !state.sprinting {
                    return None;
                }
                if let Some(required) = &segment.boost {
                    let (active, expires) = boosts.active.as_ref()?;
                    if active != required {
                        return None;
                    }
                    let remaining = *expires - elapsed;
                    if remaining + EPSILON < duration
                        && !(estimated_cap.is_some() && segment.mode == "jump")
                        && !segment
                            .flight
                            .as_ref()
                            .and_then(|flight| flight.control.expiry)
                            .is_some_and(|proof| (proof.expire_after - remaining).abs() <= EPSILON)
                    {
                        return None;
                    }
                }
                let delta = sub(segment.end(), segment.start());
                let span = delta[0].hypot(delta[2]);
                if self.rules == Rules::ApproachSpeed && span > EPSILON {
                    let previous = state.direction?;
                    let previous_span = previous[0].hypot(previous[2]);
                    if previous_span <= EPSILON {
                        return None;
                    }
                    let alignment =
                        (previous[0] * delta[0] + previous[2] * delta[2]) / (previous_span * span);
                    let multiplier = boosts.multiplier();
                    let run = speed * multiplier;
                    let sprint = model.sprint_speed.unwrap_or(speed) * multiplier;
                    // Walking speed is measured along the 3D support path;
                    // only its horizontal component can authorize air speed.
                    let carried = state.velocity.clamp(run, sprint) * previous_span;
                    let aligned = alignment >= (std::f64::consts::PI / 6.).cos();
                    let available = if aligned { carried } else { run.min(carried) };
                    // The authored launch impulse is available from an aligned
                    // sprint at the sustained air cap. Only the jump supplies
                    // the excess speed, not the ground approach.
                    let mut required = span / duration;
                    if segment.mode == "jump"
                        && segment.required_gait == Some("sprint")
                        && let Some(cap) = segment
                            .flight
                            .as_ref()
                            .map(|f| f.model.max_horizontal_speed)
                            .or_else(|| {
                                estimated_cap.map(|v| {
                                    v * segment.boost.as_ref().map_or(1., |b| b.multiplier)
                                })
                            })
                        && required > cap + EPSILON
                    {
                        if !aligned {
                            return None;
                        }
                        required = cap;
                    }
                    if available + EPSILON < required {
                        return None;
                    }
                }
            }
            boosts.crossing(segment, elapsed)?;
            elapsed += duration;
            boosts.expire(elapsed);
            state.cooldown = (state.cooldown - duration).max(0.);
            state.dash_remaining = 0.;
            output.push(segment.clone());
            if stamina.is_some_and(|s| s.recovery_during_non_walk) {
                let recovering = (duration - state.delay).max(0.);
                state.delay = (state.delay - duration).max(0.);
                state.energy = capacity.min(state.energy + recovering * recovery);
            }
            state.sprinting &= model.sprint_through.iter().any(|mode| mode == segment.mode);
            state.velocity = speed;
            state.direction = None;
            self.elapsed = elapsed;
            return Some(());
        }
        let before = output.len();
        let mut current = None;
        for pair in segment.points.windows(2) {
            let a = pair[0];
            let b = pair[1];
            let length = distance(a, b);
            if length <= EPSILON {
                continue;
            }
            let direction = scale(sub(b, a), 1. / length);
            if let Some(previous) = state.direction {
                let alignment = dot(previous, direction);
                if alignment < (std::f64::consts::PI / 6.).cos() {
                    state.velocity = speed * boosts.multiplier();
                }
                if alignment < 1. - 1e-6 {
                    state.dash_remaining = 0.;
                }
            }
            state.direction = Some(direction);
            let mut travelled = 0.;
            while length - travelled > EPSILON {
                boosts.expire(elapsed);
                let mut limit = length;
                if let Some((index, fraction, point)) =
                    boosts.next(lerp(a, b, travelled / length), b)
                {
                    let step = (length - travelled) * fraction;
                    if step <= EPSILON {
                        boosts.pickup(index, point, elapsed);
                        current = None;
                        continue;
                    }
                    limit = travelled + step;
                }
                let multiplier = boosts.multiplier();
                let speed = model.speed * multiplier;
                let sprint = model.sprint_speed.unwrap_or(model.speed) * multiplier;
                // Pickup and expiry change the admissible gait range at this
                // instant. Never carry a boosted velocity beyond its expiry.
                state.velocity = state.velocity.clamp(speed, sprint);
                let boost = boosts.active.as_ref().map(|(usage, _)| usage.clone());
                let expires = boosts.remaining(elapsed);
                if controls.allow_dash
                    && state.dash_remaining <= EPSILON
                    && state.cooldown <= EPSILON
                {
                    if let Some(dash) = &model.dash {
                        if state.energy + EPSILON >= reserve + dash.cost {
                            state.energy = reserve.max(state.energy - dash.cost);
                            state.minimum = state.minimum.min(state.energy);
                            state.delay = delay;
                            state.cooldown = dash.cooldown;
                            state.dash_remaining = dash.duration;
                            state.dashes += 1;
                            state.sprinting = true;
                            state.activated = true;
                            current = None;
                        }
                    }
                }
                if state.dash_remaining > EPSILON {
                    let dash = model.dash.as_ref()?;
                    let dash_speed = dash.speed * multiplier;
                    let duration = state
                        .dash_remaining
                        .min((limit - travelled) / dash_speed)
                        .min(expires);
                    let start = lerp(a, b, travelled / length);
                    travelled = limit.min(travelled + dash_speed * duration);
                    append(
                        output,
                        &mut current,
                        segment,
                        "dash",
                        start,
                        lerp(a, b, travelled / length),
                        duration,
                        boost.as_ref(),
                    );
                    elapsed += duration;
                    state.dash_remaining = (state.dash_remaining - duration).max(0.);
                    state.cooldown = (state.cooldown - duration).max(0.);
                    state.delay = (state.delay - duration).max(0.);
                    state.velocity = sprint;
                    continue;
                }
                let mut dash_boundary = f64::INFINITY;
                if let Some(dash) = &model.dash {
                    if controls.allow_dash && reserve + dash.cost <= capacity {
                        let recharge = (reserve + dash.cost - state.energy).max(0.);
                        let recovery_time = if recharge > EPSILON {
                            if recovery > 0. && recovering_sprint {
                                state.delay + recharge / recovery
                            } else {
                                f64::INFINITY
                            }
                        } else {
                            0.
                        };
                        dash_boundary = state.cooldown.max(recovery_time);
                        if dash_boundary <= EPSILON {
                            dash_boundary = f64::INFINITY;
                        }
                    }
                }
                let net_drain = drain
                    - if recovering_sprint && state.delay <= EPSILON {
                        recovery
                    } else {
                        0.
                    };
                if net_drain > 0. && state.sprinting && state.energy - reserve <= EPSILON {
                    state.sprinting = false;
                    state.delay = delay;
                    state.velocity = speed;
                }
                if !state.sprinting {
                    let required = if drain > 0. || activation > 0. {
                        reserve + activation + if state.activated { drain } else { 0. }
                    } else {
                        0.
                    };
                    if controls.allow_sprint
                        && sprint > speed
                        && state.energy + EPSILON >= required
                        && (drain <= 0. || state.energy - reserve - activation > EPSILON)
                    {
                        state.energy = (state.energy - activation).max(0.);
                        state.minimum = state.minimum.min(state.energy);
                        state.sprinting = true;
                        state.activated = true;
                        state.delay = delay;
                        continue;
                    }
                    let mut duration = ((limit - travelled) / speed)
                        .min(dash_boundary)
                        .min(expires);
                    let restart = reserve + activation + drain;
                    if controls.allow_sprint
                        && stamina.is_some()
                        && sprint > speed
                        && restart <= capacity
                        && recovery > 0.
                    {
                        duration = duration
                            .min(state.delay + ((restart - state.energy) / recovery).max(0.));
                    }
                    if duration <= 0. || !duration.is_finite() {
                        return None;
                    }
                    let start = lerp(a, b, travelled / length);
                    travelled = limit.min(travelled + speed * duration);
                    append(
                        output,
                        &mut current,
                        segment,
                        "run",
                        start,
                        lerp(a, b, travelled / length),
                        duration,
                        boost.as_ref(),
                    );
                    elapsed += duration;
                    if stamina.is_some() {
                        let recovering = (duration - state.delay).max(0.);
                        state.delay = (state.delay - duration).max(0.);
                        state.energy = capacity.min(state.energy + recovering * recovery);
                    }
                    state.cooldown = (state.cooldown - duration).max(0.);
                    state.velocity = speed;
                    continue;
                }
                let available = if net_drain > 0. {
                    ((state.energy - reserve) / net_drain).max(0.)
                } else {
                    f64::INFINITY
                };
                let recovery_boundary = if recovering_sprint && state.delay > EPSILON {
                    state.delay
                } else {
                    f64::INFINITY
                };
                let duration = sprint_time(limit - travelled, state.velocity, sprint, acceleration)
                    .min(available)
                    .min(recovery_boundary)
                    .min(dash_boundary)
                    .min(expires);
                if duration <= 0. || !duration.is_finite() {
                    return None;
                }
                let accelerated = duration.min((sprint - state.velocity) / acceleration);
                let count = (accelerated / 0.1).ceil() as usize;
                let mut samples: Vec<f64> = (1..=count)
                    .map(|i| accelerated * i as f64 / count as f64)
                    .collect();
                if samples.last().is_none_or(|last| duration - last > EPSILON) {
                    samples.push(duration);
                }
                let initial_distance = travelled;
                let mut previous = 0.;
                for time in samples {
                    let start = lerp(a, b, travelled / length);
                    travelled = limit.min(
                        initial_distance
                            + sprint_distance(time, state.velocity, sprint, acceleration),
                    );
                    append(
                        output,
                        &mut current,
                        segment,
                        "sprint",
                        start,
                        lerp(a, b, travelled / length),
                        time - previous,
                        boost.as_ref(),
                    );
                    previous = time;
                }
                elapsed += duration;
                state.cooldown = (state.cooldown - duration).max(0.);
                state.velocity = sprint.min(state.velocity + acceleration * duration);
                if stamina.is_some() {
                    let recovering = if recovering_sprint {
                        (duration - state.delay).max(0.)
                    } else {
                        0.
                    };
                    state.delay = (state.delay - duration).max(0.);
                    state.energy = capacity
                        .min((state.energy - duration * drain + recovering * recovery).max(0.));
                    state.minimum = state.minimum.min(state.energy);
                }
            }
            // Use the incoming chord for a boundary hit. Rounding the entry
            // root to its endpoint can put the point alone just outside.
            while let Some((index, _, point)) = boosts
                .next(a, b)
                .filter(|(_, fraction, _)| (1. - fraction) * length <= EPSILON)
            {
                boosts.pickup(index, point, elapsed);
            }
        }
        // Retain a stationary endpoint witness if this entire intent was a no-op.
        if output.len() == before {
            output.push(segment.clone());
        }

        self.elapsed = elapsed;
        Some(())
    }

    pub(crate) fn into_trace(self) -> (Vec<Segment>, Vec<Pickup>) {
        (self.segments, self.boosts.pickups)
    }

    pub fn finish(self, controls: Controls) -> Scheduled {
        Scheduled {
            duration: self.segments.iter().map(Segment::cost).sum(),
            segments: self.segments,
            controls,
            state: self.state,
            boosts: self.boosts.pickups,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_boost_expires_once_and_stays_spent_across_branches() {
        let model: Locomotion = serde_json::from_str(r#"{"speed":5,"sprintSpeed":7}"#).unwrap();
        let pad: Device=serde_json::from_str(r#"{"id":"pad","kind":"accelerate","resolved":true,"unitScale":true,"duration":1,"boostMultiplier":2,"goal":{"position":[0,0,0],"interaction":{"radius":1}}}"#).unwrap();
        let mut clock = Timeline::from_sources(&model, &[pad], Rules::Standard);
        clock
            .initialize(Some(&Initial {
                velocity: Some([12., 0., 0.]),
                energy: None,
                boost: Some(InitialBoost {
                    id: "pad".into(),
                    remaining: 0.2,
                }),
            }))
            .unwrap();
        assert!(clock.sprinting());
        let mut branch = clock.branch();
        branch.elapsed = 0.2;
        branch.enter([0.; 3]);
        assert!(branch.active().is_none());
        assert!(branch.consumed().next().is_none());
        assert_eq!(clock.active().unwrap().1, 0.2);
        assert!(!clock.same_resources(&branch));
    }
}
