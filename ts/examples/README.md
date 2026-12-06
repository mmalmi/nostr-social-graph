# Social graph demo

Explore follow distances, mute relationships, and an interactive 3D/2D WebGL network graph at [graph.iris.to](https://graph.iris.to).

## Architecture

- **Web Worker CSR graph engine** (`src/worker/compactGraph.ts`): decodes v2–v5 binary snapshots directly into compact TypedArray CSR structures with flat `Int32Array` distance tables, keeping UI interaction non-blocking even on the full 363k-user / 17.4M-edge Nostr graph.
- **3D/2D WebGL visualizer** (`src/cards/NetworkGraph.tsx`, `src/graph/webglRenderer.ts`, `src/graph/layoutWorker.ts`): adapted and optimized from the original `irislib/iris-messenger` `NetworkGraph.tsx`, running Barnes-Hut force-directed layout in a dedicated Web Worker and rendering nodes, edges, and directional flow particles in three WebGL draw calls.
- **Graph datasets**: ships an expanded binary v5 snapshot (`public/social-graph-expanded.bin`, 120k users / ~1M edges) generated via `pnpm --filter nostr-social-graph exec tsx scripts/refreshExamplesExpandedGraph.ts`, plus one-click loading of the full live signed Hashtree snapshot (`social-graph-v4.bin` and `profile-data.json`).

## Data

Applications can read the signed graph, mobile projections and public profile
files directly from the [named Hashtree snapshot](../PUBLIC_GRAPH_SYNC.md#snapshot-and-local-data-rules).
The [checksum-pinned bootstrap](../README.md#published-bootstrap-snapshot) is also
available with the library. See the [server guide](../server/README.md) to run
your own crawler.

## Profile search index

The demo can search indexes with legacy 32-byte keys and versioned 33-byte keys.
New index writes use versioned CHK keys. Upgrade readers before publishing an updated index.

To point the examples search at a hashtree index, set `VITE_PROFILE_SEARCH_INDEX=nhash1qqsgm4ex4d4dxgz39hj6q7t7ax7u4k57gp2zkjuxtfga7wpw6dy6xpg9yqu6y09zecw9hzettkaulu928dt58ndt0h2exw6qg5kxyrprucz0cukym2c` (and optionally `VITE_BLOSSOM_SERVERS=url1,url2`).
To publish the profile search index to Blossom, run `BLOSSOM_NSEC=... pnpm publish-profile-index`.

## Hashtree release

To test, build, verify through a fresh native Iris Drive profile, and publish the web app to the `graph` Hashtree tree:

```sh
IRIS_NATIVE_RELEASE_GATE=/path/to/iris-apps/scripts/native-release-gate.mjs \
  IRIS_DRIVE_BIN=/path/to/idrive \
  pnpm run release:hashtree
```

Use `--dry-run` to preview the release plan without executing it.

[Back to the overview](../../README.md)
