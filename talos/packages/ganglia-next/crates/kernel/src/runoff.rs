use crate::{
    geometry::*,
    types::*,
    world::{MotionError, STANDING_OFFSET, World},
};

/// Recast edges are eroded. Follow the foot sphere over the physical lip
/// before gravity starts. Horizontal speed also prices this supported prefix.
struct Approach<'a> {
    world: &'a World,
    start: Point,
    direction: Point,
    reach: f64,
    spacing: f64,
    points: Vec<Point>,
    distances: Vec<f64>,
}
impl Approach<'_> {
    fn support(&self, d: f64, previous: Point) -> Option<Point> {
        let mut foot = add(self.start, scale(self.direction, d));
        foot[1] = previous[1] - STANDING_OFFSET;
        let height = self
            .world
            .support_in(foot, foot[1] - self.reach, foot[1] + self.reach)?
            .height;
        foot[1] = height + STANDING_OFFSET;
        Some(foot)
    }

    fn append(&mut self, d: f64, feet: Point) -> Result<(), MotionError> {
        let previous = *self.points.last().unwrap();
        if let Err(error) = self.world.sweep(previous, feet, 0.) {
            let last = *self.distances.last().unwrap();
            if d - last <= self.spacing / 128. {
                return Err(error);
            }
            let mid = (d + last) / 2.;
            self.append(mid, self.support(mid, previous).ok_or(error)?)?;
            return self.append(d, feet);
        }
        self.points.push(feet);
        self.distances.push(d);
        Ok(())
    }

    fn find_edge(&mut self, limit: f64) -> Result<Point, MotionError> {
        let mut travelled = 0.;
        while travelled < limit {
            let d = limit.min(travelled + self.spacing);
            let previous = *self.points.last().unwrap();
            if let Some(feet) = self.support(d, previous) {
                self.append(d, feet)?;
                travelled = d;
                continue;
            }
            let (mut low, mut high, mut launch) = (travelled, d, previous);
            for _ in 0..12 {
                let mid = (low + high) / 2.;
                if let Some(feet) = self.support(mid, launch) {
                    low = mid;
                    launch = feet;
                } else {
                    high = mid;
                }
            }
            if low > travelled {
                self.append(low, launch)?;
            }
            return Ok(launch);
        }
        Err(MotionError::Flight)
    }
}
impl World {
    pub(crate) fn run_off(
        &self,
        start: Point,
        end: Point,
        collection: Option<(&Point, &Interaction)>,
        model: Model,
        control: Control,
    ) -> Result<(Segment, bool), MotionError> {
        let radius = self.physical.ground.options.profile.radius;
        let spacing = radius / 4.;
        let (exit, speed) = match control.steering {
            Some(Steering::Exit {
                exit: [x, z],
                speed_fraction,
                ..
            }) if speed_fraction > 0. && speed_fraction <= 1. => (
                [x, start[1], z],
                Some(model.max_horizontal_speed * speed_fraction),
            ),
            None => ([end[0], start[1], end[2]], None),
            _ => return Err(MotionError::Flight),
        };
        let distance = horizontal(start, exit);
        if distance <= 0. || spacing <= 0. {
            return Err(MotionError::Flight);
        }
        let limit = if speed.is_some() {
            distance + radius
        } else {
            distance
        };
        let direction = scale(sub(exit, start), 1. / distance);
        let mut approach = Approach {
            world: self,
            start,
            direction,
            spacing,
            reach: spacing * self.physical.movement.max_slope.to_radians().tan() + radius,
            points: vec![start],
            distances: vec![0.],
        };
        let launch = approach.find_edge(limit)?;
        let cap = model.max_horizontal_speed;
        let (mut segment, collected) =
            self.trace_flight(launch, end, collection, model, control, Some(direction))?;
        // A straight run-off is priced against the time to the first hit,
        // even when the chosen landing lies beyond that hit.
        let velocity = speed
            .unwrap_or_else(|| (distance - approach.distances.last().unwrap()) / segment.cost());
        if !(velocity > 0. && velocity <= cap) {
            return Err(MotionError::Flight);
        }
        let prefix = *approach.distances.last().unwrap() / velocity;
        approach.points.extend_from_slice(&segment.points[1..]);
        let mut times: Vec<_> = approach.distances.iter().map(|d| d / velocity).collect();
        times.extend(segment.times.iter().skip(1).map(|t| prefix + t));
        segment.points = approach.points;
        segment.times = times;
        let flight = segment.flight.as_mut().unwrap();
        flight.kind = "run-off";
        flight.grounded = approach.distances.len();
        flight.start = start;
        Ok((segment, collected))
    }
}
