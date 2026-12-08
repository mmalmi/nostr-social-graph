import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SocialGraph } from "../src/SocialGraph.js";
import { openGraphSnapshot } from "../src/hashtreeSnapshot.js";
import { buildGraphUsers } from "../src/ranking.js";

const DEFAULT_ROOT = "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";
const USER_BUDGET = 120_000;
const EDGE_BUDGET = 1_000_000;
const PER_AUTHOR = 64;

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  const [localFullPath, localMobilePath] = process.argv.slice(2);
  assert.equal(Boolean(localFullPath), Boolean(localMobilePath), "Pass both local full/mobile paths or neither");

  const snap = await openGraphSnapshot();
  const root = snap.manifest.root || DEFAULT_ROOT;
  const fullBytes = localFullPath
    ? new Uint8Array(await readFile(localFullPath))
    : await snap.readFile("social-graph-v4.bin", { prefetch: 6 });
  const mobileBytes = localMobilePath
    ? new Uint8Array(await readFile(localMobilePath))
    : await snap.readFile("mobile.bin", { prefetch: 6 });

  const full = await SocialGraph.fromBinary(root, fullBytes);
  const mobile = await SocialGraph.fromBinary(root, mobileBytes);

  const source = full.getInternalData();
  const expanded = mobile.getInternalData();
  const ppr = buildGraphUsers(full, { mode: "ppr" });
  const allowed = new Set(ppr.users);
  const bridges = full.getNonPropagatingBridges();

  const frontier: string[] = [];
  for (const d of Object.keys(mobile.size().sizeByDistance).map(Number).sort((a, b) => a - b)) {
    frontier.push(...mobile.getUsersByFollowDistance(d));
  }
  const reached = new Set(frontier);
  let edges = mobile.size().follows + mobile.size().mutes;
  const newEdges = new Map<string, number>();

  for (const discovering of [true, false]) {
    for (let i = 0; i < frontier.length && edges < EDGE_BUDGET; i++) {
      if (discovering && reached.size >= USER_BUDGET) break;
      const author = frontier[i]!;
      if (!source.ids.has(author) || !allowed.has(author) || (author !== root && bridges.has(author))) continue;
      const revision = full.getListRevision(author, 3);
      const current = mobile.getListRevision(author, 3);
      if (!revision || current?.complete || (current && current.id !== revision.id)) continue;
      const targets = source.followedByUser.get(source.ids.id(author));
      if (!targets?.size) continue;
      let added = newEdges.get(author) ?? 0;
      const owner = expanded.ids.id(author);
      for (const targetId of targets) {
        if (edges >= EDGE_BUDGET || added >= PER_AUTHOR || (discovering && reached.size >= USER_BUDGET)) break;
        const key = source.str(targetId);
        if (key === author || !allowed.has(key) || reached.has(key) === discovering || mobile.isFollowing(author, key)) continue;
        mobile.addFollower(author, key);
        if (!reached.has(key)) {
          reached.add(key);
          frontier.push(key);
        }
        added++;
        edges++;
      }
      if (!added) continue;
      newEdges.set(author, added);
      expanded.followListCreatedAt.set(owner, revision.created_at);
      expanded.listRevisions.set("3:" + author, {
        ...revision,
        complete: revision.complete && expanded.followedByUser.get(owner)?.size === targets.size,
      });
    }
  }

  const v5Bytes = await mobile.toBinary(undefined, undefined, undefined, undefined, 5);
  const hash = sha256Hex(v5Bytes);
  const verified = await SocialGraph.fromBinary(root, v5Bytes);
  const stats = verified.size();
  assert.ok(stats.users >= 100_000, `Expected >= 100k users, got ${stats.users}`);
  assert.ok(stats.follows >= 500_000, `Expected >= 500k follows, got ${stats.follows}`);

  const scriptDir = fileURLToPath(new URL(".", import.meta.url));
  const examplesPublicDir = resolve(scriptDir, "../examples/public");
  const metaPath = resolve(scriptDir, "../examples/src/utils/expandedGraphMeta.json");
  await mkdir(examplesPublicDir, { recursive: true });
  const filename = "social-graph-expanded.bin";
  await writeFile(resolve(examplesPublicDir, filename), v5Bytes);

  const fullStats = full.size();
  let fullProfiles = snap.manifest.stats?.profiles;
  if (fullProfiles === undefined) {
    try {
      const profileBytes = await snap.readFile("profile-data.json", { prefetch: 6 });
      fullProfiles = (JSON.parse(new TextDecoder().decode(profileBytes)) as unknown[]).length;
    } catch {
      fullProfiles = undefined;
    }
  }

  const meta = {
    filename,
    formatVersion: 5,
    root,
    sha256: hash,
    bytes: v5Bytes.length,
    users: stats.users,
    identities: verified.getInternalData().ids.size,
    follows: stats.follows,
    mutes: stats.mutes,
    sizeByDistance: stats.sizeByDistance,
    graphCompletedAt: snap.manifest.graph_completed_at,
    sourceEventId: snap.eventId,
    sourceDirectoryHash: snap.directoryHash,
    fullSnapshotBytes: snap.manifest.files["social-graph-v4.bin"].size,
    fullProfileDataBytes: snap.manifest.files["profile-data.json"].size,
    fullUsers: snap.manifest.stats?.users ?? fullStats.users,
    fullFollows: snap.manifest.stats?.follows ?? fullStats.follows,
    ...(fullProfiles !== undefined ? { fullProfiles } : {}),
  };
  await writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n");
  console.log(JSON.stringify(meta, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
