//! Run with --release. Optional arguments: SNAPSHOT ROOT; otherwise synthetic.
//! Read-only, single-threaded, alternating paired samples after warm-up.
use nostr_social_graph::{
    SocialGraph,
    ranking::{
        PageRankOptions, PageRankWorkspace, RankingSnapshot, calculate_page_rank,
        create_ranking_snapshot,
    },
};
use std::{hint::black_box, time::Instant};

// Initial direct port of the TypeScript loop, retained as a measurement baseline.
fn baseline(snapshot: &RankingSnapshot, options: PageRankOptions) -> Vec<f64> {
    let n = snapshot.node_count();
    let mut values = vec![0.0; n];
    let mut next = vec![0.0; n];
    values[0] = 1.0;
    let limit = options
        .max_iterations
        .min(options.max_work / (n + snapshot.edge_count()));
    for _ in 0..limit {
        next.fill(0.0);
        next[0] = 1.0 - options.damping;
        for (source, &value) in values.iter().enumerate() {
            let mass = options.damping * value;
            if mass == 0.0 {
                continue;
            }
            let targets = snapshot.outgoing(source).unwrap();
            if targets.is_empty() {
                next[0] += mass;
            } else {
                let contribution = mass / targets.len() as f64;
                for &target in targets {
                    next[target as usize] += contribution;
                }
            }
        }
        let residual: f64 = next.iter().zip(&values).map(|(a, b)| (a - b).abs()).sum();
        std::mem::swap(&mut values, &mut next);
        if residual <= options.tolerance {
            break;
        }
    }
    values
}

fn synthetic(n: usize) -> SocialGraph {
    let mut state = SocialGraph::new("0").export_state();
    state.unique_ids = (0..n).map(|i| (i.to_string(), i as u32)).collect();
    let mut random = 0x3150u32;
    state.followed_by_user = (0..n)
        .map(|i| {
            let mut targets = vec![((i + 1) % n) as u32];
            // Reachable leaves, a high-degree root, and a mix of cyclic links.
            for _ in 0..if i == 0 {
                1000
            } else if i % 5 == 0 {
                0
            } else {
                24
            } {
                random = random.wrapping_mul(1664525).wrapping_add(1013904223);
                targets.push(random % n as u32);
            }
            (i as u32, targets)
        })
        .collect();
    SocialGraph::from_state(state).unwrap()
}

fn median(samples: &mut [f64]) -> f64 {
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn measure(graph: &SocialGraph, label: &str) {
    let prepared = Instant::now();
    let snapshot = create_ranking_snapshot(graph, Default::default()).unwrap();
    let preparation_ms = prepared.elapsed().as_secs_f64() * 1000.0;
    let options = PageRankOptions::default();
    let expected = baseline(&snapshot, options);
    let result = calculate_page_rank(&snapshot, options).unwrap();
    let error = expected
        .iter()
        .zip(result.scores())
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f64::max);
    assert!(error < 1e-12, "baseline mismatch: {error}");
    let stats = result.stats;
    let mut workspace = PageRankWorkspace::default();
    let mut samples = [Vec::new(), Vec::new(), Vec::new()];
    for round in 0..19 {
        for step in 0..3 {
            let variant = if round % 2 == 0 { step } else { 2 - step };
            let start = Instant::now();
            match variant {
                0 => {
                    black_box(baseline(&snapshot, options));
                }
                1 => {
                    black_box(calculate_page_rank(&snapshot, options).unwrap());
                }
                _ => {
                    black_box(workspace.calculate(&snapshot, options).unwrap());
                }
            }
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            if round >= 4 {
                samples[variant].push(elapsed);
            }
        }
    }
    let ratios: Vec<_> = (1..3)
        .map(|i| {
            median(
                &mut samples[i]
                    .iter()
                    .zip(&samples[0])
                    .map(|(a, b)| a / b)
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    let times: Vec<_> = samples.iter_mut().map(|v| median(v)).collect();
    println!(
        "{}",
        serde_json::json!({"case":label, "nodes":snapshot.node_count(),
        "edges":snapshot.edge_count(), "preparation_ms":preparation_ms,
        "baseline_ms":times[0], "allocated_ms":times[1], "reused_ms":times[2],
        "paired_ratios":ratios, "max_score_error":error, "iterations":stats.iterations,
        "converged":stats.converged, "working_array_bytes":stats.working_array_bytes})
    );
}

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.len() == 2 {
        let bytes = std::fs::read(&args[0]).unwrap();
        let graph = SocialGraph::from_binary(&args[1], &bytes).unwrap();
        measure(&graph, "snapshot");
    } else {
        assert!(args.is_empty(), "usage: benchmark_pagerank [SNAPSHOT ROOT]");
        for size in [1_000, 30_000, 90_000] {
            measure(&synthetic(size), &format!("synthetic-{size}"));
        }
    }
}
