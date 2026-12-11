# Nostr Social Graph TS

This directory contains the published TypeScript package for building and querying Nostr social graphs.

Quickstart:

```ts
import { SocialGraph, type NostrEvent } from "nostr-social-graph";

const graph = new SocialGraph(rootPubkey);
graph.handleEvent(nostrEvent as NostrEvent, true);

const binary = await graph.toBinary();
const restored = await SocialGraph.fromBinary(rootPubkey, binary);
```

Binary snapshots preserve observed empty follow and mute lists with their event
timestamps, so older lists cannot reappear after restoring a snapshot. Budgeted
exports retain these empty facts for included owners within the distance limit;
an omitted or truncated nonempty list is never recorded as an empty list.

Snapshot imports canonicalize public-key hex case and repair legacy numeric aliases
before calculating distances and follower/mute counts. For aliased owners, the
latest timestamp wins; known equal-time event IDs use NIP-01 ordering. Conflicting
latest follow lists without a determinable winner are rejected. Tied mute lists
without a winner retain every mute and carry no complete event-ID claim. Older
lists are never merged into a newer list, including an observed empty list.

Notes:

- `handleEvent` handles kind `3` (follows), `10000` (mutes), `1984` (NIP-56 reports), and `5` (NIP-09 deletions targeting kind `1984` reports). Reports are stored separately from replaceable mute lists so `kind 10000` revisions remain exact; a report counts as a negative edge in `isOvermuted`, allowlists, and ranking unless the reporter follows the target or deletes the report (explicit retraction tags such as `unhidden` are ignored).
- `getNonOvermutedUsersInDistanceOrder` and `getNonPropagatingBridges` support bad-neighborhood bridge filtering (default `>= 10` overmuted follows and `>= 10%` overmuted follow ratio, non-root only) plus optional `extraNonPropagating` pubkeys: bridges remain included if not overmuted, but their outgoing follows do not propagate further.
- Fact-event helpers export tag-native UUID op/snapshot builders, parsers, and projection utilities.
- `NostrIdentity*` exports are the app-facing identity roster protocol: AppKey facets, profile secret epochs, wrapped secrets, parent-id projection, and encrypted payload tag helpers such as `encrypted_device_labels`.
- Lower-level `IdentityGraph*` exports are the neutral fact-roster primitives used by `NostrIdentity`.
- Unknown authors are ignored by default. Pass `true` when ingesting from a cold start.
- `await graph.setRoot(pubkey)` before reading follow distances for a new root.
- Follow distances and `getUsersByFollowDistance` lazily enforce Personalized PageRank admission at hops `3+` by default (`DEFAULT_PPR_MIN_RANK_RATIO = 1e-9`, warmup-normalized with no hard distance cap; disable with `setPprMinRankRatio(0)` or read `getRawFollowDistance`):
  `handleEvent`, `addFollower` and `removeFollower` update everyone reached
  through the changed edge. `recalculateFollowDistances()` is only needed after
  editing `getInternalData()` maps directly; `fromBinary`, `merge` and `setRoot`
  already run it.
- Queries never store the keys they are asked about, so filtering a feed full of
  unknown authors does not grow the graph. `isFollowing`, `isMuting` and
  `isOvermuted` answer without building a set.

## Nondelegated author authority

Applications can separate admission (for example group membership) from whose
signals affect a trusted tally or ranking:

```ts
import {
  chooseTrustedAuthors,
  countDistinctTrustedAuthors,
} from "nostr-social-graph";

const trusted = chooseTrustedAuthors({
  rootPubkey,
  eligibleAuthors: eligibleMemberKeys,
  directFollows: graph.getFollowedByUser(rootPubkey),
  mutedAuthors: graph.getMutedByUser(rootPubkey),
});
const trustedSignals = countDistinctTrustedAuthors(signalAuthorKeys, trusted);
```

Only the eligible root and its eligible direct follows receive authority.
Following, endorsing, or admitting a descendant does not delegate that authority.
A compromised trusted account therefore contributes at most its own signal even
if it admits thousands of accounts. Inputs are authenticated application state;
event verification, membership consent, roster/policy snapshots, ballot choice,
and closure rules belong to the application. Distinct keys are not proof of
distinct people, and a compromised root can explicitly trust new accounts in a
new view. The helper does not claim resistance to that trust-anchor failure or a
colluding majority of explicitly trusted authors.

The returned set is an independent, sorted snapshot. Persisting it inside a
signed poll can keep later contact or membership edits from changing that poll's
electorate; signatures alone do not establish completeness or election finality.
The production graph tests cover 1000 and 10000 admitted Sybils, repeated signals,
reordered input, trust revocation, and the expected compromised-root boundary.

## Optional ranking

Scoring is a separate import. Loading `SocialGraph`, updating follows, and
reading distances never computes ranks or loads the ranking module.

```ts
import { createRankingSnapshot, calculateRanking } from "nostr-social-graph/ranking";

// Run explicitly in an application worker after selecting the graph root.
const snapshot = createRankingSnapshot(graph);
const ranks = calculateRanking(snapshot, { algorithm: "pagerank", damping: 0.5 });
const score = ranks.get(authorPubkey); // unknown or excluded: 0
console.log(ranks.converged, ranks.iterations, ranks.workingArrayBytes);
```

`nostr-social-graph/ranking` also exports `buildGraphUsers` and `crawlFrontierAtDistance`
(default `mode: "ppr"`, optional `mode: "bfs"`, optional `onProgress` callback), applying
`PropagationPolicy` plus Personalized PageRank gating past hop 2 directly on dense IDs.

PageRank splits each profile's influence among its followed profiles. A walk
restarts at the selected root; dangling mass also returns there. Root-muted and
root-reported (unfollowed) profiles cannot receive or pass influence. Another
author's mute overrides their follow edge. Pass `policy` and/or
`extraNonPropagating` in `RankingLimits` to also stop propagation through
overmuted nodes and bad-neighborhood/churn bridges. These are recommendation
scores, not identities, voting rights, group authority, or replacements for
application visibility filters.
`directSeed` describes the root's direct contribution to one follow, so an app
can choose a reference scale without assigning each additional key a full vote.

`algorithm: "graperank"` provides an experimental capped weighted average using
positive follows and zero-valued mutes, with `attenuation` and `rigor` controls.
It uses the equations credited in [ranking-NOTICE.md](src/ranking-NOTICE.md),
with simultaneous updates and global convergence. It is not a bit-for-bit port
of the upstream service. A cap per profile does **not** conserve a cluster's
combined influence; the adversarial tests demonstrate that limitation.

Preparation defaults to at most 250,000 reachable profiles and 2,000,000
inspected edges, rejecting oversized inputs rather than silently truncating.
Calculation defaults to at most 64 iterations and 64 million node/edge visits.
Reaching the calculation limit returns `converged: false`; applications decide
whether to use that approximation. Parameters are validated. Preparation is
O(V + E), calculation O(iterations × (V + E)), and memory O(V + E).

The module has no networking, timers, storage, graph mutation, or runtime
dependencies. Cache results by graph root and application graph revision;
recompute on follow/mute changes, not on each displayed event. Retain neither
old roots nor old revisions indefinitely. `workingArrayBytes` counts numeric
buffers only; string lookup Maps and the caller's graph use additional memory.
Snapshot fields are read-only by contract. Scores reflect the supplied snapshot,
which may omit followers or complete follow lists; do not silently mix scores
from different graph coverage. Existing distance and mute APIs are unchanged.

Benchmark a local snapshot with
`node --expose-gc --import tsx scripts/benchmarkRanking.ts SNAPSHOT ROOT`.
An optional third argument names a previous ranking module to compare. The
benchmark first checks exact snapshot and score parity, then alternates baseline
and candidate measurements after warmup. Use a quiet machine and compare both
preparation and calculation; improvements depend on the graph and JavaScript
runtime. The calculation's work budget remains a conservative bound even when
zero-mass sources can skip their edges.

## Package paths and commands

- [`src/`](./src/): library source
- [`tests/`](./tests/): package tests
- Web app: moved to [iris-graph](https://github.com/mmalmi/iris-graph) ([graph.iris.to](https://graph.iris.to))
- [`server/`](./server/): graph/profile API server

Common commands:

- `pnpm test`
- `pnpm build`
- `pnpm docs`
- `pnpm e2e`

Package metadata lives in [`package.json`](./package.json). For repo-wide context and the Rust workspace, see the [root README](../README.md).

## Published bootstrap snapshot

The discovery seed in `data/socialGraph.bin` is the published mobile member
for the Sirius Business Ltd scoring root. It carries the producer’s follow and
mute event IDs, including empty lists and partial lists. Its adjacent
`data/socialGraph.json` pins the signing identity, tree name, event ID,
directory hash, crawl time, file digest, size, row counts and revision counts.
Check the crawl time in that receipt when using an offline copy. Keep an
existing personal graph until its owner chooses to replace it.

`projectSocialGraph(source, root, ownerDistance)` canonicalizes numeric aliases
by public identity before traversing and assigning fresh IDs. The newest list
timestamp wins. Conflicting equally recent follow lists reject; equally recent
mute lists conservatively union. This policy avoids silently losing mutes when
a server aggregate contains duplicate mappings. Binary snapshots are trusted
aggregate state and do not contain individually verifiable event signatures.

Run `pnpm snapshot:verify` to verify the committed bytes and row counts
offline. To reconstruct those exact bytes locally, run
`pnpm snapshot:refresh /path/to/pinned-member.bin`. To adopt a new generation,
run `pnpm snapshot:refresh` without an input. It resolves the configured signed
directory, reads the mobile member for the discovery root, checks its size and
hash, and writes the verified bytes and new receipt. Review and commit both
files together. Packaging only runs the offline verification.

Applications can import `readMobileGraphSnapshot` and
`verifyMobileGraphSnapshot` from `nostr-social-graph/mobileGraphSnapshot`.
The reader returns `{graph, bytes, receipt}` and accepts an existing
`openGraphSnapshot()` result in its `snapshot` option to reuse a previewed
generation. The verifier checks reviewed bytes against a pinned receipt offline.
The release tarball exports both assets under `nostr-social-graph/data/`.

## Optional public graph updates

See [public graph sync](./PUBLIC_GRAPH_SYNC.md) for optional NIP-77 follow/mute
catch-up, bounded mobile bootstraps, local snapshot preservation and measured
wire overhead. The default library import does not open network connections.
