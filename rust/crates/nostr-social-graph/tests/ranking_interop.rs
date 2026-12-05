mod support;

use nostr_social_graph::SocialGraph;
use support::repo_root;

#[test]
fn pagerank_matches_typescript() {
    use nostr_social_graph::ranking::{
        PageRankOptions, calculate_page_rank, create_ranking_snapshot,
    };
    let output = std::process::Command::new("pnpm")
        .args([
            "--filter",
            "nostr-social-graph",
            "exec",
            "tsx",
            "scripts/rustRankingFixture.ts",
        ])
        .current_dir(repo_root())
        .output()
        .expect("run ranking fixture");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixtures: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    for fixture in fixtures.as_array().unwrap() {
        let mut graph = SocialGraph::new("0");
        for edge in fixture["edges"].as_array().unwrap() {
            graph
                .add_positive_relation(&edge[0].to_string(), &edge[1].to_string(), 1)
                .unwrap();
        }
        for edge in fixture["mutes"].as_array().unwrap() {
            graph
                .add_negative_relation(&edge[0].to_string(), &edge[1].to_string(), 1)
                .unwrap();
        }
        let snapshot = create_ranking_snapshot(&graph, Default::default()).unwrap();
        for expected in fixture["results"].as_array().unwrap() {
            let result = calculate_page_rank(
                &snapshot,
                PageRankOptions {
                    damping: expected["damping"].as_f64().unwrap(),
                    max_iterations: expected["maxIterations"].as_u64().unwrap() as usize,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(
                result.stats.iterations as u64,
                expected["iterations"].as_u64().unwrap()
            );
            assert_eq!(
                result.stats.converged,
                expected["converged"].as_bool().unwrap()
            );
            assert_eq!(result.stats.work as u64, expected["work"].as_u64().unwrap());
            assert!((result.stats.residual - expected["residual"].as_f64().unwrap()).abs() < 1e-13);
            assert!(
                (result.stats.direct_seed - expected["directSeed"].as_f64().unwrap()).abs() < 1e-13
            );
            for (i, score) in expected["scores"].as_array().unwrap().iter().enumerate() {
                assert!((result.get(&i.to_string()) - score.as_f64().unwrap()).abs() < 1e-13);
            }
        }
    }
}
