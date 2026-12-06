// Compact CSR (Compressed Sparse Row) Social Graph engine backed by TypedArrays.
// Handles v2, v3, v4, and v5 nostr-social-graph binaries with ~9x lower memory
// and ~20x faster decode / ~40x faster BFS than JS Set<number> maps, plus a
// lightweight mutable overlay for live Nostr kind 3 / kind 10000 updates.

const BINARY_VERSION_V2 = 2;
const BINARY_VERSION_V3 = 3;
const BINARY_VERSION_V4 = 4;
const BINARY_VERSION_V5 = 5;

const NODE_TYPE_PUBKEY = 0;
const NODE_TYPE_UUID = 1;
const NODE_TYPE_STRING = 2;

const PUBKEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

const BYTE_HEX: string[] = Array.from({ length: 256 }, (_, b) =>
  b.toString(16).padStart(2, "0")
);
const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) HEX_NIBBLE[65 + i] = HEX_NIBBLE[97 + i] = 10 + i;

function hexAt(bytes: Uint8Array, start: number, len: number): string {
  let out = "";
  const end = start + len;
  let i = start;
  for (; i + 4 <= end; i += 4) {
    out +=
      BYTE_HEX[bytes[i]] +
      BYTE_HEX[bytes[i + 1]] +
      BYTE_HEX[bytes[i + 2]] +
      BYTE_HEX[bytes[i + 3]];
  }
  for (; i < end; i++) out += BYTE_HEX[bytes[i]];
  return out;
}

function uuidAt(bytes: Uint8Array, start: number): string {
  const h = hexAt(bytes, start, 16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function parseHex32(hex: string, out: Uint8Array): boolean {
  if (hex.length !== 64) return false;
  for (let i = 0; i < 32; i++) {
    const c1 = hex.charCodeAt(i * 2);
    const c2 = hex.charCodeAt(i * 2 + 1);
    if (c1 > 127 || c2 > 127) return false;
    const hi = HEX_NIBBLE[c1];
    const lo = HEX_NIBBLE[c2];
    if (hi < 0 || lo < 0) return false;
    out[i] = (hi << 4) | lo;
  }
  return true;
}

function hashPubkey32(buf: Uint8Array, off: number): number {
  // Nostr pubkeys are uniform 32-byte secp256k1 x-coords; mix first 12 bytes.
  let h = 0x811c9dc5;
  h = Math.imul(h ^ (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)), 0x01000193);
  h = Math.imul(h ^ (buf[off + 4] | (buf[off + 5] << 8) | (buf[off + 6] << 16) | (buf[off + 7] << 24)), 0x01000193);
  h = Math.imul(h ^ (buf[off + 8] | (buf[off + 9] << 8) | (buf[off + 10] << 16) | (buf[off + 11] << 24)), 0x01000193);
  h ^= h >>> 16;
  return h >>> 0;
}

function eqBytes32(a: Uint8Array, aOff: number, b: Uint8Array, bOff: number): boolean {
  for (let i = 0; i < 32; i++) {
    if (a[aOff + i] !== b[bOff + i]) return false;
  }
  return true;
}

function nextPow2(n: number): number {
  let p = 1024;
  while (p < n) p <<= 1;
  return p;
}

function binarySearchRange(arr: Uint32Array, start: number, end: number, target: number): boolean {
  let lo = start;
  let hi = end - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid];
    if (v === target) return true;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function sortAndDedupSlice(arr: Uint32Array, start: number, end: number): number {
  const count = end - start;
  if (count <= 1) return count;
  let sorted = true;
  let dup = false;
  for (let i = start + 1; i < end; i++) {
    const prev = arr[i - 1];
    const cur = arr[i];
    if (cur < prev) {
      sorted = false;
      break;
    }
    if (cur === prev) dup = true;
  }
  if (!sorted) {
    arr.subarray(start, end).sort();
    dup = true;
  }
  if (!dup) return count;
  let write = start + 1;
  for (let i = start + 1; i < end; i++) {
    if (arr[i] !== arr[write - 1]) {
      arr[write++] = arr[i];
    }
  }
  return write - start;
}

function writeVarint(out: number[], value: number): void {
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v & 0x7f);
}

export interface CompactGraphSize {
  users: number;
  totalIdentities: number;
  follows: number;
  mutes: number;
  sizeByDistance: Record<number, number>;
}

export interface NostrListEvent {
  kind: number;
  pubkey: string;
  created_at: number;
  tags: string[][];
}

export type ListChangeAction = "followed" | "unfollowed" | "muted" | "unmuted";

export interface ListEventDiff {
  kind: 3 | 10000;
  pubkey: string;
  created_at: number;
  /** Only populated when we had a previous list in the social graph AND exactly 1 user changed. */
  action?: ListChangeAction;
  targetPubKey?: string;
}

export type GraphDirection = "outbound" | "mutual" | "all";

export interface VisualSubgraphOptions {
  maxDistance: number;
  nodeLimit: number;
  direction: GraphDirection;
  focusPubKey?: string;
}

/**
 * Default overmute ratio threshold (matching iris-social / iris-client):
 * a user is overmuted when, at the closest follow distance from root with any
 * follower or muter opinion, `muters * threshold > followers` (or root mutes them directly).
 */
export const DEFAULT_OVERMUTE_THRESHOLD = 3;

export interface VisualSubgraphData {
  nodeCount: number;
  edgeCount: number;
  rootIndex: number;
  focusIndex: number;
  /** Compact node pubkey strings (only for the visible subgraph nodes). */
  pubKeys: string[];
  /** Overmuted/muted pubkeys excluded from the visual graph (used to drop spam in live stream). */
  overmutedPubKeys: string[];
  distances: Uint8Array;
  followerCounts: Uint32Array;
  followingCounts: Uint32Array;
  mutualFriendCounts: Uint32Array;
  /** Interleaved pairs [src0, dst0, src1, dst1, ...] referencing indices into pubKeys. */
  edges: Uint32Array;
  edgeDistances: Uint8Array;
  /** Bit flags: 1 = mutual edge. */
  edgeFlags: Uint8Array;
  userCountByDistance: number[];
}

const SCRATCH_32 = new Uint8Array(32);

export class CompactSocialGraph {
  private baseNodeCount: number;
  private pubkeyBytes: Uint8Array;
  private isPubkey: Uint8Array;
  private pubkeyTable: Int32Array;
  private pubkeyMask: number;
  private otherIdToStr = new Map<number, string>();
  private otherStrToId = new Map<string, number>();

  // Dynamically added IDs beyond baseNodeCount (live events / unseen roots).
  private extraStrs: string[] = [];
  private extraStrToId = new Map<string, number>();

  // Immutable base CSR (sorted ascending per owner/target).
  private followOffsets: Uint32Array;
  private followTargets: Uint32Array;
  private followerOffsets: Uint32Array;
  private followerSources: Uint32Array;

  private muteOffsets: Uint32Array;
  private muteTargets: Uint32Array;
  private muterOffsets: Uint32Array;
  private muterSources: Uint32Array;

  private followCreatedAt: Float64Array;
  private muteCreatedAt: Float64Array;
  private baseFollowCount: number;
  private baseMuteCount: number;

  // Lightweight mutable overlays for live kind-3 / kind-10000 events.
  private followOverlay = new Map<number, Uint32Array>();
  private followOverlayCreatedAt = new Map<number, number>();
  private addedFollowers = new Map<number, Set<number>>();
  private removedFollowers = new Map<number, Set<number>>();
  private followDelta = 0;

  private muteOverlay = new Map<number, Uint32Array>();
  private muteOverlayCreatedAt = new Map<number, number>();
  private addedMuters = new Map<number, Set<number>>();
  private removedMuters = new Map<number, Set<number>>();
  private muteDelta = 0;

  // Current root + BFS distance index.
  private rootId = 0;
  private distances: Int32Array = new Int32Array(0);
  private bfsOrder: Uint32Array = new Uint32Array(0);
  private reachableCount = 0;
  private distanceOffsets: Uint32Array = new Uint32Array(1);
  private maxDistance = 0;
  private rootFollowBits: Uint32Array = new Uint32Array(0);
  private rootMuteBits: Uint32Array = new Uint32Array(0);
  private overmutedBits: Uint32Array = new Uint32Array(0);
  private overmutedIds: number[] = [];
  private visibleCountByDistance: Uint32Array = new Uint32Array(0);
  private visibleReachableCount = 0;
  private includeOvermuted = false;

  private constructor(
    baseNodeCount: number,
    pubkeyBytes: Uint8Array,
    isPubkey: Uint8Array,
    pubkeyTable: Int32Array,
    otherIdToStr: Map<number, string>,
    otherStrToId: Map<string, number>,
    followOffsets: Uint32Array,
    followTargets: Uint32Array,
    followerOffsets: Uint32Array,
    followerSources: Uint32Array,
    muteOffsets: Uint32Array,
    muteTargets: Uint32Array,
    muterOffsets: Uint32Array,
    muterSources: Uint32Array,
    followCreatedAt: Float64Array,
    muteCreatedAt: Float64Array,
    root: string
  ) {
    this.baseNodeCount = baseNodeCount;
    this.pubkeyBytes = pubkeyBytes;
    this.isPubkey = isPubkey;
    this.pubkeyTable = pubkeyTable;
    this.pubkeyMask = pubkeyTable.length - 1;
    this.otherIdToStr = otherIdToStr;
    this.otherStrToId = otherStrToId;

    this.followOffsets = followOffsets;
    this.followTargets = followTargets;
    this.followerOffsets = followerOffsets;
    this.followerSources = followerSources;
    this.muteOffsets = muteOffsets;
    this.muteTargets = muteTargets;
    this.muterOffsets = muterOffsets;
    this.muterSources = muterSources;

    this.followCreatedAt = followCreatedAt;
    this.muteCreatedAt = muteCreatedAt;
    this.baseFollowCount = followTargets.length;
    this.baseMuteCount = muteTargets.length;

    this.rootId = this.getOrCreateId(root);
    this.recalculateDistances();
  }

  static empty(root: string): CompactSocialGraph {
    return new CompactSocialGraph(
      0,
      new Uint8Array(0),
      new Uint8Array(0),
      new Int32Array(1024).fill(-1),
      new Map(),
      new Map(),
      new Uint32Array(1),
      new Uint32Array(0),
      new Uint32Array(1),
      new Uint32Array(0),
      new Uint32Array(1),
      new Uint32Array(0),
      new Uint32Array(1),
      new Uint32Array(0),
      new Float64Array(0),
      new Float64Array(0),
      root
    );
  }

  static fromBinary(root: string, data: Uint8Array): CompactSocialGraph {
    const len = data.length;
    if (len === 0) return CompactSocialGraph.empty(root);
    let offset = 0;

    const readVar = (): number => {
      let result = 0;
      let shift = 0;
      while (true) {
        if (offset >= len) throw new Error("Unexpected end of binary data");
        const b = data[offset++];
        result |= (b & 0x7f) << shift;
        if (b < 0x80) return result >>> 0;
        shift += 7;
        if (shift >= 28) {
          let mul = 268435456;
          while (true) {
            if (offset >= len) throw new Error("Unexpected end of binary data");
            const b2 = data[offset++];
            result += (b2 & 0x7f) * mul;
            if (b2 < 0x80) return result;
            mul *= 128;
          }
        }
      }
    };

    const version = readVar();
    if (
      version !== BINARY_VERSION_V2 &&
      version !== BINARY_VERSION_V3 &&
      version !== BINARY_VERSION_V4 &&
      version !== BINARY_VERSION_V5
    ) {
      throw new Error(`Unsupported social graph binary version: ${version}`);
    }

    let nodeCount = 0;
    let pubkeyBytes: Uint8Array;
    let isPubkey: Uint8Array;
    let pubkeyTable: Int32Array;
    let pubkeyMask: number;
    const otherIdToStr = new Map<number, string>();
    const otherStrToId = new Map<string, number>();

    // Optional mapping from file raw IDs to dense [0..nodeCount) indices (v2/v3/v4).
    let rawDenseMap: Int32Array | null = null;
    let rawSparseMap: Map<number, number> | null = null;
    const mapRawId = (raw: number): number => {
      if (rawDenseMap === null) {
        return raw < nodeCount ? raw : -1;
      }
      if (raw >= 0 && raw < rawDenseMap.length) {
        const mapped = rawDenseMap[raw];
        if (mapped !== -1) return mapped;
      }
      return rawSparseMap?.get(raw) ?? -1;
    };

    const insertPubkeyHash = (table: Int32Array, mask: number, bytes: Uint8Array, id: number): number => {
      const off = id * 32;
      let slot = hashPubkey32(bytes, off) & mask;
      while (true) {
        const existing = table[slot];
        if (existing === -1) {
          table[slot] = id;
          return id;
        }
        if (eqBytes32(bytes, existing * 32, bytes, off)) {
          return existing;
        }
        slot = (slot + 1) & mask;
      }
    };

    if (version === BINARY_VERSION_V5) {
      const pubkeyCount = readVar();
      if (pubkeyCount * 32 > len - offset) throw new Error("Unexpected end of v5 pubkey data");
      const pubkeyStart = offset;
      offset += pubkeyCount * 32;

      const uuidCount = readVar();
      if (uuidCount * 16 > len - offset) throw new Error("Unexpected end of v5 uuid data");
      const uuidStart = offset;
      offset += uuidCount * 16;

      const stringCount = readVar();
      const strings: string[] = new Array(stringCount);
      for (let i = 0; i < stringCount; i++) {
        const sLen = readVar();
        if (offset + sLen > len) throw new Error("Unexpected end of v5 string data");
        strings[i] = textDecoder.decode(data.subarray(offset, offset + sLen));
        offset += sLen;
      }

      nodeCount = pubkeyCount + uuidCount + stringCount;
      pubkeyBytes = new Uint8Array(nodeCount * 32);
      isPubkey = new Uint8Array(nodeCount);
      pubkeyTable = new Int32Array(nextPow2(Math.max(512, pubkeyCount * 2))).fill(-1);
      pubkeyMask = pubkeyTable.length - 1;

      pubkeyBytes.set(data.subarray(pubkeyStart, pubkeyStart + pubkeyCount * 32), 0);
      isPubkey.fill(1, 0, pubkeyCount);
      for (let i = 0; i < pubkeyCount; i++) {
        insertPubkeyHash(pubkeyTable, pubkeyMask, pubkeyBytes, i);
      }
      for (let i = 0; i < uuidCount; i++) {
        const id = pubkeyCount + i;
        const val = uuidAt(data, uuidStart + i * 16);
        otherIdToStr.set(id, val);
        otherStrToId.set(val, id);
      }
      for (let i = 0; i < stringCount; i++) {
        const id = pubkeyCount + uuidCount + i;
        const val = strings[i];
        otherIdToStr.set(id, val);
        otherStrToId.set(val, id);
      }
    } else {
      const idsCount = readVar();
      pubkeyBytes = new Uint8Array(idsCount * 32);
      isPubkey = new Uint8Array(idsCount);
      pubkeyTable = new Int32Array(nextPow2(Math.max(512, idsCount * 2))).fill(-1);
      pubkeyMask = pubkeyTable.length - 1;

      rawDenseMap = new Int32Array(idsCount + 1024).fill(-1);
      let nextDenseId = 0;

      for (let i = 0; i < idsCount; i++) {
        let rawId: number;
        let nodeType: number;
        let strVal: string | null = null;
        let pubOff = -1;

        if (version === BINARY_VERSION_V2) {
          if (offset + 32 > len) throw new Error("Unexpected end of v2 pubkey data");
          pubOff = offset;
          offset += 32;
          rawId = readVar();
          nodeType = NODE_TYPE_PUBKEY;
        } else {
          rawId = readVar();
          nodeType = readVar();
          if (nodeType === NODE_TYPE_PUBKEY) {
            if (offset + 32 > len) throw new Error("Unexpected end of pubkey data");
            pubOff = offset;
            offset += 32;
          } else if (nodeType === NODE_TYPE_UUID) {
            if (offset + 16 > len) throw new Error("Unexpected end of uuid data");
            strVal = uuidAt(data, offset);
            offset += 16;
          } else if (nodeType === NODE_TYPE_STRING) {
            const sLen = readVar();
            if (offset + sLen > len) throw new Error("Unexpected end of string data");
            const decoded = textDecoder.decode(data.subarray(offset, offset + sLen));
            offset += sLen;
            if (PUBKEY_HEX_RE.test(decoded)) {
              const lower = decoded.toLowerCase();
              if (parseHex32(lower, SCRATCH_32)) {
                nodeType = NODE_TYPE_PUBKEY;
                pubOff = -2; // signal SCRATCH_32
              } else {
                strVal = decoded;
              }
            } else {
              strVal = decoded;
            }
          } else {
            throw new Error(`Invalid node id type: ${nodeType}`);
          }
        }

        let mappedId: number;
        if (nodeType === NODE_TYPE_PUBKEY) {
          const destOff = nextDenseId * 32;
          if (pubOff === -2) {
            pubkeyBytes.set(SCRATCH_32, destOff);
          } else {
            pubkeyBytes.set(data.subarray(pubOff, pubOff + 32), destOff);
          }
          const existing = insertPubkeyHash(pubkeyTable, pubkeyMask, pubkeyBytes, nextDenseId);
          if (existing === nextDenseId) {
            isPubkey[nextDenseId] = 1;
            mappedId = nextDenseId++;
          } else {
            mappedId = existing;
          }
        } else {
          const val = strVal!;
          const existing = otherStrToId.get(val);
          if (existing !== undefined) {
            mappedId = existing;
          } else {
            mappedId = nextDenseId++;
            otherIdToStr.set(mappedId, val);
            otherStrToId.set(val, mappedId);
          }
        }

        if (rawId >= 0 && rawId < rawDenseMap.length) {
          rawDenseMap[rawId] = mappedId;
        } else {
          if (!rawSparseMap) rawSparseMap = new Map();
          rawSparseMap.set(rawId, mappedId);
        }
      }

      nodeCount = nextDenseId;
      if (nodeCount < idsCount) {
        pubkeyBytes = pubkeyBytes.subarray(0, nodeCount * 32);
        isPubkey = isPubkey.subarray(0, nodeCount);
      }
    }

    const followCreatedAt = new Float64Array(nodeCount);
    const muteCreatedAt = new Float64Array(nodeCount);

    // Generic two-pass CSR reader for both follow lists and mute lists.
    const readEdgeSection = (
      createdAtArr: Float64Array
    ): {
      fwdOffsets: Uint32Array;
      fwdTargets: Uint32Array;
      revOffsets: Uint32Array;
      revSources: Uint32Array;
    } => {
      if (offset >= len) {
        return {
          fwdOffsets: new Uint32Array(nodeCount + 1),
          fwdTargets: new Uint32Array(0),
          revOffsets: new Uint32Array(nodeCount + 1),
          revSources: new Uint32Array(0),
        };
      }

      const listsCount = readVar();
      const bodyStart = offset;
      const fwdDeg = new Uint32Array(nodeCount);
      const revDeg = new Uint32Array(nodeCount);
      let totalEdges = 0;

      // Pass 1: count exact degrees and record timestamps (handles duplicate/aliased owners).
      let prevOwner = 0;
      for (let i = 0; i < listsCount; i++) {
        let owner: number;
        if (version === BINARY_VERSION_V5) {
          const delta = readVar();
          owner = i === 0 ? delta : prevOwner + 1 + delta;
          prevOwner = owner;
        } else {
          owner = mapRawId(readVar());
        }
        const ts = readVar();
        if (version >= BINARY_VERSION_V4) {
          const flag = data[offset++];
          if (flag > 2) throw new Error("Invalid list revision flag");
          if (flag) offset += 32;
        }
        const ec = readVar();
        const validOwner = owner >= 0 && owner < nodeCount;
        if (validOwner && ts >= createdAtArr[owner]) {
          createdAtArr[owner] = ts;
        }
        let prevTarget = 0;
        for (let j = 0; j < ec; j++) {
          let target: number;
          if (version === BINARY_VERSION_V5) {
            const tDelta = readVar();
            target = j === 0 ? tDelta : prevTarget + 1 + tDelta;
            prevTarget = target;
          } else {
            target = mapRawId(readVar());
          }
          if (validOwner && target >= 0 && target < nodeCount) {
            fwdDeg[owner]++;
            revDeg[target]++;
            totalEdges++;
          }
        }
      }
      const sectionEnd = offset;

      // Prefix sums.
      const fwdOffsets = new Uint32Array(nodeCount + 1);
      const revOffsets = new Uint32Array(nodeCount + 1);
      for (let i = 0; i < nodeCount; i++) {
        fwdOffsets[i + 1] = fwdOffsets[i] + fwdDeg[i];
        revOffsets[i + 1] = revOffsets[i] + revDeg[i];
      }

      const fwdTargets = new Uint32Array(totalEdges);
      const revSources = new Uint32Array(totalEdges);
      const fwdCursor = fwdOffsets.slice(0, nodeCount);
      const revCursor = revOffsets.slice(0, nodeCount);

      // Pass 2: populate CSR directly.
      offset = bodyStart;
      prevOwner = 0;
      for (let i = 0; i < listsCount; i++) {
        let owner: number;
        if (version === BINARY_VERSION_V5) {
          const delta = readVar();
          owner = i === 0 ? delta : prevOwner + 1 + delta;
          prevOwner = owner;
        } else {
          owner = mapRawId(readVar());
        }
        readVar(); // ts
        if (version >= BINARY_VERSION_V4) {
          const flag = data[offset++];
          if (flag) offset += 32;
        }
        const ec = readVar();
        const validOwner = owner >= 0 && owner < nodeCount;
        let prevTarget = 0;
        for (let j = 0; j < ec; j++) {
          let target: number;
          if (version === BINARY_VERSION_V5) {
            const tDelta = readVar();
            target = j === 0 ? tDelta : prevTarget + 1 + tDelta;
            prevTarget = target;
          } else {
            target = mapRawId(readVar());
          }
          if (validOwner && target >= 0 && target < nodeCount) {
            fwdTargets[fwdCursor[owner]++] = target;
            revSources[revCursor[target]++] = owner;
          }
        }
      }
      offset = sectionEnd;

      // Ensure every forward/reverse row is sorted ascending (v5 is already sorted!).
      if (version !== BINARY_VERSION_V5) {
        let hadDups = false;
        for (let i = 0; i < nodeCount; i++) {
          const s = fwdOffsets[i];
          const e = fwdOffsets[i + 1];
          if (e - s > 1) {
            const kept = sortAndDedupSlice(fwdTargets, s, e);
            if (kept < e - s) hadDups = true;
          }
        }
        for (let i = 0; i < nodeCount; i++) {
          const s = revOffsets[i];
          const e = revOffsets[i + 1];
          if (e - s > 1) {
            const kept = sortAndDedupSlice(revSources, s, e);
            if (kept < e - s) hadDups = true;
          }
        }
        // Note: alias-free snapshots have no duplicates; if any legacy file had duplicates,
        // compact them out cleanly.
        if (hadDups) {
          const compact = (offsets: Uint32Array, values: Uint32Array) => {
            const newOff = new Uint32Array(nodeCount + 1);
            let total = 0;
            for (let i = 0; i < nodeCount; i++) {
              const s = offsets[i];
              const e = offsets[i + 1];
              const kept = sortAndDedupSlice(values, s, e);
              newOff[i] = total;
              total += kept;
            }
            newOff[nodeCount] = total;
            const out = new Uint32Array(total);
            for (let i = 0; i < nodeCount; i++) {
              const lenRow = newOff[i + 1] - newOff[i];
              if (lenRow > 0) {
                out.set(values.subarray(offsets[i], offsets[i] + lenRow), newOff[i]);
              }
            }
            return { offsets: newOff, values: out };
          };
          const cf = compact(fwdOffsets, fwdTargets);
          const cr = compact(revOffsets, revSources);
          return {
            fwdOffsets: cf.offsets,
            fwdTargets: cf.values,
            revOffsets: cr.offsets,
            revSources: cr.values,
          };
        }
      }

      return { fwdOffsets, fwdTargets, revOffsets, revSources };
    };

    const follows = readEdgeSection(followCreatedAt);
    const mutes = readEdgeSection(muteCreatedAt);

    return new CompactSocialGraph(
      nodeCount,
      pubkeyBytes,
      isPubkey,
      pubkeyTable,
      otherIdToStr,
      otherStrToId,
      follows.fwdOffsets,
      follows.fwdTargets,
      follows.revOffsets,
      follows.revSources,
      mutes.fwdOffsets,
      mutes.fwdTargets,
      mutes.revOffsets,
      mutes.revSources,
      followCreatedAt,
      muteCreatedAt,
      root
    );
  }

  get totalNodeCount(): number {
    return this.baseNodeCount + this.extraStrs.length;
  }

  getRoot(): string {
    return this.strOf(this.rootId);
  }

  getRootId(): number {
    return this.rootId;
  }

  private canonicalize(str: string): string {
    return PUBKEY_HEX_RE.test(str) ? str.toLowerCase() : str;
  }

  idOf(str: string): number {
    const canon = this.canonicalize(str);
    if (canon.length === 64 && parseHex32(canon, SCRATCH_32)) {
      let slot = hashPubkey32(SCRATCH_32, 0) & this.pubkeyMask;
      while (true) {
        const candidate = this.pubkeyTable[slot];
        if (candidate === -1) break;
        if (eqBytes32(this.pubkeyBytes, candidate * 32, SCRATCH_32, 0)) {
          return candidate;
        }
        slot = (slot + 1) & this.pubkeyMask;
      }
    } else {
      const other = this.otherStrToId.get(canon);
      if (other !== undefined) return other;
    }
    const extra = this.extraStrToId.get(canon);
    return extra !== undefined ? extra : -1;
  }

  private getOrCreateId(str: string): number {
    const existing = this.idOf(str);
    if (existing !== -1) return existing;
    const canon = this.canonicalize(str);
    const id = this.baseNodeCount + this.extraStrs.length;
    this.extraStrs.push(canon);
    this.extraStrToId.set(canon, id);
    return id;
  }

  strOf(id: number): string {
    if (id < this.baseNodeCount) {
      if (this.isPubkey[id] === 1) {
        return hexAt(this.pubkeyBytes, id * 32, 32);
      }
      return this.otherIdToStr.get(id) ?? "";
    }
    return this.extraStrs[id - this.baseNodeCount] ?? "";
  }

  setRoot(root: string): number {
    const nextId = this.getOrCreateId(root);
    if (nextId === this.rootId && this.reachableCount > 0) {
      return 0;
    }
    this.rootId = nextId;
    return this.recalculateDistances();
  }

  recalculateDistances(): number {
    const t0 = performance.now();
    const total = this.totalNodeCount;
    const distances = new Int32Array(total).fill(-1);
    const queue = new Uint32Array(total);
    const hasOverlay = this.followOverlay.size > 0;
    const offsets: number[] = [0];

    let head = 0;
    let tail = 0;
    distances[this.rootId] = 0;
    queue[tail++] = this.rootId;

    let currentDist = 0;
    while (head < tail) {
      const u = queue[head++];
      const du = distances[u];
      while (du > currentDist) {
        offsets.push(head - 1);
        currentDist++;
      }
      const nextDist = du + 1;

      const over = hasOverlay ? this.followOverlay.get(u) : undefined;
      if (over !== undefined) {
        for (let i = 0; i < over.length; i++) {
          const v = over[i];
          if (distances[v] === -1) {
            distances[v] = nextDist;
            queue[tail++] = v;
          }
        }
      } else if (u < this.baseNodeCount) {
        const s = this.followOffsets[u];
        const e = this.followOffsets[u + 1];
        for (let p = s; p < e; p++) {
          const v = this.followTargets[p];
          if (distances[v] === -1) {
            distances[v] = nextDist;
            queue[tail++] = v;
          }
        }
      }
    }
    offsets.push(tail);

    this.distances = distances;
    this.bfsOrder = queue;
    this.reachableCount = tail;
    this.distanceOffsets = Uint32Array.from(offsets);
    this.maxDistance = Math.max(0, offsets.length - 2);

    // Build compact 1-bit-per-node lookup bitsets for root's direct follows and mutes.
    const bitWords = (total + 31) >>> 5;
    const followBits = new Uint32Array(bitWords);
    const muteBits = new Uint32Array(bitWords);
    this.forEachFollowedId(this.rootId, (v) => {
      followBits[v >>> 5] |= 1 << (v & 31);
    });
    this.forEachMutedId(this.rootId, (v) => {
      muteBits[v >>> 5] |= 1 << (v & 31);
    });
    this.rootFollowBits = followBits;
    this.rootMuteBits = muteBits;
    this.rebuildOvermutedCache();

    return performance.now() - t0;
  }

  private computeOvermutedById(id: number, threshold: number): boolean {
    if (id < 0 || id >= this.totalNodeCount || id === this.rootId) return false;
    if (this.mutedByCountById(id) === 0) return false;
    if (this.isMutingById(this.rootId, id)) return true;

    const distances = this.distances;
    const distLen = distances.length;
    let minDist = Infinity;
    let mutersAtMin = 0;

    this.forEachMuterId(id, (m) => {
      if (m === this.rootId) {
        minDist = -1;
        return;
      }
      if (minDist === -1) return;
      const d = m < distLen ? distances[m] : -1;
      if (d < 0) return;
      if (d < minDist) {
        minDist = d;
        mutersAtMin = 1;
      } else if (d === minDist) {
        mutersAtMin++;
      }
    });
    if (minDist === -1) return true;
    const maxFollowers = mutersAtMin * threshold;
    if (mutersAtMin === 0 || !(maxFollowers > 0)) return false;

    let overriddenByFollowers = false;
    let followersAtMin = 0;
    this.forEachFollowerId(id, (f) => {
      if (overriddenByFollowers) return;
      const d = f < distLen ? distances[f] : -1;
      if (d < 0) return;
      if (d < minDist) {
        overriddenByFollowers = true;
        return;
      }
      if (d === minDist && ++followersAtMin >= maxFollowers) {
        overriddenByFollowers = true;
      }
    });
    return !overriddenByFollowers;
  }

  private rebuildOvermutedCache(): void {
    const total = this.totalNodeCount;
    const bitWords = (total + 31) >>> 5;
    const bits = new Uint32Array(bitWords);
    const overmutedIds: number[] = [];

    const visByDist = new Uint32Array(this.maxDistance + 1);
    let visReachable = 0;
    for (let d = 0; d <= this.maxDistance; d++) {
      const c = this.distanceOffsets[d + 1] - this.distanceOffsets[d];
      visByDist[d] = c;
      visReachable += c;
    }

    const markIfOvermuted = (id: number) => {
      if (id < 0 || id >= total || id === this.rootId) return;
      if (((bits[id >>> 5] >>> (id & 31)) & 1) === 1) return;
      if (!this.computeOvermutedById(id, DEFAULT_OVERMUTE_THRESHOLD)) return;
      bits[id >>> 5] |= 1 << (id & 31);
      overmutedIds.push(id);
      if (id < this.distances.length) {
        const d = this.distances[id];
        if (d >= 0 && d <= this.maxDistance && visByDist[d] > 0) {
          visByDist[d]--;
          visReachable--;
        }
      }
    };

    const baseN = this.baseNodeCount;
    for (let id = 0; id < baseN; id++) {
      if (this.muterOffsets[id + 1] > this.muterOffsets[id]) {
        markIfOvermuted(id);
      }
    }
    if (this.addedMuters.size > 0) {
      for (const [id, muters] of this.addedMuters) {
        if (muters.size > 0) {
          markIfOvermuted(id);
        }
      }
    }

    this.overmutedBits = bits;
    this.overmutedIds = overmutedIds;
    this.visibleCountByDistance = visByDist;
    this.visibleReachableCount = visReachable;
  }

  /**
   * Whether `id` is hidden/overmuted under the current root's perspective:
   * directly muted by root, or `muters * threshold > followers` at the nearest
   * reachable follow distance with any follower or muter opinion.
   */
  isOvermutedById(id: number, threshold = DEFAULT_OVERMUTE_THRESHOLD): boolean {
    if (id < 0 || id === this.rootId) return false;
    if (threshold === DEFAULT_OVERMUTE_THRESHOLD) {
      const word = id >>> 5;
      if (word >= this.overmutedBits.length) return false;
      return ((this.overmutedBits[word] >>> (id & 31)) & 1) === 1;
    }
    return this.computeOvermutedById(id, threshold);
  }

  isOvermuted(pubKey: string, threshold = DEFAULT_OVERMUTE_THRESHOLD): boolean {
    const id = this.idOf(pubKey);
    return id !== -1 && this.isOvermutedById(id, threshold);
  }

  getIncludeOvermuted(): boolean {
    return this.includeOvermuted;
  }

  setIncludeOvermuted(include: boolean): boolean {
    const next = Boolean(include);
    if (this.includeOvermuted === next) return false;
    this.includeOvermuted = next;
    return true;
  }

  private isHiddenById(id: number): boolean {
    return !this.includeOvermuted && this.isOvermutedById(id);
  }

  getOvermutedPubKeys(): string[] {
    const out = new Array<string>(this.overmutedIds.length);
    for (let i = 0; i < this.overmutedIds.length; i++) {
      out[i] = this.strOf(this.overmutedIds[i]);
    }
    return out;
  }

  visibleFollowingCountById(id: number): number {
    if (id < 0) return 0;
    if (this.includeOvermuted) return this.followingCountById(id);
    let count = 0;
    this.forEachFollowedId(id, (tid) => {
      if (!this.isHiddenById(tid)) count++;
    });
    return count;
  }

  visibleFollowerCountById(id: number): number {
    if (id < 0) return 0;
    if (this.includeOvermuted) return this.followerCountById(id);
    let count = 0;
    this.forEachFollowerId(id, (fid) => {
      if (!this.isHiddenById(fid)) count++;
    });
    return count;
  }

  visibleUserCountByDistance(distance: number): number {
    if (distance < 0 || distance > this.maxDistance) return 0;
    if (this.includeOvermuted) {
      return this.distanceOffsets[distance + 1] - this.distanceOffsets[distance];
    }
    return this.visibleCountByDistance[distance] ?? 0;
  }

  /** Reachable graph stats excluding overmuted users unless `includeOvermuted` is enabled. */
  visibleSize(): CompactGraphSize {
    if (this.includeOvermuted) {
      return this.size();
    }
    const sizeByDistance: Record<number, number> = {};
    for (let d = 0; d <= this.maxDistance; d++) {
      const c = this.visibleCountByDistance[d] ?? 0;
      if (c > 0) sizeByDistance[d] = c;
    }
    return {
      users: this.visibleReachableCount,
      totalIdentities: Math.max(0, this.totalNodeCount - this.overmutedIds.length),
      follows: this.baseFollowCount + this.followDelta,
      mutes: this.baseMuteCount + this.muteDelta,
      sizeByDistance,
    };
  }

  private forEachFollowedId(owner: number, fn: (target: number) => void): void {
    const over = this.followOverlay.size > 0 ? this.followOverlay.get(owner) : undefined;
    if (over !== undefined) {
      for (let i = 0; i < over.length; i++) fn(over[i]);
      return;
    }
    if (owner < this.baseNodeCount) {
      const s = this.followOffsets[owner];
      const e = this.followOffsets[owner + 1];
      for (let p = s; p < e; p++) fn(this.followTargets[p]);
    }
  }

  private forEachMutedId(owner: number, fn: (target: number) => void): void {
    const over = this.muteOverlay.size > 0 ? this.muteOverlay.get(owner) : undefined;
    if (over !== undefined) {
      for (let i = 0; i < over.length; i++) fn(over[i]);
      return;
    }
    if (owner < this.baseNodeCount) {
      const s = this.muteOffsets[owner];
      const e = this.muteOffsets[owner + 1];
      for (let p = s; p < e; p++) fn(this.muteTargets[p]);
    }
  }

  private forEachFollowerId(target: number, fn: (follower: number) => void): void {
    const removed = this.removedFollowers.size > 0 ? this.removedFollowers.get(target) : undefined;
    const added = this.addedFollowers.size > 0 ? this.addedFollowers.get(target) : undefined;
    if (target < this.baseNodeCount) {
      const s = this.followerOffsets[target];
      const e = this.followerOffsets[target + 1];
      if (!removed) {
        for (let p = s; p < e; p++) fn(this.followerSources[p]);
      } else {
        for (let p = s; p < e; p++) {
          const f = this.followerSources[p];
          if (!removed.has(f)) fn(f);
        }
      }
    }
    if (added) {
      for (const f of added) fn(f);
    }
  }

  private forEachMuterId(target: number, fn: (muter: number) => void): void {
    const removed = this.removedMuters.size > 0 ? this.removedMuters.get(target) : undefined;
    const added = this.addedMuters.size > 0 ? this.addedMuters.get(target) : undefined;
    if (target < this.baseNodeCount) {
      const s = this.muterOffsets[target];
      const e = this.muterOffsets[target + 1];
      if (!removed) {
        for (let p = s; p < e; p++) fn(this.muterSources[p]);
      } else {
        for (let p = s; p < e; p++) {
          const m = this.muterSources[p];
          if (!removed.has(m)) fn(m);
        }
      }
    }
    if (added) {
      for (const m of added) fn(m);
    }
  }

  getDistanceById(id: number): number {
    if (id < 0 || id >= this.distances.length) return 1000;
    const d = this.distances[id];
    return d === -1 ? 1000 : d;
  }

  getFollowDistance(pubkey: string): number {
    const id = this.idOf(pubkey);
    return id === -1 ? 1000 : this.getDistanceById(id);
  }

  /**
   * Whether `pubkey` belongs to the current root's social graph within `maxDistance`
   * (and is not muted/overmuted unless `includeOvermuted` is enabled).
   */
  isInSocialGraph(pubkey: string, maxDistance = 5): boolean {
    const id = this.idOf(pubkey);
    if (id === -1) return false;
    const dist = this.getDistanceById(id);
    if (dist < 0 || dist >= 1000 || dist > maxDistance) return false;
    if (!this.includeOvermuted && this.isOvermutedById(id)) return false;
    return true;
  }

  followingCountById(id: number): number {
    if (id < 0) return 0;
    const over = this.followOverlay.size > 0 ? this.followOverlay.get(id) : undefined;
    if (over !== undefined) return over.length;
    if (id < this.baseNodeCount) return this.followOffsets[id + 1] - this.followOffsets[id];
    return 0;
  }

  followerCountById(id: number): number {
    if (id < 0) return 0;
    let count = id < this.baseNodeCount ? this.followerOffsets[id + 1] - this.followerOffsets[id] : 0;
    const added = this.addedFollowers.size > 0 ? this.addedFollowers.get(id) : undefined;
    const removed = this.removedFollowers.size > 0 ? this.removedFollowers.get(id) : undefined;
    if (added) count += added.size;
    if (removed) count -= removed.size;
    return Math.max(0, count);
  }

  mutedCountById(id: number): number {
    if (id < 0) return 0;
    const over = this.muteOverlay.size > 0 ? this.muteOverlay.get(id) : undefined;
    if (over !== undefined) return over.length;
    if (id < this.baseNodeCount) return this.muteOffsets[id + 1] - this.muteOffsets[id];
    return 0;
  }

  mutedByCountById(id: number): number {
    if (id < 0) return 0;
    let count = id < this.baseNodeCount ? this.muterOffsets[id + 1] - this.muterOffsets[id] : 0;
    const added = this.addedMuters.size > 0 ? this.addedMuters.get(id) : undefined;
    const removed = this.removedMuters.size > 0 ? this.removedMuters.get(id) : undefined;
    if (added) count += added.size;
    if (removed) count -= removed.size;
    return Math.max(0, count);
  }

  isFollowingById(follower: number, target: number): boolean {
    if (follower < 0 || target < 0) return false;
    if (follower === this.rootId && (target >>> 5) < this.rootFollowBits.length) {
      return ((this.rootFollowBits[target >>> 5] >>> (target & 31)) & 1) === 1;
    }
    const over = this.followOverlay.size > 0 ? this.followOverlay.get(follower) : undefined;
    if (over !== undefined) {
      return binarySearchRange(over, 0, over.length, target);
    }
    if (follower < this.baseNodeCount) {
      return binarySearchRange(
        this.followTargets,
        this.followOffsets[follower],
        this.followOffsets[follower + 1],
        target
      );
    }
    return false;
  }

  isMutingById(muter: number, target: number): boolean {
    if (muter < 0 || target < 0) return false;
    if (muter === this.rootId && (target >>> 5) < this.rootMuteBits.length) {
      return ((this.rootMuteBits[target >>> 5] >>> (target & 31)) & 1) === 1;
    }
    const over = this.muteOverlay.size > 0 ? this.muteOverlay.get(muter) : undefined;
    if (over !== undefined) {
      return binarySearchRange(over, 0, over.length, target);
    }
    if (muter < this.baseNodeCount) {
      return binarySearchRange(
        this.muteTargets,
        this.muteOffsets[muter],
        this.muteOffsets[muter + 1],
        target
      );
    }
    return false;
  }

  isFollowing(follower: string, target: string): boolean {
    return this.isFollowingById(this.idOf(follower), this.idOf(target));
  }

  isMuting(muter: string, target: string): boolean {
    return this.isMutingById(this.idOf(muter), this.idOf(target));
  }

  followedByFriendsCountById(target: number): number {
    if (target < 0) return 0;
    const targetFollowers = this.followerCountById(target);
    if (targetFollowers === 0) return 0;
    const rootFollows = this.followingCountById(this.rootId);
    if (rootFollows === 0) return 0;

    let count = 0;
    if (targetFollowers > rootFollows * 3) {
      // Iterate root's smaller follow list and binary-search each friend's follows.
      this.forEachFollowedId(this.rootId, (f) => {
        if (!this.isHiddenById(f) && this.isFollowingById(f, target)) count++;
      });
      return count;
    }

    const bits = this.rootFollowBits;
    const maxLen = this.distances.length;
    this.forEachFollowerId(target, (f) => {
      if (f < maxLen && ((bits[f >>> 5] >>> (f & 31)) & 1) === 1 && !this.isHiddenById(f)) {
        count++;
      }
    });
    return count;
  }

  followedByFriendsSummaryById(target: number, maxSample = 5): { count: number; sampleIds: number[] } {
    if (target < 0) return { count: 0, sampleIds: [] };
    const targetFollowers = this.followerCountById(target);
    const rootFollows = this.followingCountById(this.rootId);
    if (targetFollowers === 0 || rootFollows === 0) return { count: 0, sampleIds: [] };

    let count = 0;
    const topIds: number[] = [];
    const topScores: number[] = [];

    const consider = (f: number) => {
      if (this.isHiddenById(f)) return;
      count++;
      const score = this.followerCountById(f);
      if (topIds.length < maxSample) {
        let pos = topIds.length;
        while (pos > 0 && topScores[pos - 1] < score) pos--;
        topIds.splice(pos, 0, f);
        topScores.splice(pos, 0, score);
      } else if (score > topScores[maxSample - 1]) {
        let pos = maxSample - 1;
        while (pos > 0 && topScores[pos - 1] < score) pos--;
        topIds.splice(pos, 0, f);
        topScores.splice(pos, 0, score);
        topIds.length = maxSample;
        topScores.length = maxSample;
      }
    };

    if (targetFollowers > rootFollows * 3) {
      this.forEachFollowedId(this.rootId, (f) => {
        if (this.isFollowingById(f, target)) consider(f);
      });
      return { count, sampleIds: topIds };
    }

    const bits = this.rootFollowBits;
    const maxLen = this.distances.length;
    this.forEachFollowerId(target, (f) => {
      if (f < maxLen && ((bits[f >>> 5] >>> (f & 31)) & 1) === 1) {
        consider(f);
      }
    });
    return { count, sampleIds: topIds };
  }

  mutedByFriendsSummaryById(target: number, maxSample = 3): { count: number; sampleIds: number[] } {
    if (target < 0) return { count: 0, sampleIds: [] };
    const bits = this.rootFollowBits;
    const maxLen = this.distances.length;
    let count = 0;
    const sampleIds: number[] = [];
    this.forEachMuterId(target, (m) => {
      if (m < maxLen && ((bits[m >>> 5] >>> (m & 31)) & 1) === 1 && !this.isHiddenById(m)) {
        count++;
        if (sampleIds.length < maxSample) sampleIds.push(m);
      }
    });
    return { count, sampleIds };
  }

  size(): CompactGraphSize {
    const sizeByDistance: Record<number, number> = {};
    for (let d = 0; d <= this.maxDistance; d++) {
      const c = this.distanceOffsets[d + 1] - this.distanceOffsets[d];
      if (c > 0) sizeByDistance[d] = c;
    }
    return {
      users: this.reachableCount || this.totalNodeCount,
      totalIdentities: this.totalNodeCount,
      follows: this.baseFollowCount + this.followDelta,
      mutes: this.baseMuteCount + this.muteDelta,
      sizeByDistance,
    };
  }

  /** O(k) unique random sampling directly from the contiguous BFS distance slice, excluding hidden overmuted users. */
  sampleUsersByDistance(distance: number, count: number): number[] {
    if (distance < 0 || distance > this.maxDistance || count <= 0) return [];
    const start = this.distanceOffsets[distance];
    const end = this.distanceOffsets[distance + 1];
    const bucketLen = end - start;
    const visibleLen = this.visibleUserCountByDistance(distance);
    if (bucketLen === 0 || visibleLen === 0) return [];
    if (visibleLen <= count) {
      const out: number[] = [];
      for (let i = start; i < end; i++) {
        const id = this.bfsOrder[i];
        if (!this.isHiddenById(id)) out.push(id);
      }
      return out;
    }
    // Fast rejection sampling when most of the bucket is visible; falls back to exact Floyd sampling.
    const chosen = new Set<number>();
    const out: number[] = [];
    const maxAttempts = Math.min(bucketLen * 2, count * 12);
    for (let attempt = 0; attempt < maxAttempts && out.length < count; attempt++) {
      const idx = start + Math.floor(Math.random() * bucketLen);
      if (chosen.has(idx)) continue;
      chosen.add(idx);
      const id = this.bfsOrder[idx];
      if (!this.isHiddenById(id)) {
        out.push(id);
      }
    }
    if (out.length === count) return out;

    const visible: number[] = [];
    for (let i = start; i < end; i++) {
      const id = this.bfsOrder[i];
      if (!this.isHiddenById(id)) visible.push(id);
    }
    if (visible.length <= count) return visible;
    const floydChosen = new Set<number>();
    const exactOut: number[] = [];
    for (let j = visible.length - count; j < visible.length; j++) {
      const r = Math.floor(Math.random() * (j + 1));
      const pick = floydChosen.has(r) ? j : r;
      floydChosen.add(pick);
      exactOut.push(visible[pick]);
    }
    return exactOut;
  }

  /**
   * Collect all visible node IDs at `distance`.
   * When `shuffleSeed === 0`, orders by follower count descending;
   * when `shuffleSeed !== 0` (and `distance > 0`), applies a deterministic seeded shuffle
   * so horizontal infinite scroll pages through every user at that distance without duplicates.
   */
  getDistanceUserIds(distance: number, shuffleSeed = 0, andAbove = false): Uint32Array {
    if (distance < 0 || distance > this.maxDistance) return new Uint32Array(0);
    const maxD = andAbove ? this.maxDistance : distance;
    let visibleLen = 0;
    for (let d = distance; d <= maxD; d++) {
      visibleLen += this.visibleUserCountByDistance(d);
    }
    if (visibleLen === 0) return new Uint32Array(0);

    const out = new Uint32Array(visibleLen);
    let n = 0;
    for (let d = distance; d <= maxD; d++) {
      const start = this.distanceOffsets[d];
      const end = this.distanceOffsets[d + 1];
      for (let i = start; i < end; i++) {
        const id = this.bfsOrder[i];
        if (!this.isHiddenById(id)) {
          out[n++] = id;
        }
      }
    }
    const result = n === visibleLen ? out : out.subarray(0, n);
    if (result.length <= 1) return result;

    if (shuffleSeed !== 0 && distance > 0) {
      // Deterministic mulberry32 PRNG Fisher-Yates shuffle keyed by (shuffleSeed, distance).
      let state = (shuffleSeed ^ Math.imul((andAbove ? distance + 100 : distance) + 1, 0x9e3779b1)) >>> 0;
      for (let i = result.length - 1; i > 0; i--) {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        const r = ((t ^ (t >>> 14)) >>> 0) % (i + 1);
        const tmp = result[i];
        result[i] = result[r];
        result[r] = tmp;
      }
      return result;
    }

    // Order by follower count descending so recognizable users appear first.
    const arr = Array.from(result);
    arr.sort((a, b) => this.followerCountById(b) - this.followerCountById(a));
    return Uint32Array.from(arr);
  }

  /**
   * Collect followed, follower, muted, or muter node IDs for `pubKey`, ordered by closeness
   * to the current root (follow distance ascending) then follower count descending.
   */
  getSortedRelationIds(
    pubKey: string,
    relation: "following" | "followers" | "muted" | "mutedBy"
  ): Uint32Array {
    const id = this.idOf(pubKey);
    if (id === -1) return new Uint32Array(0);
    const ids: number[] = [];
    if (relation === "following") {
      this.forEachFollowedId(id, (tid) => {
        if (!this.isHiddenById(tid)) ids.push(tid);
      });
    } else if (relation === "followers") {
      this.forEachFollowerId(id, (fid) => {
        if (!this.isHiddenById(fid)) ids.push(fid);
      });
    } else if (relation === "muted") {
      this.forEachMutedId(id, (tid) => {
        ids.push(tid);
      });
    } else {
      this.forEachMuterId(id, (mid) => {
        ids.push(mid);
      });
    }
    if (ids.length <= 1) return Uint32Array.from(ids);

    const dist = this.distances;
    const distLen = dist.length;
    ids.sort((a, b) => {
      const da = a < distLen && dist[a] >= 0 ? dist[a] : 1000;
      const db = b < distLen && dist[b] >= 0 ? dist[b] : 1000;
      if (da !== db) return da - db;
      return this.followerCountById(b) - this.followerCountById(a);
    });
    return Uint32Array.from(ids);
  }

  /** Top followed visible users at a given distance (used for meaningful previews). */
  topUsersAtDistance(distance: number, count: number): number[] {
    if (distance < 0 || distance > this.maxDistance || count <= 0) return [];
    const start = this.distanceOffsets[distance];
    const end = this.distanceOffsets[distance + 1];
    const topIds: number[] = [];
    const topScores: number[] = [];
    for (let i = start; i < end; i++) {
      const id = this.bfsOrder[i];
      if (this.isHiddenById(id)) continue;
      const score = this.followerCountById(id);
      if (topIds.length < count) {
        let pos = topIds.length;
        while (pos > 0 && topScores[pos - 1] < score) pos--;
        topIds.splice(pos, 0, id);
        topScores.splice(pos, 0, score);
      } else if (score > topScores[count - 1]) {
        let pos = count - 1;
        while (pos > 0 && topScores[pos - 1] < score) pos--;
        topIds.splice(pos, 0, id);
        topScores.splice(pos, 0, score);
        topIds.length = count;
        topScores.length = count;
      }
    }
    return topIds;
  }

  /** Return all followed hex pubkeys for `pubKey` (without overmute filtering). */
  getFollowingPubKeys(pubKey: string): string[] {
    const id = this.idOf(pubKey);
    if (id === -1) return [];
    const out: string[] = [];
    this.forEachFollowedId(id, (tid) => {
      const pk = this.strOf(tid);
      if (PUBKEY_HEX_RE.test(pk)) out.push(pk);
    });
    return out;
  }

  /** Top ranked nodes across the loaded graph by follower count or muter count. */
  getTopRankedIds(ranking: "followed" | "muted", limit: number): Array<{ id: number; count: number }> {
    if (limit <= 0) return [];
    const total = this.totalNodeCount;
    const topIds: number[] = [];
    const topScores: number[] = [];
    for (let id = 0; id < total; id++) {
      if (ranking === "followed" && this.isHiddenById(id)) continue;
      const score =
        ranking === "followed" ? this.followerCountById(id) : this.mutedByCountById(id);
      if (score <= 0) continue;
      if (topIds.length < limit) {
        let pos = topIds.length;
        while (pos > 0 && topScores[pos - 1] < score) pos--;
        topIds.splice(pos, 0, id);
        topScores.splice(pos, 0, score);
      } else if (score > topScores[limit - 1]) {
        let pos = limit - 1;
        while (pos > 0 && topScores[pos - 1] < score) pos--;
        topIds.splice(pos, 0, id);
        topScores.splice(pos, 0, score);
        topIds.length = limit;
        topScores.length = limit;
      }
    }
    return topIds.map((id, i) => ({ id, count: topScores[i] }));
  }

  /** Apply a live Nostr kind 3 (follow) or kind 10000 (mute) event cleanly via overlay. */
  applyEvent(event: NostrListEvent): boolean {
    return this.applyEvents([event]);
  }

  /** Apply a batch of live Nostr kind 3 / kind 10000 events, recalculating distances once. */
  applyEvents(events: readonly NostrListEvent[]): boolean {
    return this.applyEventsWithDiffs(events).changed;
  }

  /**
   * Apply a batch of live kind 3 / kind 10000 events and report per-event diffs.
   * Single-target attribution (`action` + `targetPubKey`) is emitted ONLY when we already had a
   * previous list for that author in the social graph AND exactly 1 person was added or removed
   * (if > 1 changed, our stored list may be an older version so we fall back to generic update).
   */
  applyEventsWithDiffs(events: readonly NostrListEvent[]): {
    changed: boolean;
    diffs: ListEventDiff[];
  } {
    let followChanged = false;
    let muteChanged = false;
    let rootMuteChanged = false;
    const diffs: ListEventDiff[] = [];

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const res = this.applyEventToOverlay(ev);
      if (res.applied === "follow") {
        followChanged = true;
        if (res.diff) diffs.push(res.diff);
      } else if (res.applied === "mute") {
        muteChanged = true;
        if (res.diff) diffs.push(res.diff);
        if (this.idOf(ev.pubkey) === this.rootId) {
          rootMuteChanged = true;
        }
      }
    }

    if (!followChanged && !muteChanged) return { changed: false, diffs };

    if (followChanged) {
      this.recalculateDistances();
    } else {
      if (rootMuteChanged) {
        const bitWords = (this.totalNodeCount + 31) >>> 5;
        const muteBits = new Uint32Array(bitWords);
        this.forEachMutedId(this.rootId, (v) => {
          muteBits[v >>> 5] |= 1 << (v & 31);
        });
        this.rootMuteBits = muteBits;
      }
      this.rebuildOvermutedCache();
    }
    return { changed: true, diffs };
  }

  private applyEventToOverlay(event: NostrListEvent): {
    applied: "none" | "follow" | "mute";
    diff?: ListEventDiff;
  } {
    if ((event.kind !== 3 && event.kind !== 10000) || !PUBKEY_HEX_RE.test(event.pubkey)) {
      return { applied: "none" };
    }
    const maxTs = Math.floor(Date.now() / 1000) + 600;
    if (!Number.isFinite(event.created_at) || event.created_at > maxTs) {
      return { applied: "none" };
    }

    const owner = this.getOrCreateId(event.pubkey);
    const isFollow = event.kind === 3;
    const prevTs = isFollow
      ? (this.followOverlayCreatedAt.get(owner) ?? (owner < this.baseNodeCount ? this.followCreatedAt[owner] : 0))
      : (this.muteOverlayCreatedAt.get(owner) ?? (owner < this.baseNodeCount ? this.muteCreatedAt[owner] : 0));

    if (event.created_at <= prevTs) return { applied: "none" };

    const targets: number[] = [];
    const seen = new Set<number>();
    for (const tag of event.tags) {
      if (tag[0] !== "p" || !tag[1] || !PUBKEY_HEX_RE.test(tag[1])) continue;
      const tid = this.getOrCreateId(tag[1]);
      if (tid === owner || seen.has(tid)) continue;
      seen.add(tid);
      targets.push(tid);
    }
    targets.sort((a, b) => a - b);
    const nextArr = Uint32Array.from(targets);

    // Collect old targets to update differential reverse indexes & compute exact 1-person diff.
    const oldSet = new Set<number>();
    if (isFollow) {
      this.forEachFollowedId(owner, (t) => oldSet.add(t));
    } else {
      this.forEachMutedId(owner, (t) => oldSet.add(t));
    }
    const hadPreviousList = prevTs > 0 || oldSet.size > 0;

    const baseRevOff = isFollow ? this.followerOffsets : this.muterOffsets;
    const baseRevSrc = isFollow ? this.followerSources : this.muterSources;
    const addedRev = isFollow ? this.addedFollowers : this.addedMuters;
    const removedRev = isFollow ? this.removedFollowers : this.removedMuters;

    const inBaseRev = (t: number): boolean =>
      t < this.baseNodeCount && binarySearchRange(baseRevSrc, baseRevOff[t], baseRevOff[t + 1], owner);

    let addedCount = 0;
    let firstAdded = -1;
    let removedCount = 0;
    let firstRemoved = -1;

    for (const t of nextArr) {
      if (!oldSet.has(t)) {
        if (addedCount === 0) firstAdded = t;
        addedCount++;
        if (inBaseRev(t)) {
          removedRev.get(t)?.delete(owner);
        } else {
          let s = addedRev.get(t);
          if (!s) addedRev.set(t, (s = new Set()));
          s.add(owner);
        }
      }
    }
    for (const t of oldSet) {
      if (!seen.has(t)) {
        if (removedCount === 0) firstRemoved = t;
        removedCount++;
        if (inBaseRev(t)) {
          let s = removedRev.get(t);
          if (!s) removedRev.set(t, (s = new Set()));
          s.add(owner);
        } else {
          addedRev.get(t)?.delete(owner);
        }
      }
    }

    let action: ListChangeAction | undefined;
    let targetPubKey: string | undefined;
    if (hadPreviousList && addedCount + removedCount === 1) {
      if (addedCount === 1) {
        action = isFollow ? "followed" : "muted";
        targetPubKey = this.strOf(firstAdded);
      } else {
        action = isFollow ? "unfollowed" : "unmuted";
        targetPubKey = this.strOf(firstRemoved);
      }
    }

    const diff: ListEventDiff = {
      kind: isFollow ? 3 : 10000,
      pubkey: event.pubkey.toLowerCase(),
      created_at: event.created_at,
      ...(action && targetPubKey ? { action, targetPubKey } : {}),
    };

    const delta = nextArr.length - oldSet.size;
    if (isFollow) {
      this.followOverlay.set(owner, nextArr);
      this.followOverlayCreatedAt.set(owner, event.created_at);
      this.followDelta += delta;
      return { applied: "follow", diff };
    } else {
      this.muteOverlay.set(owner, nextArr);
      this.muteOverlayCreatedAt.set(owner, event.created_at);
      this.muteDelta += delta;
      return { applied: "mute", diff };
    }
  }

  /** Merge another binary snapshot into this graph, keeping newer lists. */
  mergeBinary(data: Uint8Array): CompactSocialGraph {
    const other = CompactSocialGraph.fromBinary(this.getRoot(), data);
    // Merge all owners from `other` into `this` via overlay where `other` is newer.
    // For very large merges, materialize a clean combined v5 binary and re-index into CSR.
    const totalOther = other.totalNodeCount;
    for (let oid = 0; oid < totalOther; oid++) {
      const fTs = oid < other.baseNodeCount ? other.followCreatedAt[oid] : 0;
      const fCount = other.followingCountById(oid);
      if (fCount > 0 || fTs > 0) {
        const ownerStr = other.strOf(oid);
        const myOwner = this.getOrCreateId(ownerStr);
        const myTs =
          this.followOverlayCreatedAt.get(myOwner) ??
          (myOwner < this.baseNodeCount ? this.followCreatedAt[myOwner] : 0);
        if (fTs > myTs || (fTs === 0 && this.followingCountById(myOwner) === 0 && fCount > 0)) {
          const targets: number[] = [];
          other.forEachFollowedId(oid, (t) => {
            targets.push(this.getOrCreateId(other.strOf(t)));
          });
          targets.sort((a, b) => a - b);
          this.followOverlay.set(myOwner, Uint32Array.from(targets));
          this.followOverlayCreatedAt.set(myOwner, fTs);
        }
      }
      const mTs = oid < other.baseNodeCount ? other.muteCreatedAt[oid] : 0;
      const mCount = other.mutedCountById(oid);
      if (mCount > 0 || mTs > 0) {
        const ownerStr = other.strOf(oid);
        const myOwner = this.getOrCreateId(ownerStr);
        const myTs =
          this.muteOverlayCreatedAt.get(myOwner) ??
          (myOwner < this.baseNodeCount ? this.muteCreatedAt[myOwner] : 0);
        if (mTs > myTs || (mTs === 0 && this.mutedCountById(myOwner) === 0 && mCount > 0)) {
          const targets: number[] = [];
          other.forEachMutedId(oid, (t) => {
            targets.push(this.getOrCreateId(other.strOf(t)));
          });
          targets.sort((a, b) => a - b);
          this.muteOverlay.set(myOwner, Uint32Array.from(targets));
          this.muteOverlayCreatedAt.set(myOwner, mTs);
        }
      }
    }
    // Re-encode into clean v5 and reload CSR so reverse edges & memory stay compact.
    const merged = CompactSocialGraph.fromBinary(this.getRoot(), this.toBinaryV5());
    merged.setIncludeOvermuted(this.includeOvermuted);
    return merged;
  }

  /** Encode the current graph (base CSR + live overlays) to standard binary format v5. */
  toBinaryV5(): Uint8Array {
    const N = this.totalNodeCount;
    const pubkeyIds: number[] = [];
    const uuidIds: number[] = [];
    const stringIds: number[] = [];

    for (let id = 0; id < N; id++) {
      if (id < this.baseNodeCount && this.isPubkey[id] === 1) {
        pubkeyIds.push(id);
      } else {
        const s = this.strOf(id);
        if (PUBKEY_HEX_RE.test(s)) pubkeyIds.push(id);
        else if (UUID_RE.test(s)) uuidIds.push(id);
        else stringIds.push(id);
      }
    }

    // Order pubkeys by descending degree for smaller delta varints (matches library v5!).
    pubkeyIds.sort((a, b) => {
      const da = this.followingCountById(a) + this.followerCountById(a);
      const db = this.followingCountById(b) + this.followerCountById(b);
      return db - da || a - b;
    });

    const oldToNew = new Int32Array(N).fill(-1);
    let nextId = 0;
    for (const id of pubkeyIds) oldToNew[id] = nextId++;
    for (const id of uuidIds) oldToNew[id] = nextId++;
    for (const id of stringIds) oldToNew[id] = nextId++;

    const chunks: Uint8Array[] = [];
    const header: number[] = [];
    writeVarint(header, BINARY_VERSION_V5);
    writeVarint(header, pubkeyIds.length);
    chunks.push(Uint8Array.from(header));

    // Write pubkeys (32 bytes each).
    const pkBuf = new Uint8Array(pubkeyIds.length * 32);
    for (let i = 0; i < pubkeyIds.length; i++) {
      const id = pubkeyIds[i];
      if (id < this.baseNodeCount && this.isPubkey[id] === 1) {
        pkBuf.set(this.pubkeyBytes.subarray(id * 32, id * 32 + 32), i * 32);
      } else {
        parseHex32(this.strOf(id).toLowerCase(), SCRATCH_32);
        pkBuf.set(SCRATCH_32, i * 32);
      }
    }
    chunks.push(pkBuf);

    // Write UUIDs (16 bytes each).
    const uuidHeader: number[] = [];
    writeVarint(uuidHeader, uuidIds.length);
    chunks.push(Uint8Array.from(uuidHeader));
    if (uuidIds.length > 0) {
      const uBuf = new Uint8Array(uuidIds.length * 16);
      for (let i = 0; i < uuidIds.length; i++) {
        const clean = this.strOf(uuidIds[i]).replace(/-/g, "");
        for (let b = 0; b < 16; b++) {
          uBuf[i * 16 + b] = (HEX_NIBBLE[clean.charCodeAt(b * 2)] << 4) | HEX_NIBBLE[clean.charCodeAt(b * 2 + 1)];
        }
      }
      chunks.push(uBuf);
    }

    // Write strings.
    const strBytes: number[] = [];
    writeVarint(strBytes, stringIds.length);
    for (const id of stringIds) {
      const enc = textEncoder.encode(this.strOf(id));
      writeVarint(strBytes, enc.length);
      for (let j = 0; j < enc.length; j++) strBytes.push(enc[j]);
    }
    chunks.push(Uint8Array.from(strBytes));

    const writeSection = (isFollow: boolean) => {
      const owners: { newId: number; oldId: number; ts: number }[] = [];
      for (let id = 0; id < N; id++) {
        const ts = isFollow
          ? (this.followOverlayCreatedAt.get(id) ?? (id < this.baseNodeCount ? this.followCreatedAt[id] : 0))
          : (this.muteOverlayCreatedAt.get(id) ?? (id < this.baseNodeCount ? this.muteCreatedAt[id] : 0));
        const deg = isFollow ? this.followingCountById(id) : this.mutedCountById(id);
        if (deg > 0 || ts > 0) {
          owners.push({ newId: oldToNew[id], oldId: id, ts });
        }
      }
      owners.sort((a, b) => a.newId - b.newId);

      const sec: number[] = [];
      writeVarint(sec, owners.length);
      let prevOwner = 0;
      const mappedTargets: number[] = [];
      for (let i = 0; i < owners.length; i++) {
        const { newId, oldId, ts } = owners[i];
        writeVarint(sec, i === 0 ? newId : newId - prevOwner - 1);
        prevOwner = newId;
        writeVarint(sec, Math.max(0, Math.floor(ts)));
        sec.push(0); // no revision ID stored in compact graph

        mappedTargets.length = 0;
        if (isFollow) {
          this.forEachFollowedId(oldId, (t) => {
            const mt = oldToNew[t];
            if (mt >= 0) mappedTargets.push(mt);
          });
        } else {
          this.forEachMutedId(oldId, (t) => {
            const mt = oldToNew[t];
            if (mt >= 0) mappedTargets.push(mt);
          });
        }
        mappedTargets.sort((a, b) => a - b);
        writeVarint(sec, mappedTargets.length);
        let prevT = 0;
        for (let j = 0; j < mappedTargets.length; j++) {
          const mt = mappedTargets[j];
          writeVarint(sec, j === 0 ? mt : mt - prevT - 1);
          prevT = mt;
        }
        if (sec.length >= 65536) {
          chunks.push(Uint8Array.from(sec));
          sec.length = 0;
        }
      }
      if (sec.length > 0) chunks.push(Uint8Array.from(sec));
    };

    writeSection(true);
    writeSection(false);

    let totalLen = 0;
    for (const c of chunks) totalLen += c.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }

  /**
   * Extract a high-signal subgraph around the current root for 3D/2D WebGL visualization.
   * Selects the root, optional focus user, and highest-importance nodes across each
   * requested degree of separation rather than arbitrary first-N UIDs.
   */
  extractVisualSubgraph(options: VisualSubgraphOptions): VisualSubgraphData {
    const maxDist = Math.max(1, Math.min(options.maxDistance, Math.max(1, this.maxDistance)));
    const nodeLimit = Math.max(10, Math.min(options.nodeLimit, 120_000));
    const direction = options.direction;
    const focusGraphId = options.focusPubKey ? this.idOf(options.focusPubKey) : -1;

    const userCountByDistance: number[] = [];
    for (let d = 0; d <= this.maxDistance; d++) {
      userCountByDistance.push(this.visibleUserCountByDistance(d));
    }

    const selectedIds: number[] = [this.rootId];
    const selectedMap = new Map<number, number>([[this.rootId, 0]]);

    const addNode = (gid: number): number => {
      const existing = selectedMap.get(gid);
      if (existing !== undefined) return existing;
      const idx = selectedIds.length;
      selectedIds.push(gid);
      selectedMap.set(gid, idx);
      return idx;
    };

    if (focusGraphId !== -1 && focusGraphId !== this.rootId && !this.isHiddenById(focusGraphId)) {
      addNode(focusGraphId);
    }

    // Allocate budget cleanly across distances 1..maxDist so close rings always stay rich
    // while deeper rings still get represented when requested.
    const remainingTotal = Math.max(0, nodeLimit - selectedIds.length);
    const availablePerDist: number[] = [];
    for (let d = 1; d <= maxDist; d++) {
      availablePerDist.push(d <= this.maxDistance ? this.visibleUserCountByDistance(d) : 0);
    }

    const quotaPerDist: number[] = new Array(maxDist).fill(0);
    if (maxDist === 1) {
      quotaPerDist[0] = Math.min(availablePerDist[0], remainingTotal);
    } else {
      // Reserve up to 55% of budget for distance 1 (all direct follows if they fit),
      // and split remaining budget across distances 2..maxDist (favoring closer rings).
      const d1Cap = Math.min(availablePerDist[0], Math.max(Math.floor(remainingTotal * 0.55), Math.min(450, remainingTotal)));
      quotaPerDist[0] = d1Cap;
      let rem = remainingTotal - d1Cap;
      // Weights for deeper rings: d=2 gets 65%, d=3 gets 25%, d>=4 gets 10%
      const weights: number[] = [];
      let wSum = 0;
      for (let i = 1; i < maxDist; i++) {
        const w = availablePerDist[i] > 0 ? Math.pow(0.45, i - 1) : 0;
        weights.push(w);
        wSum += w;
      }
      if (wSum > 0 && rem > 0) {
        for (let i = 1; i < maxDist; i++) {
          const share = Math.min(availablePerDist[i], Math.floor((rem * weights[i - 1]) / wSum));
          quotaPerDist[i] = share;
        }
        // Redistribute any leftover quota to distances with remaining capacity.
        let used = quotaPerDist.reduce((a, b) => a + b, 0);
        for (let i = 0; i < maxDist && used < remainingTotal; i++) {
          const room = availablePerDist[i] - quotaPerDist[i];
          if (room > 0) {
            const extra = Math.min(room, remainingTotal - used);
            quotaPerDist[i] += extra;
            used += extra;
          }
        }
      }
    }

    // Score & pick top non-overmuted nodes at each distance without sorting the entire 164k bucket.
    const rootBits = this.rootFollowBits;
    const maxLen = this.distances.length;
    for (let d = 1; d <= maxDist; d++) {
      const want = quotaPerDist[d - 1];
      if (want <= 0 || d > this.maxDistance) continue;
      const start = this.distanceOffsets[d];
      const end = this.distanceOffsets[d + 1];
      const visibleLen = this.visibleUserCountByDistance(d);
      if (visibleLen === 0) continue;

      if (visibleLen <= want) {
        for (let i = start; i < end; i++) {
          if (selectedIds.length >= nodeLimit) break;
          const gid = this.bfsOrder[i];
          if (this.isHiddenById(gid)) continue;
          addNode(gid);
        }
        continue;
      }

      // Compute importance scores for visible candidates and pick top `want`.
      const candidates = new Uint32Array(visibleLen);
      const scores = new Float32Array(visibleLen);
      let candCount = 0;
      for (let i = start; i < end; i++) {
        const gid = this.bfsOrder[i];
        if (this.isHiddenById(gid)) continue;
        const followers = this.followerCountById(gid);
        let s = Math.log1p(followers) * 2.5;
        if (d === 1) {
          // Boost mutual friends with root
          if (this.isFollowingById(gid, this.rootId)) s += 6;
          s += Math.log1p(this.followingCountById(gid)) * 0.4;
        } else if (d === 2) {
          // Count shared friends (fast capped scan for giant celebrity accounts)
          let mutual = 0;
          const fs = gid < this.baseNodeCount ? this.followerOffsets[gid] : 0;
          const fe = gid < this.baseNodeCount ? this.followerOffsets[gid + 1] : 0;
          const step = fe - fs > 400 ? Math.ceil((fe - fs) / 400) : 1;
          for (let p = fs; p < fe; p += step) {
            const f = this.followerSources[p];
            if (f < maxLen && ((rootBits[f >>> 5] >>> (f & 31)) & 1) === 1 && !this.isHiddenById(f)) {
              mutual += step;
            }
          }
          s += Math.log1p(mutual) * 5.0;
        }
        candidates[candCount] = gid;
        scores[candCount] = s;
        candCount++;
      }
      if (candCount === 0) continue;

      // Fast threshold estimation via sampling 512 items -> linear filter -> sort small candidate set.
      const sampleCount = Math.min(512, candCount);
      const sampleScores = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        sampleScores[i] = scores[Math.floor((i * candCount) / sampleCount)];
      }
      sampleScores.sort();
      const targetQuantile = Math.max(0, 1 - (want * 1.35) / candCount);
      const threshold = sampleScores[Math.min(sampleCount - 1, Math.floor(targetQuantile * sampleCount))];

      const finalists: number[] = [];
      for (let i = 0; i < candCount; i++) {
        if (scores[i] >= threshold) finalists.push(i);
      }
      if (finalists.length < want) {
        // Fallback: take all indices and sort
        finalists.length = 0;
        for (let i = 0; i < candCount; i++) finalists.push(i);
      }
      finalists.sort((a, b) => scores[b] - scores[a]);
      for (let i = 0; i < finalists.length && selectedIds.length < nodeLimit && i < want; i++) {
        addNode(candidates[finalists[i]]);
      }
    }

    // For infinite follow distance (maxDistance >= 1000), also fill any remaining nodeLimit
    // budget with top-followed non-overmuted nodes outside the root's reachable component.
    if (options.maxDistance >= 1000 && selectedIds.length < nodeLimit) {
      const rem = nodeLimit - selectedIds.length;
      const unreachable: number[] = [];
      const total = this.totalNodeCount;
      for (let id = 0; id < total; id++) {
        if (this.distances[id] !== -1 || selectedMap.has(id) || this.isHiddenById(id)) continue;
        if (this.followerCountById(id) > 0 || this.followingCountById(id) > 0) {
          unreachable.push(id);
        }
      }
      if (unreachable.length > rem) {
        unreachable.sort((a, b) => this.followerCountById(b) - this.followerCountById(a));
      }
      for (let i = 0; i < unreachable.length && selectedIds.length < nodeLimit; i++) {
        addNode(unreachable[i]);
      }
    }

    const nodeCount = selectedIds.length;
    const pubKeys: string[] = new Array(nodeCount);
    const distances = new Uint8Array(nodeCount);
    const followerCounts = new Uint32Array(nodeCount);
    const followingCounts = new Uint32Array(nodeCount);
    const mutualFriendCounts = new Uint32Array(nodeCount);

    for (let i = 0; i < nodeCount; i++) {
      const gid = selectedIds[i];
      pubKeys[i] = this.strOf(gid);
      const dist = this.getDistanceById(gid);
      distances[i] = dist >= 255 ? 255 : dist;
      followerCounts[i] = this.followerCountById(gid);
      followingCounts[i] = this.followingCountById(gid);
    }

    // Compute exact followedByFriendsCount for ALL selected nodes in one single fast pass
    // over root's visible direct follows.
    this.forEachFollowedId(this.rootId, (friendId) => {
      if (this.isHiddenById(friendId)) return;
      this.forEachFollowedId(friendId, (targetId) => {
        const idx = selectedMap.get(targetId);
        if (idx !== undefined && idx !== 0) {
          mutualFriendCounts[idx]++;
        }
      });
    });

    // Extract visual edges with an adaptive per-node cap so even 25k–100k node graphs
    // stay connected and render crisp structure at 60 FPS without turning into an opaque hairball.
    const maxTotalEdges =
      nodeCount <= 500
        ? 6_000
        : nodeCount <= 1_500
          ? 11_000
          : nodeCount <= 5_000
            ? 24_000
            : nodeCount <= 15_000
              ? 45_000
              : nodeCount <= 40_000
                ? Math.floor(nodeCount * 2.4)
                : Math.min(180_000, Math.floor(nodeCount * 1.9));
    const perNodeEdgeCap =
      nodeCount <= 500
        ? 18
        : nodeCount <= 1_500
          ? 12
          : nodeCount <= 5_000
            ? 7
            : nodeCount <= 15_000
              ? 4
              : nodeCount <= 40_000
                ? 3
                : 2;

    const edgeSrc: number[] = [];
    const edgeDst: number[] = [];
    const edgeDistList: number[] = [];
    const edgeFlagList: number[] = [];
    const seenUndirected = direction === "mutual" || direction === "all" ? new Set<number>() : null;
    const seenMutual = new Set<number>();

    // Always include tree-spanning edges from closer rings first so every visible node stays connected!
    const hasIncoming = new Uint8Array(nodeCount);
    hasIncoming[0] = 1;

    // Pass 1: root's edges + spanning parent edges + prioritized mutual/peer community edges.
    // Prioritizing mutual & non-mega-hub peer links preserves real community clusters instead
    // of letting raw CSR ID order connect every node only to the same handful of global hubs.
    const candTargets: number[] = [];
    const candMutual: number[] = [];
    const candScore: number[] = [];
    const candOrder: number[] = [];

    for (let i = 0; i < nodeCount && edgeSrc.length < maxTotalEdges; i++) {
      const uGid = selectedIds[i];
      const uDist = distances[i];
      const cap = i === 0 ? Math.min(nodeCount, 500) : perNodeEdgeCap;

      if (i === 0) {
        let added = 0;
        this.forEachFollowedId(uGid, (vGid) => {
          if (edgeSrc.length >= maxTotalEdges) return;
          const vIdx = selectedMap.get(vGid);
          if (vIdx === undefined || vIdx === i) return;
          const isMutual = this.isFollowingById(vGid, uGid);
          if (direction === "mutual" && !isMutual) return;
          const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
          if (!isSpanning && added >= cap) return;

          const a = i < vIdx ? i : vIdx;
          const b = i < vIdx ? vIdx : i;
          const pairKey = a * 262144 + b;
          if (seenUndirected) {
            if (seenUndirected.has(pairKey)) return;
            seenUndirected.add(pairKey);
          } else if (isMutual) {
            if (seenMutual.has(pairKey)) return;
            seenMutual.add(pairKey);
          }

          edgeSrc.push(i);
          edgeDst.push(vIdx);
          edgeDistList.push(Math.min(uDist, distances[vIdx]));
          edgeFlagList.push(isMutual ? 1 : 0);
          hasIncoming[vIdx] = 1;
          added++;
        });
        continue;
      }

      candTargets.length = 0;
      candMutual.length = 0;
      candScore.length = 0;

      this.forEachFollowedId(uGid, (vGid) => {
        const vIdx = selectedMap.get(vGid);
        if (vIdx === undefined || vIdx === i) return;
        const isMutual = this.isFollowingById(vGid, uGid);
        if (direction === "mutual" && !isMutual) return;
        const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
        // Prefer spanning edges first, then mutual peer links (attenuating mega-celebrities),
        // then non-mutual peer follows so communities stay tightly connected.
        const specificity = 10 / Math.log10(followerCounts[vIdx] + 25);
        const score = (isSpanning ? 1000 : 0) + (isMutual ? 100 : 0) + specificity;
        candTargets.push(vIdx);
        candMutual.push(isMutual ? 1 : 0);
        candScore.push(score);
      });

      const candLen = candTargets.length;
      if (candLen === 0) continue;

      candOrder.length = candLen;
      for (let k = 0; k < candLen; k++) candOrder[k] = k;
      if (candLen > cap) {
        candOrder.sort((a, b) => candScore[b] - candScore[a]);
      }

      let added = 0;
      for (let k = 0; k < candLen && edgeSrc.length < maxTotalEdges; k++) {
        const idx = candOrder[k];
        const vIdx = candTargets[idx];
        const isMutual = candMutual[idx] !== 0;
        const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
        if (!isSpanning && added >= cap) break;

        const a = i < vIdx ? i : vIdx;
        const b = i < vIdx ? vIdx : i;
        const pairKey = a * 262144 + b;
        if (seenUndirected) {
          if (seenUndirected.has(pairKey)) continue;
          seenUndirected.add(pairKey);
        } else if (isMutual) {
          if (seenMutual.has(pairKey)) continue;
          seenMutual.add(pairKey);
        }

        edgeSrc.push(i);
        edgeDst.push(vIdx);
        edgeDistList.push(Math.min(uDist, distances[vIdx]));
        edgeFlagList.push(isMutual ? 1 : 0);
        hasIncoming[vIdx] = 1;
        added++;
      }
    }

    // Pass 2: if "all" or "outbound" left any distance > 0 node without a visible edge,
    // connect it to its highest-follower visible follower (keeps no floating orphans).
    if (direction !== "mutual") {
      for (let vIdx = 1; vIdx < nodeCount && edgeSrc.length < maxTotalEdges; vIdx++) {
        if (hasIncoming[vIdx]) continue;
        const vGid = selectedIds[vIdx];
        let bestParent = -1;
        let bestDist = 255;
        let bestFollowers = -1;
        this.forEachFollowerId(vGid, (uGid) => {
          const uIdx = selectedMap.get(uGid);
          if (uIdx === undefined || uIdx === vIdx) return;
          const ud = distances[uIdx];
          const uf = followerCounts[uIdx];
          if (ud < bestDist || (ud === bestDist && uf > bestFollowers)) {
            bestParent = uIdx;
            bestDist = ud;
            bestFollowers = uf;
          }
        });
        if (bestParent !== -1) {
          edgeSrc.push(bestParent);
          edgeDst.push(vIdx);
          edgeDistList.push(bestDist);
          edgeFlagList.push(this.isFollowingById(vGid, selectedIds[bestParent]) ? 1 : 0);
          hasIncoming[vIdx] = 1;
        }
      }
    }

    const edgeCount = edgeSrc.length;
    const edges = new Uint32Array(edgeCount * 2);
    for (let i = 0; i < edgeCount; i++) {
      edges[i * 2] = edgeSrc[i];
      edges[i * 2 + 1] = edgeDst[i];
    }

    return {
      nodeCount,
      edgeCount,
      rootIndex: 0,
      focusIndex: focusGraphId !== -1 ? (selectedMap.get(focusGraphId) ?? -1) : -1,
      pubKeys,
      overmutedPubKeys: this.includeOvermuted ? [] : this.getOvermutedPubKeys(),
      distances,
      followerCounts,
      followingCounts,
      mutualFriendCounts,
      edges,
      edgeDistances: Uint8Array.from(edgeDistList),
      edgeFlags: Uint8Array.from(edgeFlagList),
      userCountByDistance,
    };
  }
}
