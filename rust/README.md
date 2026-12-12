# Nostr Social Graph Rust

This workspace contains the Rust implementation of the Nostr social graph,
tag-native fact events with opaque subjects, and an optional social-memory crate for entity
continuity.

Quickstart:

```rust
use nostr_social_graph::SocialGraph;

let mut graph = SocialGraph::new("<hex pubkey>");
graph.handle_event(&event, true, 1.0);
let distance = graph.get_follow_distance("<other pubkey>");
```

Use `nostr-social-graph-heed` when you want the same runtime API with LMDB-backed persistence:

```rust
use nostr_social_graph_heed::HeedSocialGraph;

let mut graph = HeedSocialGraph::open("./graph-db", "<hex pubkey>")?;
graph.handle_event(&event, true, 1.0)?;
```

Notes:

- `handle_event` / `handle_event_with_diff` process kind `3` (follows), `10000` (mutes), `1984` (NIP-56 reports), and `5` (NIP-09 deletions of kind `1984` reports). Reports are stored separately from replaceable mute lists (serializable via `export_report_state` / `import_report_state`) and count alongside mutes in `is_overmuted` when the reporter does not follow the target.
- `get_follow_distance` and `get_users_by_follow_distance` lazily enforce cached Personalized PageRank admission at hops `3+` by default (`DEFAULT_PPR_MIN_RANK_RATIO = 1e-9`, warmup-normalized with no hard distance cap; disable with `set_ppr_min_rank_ratio(0.0)` or read `get_raw_follow_distance`).
- `build_graph_users`, `build_graph_users_with_progress`, `crawl_frontier_at_distance`, and `prune_non_admitted_deep_follows` (configured via `GraphBuildOptions`, default `GraphBuilderMode::Ppr` with optional `GraphBuilderMode::Bfs`) enforce `PropagationPolicy` and gate hops `3+` by dense Personalized PageRank (`DEFAULT_PPR_MIN_RANK_RATIO = 1e-9`, root-degree-normalized against the warmup neighborhood).
- `non_overmuted_users_in_distance_order`, `non_overmuted_users_with_policy`, `non_propagating_bridges`, `to_binary_for_root_with_budget_and_policy`, and `ranking::create_ranking_snapshot_with_policy` support `PropagationPolicy` bad-neighborhood bridge filtering (default `>= 10` overmuted follows and `>= 10%` ratio, non-root only) plus optional extra non-propagating pubkeys: bridges stay reachable themselves if not overmuted, but outgoing follows stop propagating through them.
- `allow_unknown_authors` defaults to your call site, not the library. Pass `true` during initial ingest if you are not filtering to already-reachable authors.
- Follow distances stay exact as lists change: a follow or unfollow updates everyone reached through that edge, including when a new root links into preloaded graph data. `set_root` recalculates them itself; `recalculate_follow_distances()` is only needed for imported state whose distances were never computed.
- Binary snapshots retain observed empty follow/mute lists and their timestamps, preventing stale lists from returning after reload. Budgeted snapshots keep these facts for retained, in-range owners; truncated nonempty lists are not labeled empty.

Crates:

- [`crates/nostr-social-graph`](./crates/nostr-social-graph): in-memory core graph, binary format, and shared `SocialGraphBackend` trait
- [`crates/nostr-social-graph-heed`](./crates/nostr-social-graph-heed): optional LMDB/`heed` backend implementing the same runtime trait
- [`crates/nostr-groups`](./crates/nostr-groups): signed multi-admin rosters with optional private delivery and key rotation
- [`crates/nostr-identity`](./crates/nostr-identity): Fact ops with opaque subjects, neutral `IdentityGraph` roster primitives, and app-facing `NostrIdentity` AppKey/secret-epoch event builders, parsers, projection, parent-id, and encrypted payload helpers
- [`crates/nostr-social-memory`](./crates/nostr-social-memory): UUID-backed entities, Nostr attestations/counter-attestations, and trust scoring over a graph

## Dependency minimums

Version 0.2.1 of the Hashtree backend and social-memory package requires
`nostr-social-graph` 0.2.1 or a later compatible 0.2.x release, carrying the
alias-preserving snapshot import fix. Consumers still using either package at
0.2.0 must update that dependency to receive the corrected minimum.

Core 0.2.2 keeps in-memory follow distances exact on every follow and unfollow.
It is a compatible update: the Hashtree backend and server pick it up through
their existing 0.2.1 minimum once a consumer's lockfile is updated.

The server also requires at least 0.2.1 of the core, Heed and Hashtree backends.
These minimums belong in package manifests: a corrected workspace lock alone
does not exclude core 0.2.0 from another consumer's existing lockfile.

Common commands:

- `cargo test --manifest-path rust/Cargo.toml`
- `cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings`
- `cargo fmt --manifest-path rust/Cargo.toml --all`

For repo-wide context and the TypeScript package, see the [root README](../README.md).

## Signed mobile bootstrap

For public discovery, enable the optional `public-snapshot` Cargo feature and
call `nostr_social_graph::public_snapshot::fetch(discovery_root, 10_000).await`
in the background on a first run with the app's default network policy. Render
the embedded graph immediately. Keep it if loading or validation fails. A
successful result provides a strictly decoded graph, the original v4 bytes,
the signed directory announcement ID and the crawl completion timestamp.

The reader requests the same public directory on anonymous sockets for every
visitor. It verifies the publisher, the manifest and content hashes, and limits
the transfer, graph size and reachable coverage. Follow and mute list revision
IDs and their completeness flags survive import. Restore existing local graphs
using the application's normal importer. Use a public projection for discovery.
Account authorization and private message policies need verified evidence.

## Optional personalized PageRank

```rust
use nostr_social_graph::ranking::{
    create_ranking_snapshot, calculate_page_rank, PageRankOptions, RankingLimits,
};

let snapshot = create_ranking_snapshot(&graph, RankingLimits::default())?;
let ranks = calculate_page_rank(&snapshot, PageRankOptions::default())?;
if ranks.stats.converged {
    println!("{}", ranks.get("publisher-key"));
}
```

The Rust PageRank implementation follows the TypeScript `ranking` module's
semantics and defaults. Influence is divided across each author's followed
profiles. Walks restart at the selected root with probability `1 - damping`
(default damping: 0.5); dangling influence also returns to the root. Root mutes
remove a profile and its outgoing influence. Another author's mute overrides
that author's follow. Self-links and unreachable components add no influence.
Unknown or excluded keys return zero without modifying the graph.

Scoring is explicit and read-only: ingestion and distance lookups never trigger
it. Cache a snapshot/result by root and application graph revision. Snapshots
own their data, so subsequent graph edits do not change an existing score.
Partial graph coverage produces partial scores; scores are recommendations,
not identities, audit approvals, or substitutes for application visibility rules.
This Rust module implements PageRank; TypeScript's experimental GrapeRank is
not included.

Preparation rejects graphs exceeding 250,000 reachable nodes or 2,000,000
inspected follow/mute edges by default, rather than silently truncating them.
Calculation defaults to 64 iterations, 64 million node/edge visits, and an L1
convergence tolerance of `1e-8`. Check `stats.converged` before treating a bounded
result as converged. Preparation is O(V + E); calculation is O(iterations ×
(V + E)). Numeric data uses compact 32-bit adjacency arrays and two score
buffers, with no allocations inside the iteration loop and no added dependency.

For repeated calculations, `PageRankWorkspace::default().calculate(&snapshot,
options)` reuses its two buffers. Keep the workspace in a local variable; its
result borrows the buffers until dropped. It retains no graph references or
background tasks. `stats.working_array_bytes` counts active numeric buffer
payload, excluding keys, hash tables, and spare capacity;
`workspace.buffer_capacity_bytes()` reports retained score-buffer capacity.
Dropping the workspace releases it.

Reproduce the single-threaded benchmark with Rust 1.99.0:

```sh
cargo +1.99.0 run --locked --release -p nostr-social-graph --example benchmark_pagerank
# Or supply an existing binary graph and its root:
cargo +1.99.0 run --locked --release -p nostr-social-graph --example benchmark_pagerank -- SNAPSHOT ROOT
```

The benchmark checks scores against a direct Rust port of the TypeScript loop,
then alternates 15 paired measurements after warm-up. It reports preparation
time separately from scoring, including fresh and reused score buffers. Use a
quiet machine and release builds when comparing results. The Rust tests also
check an independent dense reference and live TypeScript parity fixtures.

## Server upgrades

The server stores its graph in `DATA_DIR/socialGraph.hashtree`. Configure
`RELAY_URLS` explicitly as a comma-separated list of working Nostr relay URLs;
the server has no default relays. The Docker build uses the locked, published
Hashtree dependencies and requires no sibling checkout.

When upgrading a server that used `socialGraph.heed`, retain its data directory
and image for rollback. Export a fresh, unrestricted `/social-graph` snapshot
and `/profile-data` response from the running service into a separate data
directory as `socialGraph.large.bin` and `profileData.large.json`. The next startup performs a full graph reconciliation; file modification time
is not treated as evidence that events have been fetched. An old binary export beside the LMDB database
can be months behind the running graph and must not be used for this migration.

On first startup, the new server imports the binary graph into Hashtree. Verify
the imported follows, mutes, timestamps, and profiles against the captured data,
then restart it and verify persistence before switching traffic. Take a final
fresh export for the switch and keep the original LMDB data intact.


### Live freshness and mobile bootstrap

The server subscribes to live public kind-3, kind-10000, kind-1984 (NIP-56
reports), and kind-5 (`#k=1984` deletions) events. It also reconciles known
authors at startup and at least daily without a `since` bound, so delayed relay
events and legacy snapshots without revision IDs can be repaired, and crawls
kind-1984/kind-5 reports up to `REPORT_CRAWL_DISTANCE` (default `2`, persisted
atomically in `DATA_DIR/graph-reports.bin`). A rolling 64-hour `kind 3`
follow-churn tracker (`DATA_DIR/follow-churn.json`) flags automated
follow-rotation bots (`>= 6` distinct add hours and `>= 6` distinct remove
hours); both bad-neighborhood and high-churn bridges are treated as
non-propagating when generating `/allowlist`, `allowlist.txt`, and
`/social-graph/mobile`. By default, crawling uses policy-filtered BFS
(`GRAPH_CRAWL_BUILDER=bfs`) so longer distances remain intact without PPR deep
pruning, while `/allowlist` applies Personalized PageRank gating
(`GRAPH_BUILDER=ppr`, `PPR_DAMPING=0.5`, `PPR_MIN_RANK_RATIO=1e-9`,
`PPR_BFS_WARMUP_DISTANCE=2`); set `GRAPH_BUILDER=bfs` or pass
`/allowlist?builder=bfs` for policy-filtered BFS. `/healthz` reports `reports`,
`high_churn_bridges`, and `graph_builder` alongside graph stats.
Each graph request covers at most 32 authors and needs an end-of-stored-events
reply from at least one upstream relay. During a full pass the server requests
both list kinds for all authors and runs up to four requests at once within a
distance. It applies their results in order before checkpointing that distance.
A batch with no completed relay response leaves the pass incomplete. Coverage is relative to responding relays, not a claim of Nostr-wide completeness.
Between full passes it uses successful crawl watermarks with a five-minute overlap;
a failed pass never advances that watermark. Graph persistence completes before
profile crawling, and `DATA_DIR/graph-freshness.json` records successful durable
passes. The configured sync interval is a pause **after** a pass, not its duration.

`GET /healthz` is uncached JSON. HTTP 200 requires a running live notification
loop, no outstanding crawl failure, a durable graph pass within two hours, and a
full reconciliation within 48 hours. Startup returns 503 until the first pass
finishes. Monitor this endpoint externally; event timestamps alone cannot measure
freshness because an unchanged follow list can legitimately be old.

`GET /social-graph/mobile` is a discovery bootstrap capped at 30,000 identities,
180,000 edges, four hops, and 500 edges per author, with a hard four-MiB decoded
response limit. It includes the binary format's list revision IDs and completeness
flags. It is cached for 60 seconds with a root-bound SHA-256 ETag and supports
`If-None-Match`. The optional `root` query accepts the configured server root or
the Iris company discovery root; other roots are rejected to bound work/cache
size. `X-Graph-Root` identifies the projection root (exposed through CORS).
The existing `/social-graph` endpoint remains available for custom projections.
Clients must retain their own graph and merge only appropriate newer records;
loading this discovery projection is not authority to replace a user's crawl.
A partial list's ID must never be advertised as a fully synchronized event.


To populate a NIP-77 relay without a duplicate mirror database, optionally set
`GRAPH_FORWARD_RELAY_URL` to a trusted writable relay and
`GRAPH_FORWARD_ALLOWLIST_PATH` to its allowlist file. The crawler refreshes the
allowlist and forwards signature-verified winning public follow/mute events from
both repair passes and live delivery. Its 256-event queue is bounded; live queue
overflow and relay rejections appear in `/healthz`. The target relay must enforce
Nostr replaceable-event retention (one winning event per author/kind).
`GRAPH_FORWARD_MIN_FREE_BYTES` defaults to five GiB and guards the data filesystem
(which must also contain the target relay database); forwarding stops before
consuming that reserve. Protected events and events beyond the relay's 512-KiB /
25,000-tag admission limits are intentionally not forwarded. Clients should retain
other relay sources for these records. First complete forwarding reconciliation is
reported separately from graph crawl freshness.


Completed crawl distances create explicitly **partial** durable checkpoints;
these never advance the full-pass watermark or make `/healthz` healthy. The
checkpoint writer first budgets filesystem growth from the serialized snapshot
and refuses to consume `GRAPH_CHECKPOINT_MIN_FREE_BYTES` (five GiB by default).
`nostr-social-graph-server --check-checkpoint` reloads and verifies the durable
Hashtree checkpoint and prints counts/revision coverage without connecting to
relays. This allows deployment acceptance to verify recovery while a larger full
repair is still in progress.
