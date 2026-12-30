//! Read one batch from stdin. Keep transport and decoding outside the timed loop.
use ganglia_kernel::{
    Rules,
    execute::{Outcome, Request},
    types::Physical,
    world::World,
};
use serde::Deserialize;
use std::{hint::black_box, io, time::Instant};

#[derive(Deserialize)]
struct Sample {
    physical: Physical,
    request: Request,
    op: String,
    count: usize,
    rounds: usize,
}
fn main() {
    let samples: Vec<Sample> =
        serde_json::from_reader(io::stdin()).expect("Expected benchmark samples");
    for s in samples {
        let t = Instant::now();
        let w = World::new(s.physical).unwrap();
        let prepare = t.elapsed().as_secs_f64() * 1000.;
        let q = &s.request.query;
        let run = || match s.op.as_str() {
            "projection" => black_box(w.arrival(&q.starts[0])).is_ok(),
            "sweep" => black_box(w.sweep(q.starts[0].position, q.goal, 0.)).is_ok(),
            _ => matches!(
                black_box(w.execute(&s.request, Rules::Standard)),
                Outcome::Valid { .. }
            ),
        };
        let valid = run();
        let mut timings = Vec::new();
        for _ in 0..s.rounds {
            let t = Instant::now();
            for _ in 0..s.count {
                assert_eq!(run(), valid);
            }
            timings.push(t.elapsed().as_secs_f64() * 1000.);
        }
        println!(
            "{}",
            serde_json::json!({"prepare":prepare,"valid":valid,"timings":timings})
        );
    }
}
