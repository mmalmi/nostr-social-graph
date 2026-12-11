mod support;

use nostr_social_graph::SocialGraph;
use support::*;

#[test]
fn size_reports_reachable_users_edges_and_distance_buckets() {
    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(ADAM, 10_000, 1_001, vec![CHARLIE]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_002, vec![SIRIUS]), true, 1.0);

    let stats = graph.size();

    assert_eq!(stats.users, 4);
    assert_eq!(stats.follows, 3);
    assert_eq!(stats.mutes, 1);
    assert_eq!(stats.size_by_distance.get(&0), Some(&1));
    assert_eq!(stats.size_by_distance.get(&1), Some(&2));
    assert_eq!(stats.size_by_distance.get(&2), Some(&1));
}

#[test]
fn users_are_returned_in_distance_order() {
    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_001, vec![SIRIUS]), true, 1.0);

    assert_eq!(
        graph.get_users_by_follow_distance(1),
        vec![FIATJAF.to_string(), SNOWDEN.to_string()]
    );
    assert_eq!(
        graph.users_in_distance_order(Some(1)),
        vec![ADAM.to_string(), FIATJAF.to_string(), SNOWDEN.to_string()]
    );
    assert_eq!(
        graph.users_in_distance_order(None),
        vec![
            ADAM.to_string(),
            FIATJAF.to_string(),
            SNOWDEN.to_string(),
            SIRIUS.to_string()
        ]
    );
}

#[test]
fn non_overmuted_users_in_distance_order_excludes_overmuted_and_unconnected_users() {
    const UNCONNECTED: &str = "fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321";

    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(
        &event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN, BOB, DIANA]),
        true,
        1.0,
    );
    graph.handle_event(&event(ADAM, 10_000, 1_001, vec![DIANA]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_002, vec![SIRIUS, CHARLIE]), true, 1.0);
    graph.handle_event(
        &event(SNOWDEN, 10_000, 1_003, vec![SIRIUS, CHARLIE]),
        true,
        1.0,
    );
    graph.handle_event(
        &event(BOB, 10_000, 1_004, vec![CHARLIE, UNCONNECTED]),
        true,
        1.0,
    );

    assert!(graph.is_overmuted(DIANA, 1.0));
    assert!(graph.is_overmuted(CHARLIE, 1.0));
    assert!(!graph.is_overmuted(SIRIUS, 1.0));

    assert_eq!(
        graph.users_in_distance_order(None),
        vec![
            ADAM.to_string(),
            FIATJAF.to_string(),
            SNOWDEN.to_string(),
            BOB.to_string(),
            DIANA.to_string(),
            SIRIUS.to_string(),
            CHARLIE.to_string(),
        ]
    );
    assert_eq!(
        graph.non_overmuted_users_in_distance_order(Some(1), 1.0),
        vec![
            ADAM.to_string(),
            FIATJAF.to_string(),
            SNOWDEN.to_string(),
            BOB.to_string(),
        ]
    );
    assert_eq!(
        graph.non_overmuted_users_in_distance_order(None, 1.0),
        vec![
            ADAM.to_string(),
            FIATJAF.to_string(),
            SNOWDEN.to_string(),
            BOB.to_string(),
            SIRIUS.to_string(),
        ]
    );

    // Accounts followed only by an overmuted hub must also be excluded from the allowlist.
    let overmuted_child = "88".repeat(32);
    let overmuted_grandchild = "99".repeat(32);
    graph.handle_event(
        &event(CHARLIE, 3, 1_005, vec![overmuted_child.as_str()]),
        true,
        0.0,
    );
    graph.handle_event(
        &event(
            overmuted_child.as_str(),
            3,
            1_006,
            vec![overmuted_grandchild.as_str()],
        ),
        true,
        0.0,
    );
    assert!(!graph.is_overmuted(&overmuted_child, 1.0));
    assert_eq!(graph.get_raw_follow_distance(&overmuted_child), 3);
    assert_eq!(graph.get_follow_distance(&overmuted_child), 1000);
    assert!(!graph.users_in_distance_order(None).contains(&overmuted_child));
    let filtered = graph.non_overmuted_users_in_distance_order(None, 1.0);
    assert!(!filtered.contains(&overmuted_child));
    assert!(!filtered.contains(&overmuted_grandchild));
}

#[test]
fn cleanup_removes_muted_users_without_followers() {
    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 10_000, 1_001, vec![CHARLIE]), true, 1.0);
    graph.handle_event(&event(SNOWDEN, 10_000, 1_002, vec![CHARLIE]), true, 1.0);
    graph.handle_event(&event(SNOWDEN, 3, 1_003, vec![SIRIUS]), true, 1.0);

    let removed = graph.remove_muted_not_followed_users();

    assert_eq!(removed, 1);
    assert!(graph.get_muted_by_user(FIATJAF).is_empty());
    assert!(graph.get_user_muted_by(CHARLIE).is_empty());
    assert_eq!(graph.get_follow_distance(CHARLIE), 1000);
    assert!(
        !graph
            .export_state()
            .unique_ids
            .iter()
            .any(|(value, _)| value == CHARLIE)
    );
    assert!(graph.get_user_muted_by(SIRIUS).is_empty());
}
