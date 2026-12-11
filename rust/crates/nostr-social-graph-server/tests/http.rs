use std::fs;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use nostr_social_graph::SocialGraph;
use nostr_social_graph_server::{AppState, ProfileStore, build_router};
use tempfile::TempDir;
use tower::ServiceExt;

const ADAM: &str = "020f2d21ae09bf35fcdfb65decf1478b846f5f728ab30c5eaabcd6d081a81c3e";
const FIATJAF: &str = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
const SNOWDEN: &str = "84dee6e676e5bb67b4ad4e042cf70cbd8681155db535942fcc6a0533858a7240";
const SIRIUS: &str = "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";

#[tokio::test]
async fn root_page_renders_graph_and_profile_stats() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(
        &profile_data_path,
        serde_json::to_vec(&vec![
            vec![ADAM.to_string(), "Adam".to_string()],
            vec![FIATJAF.to_string(), "fiatjaf".to_string()],
        ])
        .unwrap(),
    )
    .unwrap();
    fs::write(&profile_index_path, br#"{"version":1}"#).unwrap();

    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_100, vec![SIRIUS]), true, 1.0);

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(graph, profiles, profile_index_path));

    let response = app
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let html = String::from_utf8(body.to_vec()).unwrap();
    assert!(html.contains("Total users: 4"));
    assert!(html.contains("Total follows: 3"));
    assert!(html.contains("Total indexed profiles: 2"));
}

#[tokio::test]
async fn social_graph_endpoint_honors_budget_queries() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(&profile_data_path, b"[]").unwrap();
    fs::write(&profile_index_path, br#"{"version":1}"#).unwrap();

    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_100, vec![SIRIUS]), true, 1.0);

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(graph, profiles, profile_index_path));

    let response = app
        .oneshot(
            Request::builder()
                .uri("/social-graph?maxDistance=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .unwrap(),
        "application/octet-stream"
    );

    let body = response.into_body().collect().await.unwrap().to_bytes();
    let graph = SocialGraph::from_binary(ADAM, &body).unwrap();
    assert_eq!(graph.get_follow_distance(ADAM), 0);
    assert_eq!(graph.get_follow_distance(FIATJAF), 1);
    assert_eq!(graph.get_follow_distance(SNOWDEN), 1);
    assert_eq!(graph.get_follow_distance(SIRIUS), 2);
}

#[tokio::test]
async fn allowlist_endpoint_honors_max_distance() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(&profile_data_path, b"[]").unwrap();
    fs::write(&profile_index_path, br#"{"version":1}"#).unwrap();

    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_100, vec![SIRIUS]), true, 1.0);

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(graph, profiles, profile_index_path));

    let response = app
        .oneshot(
            Request::builder()
                .uri("/allowlist?maxDistance=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .unwrap(),
        "text/plain; charset=utf-8"
    );

    let body = response.into_body().collect().await.unwrap().to_bytes();
    let allowlist = String::from_utf8(body.to_vec()).unwrap();
    assert_eq!(allowlist, format!("{ADAM}\n{FIATJAF}\n{SNOWDEN}\n"));
}

#[tokio::test]
async fn allowlist_endpoint_excludes_overmuted_users() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(&profile_data_path, b"[]").unwrap();
    fs::write(&profile_index_path, br#"{"version":1}"#).unwrap();

    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    graph.handle_event(&event(ADAM, 10_000, 1_001, vec![SNOWDEN]), true, 1.0);
    graph.handle_event(&event(FIATJAF, 3, 1_100, vec![SIRIUS]), true, 1.0);

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(graph, profiles, profile_index_path));

    let response = app
        .oneshot(
            Request::builder()
                .uri("/allowlist")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let allowlist = String::from_utf8(body.to_vec()).unwrap();
    assert_eq!(allowlist, format!("{ADAM}\n{FIATJAF}\n{SIRIUS}\n"));
}

#[tokio::test]
async fn profile_data_endpoint_applies_no_pictures_and_byte_limits() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(
        &profile_data_path,
        serde_json::to_vec(&vec![
            vec![
                ADAM.to_string(),
                "Adam".to_string(),
                "adam".to_string(),
                "img.one".to_string(),
            ],
            vec![FIATJAF.to_string(), "fiatjaf".to_string()],
        ])
        .unwrap(),
    )
    .unwrap();
    fs::write(&profile_index_path, br#"{"version":1}"#).unwrap();

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(
        SocialGraph::new(ADAM),
        profiles,
        profile_index_path,
    ));

    let response = app
        .oneshot(
            Request::builder()
                .uri("/profile-data?noPictures=true&maxBytes=90")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let rows: Vec<Vec<String>> = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        rows,
        vec![vec![
            ADAM.to_string(),
            "Adam".to_string(),
            "adam".to_string()
        ]]
    );
}

#[tokio::test]
async fn profile_index_endpoint_serves_existing_file() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(&profile_data_path, b"[]").unwrap();
    fs::write(&profile_index_path, br#"{"version":7}"#).unwrap();

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(
        SocialGraph::new(ADAM),
        profiles,
        profile_index_path,
    ));

    let response = app
        .oneshot(
            Request::builder()
                .uri("/profile-index")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .unwrap(),
        "application/json; charset=utf-8"
    );
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.as_ref(), br#"{"version":7}"#);
}

fn event(
    pubkey: &str,
    kind: u32,
    created_at: u64,
    tagged: Vec<&str>,
) -> nostr_social_graph::NostrEvent {
    nostr_social_graph::NostrEvent {
        created_at,
        content: String::new(),
        tags: tagged
            .into_iter()
            .map(|pk| vec!["p".to_string(), pk.to_string()])
            .collect(),
        kind,
        pubkey: pubkey.to_string(),
        id: format!("{pubkey}:{kind}:{created_at}"),
        sig: "00".repeat(64),
    }
}

#[test]
fn freshness_requires_successful_recent_repair_and_live_loop() {
    use nostr_social_graph_server::GraphFreshness;
    let mut status = GraphFreshness::default();
    assert!(!status.healthy_at(200_000));
    status.live_connected = true;
    status.last_graph_checkpoint_at = Some(199_999);
    status.checkpoint_is_partial = true;
    assert!(!status.healthy_at(200_000));
    status.last_graph_success_at = Some(199_999);
    status.last_full_reconciliation_at = Some(199_999);
    assert!(status.healthy_at(200_000));
    status.consecutive_graph_failures = 1;
    assert!(!status.healthy_at(200_000));
    status.consecutive_graph_failures = 0;
    assert!(!status.healthy_at(210_000));
    status.last_graph_success_at = Some(399_999);
    assert!(!status.healthy_at(400_000));
}

#[tokio::test]
async fn health_does_not_claim_an_uncrawled_graph_is_current() {
    let tempdir = TempDir::new().unwrap();
    let profiles = ProfileStore::load_or_default(tempdir.path().join("profiles.json")).unwrap();
    let app = build_router(AppState::for_tests(
        SocialGraph::new(ADAM),
        profiles,
        tempdir.path().join("index.json"),
    ));
    let response = app
        .oneshot(
            Request::builder()
                .uri("/healthz")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(status["healthy"], false);
    assert!(status["freshness"]["last_graph_success_at"].is_null());
}

#[tokio::test]
async fn mobile_snapshot_is_bounded_conditional_and_preserves_partial_revision() {
    let tempdir = TempDir::new().unwrap();
    let mut graph = SocialGraph::new(ADAM);
    let targets: Vec<String> = (1..=600).map(|i| format!("{i:064x}")).collect();
    let mut follows = event(ADAM, 3, 1_000, targets.iter().map(String::as_str).collect());
    follows.id = "aa".repeat(32);
    graph.handle_event(&follows, true, 1.0);
    let mut mutes = event(FIATJAF, 10000, 1_001, vec![SNOWDEN]);
    mutes.id = "bb".repeat(32);
    graph.handle_event(&mutes, true, 1.0);
    let profiles = ProfileStore::load_or_default(tempdir.path().join("profiles.json")).unwrap();
    let app = build_router(AppState::for_tests(
        graph,
        profiles,
        tempdir.path().join("index.json"),
    ));
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/social-graph/mobile")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let etag = response.headers().get("etag").unwrap().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    assert!(bytes.len() < 4 * 1024 * 1024);
    let loaded = SocialGraph::from_binary(ADAM, &bytes).unwrap();
    assert_eq!(loaded.size().follows, 500);
    let revision = loaded.get_list_revision(ADAM, 3).unwrap();
    assert_eq!(revision.id, follows.id);
    assert!(!revision.complete);
    let response = app
        .oneshot(
            Request::builder()
                .uri("/social-graph/mobile")
                .header("if-none-match", etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert!(
        response
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );
}

#[tokio::test]
async fn mobile_roots_are_bound_and_cache_is_limited_to_supported_discovery_roots() {
    const COMPANY: &str = "336f319763657d6b0e65a5b5876719e8c8dcdcf9396852be71ee26b73368b29b";
    let tempdir = TempDir::new().unwrap();
    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1000, vec![COMPANY]), true, 1.0);
    let mut follows = event(COMPANY, 3, 1001, vec![FIATJAF]);
    follows.id = "cc".repeat(32);
    graph.handle_event(&follows, true, 1.0);
    let profiles = ProfileStore::load_or_default(tempdir.path().join("profiles.json")).unwrap();
    let state = AppState::for_tests(graph, profiles, tempdir.path().join("index.json"));
    let shared_graph = state.graph();
    let app = build_router(state);
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/social-graph/mobile?root={COMPANY}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers().get("x-graph-root").unwrap(), COMPANY);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let projected = SocialGraph::from_binary(COMPANY, &bytes).unwrap();
    assert_eq!(projected.get_follow_distance(FIATJAF), 1);
    assert_eq!(
        projected.get_list_revision(COMPANY, 3).unwrap().id,
        follows.id
    );
    assert_eq!(shared_graph.read().unwrap().get_root(), ADAM);
    let response = app
        .oneshot(
            Request::builder()
                .uri(format!("/social-graph/mobile?root={FIATJAF}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn allowlist_mobile_and_healthz_reflect_reports_and_high_churn_bridges() {
    let tempdir = TempDir::new().unwrap();
    let mut graph = SocialGraph::new(ADAM);
    graph.handle_event(&event(ADAM, 3, 1_000, vec![FIATJAF, SNOWDEN]), true, 1.0);
    // SNOWDEN follows SIRIUS, and SIRIUS follows an exclusive child that should be blocked when
    // SNOWDEN is flagged as a high-churn bridge.
    let child = "11".repeat(32);
    let reported_only = "22".repeat(32);
    let reported_child = "33".repeat(32);
    graph.handle_event(&event(SNOWDEN, 3, 1_001, vec![child.as_str()]), true, 1.0);
    graph.handle_event(
        &event(FIATJAF, 3, 1_002, vec![SIRIUS, reported_only.as_str()]),
        true,
        1.0,
    );
    graph.handle_event(
        &event(
            reported_only.as_str(),
            3,
            1_002,
            vec![reported_child.as_str()],
        ),
        true,
        1.0,
    );
    // ADAM reports `reported_only` via kind 1984 (root report => overmuted)
    let mut report_event = event(ADAM, 1984, 1_003, vec![]);
    report_event.id = "99".repeat(32);
    report_event.tags = vec![vec![
        "p".to_string(),
        reported_only.clone(),
        "spam".to_string(),
    ]];
    graph.handle_event(&report_event, true, 1.0);

    let profiles = ProfileStore::load_or_default(tempdir.path().join("profiles.json")).unwrap();
    let state = AppState::for_tests(graph, profiles, tempdir.path().join("index.json"));

    // Mark SNOWDEN as a high-churn bridge (6 distinct add hours + 6 distinct remove hours).
    {
        let churn_arc = state.churn();
        let mut churn = churn_arc.write().unwrap();
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let base_ts = now_secs.saturating_sub(6 * 3600);
        for hour in 0..6_u64 {
            churn.record_update(
                SNOWDEN,
                base_ts + hour * 3600,
                nostr_social_graph::FollowListUpdate {
                    replaced_existing: true,
                    added: 1,
                    removed: 1,
                },
            );
        }
    }

    let app = build_router(state);

    let allowlist_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/allowlist")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(allowlist_resp.status(), StatusCode::OK);
    let allowlist_text = String::from_utf8(
        allowlist_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    let lines: std::collections::HashSet<&str> = allowlist_text.lines().collect();
    assert!(lines.contains(ADAM));
    assert!(lines.contains(FIATJAF));
    assert!(lines.contains(SNOWDEN)); // bridge itself stays
    assert!(lines.contains(SIRIUS));
    assert!(
        !lines.contains(child.as_str()),
        "child exclusively behind high-churn bridge must not propagate into allowlist"
    );
    assert!(
        !lines.contains(reported_only.as_str()),
        "root-reported user via kind 1984 must be excluded from allowlist"
    );
    assert!(
        !lines.contains(reported_child.as_str()),
        "child exclusively behind kind 1984 reported user must be excluded from allowlist"
    );

    let mobile_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/social-graph/mobile")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mobile_resp.status(), StatusCode::OK);
    let mobile_bytes = mobile_resp.into_body().collect().await.unwrap().to_bytes();
    let mobile_graph = SocialGraph::from_binary(ADAM, &mobile_bytes).unwrap();
    assert_eq!(mobile_graph.get_follow_distance(SNOWDEN), 1);
    assert_eq!(mobile_graph.get_follow_distance(SIRIUS), 2);
    assert_eq!(mobile_graph.get_follow_distance(&child), 1000);
    assert_eq!(mobile_graph.get_follow_distance(&reported_child), 1000);

    let healthz_resp = app
        .oneshot(
            Request::builder()
                .uri("/healthz")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(healthz_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let health_json: serde_json::Value =
        serde_json::from_slice(&healthz_resp.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(health_json["reports"], 1);
    assert_eq!(health_json["high_churn_bridges"], 1);
    assert_eq!(health_json["graph_builder"], "ppr");
}

#[tokio::test]
async fn allowlist_defaults_to_ppr_and_allows_optional_bfs_builder() {
    let tempdir = TempDir::new().unwrap();
    let profile_data_path = tempdir.path().join("profileData.large.json");
    let profile_index_path = tempdir.path().join("profileIndex.json");
    fs::write(&profile_data_path, b"[]").unwrap();
    fs::write(&profile_index_path, br#"{"version":1}"#).unwrap();

    let pk = |n: u64| format!("{n:064x}");
    let mut graph = SocialGraph::new(ADAM);
    let friends: Vec<String> = (10..30).map(pk).collect();
    let friend_refs: Vec<&str> = friends.iter().map(String::as_str).collect();
    graph.handle_event(&event(ADAM, 3, 1_000, friend_refs), true, 1.0);

    let hop2: Vec<String> = (1_000..1_200).map(pk).collect();
    let hop2_refs: Vec<&str> = hop2.iter().map(String::as_str).collect();
    graph.handle_event(&event(&friends[0], 3, 1_010, hop2_refs), true, 1.0);

    let organic_h3 = pk(2_000);
    let organic_h4 = pk(2_001);
    for h2 in &hop2[..5] {
        graph.handle_event(&event(h2, 3, 1_020, vec![organic_h3.as_str()]), true, 1.0);
    }
    graph.handle_event(
        &event(&organic_h3, 3, 1_030, vec![organic_h4.as_str()]),
        true,
        1.0,
    );

    let sybil_feeder = pk(3_000);
    let mut junk: Vec<String> = (3_000..7_000).map(pk).collect();
    junk[0] = sybil_feeder.clone();
    let junk_refs: Vec<&str> = junk.iter().map(String::as_str).collect();
    graph.handle_event(&event(&hop2[199], 3, 1_040, junk_refs), true, 1.0);

    let sybil_bots: Vec<String> = (10_000..14_000).map(pk).collect();
    let bot_refs: Vec<&str> = sybil_bots.iter().map(String::as_str).collect();
    graph.handle_event(&event(&sybil_feeder, 3, 1_050, bot_refs), true, 1.0);

    let profiles = ProfileStore::load_or_default(&profile_data_path).unwrap();
    let app = build_router(AppState::for_tests(graph, profiles, profile_index_path));

    let ppr_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/allowlist")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ppr_resp.status(), StatusCode::OK);
    let ppr_text = String::from_utf8(
        ppr_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    let ppr_set: std::collections::HashSet<&str> = ppr_text.lines().collect();
    assert!(ppr_set.contains(organic_h4.as_str()));
    assert!(!ppr_set.contains(sybil_bots[0].as_str()));

    let bfs_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/allowlist?builder=bfs")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bfs_resp.status(), StatusCode::OK);
    let bfs_text = String::from_utf8(
        bfs_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    let bfs_set: std::collections::HashSet<&str> = bfs_text.lines().collect();
    assert!(bfs_set.contains(organic_h4.as_str()));
    assert!(bfs_set.contains(sybil_bots[0].as_str()));

    let bad_resp = app
        .oneshot(
            Request::builder()
                .uri("/allowlist?builder=invalid")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
}
