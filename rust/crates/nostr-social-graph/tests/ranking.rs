use nostr_social_graph::SocialGraph;
use nostr_social_graph::ranking::{
    PageRankOptions, PageRankWorkspace, RankingLimits, calculate_page_rank, create_ranking_snapshot,
};

fn graph(edges: &[(usize, usize)], mutes: &[(usize, usize)]) -> SocialGraph {
    let mut graph = SocialGraph::new("0");
    for &(a, b) in edges {
        graph
            .add_positive_relation(&a.to_string(), &b.to_string(), 1)
            .unwrap();
    }
    for &(a, b) in mutes {
        graph
            .add_negative_relation(&a.to_string(), &b.to_string(), 1)
            .unwrap();
    }
    graph
}

// Dense, destination-first oracle, independent of the sparse implementation.
fn reference(
    edges: &[(usize, usize)],
    mutes: &[(usize, usize)],
    n: usize,
    damping: f64,
    iterations: usize,
) -> Vec<f64> {
    let mut transition = vec![vec![0.0; n]; n];
    for (source, row) in transition.iter_mut().enumerate() {
        let mut targets: Vec<_> = edges
            .iter()
            .filter_map(|&(a, b)| {
                (a == source
                    && a != b
                    && !(b != 0 && mutes.contains(&(0, b)))
                    && !mutes.contains(&(a, b)))
                .then_some(b)
            })
            .collect();
        targets.sort_unstable();
        targets.dedup();
        if targets.is_empty() {
            row[0] = 1.0;
        }
        for target in &targets {
            row[*target] = 1.0 / targets.len() as f64;
        }
    }
    let mut values = vec![0.0; n];
    values[0] = 1.0;
    for _ in 0..iterations {
        values = (0..n)
            .map(|target| {
                (if target == 0 { 1.0 - damping } else { 0.0 })
                    + damping
                        * (0..n)
                            .map(|source| transition[source][target] * values[source])
                            .sum::<f64>()
            })
            .collect();
    }
    values
}

#[test]
fn matches_dense_reference_on_seeded_cyclic_dangling_and_muted_graphs() {
    let mut seed = 0x3150u32;
    let mut random = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed
    };
    for _ in 0..8 {
        let mut edges = vec![(0, 1), (0, 2)];
        let mut mutes = Vec::new();
        for a in 0..25 {
            for b in 0..25 {
                if random() % 7 == 0 {
                    edges.push((a, b));
                }
                if random() % 31 == 0 {
                    mutes.push((a, b));
                }
            }
        }
        let snapshot =
            create_ranking_snapshot(&graph(&edges, &mutes), RankingLimits::default()).unwrap();
        for damping in [0.1, 0.5, 0.85] {
            let result = calculate_page_rank(
                &snapshot,
                PageRankOptions {
                    damping,
                    max_iterations: 5,
                    tolerance: 1e-15,
                    ..Default::default()
                },
            )
            .unwrap();
            let expected = reference(&edges, &mutes, 25, damping, result.stats.iterations);
            for (node, expected) in expected.iter().enumerate() {
                assert!((result.get(&node.to_string()) - expected).abs() < 1e-13);
            }
        }
    }
}

#[test]
fn normalized_and_isolated_roots_are_finite() {
    for edges in [vec![], vec![(0, 1), (0, 2), (1, 3)]] {
        let snapshot = create_ranking_snapshot(&graph(&edges, &[]), Default::default()).unwrap();
        let result = calculate_page_rank(&snapshot, Default::default()).unwrap();
        assert!(result.stats.converged);
        assert!(result.scores().iter().all(|v| v.is_finite() && *v >= 0.0));
        assert!((result.scores().iter().sum::<f64>() - 1.0).abs() < 1e-12);
    }
}

#[test]
fn mutes_remove_exclusive_branches_and_snapshots_are_read_only() {
    let mut graph = graph(
        &[(0, 1), (0, 2), (1, 3), (2, 4), (5, 6), (6, 5)],
        &[(0, 1), (2, 4)],
    );
    let before = graph.export_state();
    let snapshot = create_ranking_snapshot(&graph, Default::default()).unwrap();
    assert_eq!(snapshot.keys().collect::<Vec<_>>(), ["0", "2"]);
    let result = calculate_page_rank(&snapshot, Default::default()).unwrap();
    for key in ["1", "3", "4", "5", "6", "unknown"] {
        assert_eq!(result.get(key), 0.0);
    }
    assert_eq!(graph.export_state(), before);
    graph.add_positive_relation("0", "7", 2).unwrap();
    graph.set_root("7").unwrap();
    assert_eq!(snapshot.root(), "0");
    assert_eq!(result.get("7"), 0.0);
}

#[test]
fn self_links_and_duplicates_do_not_add_influence() {
    let base = create_ranking_snapshot(&graph(&[(0, 1)], &[]), Default::default()).unwrap();
    let extra = create_ranking_snapshot(
        &graph(&[(0, 1), (0, 1), (1, 1), (0, 0)], &[]),
        Default::default(),
    )
    .unwrap();
    assert_eq!(
        calculate_page_rank(&base, Default::default())
            .unwrap()
            .scores(),
        calculate_page_rank(&extra, Default::default())
            .unwrap()
            .scores()
    );
}

#[test]
fn divides_influence_across_large_follow_lists() {
    let total = |size: usize, cycle: bool| {
        let mut edges = vec![(0, 1), (0, 2)];
        for i in 0..size {
            edges.push((1, 10 + i));
            if cycle {
                edges.push((10 + i, 10 + (i + 1) % size));
            }
        }
        let snapshot = create_ranking_snapshot(&graph(&edges, &[]), Default::default()).unwrap();
        let result = calculate_page_rank(&snapshot, Default::default()).unwrap();
        (0..size)
            .map(|i| result.get(&(10 + i).to_string()))
            .sum::<f64>()
    };
    assert!((total(1000, false) - total(1, false)).abs() < 1e-9);
    assert!(total(1000, true) < 0.26);
}

#[test]
fn rejects_invalid_options_and_enforces_work_and_snapshot_limits() {
    let graph = graph(&[(0, 1), (1, 2)], &[(0, 9)]);
    assert!(
        create_ranking_snapshot(
            &graph,
            RankingLimits {
                max_nodes: 2,
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(
        create_ranking_snapshot(
            &graph,
            RankingLimits {
                max_edges: 2,
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(
        create_ranking_snapshot(
            &graph,
            RankingLimits {
                max_nodes: 0,
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(
        create_ranking_snapshot(
            &graph,
            RankingLimits {
                max_edges: 0,
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(create_ranking_snapshot(&SocialGraph::default(), Default::default()).is_err());
    let snapshot = create_ranking_snapshot(&graph, Default::default()).unwrap();
    for damping in [0.0, 1.0, f64::NAN, f64::INFINITY, -0.5] {
        assert!(
            calculate_page_rank(
                &snapshot,
                PageRankOptions {
                    damping,
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
    for tolerance in [0.0, 1.0, f64::NAN, f64::INFINITY, -0.5] {
        assert!(
            calculate_page_rank(
                &snapshot,
                PageRankOptions {
                    tolerance,
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
    for max_iterations in [0, 10_001] {
        assert!(
            calculate_page_rank(
                &snapshot,
                PageRankOptions {
                    max_iterations,
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
    for max_work in [0, 4] {
        assert!(
            calculate_page_rank(
                &snapshot,
                PageRankOptions {
                    max_work,
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
    let result = calculate_page_rank(
        &snapshot,
        PageRankOptions {
            max_work: 10,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(result.stats.work, 10);
    assert_eq!(result.stats.iterations, 2);
    assert!(!result.stats.converged);
}

#[test]
fn workspace_reuses_buffers_and_resets_between_roots_and_sizes() {
    let large = create_ranking_snapshot(&graph(&[(0, 1), (0, 2), (1, 2)], &[]), Default::default())
        .unwrap();
    let small =
        create_ranking_snapshot(&SocialGraph::new("another-root"), Default::default()).unwrap();
    let mut workspace = PageRankWorkspace::default();
    for snapshot in [&large, &small, &large] {
        let expected = calculate_page_rank(snapshot, Default::default()).unwrap();
        let actual = workspace.calculate(snapshot, Default::default()).unwrap();
        assert_eq!(actual.scores(), expected.scores());
        assert_eq!(actual.stats, expected.stats);
    }
    let capacity = workspace.buffer_capacity_bytes();
    let mut addresses = std::collections::BTreeSet::new();
    for _ in 0..10 {
        addresses.insert(
            workspace
                .calculate(&large, Default::default())
                .unwrap()
                .scores()
                .as_ptr(),
        );
        assert_eq!(workspace.buffer_capacity_bytes(), capacity);
    }
    assert!(addresses.len() <= 2, "must reuse the two score buffers");
}

#[test]
fn sparse_imported_ids_do_not_require_dense_allocations() {
    let mut state = SocialGraph::new("root").export_state();
    state.unique_ids = vec![("root".into(), 7), ("far-id".into(), u32::MAX - 1)];
    state.followed_by_user = vec![(7, vec![u32::MAX - 1])];
    let graph = SocialGraph::from_state(state).unwrap();
    let snapshot = create_ranking_snapshot(
        &graph,
        RankingLimits {
            max_nodes: 2,
            max_edges: 1,
        },
    )
    .unwrap();
    assert_eq!(snapshot.node_count(), 2);
    let result = calculate_page_rank(&snapshot, Default::default()).unwrap();
    assert!((result.get("far-id") - 1.0 / 3.0).abs() < 1e-8);
    assert_eq!(result.stats.direct_seed, 0.25);
}
