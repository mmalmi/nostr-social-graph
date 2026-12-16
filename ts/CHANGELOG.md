# Changelog

## 4.5.0 - 2026-12-16

- Build and verify signed identity claims, disputes and withdrawals against a pinned profile. Retain early links and check issuer permissions separately.
- Export signed rosters and encrypted group delivery through `nostr-social-graph/groups`. Keep proof IDs out of pubkey indexes.

## 4.4.2 - 2026-12-11

- Keep root-degree-fair Personalized PageRank (`DEFAULT_PPR_MIN_RANK_RATIO = 1e-9`) enabled by default across `SocialGraph` (`getFollowDistance` / `getUsersByFollowDistance` in Rust `0.2.9` and TypeScript) and `nostr-social-graph-server` crawling (`GRAPH_CRAWL_BUILDER=ppr`, pruning non-admitted low-PPR deep Sybil/airdrop follows) while removing the server's hardcoded `crawl_distance = 4` cap (`crawl_distance = None` by default, letting PPR mass naturally bound depth without arbitrary hop cutoffs).

## 4.4.1 - 2026-12-11

- Keep exact BFS follow distances by default in `SocialGraph` (`pprMinRankRatio` / `ppr_min_rank_ratio` defaults to `0`, preserving longer distances; PPR admission remains opt-in via `setPprMinRankRatio` / `set_ppr_min_rank_ratio`) in Rust (`nostr-social-graph` 0.2.8) and TypeScript.
- Make Personalized PageRank (`ppr`) threshold gentler (`DEFAULT_PPR_MIN_RANK_RATIO = 1e-9`) and root-degree-fair (normalizing threshold seed against `max(directCount, min(warmupCount, 200))` so low-follow roots are not over-penalized at deeper organic hops while still filtering diluted Sybil swarms).
- Remove PPR crawl gating and destructive deep-follow pruning from `nostr-social-graph-server`: graph and profile crawling now default to policy-filtered BFS (`GRAPH_CRAWL_BUILDER=bfs`, keeping overmute, bad-neighborhood bridge, and high-churn filters), while `/allowlist` and `allowlist.txt` continue using PPR (`GRAPH_BUILDER=ppr`).

## 4.4.0 - 2026-12-08

- Default Personalized PageRank (`ppr`) graph builder (`mode: 'ppr'` default, `'bfs'` optional) in Rust (`nostr-social-graph` 0.2.7), TypeScript (`nostr-social-graph/ranking`: `buildGraphUsers`, `crawlFrontierAtDistance`), and `nostr-social-graph-server` (`GRAPH_BUILDER=ppr|bfs`, `/allowlist?builder=ppr|bfs`), preserving full `PropagationPolicy` rules (overmuted exclusion, root mutes, active NIP-56 reports, bad-neighborhood bridges, and high-churn `kind 3` bots) and stage `onProgress` reporting.
- Optimize Rust/TS PageRank and graph-builder hot paths (`2.2×` Rust, `9.6×` TS on 450k graphs) plus `graph.iris.to` subgraph extraction (`4.9×`), Louvain clustering (`9.1×`), and live `"Building subgraph…"` progress indicator.
- Filter expanded demo snapshot generation via PPR + `PropagationPolicy` and refresh bundled `data/socialGraph.bin`, `data/socialGraph.json`, and `examples/public/social-graph-expanded.bin` from the signed PPR-gated graph snapshot (`graphCompletedAt: 1796737145`).

## 4.3.1 - 2026-12-08

- Refreshed bundled `data/socialGraph.bin` and `data/socialGraph.json` from the signed `v4.3.0` graph snapshot (`graphCompletedAt: 1796718597`, including NIP-56 `kind 1984` reports and bad-neighborhood bridge filtering).

## 4.3.0 - 2026-12-08

- Add separate NIP-56 (`kind 1984`) report tracking and NIP-09 (`kind 5`) deletion support in Rust (`nostr-social-graph` 0.2.6) and TypeScript (`SocialGraph`):
  - Keep `kind 1984` reports separate from replaceable `kind 10000` mute lists while unifying `mutes ∪ (reports \ follows)` (deduplicated per pair) in `isOvermuted`, allowlist export, and ranking.
  - Count any valid `p`-tagged `kind 1984` report (including `other` and unspecified/client-formatted tags), skipping explicit retraction tags (`unhidden`), with follow negation and author-checked `kind 5` deletions (including duplicate report counting and out-of-order tombstones).
- Add fast inverted-pass bad-neighborhood bridge filtering (`>= 10` overmuted follows and `>= 10%` of follows overmuted, non-root only):
  - Bridges themselves stay visible/allowed if not overmuted, but outgoing follows do not propagate through them in allowlists, mobile projections, policy-filtered ranking, and the `graph.iris.to` compact CSR worker (`CompactSocialGraph`).
  - Dense bitset/array inverted scan runs in ~15 ms (TS) / ~24 ms (Rust) across 459k users and 17.7M follows with exact Rust/TS parity.
- Add rolling 64-hour `kind 3` follow-churn tracker (`FollowChurnTracker`), live + crawl `kind 1984`/`kind 5` sync, and atomic `graph-reports.bin` / `follow-churn.json` sidecar persistence in `nostr-social-graph-server`.

## 4.2.10 - 2026-12-06

- Replace all barrel `nostr-tools` imports in `ts/src` with exact subpath imports (`nostr-tools/pure`, `nostr-tools/nip19`, `nostr-tools/nip44`, `nostr-tools/filter`) to reduce consumer bundle size and avoid pulling unused transport/pool modules.
- Update dev/examples runtime pins to `nostr-pubsub` 0.5.50, `@hashtree/fips-transport` 0.5.11, and `@iris/identity` 0.5.5.

## 4.2.9 - 2026-12-06

- Optimize binary codec (`SocialGraphBinary`):
  - Compact sparse v4 numeric IDs to dense `0..N-1` on decode (preserving exact IDs when already dense), keeping downstream dense array fast paths active.
  - Build reverse follow/mute indexes via a two-pass bucket-to-`Set` pass in `fromBinary` v4/v5 instead of per-edge `Map`/`Set` updates.
  - Speed up `toBinary` v4/v5 with unrolled hex/UUID encoding, `Uint8Array` visited sets in `planFull`, dense `Int32Array` frequency/remap sorting in v5, and skipping revision lookups when `listRevisions` is empty.
- Optimize core graph operations (`SocialGraph`, `UniqueIds`, `utils`):
  - Batch `setRoot` recalculation at `16_384` nodes per chunk to reduce scheduler yield overhead.
  - Short-circuit older timestamps in `acceptRevision`, and adopt parsed pubkey `Set`s directly on cold authors and mutate follow/mute sets in place during `handleEvent`.
  - Add fast lowercase length/regex checks in `canonicalNodeId`/`canonicalPubKey`/`UniqueIds` and eliminate duplicate `Map.get` lookups on unknown-key queries.
- Optimize `graphSyncAuthors` and `ranking`:
  - Traverse `usersByFollowDistance` buckets directly in `graphSyncAuthors` instead of scanning every user ID per distance, and hoist `TextEncoder`.
  - Use dense `Int32Array` position tables in `createRankingSnapshot`, remove empty-leaf allocations, and hoist `Math.log(rigor)` in GrapeRank iterations.

## 4.2.8 - 2026-12-06

- Optimize `SocialGraph.merge`:
  - Cache cross-graph ID remapping with dense `Int32Array` (and `Map` fallback for sparse IDs) and canonical `UniqueIds` fast paths instead of repeating string lookups/normalization per edge.
  - Iterate follow and mute lists directly per kind, skipping timestamp-only scans when none exist and short-circuiting rejected timestamps before revision key lookups.
  - Diff existing lists in place with a dense stamp array to avoid allocations and reverse-index mutations on unchanged/add-only/majority-kept lists.
  - Use a two-pass bucket-to-`Set` reverse-index rebuild for large cold merges and heavy churn while preserving materialized reverse maps.
  - Skip full BFS when no follow edges change, apply exact incremental follow-distance updates for small follow diffs, add a dense `Int32Array` fast path to `stepFollowDistances`, and use time-budgeted cooperative yielding.

## 4.1.0 - 2026-11-10

- Follow distances stay exact after every follow and unfollow. A newly followed
  user's known follows become reachable at once, and an unfollow moves or drops
  everyone who was only reachable through that edge, including in
  `getUsersByFollowDistance`. Callers no longer need
  `recalculateFollowDistances()` after `handleEvent` or graph sync.
- Queries (`getFollowDistance`, `isFollowing`, `getFollowedByUser`, counts and
  the rest) no longer assign an internal ID to keys the graph has never stored,
  and ignored lists from unknown authors are not remembered. Previously each
  unknown author seen by a feed filter stayed in memory and was later offered to
  graph sync. `getFollowDistance` is about 10x faster on known keys.
- `startGraphSync` spends up to half of each pass on the root and its direct
  follows, so their list changes arrive within a minute or two instead of once
  per sweep of the whole graph. Transfer budgets are unchanged.
- Add `isMuting(muter, user)`, `isOvermuted(user, threshold)` and
  `UniqueIds.get`/`size`. `recalculateFollowDistances` is silent unless given a
  logger.

## 3.1.0 - 2026-11-04

- Add an optional `nostr-social-graph/ranking` entry point for personalized
  PageRank and an experimental GrapeRank-style weighted average. The main entry
  point does not import or execute it. No added dependencies or persistent data.
- Bound graph preparation, iterations and total work; expose convergence and
  typed-array memory use. Ranking snapshots preserve the source graph, honor
  root mutes, and remain stable across later source edits.


## 2.1.0 - 2026-10-06

- Allow release hashes and other case-sensitive identifiers as fact-event subjects; keep UUID validation in identity profiles.
- Verify a shared signed release-attestation fixture against Rust.

## Unreleased

- Refresh the library, example, and test dependency graph to supported versions;
  the frozen workspace lock now has no known OSV advisories.

## 2.0.4 - 2026-10-02

- Preserve public key identities when merging graphs with different internal ID
  mappings, including follow and mute relationships and their timestamps.
- Keep independent graph roots and input snapshots unchanged during a merge.

## 2.0.0 - 2026-07-16

- Replace device-approval request URIs with a strict three-field bootstrap URI.
- Add ephemeral-key-signed request events with domain-separated secret commitments and stable AppKey proofs.
- Reject legacy query links, embedded request events, noncanonical keys and secrets, and unknown bootstrap fields.
- Add signed FIPS transport identity facts with shared Rust/TypeScript vectors and strict normalization.

## 1.0.39

- Require strict secret-bound NostrIdentity device approval requests and receipts.
- Verify receipt signatures and bind approvals to both the ephemeral request key and device AppKey.
- Reject duplicate, unknown, malformed, or tampered approval fields consistently in Rust and TypeScript.

## 1.0.36

- Fix `SocialGraphBinary.fromBinary` to recalculate follow distances
  after deserializing instead of trusting the on-disk ordering, so a
  reloaded graph matches one built incrementally.
- `SocialGraph.handleEvent` and the private follow/mute handlers now
  return a boolean indicating whether the graph changed, letting
  callers skip work (e.g. `saveGraph()`) on no-op events.
- Add `SocialGraph.getMuteListCreatedAt(pubkey)`.

## 1.0.33

- Last release on the pre-pnpm workspace layout.
