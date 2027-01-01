//! A global guide for choosing which districts to open first. Edge durations
//! are estimates. Conditioning, stamina and poses still belong to live search.
use super::{Admission, District, Key, identity};
use crate::{Label, types::Mark};
use serde::Serialize;
use std::collections::{BTreeMap, BinaryHeap, HashMap};

#[derive(Serialize)]
pub struct Hint {
    start: String,
    seconds: f64,
    regions: Vec<u32>,
}

struct Destination {
    mark: Mark,
    entries: Vec<(u32, f64)>,
}

/// Keep the graph compact enough to process a scene without retaining the
/// decoded districts, flight controls or collision meshes.
#[derive(Default)]
pub struct Corridors {
    offsets: Vec<usize>,
    links: Vec<(u32, f32)>,
    owner: Vec<u32>,
    peers: Vec<u32>,
    seams: HashMap<Key, u32>,
    sources: BTreeMap<String, Vec<u32>>,
    destinations: Vec<Destination>,
}

const ROOT: u32 = u32::MAX;

impl Corridors {
    pub fn new(marks: Vec<Mark>) -> Self {
        Self {
            destinations: marks
                .into_iter()
                .map(|mark| Destination {
                    mark,
                    entries: Vec::new(),
                })
                .collect(),
            ..Self::default()
        }
    }

    pub fn add(&mut self, region: u32, graph: District) -> Result<(), String> {
        graph.validate()?;
        u32::try_from(self.owner.len() + graph.nodes.len())
            .map_err(|_| "Too many corridor vertices")?;
        let base = self.owner.len() as u32;
        for (i, row) in graph.outgoing.into_iter().enumerate() {
            self.offsets.push(self.links.len());
            self.owner.push(region);
            self.peers.push(base + i as u32);
            self.links
                .extend(row.into_iter().map(|e| (base + e.to, e.seconds)));
        }
        // A zero-cost ring connects all copies of a seam point. Keeping one
        // successor per vertex avoids a separate allocation for each portal.
        for i in graph.seams {
            let key = identity(graph.nodes[i as usize]);
            let v = base + i;
            if let Some(previous) = self.seams.insert(key, v) {
                self.peers.swap(previous as usize, v as usize);
            }
        }
        for entrance in graph.entrances {
            if let Admission::Attached(i) = entrance.contact {
                self.sources
                    .entry(entrance.anchor.id)
                    .or_default()
                    .push(base + i);
            }
        }
        for target in graph.targets {
            for dest in self.destinations.iter_mut().filter(|d| {
                d.mark.position == target.position && d.mark.interaction == target.interaction
            }) {
                dest.entries
                    .extend(target.nodes.iter().map(|&i| (base + i, 0.)));
                dest.entries
                    .extend(target.flights.iter().map(|(i, _, cost)| (base + i, *cost)));
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Vec<Vec<Hint>> {
        self.offsets.push(self.links.len());
        drop(std::mem::take(&mut self.seams));
        let mut hints: Vec<Vec<Hint>> = self.destinations.iter().map(|_| Vec::new()).collect();
        let mut distance = vec![f64::INFINITY; self.owner.len()];
        let mut parent = vec![ROOT; self.owner.len()];
        let mut queue = BinaryHeap::new();
        for (start, sources) in &self.sources {
            distance.fill(f64::INFINITY);
            for &v in sources {
                let node = v as usize;
                distance[node] = 0.;
                parent[node] = ROOT;
                queue.push(Label { node, cost: 0. });
            }
            while let Some(Label { node, cost }) = queue.pop() {
                if cost > distance[node] {
                    continue;
                }
                let mut relax = |to: u32, price: f64| {
                    let next = to as usize;
                    if price < distance[next] {
                        distance[next] = price;
                        parent[next] = node as u32;
                        queue.push(Label {
                            node: next,
                            cost: price,
                        });
                    }
                };
                relax(self.peers[node], cost);
                for &(to, duration) in &self.links[self.offsets[node]..self.offsets[node + 1]] {
                    relax(to, cost + f64::from(duration));
                }
            }
            for (dest, list) in self.destinations.iter().zip(&mut hints) {
                let Some((mut at, seconds)) = dest
                    .entries
                    .iter()
                    .map(|&(v, dt)| (v, distance[v as usize] + dt))
                    .filter(|(_, cost)| cost.is_finite())
                    .min_by(|a, b| a.1.total_cmp(&b.1))
                else {
                    continue;
                };
                // Keep the destination first. An intermediate copy used only
                // to traverse a seam ring adds no action to the corridor.
                let mut regions = Vec::new();
                let mut crossing = false;
                while at != ROOT {
                    let i = at as usize;
                    let prev = parent[i];
                    let transfer = prev != ROOT && self.peers[prev as usize] == at;
                    if !(transfer && crossing) && !regions.contains(&self.owner[i]) {
                        regions.push(self.owner[i]);
                    }
                    crossing = transfer;
                    at = prev;
                }
                list.push(Hint {
                    start: start.clone(),
                    seconds,
                    regions,
                });
            }
        }
        hints
    }
}
