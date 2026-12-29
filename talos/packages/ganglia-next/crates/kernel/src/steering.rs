use crate::{flight::SprintImpulse, geometry::*, types::*};

/// One acceleration, optional cruise, then a deceleration all the way to rest.
/// Two legs can be separated by a dwell without accelerating instantaneously.
pub(crate) struct Leg {
    distance: f64,
    peak: f64,
    rise: f64,
    coast: f64,
    duration: f64,
    acceleration: f64,
    deceleration: f64,
}
impl Leg {
    fn new(distance: f64, model: &Model) -> Option<Self> {
        let acceleration = model.air_acceleration?;
        let deceleration = model.air_deceleration?;
        if acceleration <= 0. || deceleration <= 0. {
            return None;
        }
        let peak = model
            .max_horizontal_speed
            .min((2. * distance / (1. / acceleration + 1. / deceleration)).sqrt());
        if peak <= 0. && distance > 0. {
            return None;
        }
        let rise = peak / acceleration;
        let fall = peak / deceleration;
        let coast = if distance == 0. {
            0.
        } else {
            (distance / peak - (rise + fall) / 2.).max(0.)
        };
        Some(Self {
            distance,
            peak,
            rise,
            coast,
            duration: rise + coast + fall,
            acceleration,
            deceleration,
        })
    }

    fn fraction(&self, time: f64) -> f64 {
        if self.distance == 0. || time >= self.duration {
            return 1.;
        }
        if time <= 0. {
            return 0.;
        }
        let length = if time < self.rise {
            self.acceleration * time * time / 2.
        } else if time < self.rise + self.coast {
            self.peak * (time - self.rise / 2.)
        } else {
            self.distance - self.deceleration * (self.duration - time).powi(2) / 2.
        };
        length / self.distance
    }
}

/// Forward input keeps velocity continuous when an active modifier expires.
/// The maximum legal speed changes at the event, then overspeed decays.
pub(crate) struct Braking {
    initial: f64,
    cap: f64,
    deceleration: f64,
    expiry: Expiry,
}
impl Braking {
    fn travel(&self, speed: f64, cap: f64, time: f64) -> f64 {
        if speed <= cap {
            return speed * time;
        }
        let t = time.min((speed - cap) / self.deceleration);
        speed * t - self.deceleration * t * t / 2. + cap * (time - t)
    }
    fn distance(&self, time: f64) -> f64 {
        let until = self.expiry.expire_after;
        let first = self.travel(self.initial, self.cap, until.min(time));
        if time <= until {
            return first;
        }
        let speed = (self.initial - until * self.deceleration).max(self.initial.min(self.cap));
        first + self.travel(speed, self.expiry.expired_horizontal_speed, time - until)
    }
    fn fit(model: &Model, expiry: Expiry, span: f64, duration: f64) -> Option<Self> {
        let mut high = model
            .start_horizontal_speed?
            .max(model.max_horizontal_speed);
        let mut low = 0.;
        let mut arc = Self {
            initial: high,
            cap: model.max_horizontal_speed,
            deceleration: model.air_overspeed_deceleration?,
            expiry,
        };
        if arc.deceleration <= 0. || arc.distance(duration) < span {
            return None;
        }
        // Distance is monotone in the launch speed on both sides of expiry.
        for _ in 0..40 {
            arc.initial = (low + high) / 2.;
            if arc.distance(duration) < span {
                low = arc.initial;
            } else {
                high = arc.initial;
            }
        }
        arc.initial = high;
        Some(arc)
    }
}

pub(crate) enum Horizontal {
    Expiring {
        arc: Braking,
        span: f64,
    },
    Straight,
    Turn {
        initial: Point,
        middle: Point,
        terminal: Point,
        acceleration: f64,
    },
    Impulse {
        impulse: SprintImpulse,
        span: f64,
    },
    Steering {
        middle: Point,
        first: Leg,
        last: Leg,
    },
}
impl Horizontal {
    pub(crate) fn new(
        start: Point,
        end: Point,
        duration: f64,
        model: &Model,
        control: &Control,
        approach: Option<Point>,
    ) -> Option<Self> {
        let span = horizontal(start, end);
        if let Some(expiry) = control.expiry {
            if control.mode != "jump" || control.steering.is_some() {
                return None;
            }
            if span == 0. {
                return Some(Self::Straight);
            }
            return Some(Self::Expiring {
                arc: Braking::fit(model, expiry, span, duration)?,
                span,
            });
        }
        if let Some(steering) = control.steering {
            if let Steering::Exit {
                speed_fraction,
                terminal,
                ..
            } = steering
            {
                let cap = model.max_horizontal_speed;
                let initial = scale(approach?, cap * speed_fraction);
                let velocity = scale(sub(end, start), 1. / duration);
                let average = [velocity[0], 0., velocity[2]];
                let terminal = match terminal {
                    Terminal::Average => average,
                    Terminal::Balanced => sub(scale(average, 2.), initial),
                    Terminal::Fast if span > 0. => scale(average, cap * duration / span),
                    Terminal::Fast => [0.; 3],
                };
                // The integral of a quadratic Bezier velocity is a cubic
                // displacement. Its mean fixes the remaining control point.
                let middle = sub(sub(scale(average, 3.), initial), terminal);
                let acceleration =
                    2. / duration * distance(initial, middle).max(distance(middle, terminal));
                if [initial, middle, terminal]
                    .iter()
                    .any(|p| p[0].hypot(p[2]) > cap + 1e-9)
                    || acceleration > model.air_acceleration?
                {
                    return None;
                }
                return Some(Self::Turn {
                    initial,
                    middle,
                    terminal,
                    acceleration,
                });
            }
            let middle = match steering {
                Steering::Split {
                    horizontal_split: t,
                } if (0. ..=1.).contains(&t) => lerp(start, end, t),
                Steering::Waypoint {
                    horizontal_waypoint: [x, z],
                } => [x, 0., z],
                _ => return None,
            };
            let first = Leg::new(horizontal(start, middle), model)?;
            let last = Leg::new(horizontal(middle, end), model)?;
            if first.duration + last.duration > duration {
                return None;
            }
            return Some(Self::Steering {
                middle,
                first,
                last,
            });
        }
        if span <= duration * model.max_horizontal_speed + 1e-9 {
            return Some(Self::Straight);
        }
        if control.mode != "jump" {
            return None;
        }
        let impulse = SprintImpulse::limit(model)?.fit(span, duration)?;
        Some(Self::Impulse { impulse, span })
    }

    pub(crate) fn at(&self, start: Point, end: Point, duration: f64, time: f64) -> Point {
        match self {
            Self::Expiring { arc, span } => lerp(start, end, arc.distance(time) / span),
            Self::Straight => lerp(start, end, time / duration),
            Self::Turn {
                initial,
                middle,
                terminal,
                ..
            } => {
                let t = time / duration;
                let a = scale(*initial, t);
                let b = scale(sub(*middle, *initial), t * t);
                let c = scale(
                    add(sub(*terminal, scale(*middle, 2.)), *initial),
                    t * t * t / 3.,
                );
                add(start, scale(add(add(a, b), c), duration))
            }
            Self::Impulse { impulse, span } => lerp(start, end, impulse.distance(time) / span),
            Self::Steering {
                middle,
                first,
                last,
            } => {
                let a = first.fraction(time);
                let b = last.fraction(time - (duration - last.duration));
                add(lerp(start, *middle, a), scale(sub(end, *middle), b))
            }
        }
    }

    pub(crate) fn acceleration(&self) -> f64 {
        match self {
            Self::Expiring { arc, .. } => arc.deceleration,
            Self::Straight => 0.,
            Self::Turn { acceleration, .. } => *acceleration,
            Self::Impulse { impulse, .. } => impulse.braking,
            Self::Steering { first, .. } => first.acceleration.max(first.deceleration),
        }
    }
}
