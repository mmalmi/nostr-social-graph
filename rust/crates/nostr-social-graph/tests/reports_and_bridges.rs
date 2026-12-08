mod support;

use nostr_social_graph::ranking::{
    PageRankOptions, RankingLimits, calculate_page_rank, create_ranking_snapshot,
    create_ranking_snapshot_with_policy,
};
use nostr_social_graph::{BinaryBudget, NostrEvent, PropagationPolicy, ReportState, SocialGraph};
use support::*;

fn pubkey_n(n: u32) -> String {
    format!("{n:064x}")
}

fn event_id_n(n: u32) -> String {
    format!("e{n:063x}")
}

fn raw_event(
    author: &str,
    kind: u32,
    created_at: u64,
    id: &str,
    tags: Vec<Vec<String>>,
) -> NostrEvent {
    NostrEvent {
        created_at,
        content: String::new(),
        tags,
        kind,
        pubkey: author.to_string(),
        id: id.to_string(),
        sig: "00".repeat(64),
    }
}

#[test]
fn kind_1984_reports_affect_overmuted_negate_on_follow_and_survive_kind_10000_replace() {
    let mut graph = SocialGraph::new(ADAM);
    let target = pubkey_n(100);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_001, vec![target.as_str()]), true, 1.0);
    assert!(!graph.is_overmuted(&target, 1.0));

    // SNOWDEN (d=1) reports target with unspecified reason, and BOB (d=1) reports with "other".
    graph.handle_event(
        &event(ADAM, 3, 1_002, vec![FIATJAF, SNOWDEN, BOB]),
        true,
        1.0,
    );
    let rep1 = raw_event(
        SNOWDEN,
        1_984,
        1_003,
        &event_id_n(1),
        vec![vec!["p".into(), target.clone()]],
    );
    let rep2 = raw_event(
        BOB,
        1_984,
        1_004,
        &event_id_n(2),
        vec![vec!["p".into(), target.clone(), "other".into()]],
    );
    graph.handle_event(&rep1, false, 1.0);
    assert!(graph.is_reporting(SNOWDEN, &target));
    assert!(graph.is_actively_reporting(SNOWDEN, &target));
    // 1 d=1 follower vs 1 d=1 active reporter -> not strictly overmuted at threshold 1.0.
    assert!(!graph.is_overmuted(&target, 1.0));

    // Second d=1 report tips ratio to 2 > 1 -> overmuted!
    graph.handle_event(&rep2, false, 1.0);
    assert!(graph.is_overmuted(&target, 1.0));

    // Following target negates BOB's report -> back to 1 reporter vs 2 followers -> not overmuted.
    graph.handle_event(&event(BOB, 3, 1_005, vec![target.as_str()]), false, 1.0);
    assert!(graph.is_reporting(BOB, &target));
    assert!(!graph.is_actively_reporting(BOB, &target));
    assert!(!graph.is_overmuted(&target, 1.0));

    // Unfollowing target reactivates BOB's report -> overmuted again!
    graph.handle_event(&event(BOB, 3, 1_006, vec![]), false, 1.0);
    assert!(graph.is_actively_reporting(BOB, &target));
    assert!(graph.is_overmuted(&target, 1.0));

    // Publishing a new kind 10000 mute list for SNOWDEN does NOT wipe SNOWDEN's kind 1984 report.
    graph.handle_event(&event(SNOWDEN, 10_000, 1_007, vec![]), false, 1.0);
    assert!(graph.is_reporting(SNOWDEN, &target));
    assert!(graph.is_overmuted(&target, 1.0));

    // Muting target in kind 10000 by the SAME reporter (SNOWDEN) does NOT double-count as 2 muters.
    graph.handle_event(
        &raw_event(
            BOB,
            5,
            1_008,
            &event_id_n(3),
            vec![vec!["e".into(), event_id_n(2)]],
        ),
        false,
        1.0,
    );
    assert!(!graph.is_reporting(BOB, &target));
    graph.handle_event(
        &event(SNOWDEN, 10_000, 1_009, vec![target.as_str()]),
        false,
        1.0,
    );
    // Still only 1 unique d=1 muter/reporter (SNOWDEN) vs 1 d=1 follower (FIATJAF).
    assert!(!graph.is_overmuted(&target, 1.0));
}

#[test]
fn kind_5_deletes_kind_1984_respects_author_duplicates_and_out_of_order_tombstones() {
    let mut graph = SocialGraph::new(ADAM);
    let target = pubkey_n(200);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);

    // Retraction report ("unhidden") is ignored.
    let unhidden = raw_event(
        FIATJAF,
        1_984,
        1_001,
        &event_id_n(10),
        vec![vec!["p".into(), target.clone(), "unhidden".into()]],
    );
    graph.handle_event(&unhidden, false, 1.0);
    assert!(!graph.is_reporting(FIATJAF, &target));

    // Two separate kind 1984 events from FIATJAF against target.
    let r1 = raw_event(
        FIATJAF,
        1_984,
        1_002,
        &event_id_n(11),
        vec![vec!["p".into(), target.clone(), "spam".into()]],
    );
    let r2 = raw_event(
        FIATJAF,
        1_984,
        1_003,
        &event_id_n(12),
        vec![vec!["p".into(), target.clone(), "illegal".into()]],
    );
    graph.handle_event(&r1, false, 1.0);
    graph.handle_event(&r2, false, 1.0);
    assert!(graph.is_overmuted(&target, 1.0));

    // Another author (SNOWDEN) cannot delete FIATJAF's report.
    let spoofed_del = raw_event(
        SNOWDEN,
        5,
        1_004,
        &event_id_n(13),
        vec![
            vec!["e".into(), event_id_n(11)],
            vec!["k".into(), "1984".into()],
        ],
    );
    graph.handle_event(&spoofed_del, false, 1.0);
    assert!(graph.is_reporting(FIATJAF, &target));

    // Deleting r1 leaves r2 active.
    let del1 = raw_event(
        FIATJAF,
        5,
        1_005,
        &event_id_n(14),
        vec![vec!["e".into(), event_id_n(11)]],
    );
    graph.handle_event(&del1, false, 1.0);
    assert!(graph.is_reporting(FIATJAF, &target));

    // Deleting r2 clears the report completely.
    let del2 = raw_event(
        FIATJAF,
        5,
        1_006,
        &event_id_n(15),
        vec![vec!["e".into(), event_id_n(12)]],
    );
    graph.handle_event(&del2, false, 1.0);
    assert!(!graph.is_reporting(FIATJAF, &target));
    assert!(!graph.is_overmuted(&target, 1.0));

    // Re-ingesting deleted r1 does not resurrect it.
    graph.handle_event(&r1, false, 1.0);
    assert!(!graph.is_reporting(FIATJAF, &target));

    // Out-of-order kind 5 with `k=1984` arriving before kind 1984 blocks it on arrival.
    let pre_del = raw_event(
        SNOWDEN,
        5,
        1_007,
        &event_id_n(16),
        vec![
            vec!["e".into(), event_id_n(17)],
            vec!["k".into(), "1984".into()],
        ],
    );
    let late_report = raw_event(
        SNOWDEN,
        1_984,
        1_006,
        &event_id_n(17),
        vec![vec!["p".into(), target.clone(), "spam".into()]],
    );
    graph.handle_event(&pre_del, false, 1.0);
    graph.handle_event(&late_report, false, 1.0);
    assert!(!graph.is_reporting(SNOWDEN, &target));

    // ReportState binary roundtrip preserves active reports and tombstones.
    let active_report = raw_event(
        SNOWDEN,
        1_984,
        1_008,
        &event_id_n(18),
        vec![vec!["p".into(), target.clone(), "illegal".into()]],
    );
    graph.handle_event(&active_report, false, 1.0);
    let exported = graph.export_report_state();
    let encoded = exported.to_binary();
    let decoded = ReportState::from_binary(&encoded).unwrap();
    let mut restored = SocialGraph::from_binary(ADAM, &graph.to_binary().unwrap()).unwrap();
    restored.import_report_state(&decoded, false);
    assert!(restored.is_reporting(SNOWDEN, &target));
    // Replaying previously deleted r1 stays tombstoned after restore.
    restored.handle_event(&r1, false, 1.0);
    assert!(!restored.is_reporting(FIATJAF, &target));
}

#[test]
fn bad_neighborhood_and_extra_churn_bridges_stop_follow_propagation() {
    let mut graph = SocialGraph::new(ADAM);
    let bad_bridge = pubkey_n(10);
    let normal_heavy = pubkey_n(11);
    let churn_bot = pubkey_n(12);
    let bad_child = pubkey_n(20);
    let normal_child = pubkey_n(21);
    let churn_child = pubkey_n(22);

    // 10 overmuted accounts (muted by root).
    let overmuted_targets: Vec<String> = (1000..1010).map(pubkey_n).collect();
    let mut root_mutes: Vec<&str> = overmuted_targets.iter().map(String::as_str).collect();
    root_mutes.sort();

    graph.handle_event(
        &event(
            ADAM,
            3,
            1_000,
            vec![
                bad_bridge.as_str(),
                normal_heavy.as_str(),
                churn_bot.as_str(),
            ],
        ),
        true,
        1.0,
    );
    graph.handle_event(&event(ADAM, 10_000, 1_001, root_mutes), true, 1.0);

    // bad_bridge follows all 10 overmuted targets + 20 clean accounts -> 10/30 = 33.3% (>= 10 and >= 10%).
    let mut bad_follows: Vec<String> = overmuted_targets.clone();
    bad_follows.push(bad_child.clone());
    for i in 2000..2019 {
        bad_follows.push(pubkey_n(i));
    }
    graph.handle_event(
        &event(
            &bad_bridge,
            3,
            1_002,
            bad_follows.iter().map(String::as_str).collect(),
        ),
        false,
        1.0,
    );

    // normal_heavy also follows all 10 overmuted targets + 110 clean accounts -> 10/120 = 8.3% (< 10%).
    let mut heavy_follows: Vec<String> = overmuted_targets.clone();
    heavy_follows.push(normal_child.clone());
    for i in 3000..3109 {
        heavy_follows.push(pubkey_n(i));
    }
    graph.handle_event(
        &event(
            &normal_heavy,
            3,
            1_003,
            heavy_follows.iter().map(String::as_str).collect(),
        ),
        false,
        1.0,
    );

    // churn_bot follows clean churn_child.
    graph.handle_event(
        &event(&churn_bot, 3, 1_004, vec![churn_child.as_str()]),
        false,
        1.0,
    );

    let policy = PropagationPolicy::default();
    assert!(graph.is_bad_neighborhood_bridge(&bad_bridge, policy));
    assert!(!graph.is_bad_neighborhood_bridge(&normal_heavy, policy));
    assert!(!graph.is_bad_neighborhood_bridge(&churn_bot, policy));
    assert_eq!(
        graph.non_propagating_bridges(policy),
        vec![bad_bridge.clone()]
    );

    let allowlist =
        graph.non_overmuted_users_with_policy(None, policy, std::slice::from_ref(&churn_bot));
    // Bridges themselves remain in allowlist (they are not overmuted),
    // but their exclusive children are NOT propagated.
    assert!(allowlist.contains(&bad_bridge));
    assert!(allowlist.contains(&churn_bot));
    assert!(allowlist.contains(&normal_heavy));
    assert!(!allowlist.contains(&bad_child));
    assert!(!allowlist.contains(&churn_child));
    assert!(allowlist.contains(&normal_child));

    // Policy-filtered PageRank stops influence flowing through bad_bridge and churn_bot.
    let snap = create_ranking_snapshot_with_policy(
        &graph,
        RankingLimits::default(),
        policy,
        std::slice::from_ref(&churn_bot),
    )
    .unwrap();
    let pr = calculate_page_rank(&snap, PageRankOptions::default()).unwrap();
    assert_eq!(pr.get(&bad_child), 0.0);
    assert_eq!(pr.get(&churn_child), 0.0);
    assert!(pr.get(&normal_child) > 0.0);

    // Policy-filtered mobile projection excludes exclusive children of bad_bridge and churn_bot.
    let mobile_bytes = graph
        .to_binary_for_root_with_budget_and_policy(
            ADAM,
            BinaryBudget {
                max_distance: Some(3),
                ..Default::default()
            },
            4,
            policy,
            std::slice::from_ref(&churn_bot),
        )
        .unwrap();
    let mobile = SocialGraph::from_binary(ADAM, &mobile_bytes).unwrap();
    assert_eq!(mobile.get_follow_distance(&bad_bridge), 1);
    assert_eq!(mobile.get_follow_distance(&churn_bot), 1);
    assert_eq!(mobile.get_follow_distance(&normal_child), 2);
    assert_eq!(mobile.get_follow_distance(&bad_child), 1000);
    assert_eq!(mobile.get_follow_distance(&churn_child), 1000);

    // Root active report excludes target in standard PageRank, negated if root follows it.
    let root_rep = raw_event(
        ADAM,
        1_984,
        1_005,
        &event_id_n(30),
        vec![vec!["p".into(), normal_child.clone(), "spam".into()]],
    );
    graph.handle_event(&root_rep, false, 1.0);
    let snap_rep = create_ranking_snapshot(&graph, RankingLimits::default()).unwrap();
    let pr_rep = calculate_page_rank(&snap_rep, PageRankOptions::default()).unwrap();
    assert_eq!(pr_rep.get(&normal_child), 0.0);
}
