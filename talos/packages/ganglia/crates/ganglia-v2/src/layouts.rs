use crate::{
    geometry::*,
    placement::{self, valid},
    types::*,
    world::World,
};

const LIMIT: usize = 4;
const EPS: f64 = 1e-5;

pub fn prepare(world: &World, hints: Vec<Vec<Placement>>) -> Result<Vec<Vec<Placement>>, String> {
    let supports = placement::sources(world)?;
    if hints.len() >= LIMIT {
        return Err("At most three prepared placement layouts are supported".into());
    }
    let mut result = vec![Vec::new()];
    for hint in hints {
        if !valid(world, &hint) {
            return Err("Invalid prepared placement layout".into());
        }
        result.push(hint);
    }
    if result.len() > 1 || supports.is_empty() {
        return Ok(result);
    }
    // Fixed directions/radii around source spawns, never request endpoints.
    // Retain only three complete joint layouts; no Cartesian-product expansion.
    for radius in [4., 8., 16., 32., 48.] {
        for [dx, dz] in [[1., 0.], [0., 1.], [-1., 0.], [0., -1.]] {
            let mut layout = Vec::new();
            for support in supports {
                let Some(base) = placement::base_height(support) else {
                    continue;
                };
                let x = support.spawn[0] + dx * radius;
                let z = support.spawn[2] + dz * radius;
                for position in positions(world, support, base, x, z) {
                    let mut proposal = layout.clone();
                    proposal.push(Placement {
                        device: support.id.clone(),
                        position,
                    });
                    if valid(world, &proposal) {
                        layout = proposal;
                        break;
                    }
                }
            }
            if !layout.is_empty() {
                result.push(layout);
                if result.len() == LIMIT {
                    return Ok(result);
                }
            }
        }
    }
    Ok(result)
}

/// A candidate rests on an upward collision face under its origin. The
/// caller checks the entire footprint and every other box in the layout.
pub(super) fn positions(
    world: &World,
    support: &FollowingSupport,
    base: f64,
    x: f64,
    z: f64,
) -> impl Iterator<Item = Point> {
    let bounds = Bounds {
        min: [x - EPS, support.spawn[1] - support.max_distance, z - EPS],
        max: [x + EPS, support.spawn[1] + support.max_distance, z + EPS],
    };
    let mut heights: Vec<_> = world
        .static_triangles(bounds)
        .into_iter()
        .filter(|t| cross(sub(t[1], t[0]), sub(t[2], t[0]))[1] > EPS)
        .filter_map(|t| triangle_height([x, 0., z], t))
        .collect();
    heights.sort_by(|a, b| (a - base).abs().total_cmp(&(b - base).abs()));
    let offset = base - support.spawn[1];
    heights
        .into_iter()
        .take(4)
        .map(move |floor| [x, floor - offset, z])
}
