//! Rank directed pairs of local support patches. Topology is deliberately
//! optimistic here. Only the motion model can establish a crossing.
use crate::{
    backbone::{LOCAL_EDGE_RANGE, bin},
    district::{Choice, District},
    geometry::{Bounds, Index, distance, horizontal, lerp},
    regional::{Goals, Report, Seams, Vertex, identity},
    types::Point,
};
use ganglia_model::execute::Takeoff;
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use super::Gap;

fn ordinary(graph: &District, mut choice: Choice) -> bool {
    if let Choice::Detailed(i) = choice {
        choice = graph.details[i as usize].choice;
    }
    match choice {
        Choice::Conditional(_) | Choice::Jump(Takeoff::Sprint) | Choice::Drop(Takeoff::Sprint) => {
            false
        }
        Choice::Special(i) => {
            let action = &graph.special[i as usize];
            action.boost.is_none() && !matches!(action.takeoff, Some(Takeoff::Sprint))
        }
        _ => true,
    }
}

struct Patch {
    centre: Point,
    samples: Vec<Vertex>,
}

fn reachable(
    graphs: &[Arc<District>],
    seams: &Seams,
    sources: impl Iterator<Item = Vertex>,
    plain: bool,
    cancelled: &AtomicBool,
) -> Result<Vec<Vec<bool>>, String> {
    let mut seen: Vec<_> = graphs.iter().map(|g| vec![false; g.nodes.len()]).collect();
    let mut queue = VecDeque::new();
    let mut visit = |(block, i): Vertex, queue: &mut VecDeque<Vertex>| {
        if !std::mem::replace(&mut seen[block][i as usize], true) {
            queue.push_back((block, i));
        }
    };
    for start in sources {
        visit(start, &mut queue);
    }
    while let Some((block, i)) = queue.pop_front() {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Regional query cancelled".into());
        }
        let g = &graphs[block];
        for link in &g.outgoing[i as usize] {
            if !plain || ordinary(g, link.choice) {
                visit((block, link.to), &mut queue);
            }
        }
        if let Some(peers) = seams.get(&identity(g.nodes[i as usize])) {
            for &peer in peers {
                visit(peer, &mut queue);
            }
        }
    }
    Ok(seen)
}

pub(in crate::regional) fn ordinary_path(
    graphs: &[Arc<District>],
    seams: &Seams,
    goals: &Goals,
    sources: impl Iterator<Item = Vertex>,
    cancelled: &AtomicBool,
) -> Result<bool, String> {
    let seen = reachable(graphs, seams, sources, true, cancelled)?;
    Ok(goals.keys().any(|&(b, i)| seen[b][i as usize]))
}

pub(in crate::regional) fn nominate(
    graphs: &[Arc<District>],
    seams: &Seams,
    reverse: &[Vec<f64>],
    sources: impl Iterator<Item = Vertex>,
    quota: usize,
    cancelled: &AtomicBool,
    report: &mut Report,
) -> Result<Vec<Gap>, String> {
    let seen = reachable(graphs, seams, sources, false, cancelled)?;
    let mut cells = [BTreeMap::new(), BTreeMap::new()];
    for (block, graph) in graphs.iter().enumerate() {
        for (i, &p) in graph.nodes.iter().enumerate() {
            if i % 1024 == 0 && cancelled.load(Ordering::Relaxed) {
                return Err("Regional query cancelled".into());
            }
            let side = if seen[block][i] {
                report.forward_nodes += 1;
                0
            } else if reverse[block][i].is_finite() {
                1
            } else {
                continue;
            };
            let group: &mut Vec<_> = cells[side].entry(bin(p, 4.)).or_default();
            if group.len() < 16 {
                group.push((block, i as u32));
            } else {
                report.limited = true;
            }
        }
    }
    let [from, to] = cells.map(|bins| {
        bins.into_values()
            .map(|samples| {
                let points: Vec<_> = samples
                    .iter()
                    .map(|&(b, i)| graphs[b].nodes[i as usize])
                    .collect();
                let bounds = Bounds::points(&points);
                Patch {
                    centre: lerp(bounds.min, bounds.max, 0.5),
                    samples,
                }
            })
            .collect::<Vec<_>>()
    });
    let index = Index::new(
        &to.iter()
            .map(|t| Bounds::points(&[t.centre]))
            .collect::<Vec<_>>(),
    );
    let mut nearest = vec![None; to.len()];
    let mut drops = nearest.clone();
    for (i, patch) in from.iter().enumerate() {
        if cancelled.load(Ordering::Relaxed) {
            return Err("Regional query cancelled".into());
        }
        let a = patch.centre;
        index.query(Bounds::points(&[a]).expand(LOCAL_EDGE_RANGE * 1.5), |j| {
            let b = to[j].centre;
            let dy = a[1] - b[1];
            // Nearest contacts can lie on opposite sides of a wall. Give
            // elevated approaches a separate chance at the same landing.
            let candidate = (distance(a, b), i, j);
            if nearest[j].is_none_or(|prev| candidate < prev) {
                nearest[j] = Some(candidate);
            }
            if dy > 1. {
                let down = (horizontal(a, b) + 0.25 * dy, i, j);
                if drops[j].is_none_or(|prev| down < prev) {
                    drops[j] = Some(down);
                }
            }
            false
        });
    }
    let mut pairs: Vec<_> = nearest.into_iter().chain(drops).flatten().collect();
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    let mut selected = std::collections::HashSet::new();
    let mut gaps = Vec::new();
    for (_, i, j) in pairs {
        if !selected.insert((i, j)) {
            continue;
        }
        if gaps.len() >= quota {
            report.limited = true;
            break;
        }
        gaps.push(Gap {
            points: [from[i].centre, to[j].centre],
            source: from[i].samples.clone(),
            target: to[j].samples.clone(),
        });
    }
    Ok(gaps)
}
