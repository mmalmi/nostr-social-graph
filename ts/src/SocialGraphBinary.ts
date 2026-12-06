import { canonicalizeGraphNodes } from './SocialGraphAliases.js';
import { canonicalNodeId, UniqueIds } from './UniqueIds.js';
import { SocialGraph, addCompactEdge, CompactEdgeEntry } from './SocialGraph.js';
import { isValidPubKey } from './utils.js';

export const BINARY_FORMAT_VERSION = 4;
export const BINARY_FORMAT_VERSION_V5 = 5;
const BINARY_FORMAT_VERSION_V2 = 2;
const BINARY_NODE_ID_PUBKEY = 0;
const BINARY_NODE_ID_UUID = 1;
const BINARY_NODE_ID_STRING = 2;
const CHUNK_SIZE = 16 * 1024;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

const byteHex = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
const hexNibble = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) hexNibble[48 + i] = i;
for (let i = 0; i < 6; i++) hexNibble[65 + i] = hexNibble[97 + i] = 10 + i;

function hex32(b: Uint8Array, s: number): string {
  return (
    byteHex[b[s]] + byteHex[b[s + 1]] + byteHex[b[s + 2]] + byteHex[b[s + 3]] +
    byteHex[b[s + 4]] + byteHex[b[s + 5]] + byteHex[b[s + 6]] + byteHex[b[s + 7]] +
    byteHex[b[s + 8]] + byteHex[b[s + 9]] + byteHex[b[s + 10]] + byteHex[b[s + 11]] +
    byteHex[b[s + 12]] + byteHex[b[s + 13]] + byteHex[b[s + 14]] + byteHex[b[s + 15]] +
    byteHex[b[s + 16]] + byteHex[b[s + 17]] + byteHex[b[s + 18]] + byteHex[b[s + 19]] +
    byteHex[b[s + 20]] + byteHex[b[s + 21]] + byteHex[b[s + 22]] + byteHex[b[s + 23]] +
    byteHex[b[s + 24]] + byteHex[b[s + 25]] + byteHex[b[s + 26]] + byteHex[b[s + 27]] +
    byteHex[b[s + 28]] + byteHex[b[s + 29]] + byteHex[b[s + 30]] + byteHex[b[s + 31]]
  );
}

function uuidAt(b: Uint8Array, s: number): string {
  return (
    byteHex[b[s]] + byteHex[b[s + 1]] + byteHex[b[s + 2]] + byteHex[b[s + 3]] + '-' +
    byteHex[b[s + 4]] + byteHex[b[s + 5]] + '-' +
    byteHex[b[s + 6]] + byteHex[b[s + 7]] + '-' +
    byteHex[b[s + 8]] + byteHex[b[s + 9]] + '-' +
    byteHex[b[s + 10]] + byteHex[b[s + 11]] + byteHex[b[s + 12]] + byteHex[b[s + 13]] + byteHex[b[s + 14]] + byteHex[b[s + 15]]
  );
}

function buildDenseReverseFromCounts(
  forward: Map<number, Set<number>>,
  reverse: Map<number, CompactEdgeEntry>,
  deg: Int32Array,
  totalNodes: number,
): void {
  const buckets: (number | number[] | undefined)[] = new Array(totalNodes);
  for (let i = 0; i < totalNodes; i++) {
    if (deg[i] > 1) buckets[i] = [];
  }
  for (const [owner, targets] of forward) {
    for (const target of targets) {
      const b = buckets[target];
      if (b === undefined) buckets[target] = owner;
      else (b as number[]).push(owner);
    }
  }
  for (let i = 0; i < totalNodes; i++) {
    const b = buckets[i];
    if (b === undefined) continue;
    if (typeof b === 'number') reverse.set(i, b);
    else if (b.length === 1) reverse.set(i, b[0]);
    else if (b.length > 1) reverse.set(i, new Set(b));
  }
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const diff = a[i] - b[i];
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

interface BinaryPlan {
  usedIds: Iterable<number>;
  usedIdCount: number;
  followEdgeCount: Map<number, number>;
  muteEdgeCount: Map<number, number>;
  followOwners: number[];
  muteOwners: number[];
}

function planBudget(
  graph: SocialGraph,
  maxNodes?: number,
  maxEdges?: number,
  maxDistance?: number,
  maxEdgesPerNode?: number
): BinaryPlan {
  const usedIds = new Set<number>();
  const followEdgeCount = new Map<number, number>();
  const muteEdgeCount = new Map<number, number>();
  const graphAny = graph as any;
  const followedByUser: Map<number, Set<number>> = graphAny.followedByUser;
  const mutedByUser: Map<number, Set<number>> = graphAny.mutedByUser;
  const followListCreatedAt: Map<number, number> = graphAny.followListCreatedAt;
  const muteListCreatedAt: Map<number, number> = graphAny.muteListCreatedAt;
  const ids: UniqueIds = graphAny.ids;
  const edgeTypes = [
    [followedByUser, followEdgeCount],
    [mutedByUser, muteEdgeCount],
  ] as const;
  const usersByFollowDistance = graphAny.usersByFollowDistance as Map<number, Set<number>>;
  const followDistances = graphAny.followDistanceByUser;
  const distances = Array.from(usersByFollowDistance.keys()).sort((a, b) => a - b);
  let edgeCount = 0;

  // Select edges in distance, owner, then follow/mute order. Stop before scanning
  // the rest of the graph once the export budget is exhausted.
  budget: for (const distance of distances) {
    if (maxDistance !== undefined && distance > maxDistance) break;
    owners: for (const owner of usersByFollowDistance.get(distance)!) {
      let ownerEdgeCount = 0;
      const ownerValid = ids.hasId(owner);
      for (const [edgesByOwner, counts] of edgeTypes) {
        const targets = edgesByOwner.get(owner);
        if (!targets) continue;
        for (const target of targets) {
          if (maxEdges && edgeCount >= maxEdges) break budget;
          if (maxEdgesPerNode && ownerEdgeCount >= maxEdgesPerNode) continue owners;
          ownerEdgeCount++;

          if (!ownerValid || !ids.hasId(target)) {
            console.warn(`Skipping edge with invalid ID: owner=${owner}, target=${target}`);
            continue;
          }

          if (maxNodes) {
            const newNodesCount = Number(!usedIds.has(owner)) + Number(!usedIds.has(target));
            if (usedIds.size + newNodesCount > maxNodes) break budget;
          }

          usedIds.add(owner);
          usedIds.add(target);
          edgeCount++;
          counts.set(owner, (counts.get(owner) ?? 0) + 1);
        }
      }
    }
  }

  // Empty lists are facts too. Keep them for retained, in-range owners (and
  // an isolated root), without calling a truncated nonempty list empty.
  const rootId = ids.id(graph.getRoot());
  const candidates = usedIds.has(rootId) ? Array.from(usedIds) : [...usedIds, rootId];
  for (const owner of candidates) {
    const distance = followDistances.get(owner);
    if (distance === undefined || (maxDistance !== undefined && distance > maxDistance)) continue;
    if (!usedIds.has(owner) && maxNodes && usedIds.size >= maxNodes) continue;
    for (const [lists, timestamps, counts] of [
      [followedByUser, followListCreatedAt, followEdgeCount],
      [mutedByUser, muteListCreatedAt, muteEdgeCount],
    ] as const) {
      if (!lists.get(owner)?.size && (lists.has(owner) || timestamps.has(owner))) {
        usedIds.add(owner);
        counts.set(owner, 0);
      }
    }
  }

  return {
    usedIds,
    usedIdCount: usedIds.size,
    followEdgeCount,
    muteEdgeCount,
    followOwners: Array.from(followEdgeCount.keys()),
    muteOwners: Array.from(muteEdgeCount.keys()),
  };
}

function planFull(graph: SocialGraph): BinaryPlan {
  const graphAny = graph as any;
  const ids: UniqueIds = graphAny.ids;
  const followedByUser: Map<number, Set<number>> = graphAny.followedByUser;
  const mutedByUser: Map<number, Set<number>> = graphAny.mutedByUser;
  const followListCreatedAt: Map<number, number> = graphAny.followListCreatedAt;
  const muteListCreatedAt: Map<number, number> = graphAny.muteListCreatedAt;
  const followEdgeCount = new Map<number, number>();
  const muteEdgeCount = new Map<number, number>();
  const followOwners: number[] = [];
  const muteOwners: number[] = [];

  if (ids.isDense) {
    const n = ids.denseLength;
    const seen = new Uint8Array(n);
    const usedList: number[] = [];
    let overflow: Set<number> | null = null;

    const mark = (id: number) => {
      if (id >= 0 && id < n) {
        if (!seen[id]) {
          seen[id] = 1;
          usedList.push(id);
        }
      } else {
        overflow ??= new Set();
        if (!overflow.has(id)) {
          overflow.add(id);
          usedList.push(id);
        }
      }
    };

    for (const [lists, timestamps, counts, owners] of [
      [followedByUser, followListCreatedAt, followEdgeCount, followOwners],
      [mutedByUser, muteListCreatedAt, muteEdgeCount, muteOwners],
    ] as const) {
      for (const [user, targets] of lists) {
        mark(user);
        counts.set(user, targets.size);
        owners.push(user);
        for (const target of targets) mark(target);
      }
      for (const user of timestamps.keys()) {
        if (!counts.has(user)) {
          mark(user);
          counts.set(user, 0);
          owners.push(user);
        }
      }
    }

    return {
      usedIds: usedList,
      usedIdCount: usedList.length,
      followEdgeCount,
      muteEdgeCount,
      followOwners,
      muteOwners,
    };
  }

  const usedIds = new Set<number>();
  for (const [lists, timestamps, counts, owners] of [
    [followedByUser, followListCreatedAt, followEdgeCount, followOwners],
    [mutedByUser, muteListCreatedAt, muteEdgeCount, muteOwners],
  ] as const) {
    for (const [user, targets] of lists) {
      usedIds.add(user);
      counts.set(user, targets.size);
      owners.push(user);
      for (const target of targets) usedIds.add(target);
    }
    // A first empty event can have a timestamp without an adjacency row.
    for (const user of timestamps.keys()) {
      if (!counts.has(user)) {
        usedIds.add(user);
        counts.set(user, 0);
        owners.push(user);
      }
    }
  }

  return {
    usedIds,
    usedIdCount: usedIds.size,
    followEdgeCount,
    muteEdgeCount,
    followOwners,
    muteOwners,
  };
}

function* encodeBinaryChunks(
  graph: SocialGraph,
  maxNodes?: number,
  maxEdges?: number,
  maxDistance?: number,
  maxEdgesPerNode?: number,
  version: 3 | 4 | 5 = BINARY_FORMAT_VERSION
): Generator<Uint8Array> {
  if (version !== 3 && version !== BINARY_FORMAT_VERSION && version !== BINARY_FORMAT_VERSION_V5) {
    throw new Error(`Invalid binary version: ${version}`);
  }
  const graphAny = graph as any;
  const ids: UniqueIds = graphAny.ids;
  const followedByUser: Map<number, Set<number>> = graphAny.followedByUser;
  const mutedByUser: Map<number, Set<number>> = graphAny.mutedByUser;
  const followListCreatedAt: Map<number, number> = graphAny.followListCreatedAt;
  const muteListCreatedAt: Map<number, number> = graphAny.muteListCreatedAt;
  const listRevisions: Map<string, { id: string; created_at: number; complete: boolean }> = graphAny.listRevisions;

  const plan = (maxNodes !== undefined || maxEdges !== undefined || maxDistance !== undefined || maxEdgesPerNode !== undefined)
    ? planBudget(graph, maxNodes, maxEdges, maxDistance, maxEdgesPerNode)
    : planFull(graph);

  let buf = new Uint8Array(CHUNK_SIZE);
  let pos = 0;
  const pending: Uint8Array[] = [];

  const flush = () => {
    if (pos === 0) return;
    pending.push(buf.subarray(0, pos));
    buf = new Uint8Array(CHUNK_SIZE);
    pos = 0;
  };

  const writeByte = (b: number) => {
    if (pos >= CHUNK_SIZE) flush();
    buf[pos++] = b;
  };

  const writeBytes = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length) {
      const avail = CHUNK_SIZE - pos;
      if (avail === 0) { flush(); continue; }
      const len = Math.min(avail, bytes.length - i);
      buf.set(bytes.subarray(i, i + len), pos);
      pos += len;
      i += len;
    }
  };

  const writeHex = (hex: string, skipDashes = false) => {
    const byteLen = skipDashes ? 16 : (hex.length >> 1);
    if (!skipDashes && pos + byteLen <= CHUNK_SIZE) {
      for (let i = 0; i < hex.length; i += 2) {
        const hi = hexNibble[hex.charCodeAt(i)];
        const lo = hexNibble[hex.charCodeAt(i + 1)];
        if ((hi | lo) < 0) throw new Error(`Invalid hex string: ${hex}`);
        buf[pos++] = (hi << 4) | lo;
      }
      return;
    }
    for (let i = 0; i < hex.length; ) {
      if (skipDashes && hex.charCodeAt(i) === 45) { i++; continue; }
      const hi = hexNibble[hex.charCodeAt(i)];
      const lo = hexNibble[hex.charCodeAt(i + 1)];
      if ((hi | lo) < 0) throw new Error(`Invalid hex string: ${hex}`);
      writeByte((hi << 4) | lo);
      i += 2;
    }
  };

  const writeVar = (v: number) => {
    let n = v >>> 0;
    if (n < 0x80 && pos < CHUNK_SIZE) { buf[pos++] = n; return; }
    while (n >= 0x80) {
      writeByte((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    writeByte(n);
  };

  const hasRevisions = listRevisions.size > 0;
  const writeRevision = (owner: number, kindPrefix: string, ts: number, limit: number, outs: Set<number> | undefined) => {
    if (!hasRevisions) {
      writeByte(0);
      return;
    }
    const ownerStr = ids.getStr(owner);
    const revision = ownerStr ? listRevisions.get(kindPrefix + ownerStr) : undefined;
    if (!revision || revision.created_at !== ts) {
      writeByte(0);
    } else {
      writeByte(revision.complete && limit === (outs?.size ?? 0) ? 2 : 1);
      writeHex(revision.id);
    }
  };

  if (version === BINARY_FORMAT_VERSION_V5) {
    // Count reference frequency across all exported lists so high-degree hubs
    // receive the lowest dense IDs, shrinking sorted target gap-deltas.
    const denseLen = ids.isDense ? ids.denseLength : 0;
    const denseFreq = denseLen > 0 ? new Int32Array(denseLen) : null;
    let sparseFreq = denseFreq === null ? new Map<number, number>() : null;

    for (const [counts, lists] of [
      [plan.followEdgeCount, followedByUser],
      [plan.muteEdgeCount, mutedByUser],
    ] as const) {
      for (const [owner, limit] of counts) {
        if (denseFreq !== null && owner >= 0 && owner < denseLen) denseFreq[owner]++;
        else {
          sparseFreq ??= new Map();
          sparseFreq.set(owner, (sparseFreq.get(owner) ?? 0) + 1);
        }
        if (limit > 0) {
          const outs = lists.get(owner);
          if (outs) {
            if (denseFreq !== null) {
              if (limit >= outs.size) {
                for (const t of outs) {
                  if (t >= 0 && t < denseLen) denseFreq[t]++;
                  else {
                    sparseFreq ??= new Map();
                    sparseFreq.set(t, (sparseFreq.get(t) ?? 0) + 1);
                  }
                }
              } else {
                let emitted = 0;
                for (const t of outs) {
                  if (t >= 0 && t < denseLen) denseFreq[t]++;
                  else {
                    sparseFreq ??= new Map();
                    sparseFreq.set(t, (sparseFreq.get(t) ?? 0) + 1);
                  }
                  if (++emitted >= limit) break;
                }
              }
            } else {
              let emitted = 0;
              for (const t of outs) {
                sparseFreq!.set(t, (sparseFreq!.get(t) ?? 0) + 1);
                if (++emitted >= limit) break;
              }
            }
          }
        }
      }
    }

    const pubkeys: Array<[number, number, string]> = [];
    const uuids: Array<[number, number, string]> = [];
    const strings: Array<[number, number, Uint8Array]> = [];
    const denseStrs = ids.denseStrings;
    for (const id of plan.usedIds) {
      const value = denseStrs !== null ? denseStrs[id] : ids.getStr(id);
      if (!value) throw new Error('pub: invalid id ' + id);
      const f = denseFreq !== null && id >= 0 && id < denseLen ? denseFreq[id] : (sparseFreq?.get(id) ?? 0);
      if (value.length === 64 && isValidPubKey(value)) {
        pubkeys.push([id, f, value]);
      } else if (value.length === 36 && uuidPattern.test(value)) {
        uuids.push([id, f, value]);
      } else {
        strings.push([id, f, textEncoder.encode(value)]);
      }
    }
    pubkeys.sort((a, b) => (b[1] - a[1]) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
    uuids.sort((a, b) => (b[1] - a[1]) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
    strings.sort((a, b) => (b[1] - a[1]) || compareBytes(a[2], b[2]));

    const totalExported = pubkeys.length + uuids.length + strings.length;
    const denseOldToNew = denseLen > 0 ? new Int32Array(denseLen).fill(-1) : null;
    const sparseOldToNew = denseOldToNew === null ? new Map<number, number>() : null;
    const newToOld = new Int32Array(totalExported);
    let nextId = 0;
    const assignNew = (oldId: number) => {
      const nId = nextId++;
      newToOld[nId] = oldId;
      if (denseOldToNew !== null && oldId >= 0 && oldId < denseLen) denseOldToNew[oldId] = nId;
      else sparseOldToNew!.set(oldId, nId);
    };
    for (let i = 0; i < pubkeys.length; i++) assignNew(pubkeys[i][0]);
    for (let i = 0; i < uuids.length; i++) assignNew(uuids[i][0]);
    for (let i = 0; i < strings.length; i++) assignNew(strings[i][0]);

    writeVar(BINARY_FORMAT_VERSION_V5);
    writeVar(pubkeys.length);
    for (let i = 0; i < pubkeys.length; i++) {
      writeHex(pubkeys[i][2]);
      if (pending.length) { yield* pending; pending.length = 0; }
    }
    writeVar(uuids.length);
    for (let i = 0; i < uuids.length; i++) {
      writeHex(uuids[i][2], true);
      if (pending.length) { yield* pending; pending.length = 0; }
    }
    writeVar(strings.length);
    for (let i = 0; i < strings.length; i++) {
      const encoded = strings[i][2];
      writeVar(encoded.length);
      writeBytes(encoded);
      if (pending.length) { yield* pending; pending.length = 0; }
    }

    let targetSortBuf = new Int32Array(256);
    const writeListsV5 = (
      owners: number[],
      kind: 3 | 10000,
      lists: Map<number, Set<number>>,
      timestamps: Map<number, number>,
      counts: Map<number, number>,
    ) => {
      const prefix = `${kind}:`;
      const ownerLen = owners.length;
      const sortedNewOwners = new Int32Array(ownerLen);
      if (denseOldToNew !== null) {
        for (let i = 0; i < ownerLen; i++) sortedNewOwners[i] = denseOldToNew[owners[i]];
      } else {
        for (let i = 0; i < ownerLen; i++) sortedNewOwners[i] = sparseOldToNew!.get(owners[i])!;
      }
      sortedNewOwners.sort();
      writeVar(ownerLen);
      let prevOwner = 0;
      for (let i = 0; i < ownerLen; i++) {
        const newOwner = sortedNewOwners[i];
        const oldOwner = newToOld[newOwner];
        writeVar(i === 0 ? newOwner : newOwner - prevOwner - 1);
        prevOwner = newOwner;
        const ts = timestamps.get(oldOwner) ?? 0;
        const limit = counts.get(oldOwner)!;
        const outs = lists.get(oldOwner);
        writeVar(ts);
        writeRevision(oldOwner, prefix, ts, limit, outs);
        writeVar(limit);
        if (outs && limit > 0) {
          if (limit > targetSortBuf.length) {
            let cap = targetSortBuf.length;
            while (cap < limit) cap *= 2;
            targetSortBuf = new Int32Array(cap);
          }
          let emitted = 0;
          if (denseOldToNew !== null) {
            for (const t of outs) {
              targetSortBuf[emitted++] = denseOldToNew[t];
              if (emitted >= limit) break;
            }
          } else {
            for (const t of outs) {
              targetSortBuf[emitted++] = sparseOldToNew!.get(t)!;
              if (emitted >= limit) break;
            }
          }
          const slice = targetSortBuf.subarray(0, emitted);
          slice.sort();
          let prevTarget = 0;
          for (let j = 0; j < emitted; j++) {
            const target = slice[j];
            writeVar(j === 0 ? target : target - prevTarget - 1);
            prevTarget = target;
          }
        }
      }
    };

    writeListsV5(plan.followOwners, 3, followedByUser, followListCreatedAt, plan.followEdgeCount);
    if (pending.length) { yield* pending; pending.length = 0; }
    writeListsV5(plan.muteOwners, 10000, mutedByUser, muteListCreatedAt, plan.muteEdgeCount);
    flush();
    if (pending.length) yield* pending;
    return;
  }

  // Header & uniqueIds (v3 / v4)
  writeVar(version);
  writeVar(plan.usedIdCount);
  const denseStrs = ids.denseStrings;
  for (const id of plan.usedIds) {
    const value = denseStrs !== null ? denseStrs[id] : ids.getStr(id);
    if (!value) throw new Error('pub: invalid id ' + id);
    writeVar(id);
    if (value.length === 64 && isValidPubKey(value)) {
      writeVar(BINARY_NODE_ID_PUBKEY);
      writeHex(value);
    } else if (value.length === 36 && uuidPattern.test(value)) {
      writeVar(BINARY_NODE_ID_UUID);
      writeHex(value, true);
    } else {
      const encoded = textEncoder.encode(value);
      writeVar(BINARY_NODE_ID_STRING);
      writeVar(encoded.length);
      writeBytes(encoded);
    }
    if (pending.length) { yield* pending; pending.length = 0; }
  }

  const writeLists = (
    owners: number[],
    kind: 3 | 10000,
    lists: Map<number, Set<number>>,
    timestamps: Map<number, number>,
    counts: Map<number, number>,
  ) => {
    const prefix = `${kind}:`;
    writeVar(owners.length);
    for (let i = 0; i < owners.length; i++) {
      const owner = owners[i];
      const ts = timestamps.get(owner) ?? 0;
      const limit = counts.get(owner)!;
      const outs = lists.get(owner);
      writeVar(owner);
      writeVar(ts);
      if (version >= 4) {
        writeRevision(owner, prefix, ts, limit, outs);
      }
      writeVar(limit);
      if (outs && limit > 0) {
        let emitted = 0;
        for (const t of outs) {
          writeVar(t);
          if (++emitted >= limit) break;
        }
      }
    }
  };

  writeLists(plan.followOwners, 3, followedByUser, followListCreatedAt, plan.followEdgeCount);
  if (pending.length) { yield* pending; pending.length = 0; }
  writeLists(plan.muteOwners, 10000, mutedByUser, muteListCreatedAt, plan.muteEdgeCount);
  flush();
  if (pending.length) yield* pending;
}

export async function* toBinaryChunks(
  graph: SocialGraph,
  maxNodes?: number,
  maxEdges?: number,
  maxDistance?: number,
  maxEdgesPerNode?: number,
  version: 3 | 4 | 5 = BINARY_FORMAT_VERSION
): AsyncGenerator<Uint8Array> {
  for (const chunk of encodeBinaryChunks(graph, maxNodes, maxEdges, maxDistance, maxEdgesPerNode, version)) {
    yield chunk;
  }
}

export async function toBinary(
  graph: SocialGraph,
  maxNodes?: number,
  maxEdges?: number,
  maxDistance?: number,
  maxEdgesPerNode?: number,
  version: 3 | 4 | 5 = BINARY_FORMAT_VERSION
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const c of encodeBinaryChunks(graph, maxNodes, maxEdges, maxDistance, maxEdgesPerNode, version)) {
    chunks.push(c);
    total += c.length;
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// Public mobile files accept bounded v4/v5 snapshots. Saved and imported
// graphs retain full backward compatibility across v2, v3, v4, and v5.
export async function fromBinary(root: string, data: Uint8Array, publicMobile = false): Promise<SocialGraph> {
  let offset = 0;
  const len = data.length;

  const readVar = (): number => {
    if (offset >= len) throw new Error('Unexpected end of binary data');
    const b0 = data[offset];
    if (b0 < 0x80) { offset++; return b0; }
    let value = 0;
    let multiplier = 1;
    for (let bytesRead = 1; bytesRead <= 8; bytesRead++) {
      if (offset + bytesRead > len) throw new Error('Unexpected end of binary data');
      const byte = data[offset + bytesRead - 1];
      value += (byte & 0x7f) * multiplier;
      if (!Number.isSafeInteger(value)) throw new Error('Binary integer exceeds safe range');
      if ((byte & 0x80) === 0) { offset += bytesRead; return value; }
      multiplier *= 128;
    }
    throw new Error('Invalid binary integer');
  };

  const skip = (n: number): number => {
    const start = offset;
    const end = start + n;
    if (end > len) throw new Error('Unexpected end of binary data');
    offset = end;
    return start;
  };

  const version = readVar();
  if (publicMobile && version !== BINARY_FORMAT_VERSION && version !== BINARY_FORMAT_VERSION_V5) {
    throw new Error('Invalid mobile graph binary version');
  }
  if (
    version !== BINARY_FORMAT_VERSION_V5 &&
    version !== BINARY_FORMAT_VERSION &&
    version !== 3 &&
    version !== BINARY_FORMAT_VERSION_V2
  ) {
    throw new Error(`Invalid binary version: ${version}`);
  }

  const graph = new SocialGraph(root);
  const graphAny = graph as any;
  const ids: UniqueIds = graphAny.ids;
  ids.clear();
  graphAny.followDistanceByUser.clear();
  graphAny.usersByFollowDistance.clear();
  graphAny.followedByUser.clear();
  graphAny.followersByUser.clear();
  graphAny.followListCreatedAt.clear();
  graphAny.mutedByUser.clear();
  graphAny.userMutedBy.clear();
  graphAny.muteListCreatedAt.clear();

  let edgesLeft = 180_000;

  if (version === BINARY_FORMAT_VERSION_V5) {
    const pubkeyCount = readVar();
    if (publicMobile && pubkeyCount > 30_000) throw new Error('Mobile graph node limit');
    if (pubkeyCount * 32 > len - offset) throw new Error('Unexpected end of binary data');
    for (let i = 0; i < pubkeyCount; i++) {
      const value = hex32(data, skip(32));
      if (!ids.pushDenseUnique(value)) {
        throw new Error(publicMobile ? 'Invalid mobile graph identities or discovery root' : 'Duplicate identity in v5 binary');
      }
    }

    const uuidCount = readVar();
    if (publicMobile && ids.size + uuidCount > 30_000) throw new Error('Mobile graph node limit');
    if (uuidCount * 16 > len - offset) throw new Error('Unexpected end of binary data');
    for (let i = 0; i < uuidCount; i++) {
      const value = uuidAt(data, skip(16));
      if (!ids.pushDenseUnique(value)) {
        throw new Error(publicMobile ? 'Invalid mobile graph identities or discovery root' : 'Duplicate identity in v5 binary');
      }
    }

    const stringCount = readVar();
    if (publicMobile && ids.size + stringCount > 30_000) throw new Error('Mobile graph node limit');
    for (let i = 0; i < stringCount; i++) {
      const strLen = readVar();
      const start = skip(strLen);
      const decoded = textDecoder.decode(data.subarray(start, start + strLen));
      if (!decoded || decoded.trim() === '') {
        throw new Error('Cannot store empty or whitespace-only strings');
      }
      if (!ids.pushDenseUnique(canonicalNodeId(decoded))) {
        throw new Error(publicMobile ? 'Invalid mobile graph identities or discovery root' : 'Duplicate identity in v5 binary');
      }
    }

    const totalNodes = ids.size;
    if (publicMobile && !ids.has(root)) {
      throw new Error('Invalid mobile graph identities or discovery root');
    }

    const listRevisions: Map<string, { id: string; created_at: number; complete: boolean }> = graphAny.listRevisions;
    const deg = new Int32Array(totalNodes);
    const readListsV5 = (
      kind: 3 | 10000,
      forward: Map<number, Set<number>>,
      reverse: Map<number, CompactEdgeEntry>,
      timestamps: Map<number, number>,
    ) => {
      const listsCount = readVar();
      if (listsCount > totalNodes) {
        throw new Error(publicMobile ? 'Mobile graph row limit' : 'Invalid v5 list count');
      }
      const prefix = `${kind}:`;
      let prevOwner = 0;
      for (let i = 0; i < listsCount; i++) {
        const delta = readVar();
        const owner = i === 0 ? delta : prevOwner + 1 + delta;
        if (owner >= totalNodes) {
          throw new Error(publicMobile ? 'Invalid mobile graph list' : 'pub: invalid id ' + owner);
        }
        prevOwner = owner;
        const timestamp = readVar();
        const flag = data[skip(1)];
        if (flag > 2) throw new Error('Invalid list revision flag');
        if (flag) {
          const revId = hex32(data, skip(32));
          listRevisions.set(prefix + ids.str(owner), { id: revId, created_at: timestamp, complete: flag === 2 });
        }
        const edgeCount = readVar();
        if (edgeCount > totalNodes) {
          throw new Error(publicMobile ? 'Mobile graph edge limit' : 'Invalid v5 edge count');
        }
        if (publicMobile) {
          edgesLeft -= edgeCount;
          if (edgesLeft < 0) throw new Error('Mobile graph edge limit');
        }
        if (edgeCount > 0) {
          const targets = new Set<number>();
          let prevTarget = 0;
          for (let j = 0; j < edgeCount; j++) {
            const tDelta = readVar();
            const target = j === 0 ? tDelta : prevTarget + 1 + tDelta;
            if (target >= totalNodes) {
              throw new Error(publicMobile ? 'Invalid mobile graph list' : 'pub: invalid id ' + target);
            }
            prevTarget = target;
            targets.add(target);
            deg[target]++;
          }
          forward.set(owner, targets);
        }
        timestamps.set(owner, timestamp);
      }
      if (forward.size > 0) {
        buildDenseReverseFromCounts(forward, reverse, deg, totalNodes);
      }
    };

    readListsV5(3, graphAny.followedByUser, graphAny.followersByUser, graphAny.followListCreatedAt);
    deg.fill(0);
    readListsV5(10000, graphAny.mutedByUser, graphAny.userMutedBy, graphAny.muteListCreatedAt);
    if (publicMobile && offset !== len) throw new Error('Unexpected trailing mobile graph data');

    root = canonicalNodeId(root);
    graphAny.root = ids.get(root) ?? ids.id(root);
    graph.recalculateFollowDistancesSync();
    return graph;
  }

  const idsCount = readVar();
  if (publicMobile && idsCount > 30_000) throw new Error('Mobile graph node limit');

  let rawUniqueIds: [string, number][] | null = null;
  let rawToDense: Map<number, number> | null = null;

  for (let i = 0; i < idsCount; i++) {
    let value: string;
    let id: number;
    if (version === BINARY_FORMAT_VERSION_V2) {
      value = hex32(data, skip(32));
      id = readVar();
    } else {
      id = readVar();
      const nodeIdType = readVar();
      if (nodeIdType === BINARY_NODE_ID_PUBKEY) {
        value = hex32(data, skip(32));
      } else if (nodeIdType === BINARY_NODE_ID_UUID) {
        value = uuidAt(data, skip(16));
      } else if (nodeIdType === BINARY_NODE_ID_STRING) {
        const strLen = readVar();
        const start = skip(strLen);
        const decoded = textDecoder.decode(data.subarray(start, start + strLen));
        if (!decoded || decoded.trim() === '') {
          throw new Error('Cannot store empty or whitespace-only strings');
        }
        value = canonicalNodeId(decoded);
      } else {
        throw new Error(`Invalid binary node id type: ${nodeIdType}`);
      }
    }

    if (rawUniqueIds !== null) {
      rawUniqueIds.push([value, id]);
      continue;
    }

    // Preserve exact numeric IDs when they fit in dense storage; compact to 0..N-1
    // only when a sparse legacy/crawler ID would force Map-backed storage.
    if (rawToDense === null && (id < 0 || id >= 1_000_000 || id > ids.denseLength + 1024)) {
      const existing: [number, string][] = [];
      for (const [eid, evalStr] of ids) existing.push([eid, evalStr]);
      ids.clear();
      rawToDense = new Map<number, number>();
      for (let k = 0; k < existing.length; k++) {
        const [eid, evalStr] = existing[k];
        ids.pushDenseUnique(evalStr);
        rawToDense.set(eid, k);
      }
    }

    if (rawToDense !== null) {
      const dupId = rawToDense.has(id);
      const denseId = ids.denseLength;
      if (dupId || !ids.pushDenseUnique(value)) {
        if (publicMobile) throw new Error('Invalid mobile graph identities or discovery root');
        rawUniqueIds = [];
        for (const [rawId, dId] of rawToDense) rawUniqueIds.push([ids.getStr(dId)!, rawId]);
        rawUniqueIds.push([value, id]);
      } else {
        rawToDense.set(id, denseId);
      }
    } else if (!ids.tryInsertUnique(id, value)) {
      if (publicMobile) throw new Error('Invalid mobile graph identities or discovery root');
      rawUniqueIds = [];
      for (const [eid, evalStr] of ids) rawUniqueIds.push([evalStr, eid]);
      rawUniqueIds.push([value, id]);
    }
  }

  if (publicMobile && !ids.has(root)) {
    throw new Error('Invalid mobile graph identities or discovery root');
  }

  if (!rawUniqueIds) {
    // Fast alias-free path: dense IDs in memory and 2-pass reverse-index builder.
    const listRevisions: Map<string, { id: string; created_at: number; complete: boolean }> = graphAny.listRevisions;
    const totalNodes = ids.denseLength;
    const deg = new Int32Array(totalNodes);

    const readListsDirect = (
      kind: 3 | 10000,
      forward: Map<number, Set<number>>,
      reverse: Map<number, CompactEdgeEntry>,
      timestamps: Map<number, number>,
    ) => {
      const listsCount = readVar();
      if (publicMobile && listsCount > idsCount) throw new Error('Mobile graph row limit');
      const prefix = `${kind}:`;

      for (let i = 0; i < listsCount; i++) {
        const rawOwner = readVar();
        const owner = rawToDense !== null ? rawToDense.get(rawOwner) : (ids.hasId(rawOwner) ? rawOwner : undefined);
        const timestamp = readVar();
        if (version >= 4) {
          const flag = data[skip(1)];
          if (flag > 2) throw new Error('Invalid list revision flag');
          if (flag) {
            const revId = hex32(data, skip(32));
            if (owner === undefined) throw new Error('pub: invalid id ' + rawOwner);
            listRevisions.set(prefix + ids.str(owner), { id: revId, created_at: timestamp, complete: flag === 2 });
          }
        }
        const edgeCount = readVar();
        if (publicMobile) {
          edgesLeft -= edgeCount;
          if (edgesLeft < 0) throw new Error('Mobile graph edge limit');
          if (owner === undefined || timestamps.has(owner)) throw new Error('Invalid mobile graph list');
        }
        if (owner === undefined) throw new Error('pub: invalid id ' + rawOwner);

        if (edgeCount > 0) {
          const targets = new Set<number>();
          for (let j = 0; j < edgeCount; j++) {
            const rawTarget = readVar();
            const target = rawToDense !== null ? rawToDense.get(rawTarget) : (ids.hasId(rawTarget) ? rawTarget : undefined);
            if (target === undefined) {
              throw new Error(publicMobile ? 'Invalid mobile graph list' : 'pub: invalid id ' + rawTarget);
            }
            if (publicMobile && targets.has(target)) {
              throw new Error('Invalid mobile graph list');
            }
            targets.add(target);
            deg[target]++;
          }
          forward.set(owner, targets);
        } else {
          forward.delete(owner);
        }
        timestamps.set(owner, timestamp);
      }
      if (forward.size > 0) {
        buildDenseReverseFromCounts(forward, reverse, deg, totalNodes);
      }
    };

    readListsDirect(3, graphAny.followedByUser, graphAny.followersByUser, graphAny.followListCreatedAt);
    deg.fill(0);
    readListsDirect(10000, graphAny.mutedByUser, graphAny.userMutedBy, graphAny.muteListCreatedAt);
    if (publicMobile && offset !== len) throw new Error('Unexpected trailing mobile graph data');

    root = canonicalNodeId(root);
    graphAny.root = ids.get(root) ?? ids.id(root);
    graph.recalculateFollowDistancesSync();
    return graph;
  }

  // Legacy aliased snapshot path: decode lists into tuples and repair aliases identically.
  const revisions: [number, number, string, number, boolean][] = [];
  const readListsRaw = (kind: 3 | 10000): [number, number[], number][] => {
    const listsCount = readVar();
    const lists: [number, number[], number][] = [];
    for (let i = 0; i < listsCount; i++) {
      const owner = readVar();
      const timestamp = readVar();
      if (version >= 4) {
        const flag = data[skip(1)];
        if (flag > 2) throw new Error('Invalid list revision flag');
        if (flag) revisions.push([owner, kind, hex32(data, skip(32)), timestamp, flag === 2]);
      }
      const edgeCount = readVar();
      const targets = new Array<number>(edgeCount);
      for (let j = 0; j < edgeCount; j++) targets[j] = readVar();
      lists.push([owner, targets, timestamp]);
    }
    return lists;
  };

  const followLists = readListsRaw(3);
  const muteLists = readListsRaw(10000);
  const canonical = canonicalizeGraphNodes(rawUniqueIds, followLists, muteLists, revisions);
  root = canonicalNodeId(root);

  ids.clear();
  for (const [value, id] of canonical.uniqueIds) {
    ids.tryInsertUnique(id, value);
  }

  for (const [user, kind, id, created_at, complete] of canonical.revisions) {
    graphAny.listRevisions.set(`${kind}:${ids.str(user)}`, { id, created_at, complete });
  }

  graphAny.root = ids.get(root) ?? ids.id(root);

  const populate = (
    lists: [number, number[], number][],
    forward: Map<number, Set<number>>,
    reverse: Map<number, CompactEdgeEntry>,
    timestamps: Map<number, number>,
  ) => {
    for (const [owner, targets, createdAt] of lists) {
      if (targets.length > 0) {
        const set = new Set(targets);
        forward.set(owner, set);
        for (const target of set) {
          addCompactEdge(reverse, target, owner, false);
        }
      }
      timestamps.set(owner, createdAt ?? 0);
    }
  };

  populate(canonical.followLists, graphAny.followedByUser, graphAny.followersByUser, graphAny.followListCreatedAt);
  populate(canonical.muteLists, graphAny.mutedByUser, graphAny.userMutedBy, graphAny.muteListCreatedAt);
  graph.recalculateFollowDistancesSync();
  return graph;
}

export async function fromBinaryStream(root: string, stream: ReadableStream<Uint8Array>): Promise<SocialGraph> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalLength += value.length;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  return await fromBinary(root, combined);
}
