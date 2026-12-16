# Nostr Social Graph

**Decentralized content filtering and moderation for Nostr, in TypeScript and Rust.**

Nostr keys are free to create, so spammers and Sybil farms can spin up endless accounts.
Nostr Social Graph lets each user define their own trust root and filter feeds, replies,
notifications, search, and crawls using follow distances, mutes, reports, and Personalized PageRank.

- Build and update graphs from `kind 3` follows, `kind 10000` mutes, `kind 1984` NIP-56 reports, and `kind 5` report deletions.
- Query distances, followers, mutes, reports, overmutes, non-propagating bridges, and personalized PageRank scores from any root.
- Save and load compact binary snapshots (with a pre-crawled bootstrap available).
- Run in browsers/Node (TypeScript) or natively with in-memory, LMDB, or Hashtree backends (Rust).

[Try the demo](https://graph.iris.to) · [TypeScript API](https://mmalmi.github.io/nostr-social-graph/docs/)

## How graph building works

Naive breadth-first crawling (`bfs`) explodes at hops 3–5: a few compromised or spam-friendly accounts following thousands of keys can inject massive unmuted botnets. To keep crawls, allowlists, and subgraphs clean without central moderators, graph building combines propagation filtering with Personalized PageRank:

- **Propagation policy (always on):** Excludes overmuted users, root mutes, and active `kind 1984` reports (unless followed or deleted via `kind 5`). Outgoing follows never propagate through overmuted accounts, bad-neighborhood bridges (`>= 10` overmuted follows and `>= 10%` ratio), or server-detected high-churn `kind 3` bots.
- **Personalized PageRank (`ppr`, default everywhere):** Admits clean hops `0–2` via policy-filtered BFS warmup, then gates hops `3+` purely by PageRank mass (`damping = 0.5`, default ratio `1e-9` normalized against the warmup neighborhood so low-follow roots are not over-penalized) with **no hard distance cap**. `SocialGraph.getFollowDistance`, `getUsersByFollowDistance`, `/allowlist`, and `nostr-social-graph-server` crawling (`crawl_distance = None`, `GRAPH_CRAWL_BUILDER = ppr`) all enforce this by default (disable via `setPprMinRankRatio(0)` / `GRAPH_BUILDER=bfs` or inspect raw distances with `getRawFollowDistance`). Because each account's influence splits across all its follows and walks restart at the root, Sybil/airdrop swarms collapse below `1e-9` while organic deep paths remain visible and crawlable.
- **Optional `bfs` & progress callbacks:** Policy-filtered `bfs` stays available as an opt-in mode (`GRAPH_BUILDER=bfs`, `/allowlist?builder=bfs`, or `mode: "bfs"` in Rust/TS), and builders emit stage progress callbacks for UIs.

## Quickstart

Install a pinned release archive from [GitHub Releases](https://github.com/mmalmi/nostr-social-graph/releases):

```sh
npm install --save-exact --ignore-scripts https://github.com/mmalmi/nostr-social-graph/releases/download/v4.5.0/nostr-social-graph-4.5.0.tgz
```

```ts
import { SocialGraph, type NostrEvent } from "nostr-social-graph";

const graph = new SocialGraph("<your hex pubkey>");
// Supply verified kind 3, 10000, 1984, and 5 events (allow unknown authors while loading).
graph.handleEvent(events, true);

function shouldShow(event: NostrEvent): boolean {
  return graph.getFollowDistance(event.pubkey) <= 2 &&
    !graph.isOvermuted(event.pubkey);
}
```

Distance `0` is you, `1` is a direct follow, and `2` is a follow of a follow. Apps fetch and verify events and choose how far to extend trust.

## Used by

- [Iris](https://iris.to) — social feeds and moderation.
- [Iris Chat](https://chat.iris.to) — social graph and private contact helpers.
- [Hashtree](https://github.com/mmalmi/hashtree/tree/master/rust/crates/hashtree-cli#social-graph) — storage access based on follow distance.
- [Haps](https://github.com/mmalmi/haps#social-discovery-and-release-attestations) — package discovery and publisher filtering.

## Documentation

- [Identity across devices and key changes](./nips/identity-continuity.md) — a draft for pairing devices and recognizing a contact after key loss. Verify signed claims with [TypeScript](./ts/src/identityAttestations.ts) or [Rust](./rust/crates/nostr-identity/src/attestations.rs).
- [Posting and following across Nostr clients](./guides/nostr-compatibility.md) — a proposal for signing once and syncing follow changes.
- [Keeping an attested identity graph in memory](./guides/attested-identity-graph.md) — a proposed companion to the existing key-based web of trust.
- [Multi-admin Nostr groups](./rust/crates/nostr-groups/README.md) with optional private key distribution in Rust and TypeScript.
- [TypeScript](./ts/README.md) and [Rust](./rust/README.md) — setup, APIs, ranking/builders, and server ops.
- [Web app (iris-graph)](https://github.com/mmalmi/iris-graph), [TS server](./ts/server/README.md), [bootstrap snapshot](./ts/README.md#published-bootstrap-snapshot), and [Hashtree snapshot publication](./rust/crates/nostr-social-graph-server/SNAPSHOT_PUBLICATION.md).
- [Private contact memory](./guides/private-contact-memory.md), [Fact events](./nips/fact-events.md), and [Experiments](./docs/EXPERIMENTS.md).

Main development: [decentralized git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/nostr-social-graph) · [Ask DeepWiki](https://deepwiki.com/mmalmi/nostr-social-graph).
