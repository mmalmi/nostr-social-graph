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
const HEX_ASCII_CODES = new Uint8Array(16);
for (let i = 0; i < 16; i++) HEX_ASCII_CODES[i] = i < 10 ? 48 + i : 87 + i;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const BYTE_HEX_U16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  const hi = HEX_ASCII_CODES[i >>> 4];
  const lo = HEX_ASCII_CODES[i & 15];
  BYTE_HEX_U16[i] = IS_LITTLE_ENDIAN ? hi | (lo << 8) : (hi << 8) | lo;
}
const ASCII_DECODER = typeof TextDecoder !== "undefined" ? new TextDecoder("ascii") : null;
const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) HEX_NIBBLE[65 + i] = HEX_NIBBLE[97 + i] = 10 + i;

function hexAt(bytes: Uint8Array, start: number, len: number): string {
  if (len === 32) {
    return (
      BYTE_HEX[bytes[start]] +
      BYTE_HEX[bytes[start + 1]] +
      BYTE_HEX[bytes[start + 2]] +
      BYTE_HEX[bytes[start + 3]] +
      BYTE_HEX[bytes[start + 4]] +
      BYTE_HEX[bytes[start + 5]] +
      BYTE_HEX[bytes[start + 6]] +
      BYTE_HEX[bytes[start + 7]] +
      BYTE_HEX[bytes[start + 8]] +
      BYTE_HEX[bytes[start + 9]] +
      BYTE_HEX[bytes[start + 10]] +
      BYTE_HEX[bytes[start + 11]] +
      BYTE_HEX[bytes[start + 12]] +
      BYTE_HEX[bytes[start + 13]] +
      BYTE_HEX[bytes[start + 14]] +
      BYTE_HEX[bytes[start + 15]] +
      BYTE_HEX[bytes[start + 16]] +
      BYTE_HEX[bytes[start + 17]] +
      BYTE_HEX[bytes[start + 18]] +
      BYTE_HEX[bytes[start + 19]] +
      BYTE_HEX[bytes[start + 20]] +
      BYTE_HEX[bytes[start + 21]] +
      BYTE_HEX[bytes[start + 22]] +
      BYTE_HEX[bytes[start + 23]] +
      BYTE_HEX[bytes[start + 24]] +
      BYTE_HEX[bytes[start + 25]] +
      BYTE_HEX[bytes[start + 26]] +
      BYTE_HEX[bytes[start + 27]] +
      BYTE_HEX[bytes[start + 28]] +
      BYTE_HEX[bytes[start + 29]] +
      BYTE_HEX[bytes[start + 30]] +
      BYTE_HEX[bytes[start + 31]]
    );
  }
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

function gallopLowerBound(arr: Uint32Array, start: number, end: number, target: number): number {
  if (start >= end || arr[start] >= target) return start;
  let step = 1;
  let prev = start;
  let cur = start + 1;
  while (cur < end && arr[cur] < target) {
    prev = cur;
    step <<= 1;
    cur = start + step;
  }
  let lo = prev + 1;
  let hi = cur < end ? cur : end - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo;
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

export interface SpotlightConnectionItem {
  pubKey: string;
  /** 1 = mutual, 2 = outgoing (pubKey follows neighbor), 3 = incoming (neighbor follows pubKey) */
  dir: 1 | 2 | 3;
}

export interface SpotlightConnectionsResult {
  pubKey: string;
  /** Full-graph counts (respecting includeOvermuted filtering) */
  mutualCount: number;
  outgoingCount: number;
  incomingCount: number;
  /** Subset of those connections whose neighbor is present in the active visual subgraph */
  visibleMutualCount: number;
  visibleOutgoingCount: number;
  visibleIncomingCount: number;
  /** Prioritized, capped list of visible connections (mutuals -> outgoing -> incoming) */
  connections: SpotlightConnectionItem[];
}

export type VisualGraphBuilderMode = "ppr" | "bfs";

export interface VisualSubgraphProgress {
  stage: string;
  /** Normalized progress within subgraph extraction (`0..1`). */
  progress: number;
}

export type SubgraphProgressCallback = (progress: VisualSubgraphProgress) => void;

export interface VisualSubgraphOptions {
  maxDistance: number;
  nodeLimit: number;
  focusPubKey?: string;
  /** Node-ranking builder strategy (`"ppr"` default, `"bfs"` optional). */
  builder?: VisualGraphBuilderMode;
}

/**
 * Default overmute ratio threshold (matching iris-social / iris-client):
 * a user is overmuted when, at the closest follow distance from root with any
 * follower or muter opinion, `muters * threshold > followers` (or root mutes them directly).
 */
export const DEFAULT_OVERMUTE_THRESHOLD = 3;
export const DEFAULT_BRIDGE_MIN_OVERMUTED_FOLLOWS = 10;
export const DEFAULT_BRIDGE_MIN_OVERMUTED_RATIO = 0.1;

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
  private nonPropBits: Uint32Array = new Uint32Array(0);
  private overmutedIds: number[] = [];
  private cachedOvermutedPubKeys: string[] | null = null;
  private cachedMutualFriendCounts: Uint16Array | null = null;
  private cachedPprScores: { scores: Float32Array; directSeed: number } | null = null;
  private visibleDistances: Int32Array = new Int32Array(0);
  private visibleBfsOrder: Uint32Array = new Uint32Array(0);
  private visibleDistanceOffsets: Uint32Array = new Uint32Array(1);
  private visibleMaxDistance = 0;
  private visibleCountByDistance: Uint32Array = new Uint32Array(0);
  private visibleReachableCount = 0;
  private includeOvermuted = false;
  private lastVisualSelectedIdx: Int32Array | null = null;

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

    const markIfOvermuted = (id: number) => {
      if (id < 0 || id >= total || id === this.rootId) return;
      if (((bits[id >>> 5] >>> (id & 31)) & 1) === 1) return;
      if (!this.computeOvermutedById(id, DEFAULT_OVERMUTE_THRESHOLD)) return;
      bits[id >>> 5] |= 1 << (id & 31);
      overmutedIds.push(id);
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

    // Flag non-root bad-neighborhood bridges (>= 10 overmuted follows AND >= 10% of
    // follows overmuted) via a single inverted pass over `overmutedIds`. Bridges stay
    // visible themselves if not overmuted, but do not propagate outgoing follows in BFS.
    const nonPropBits = new Uint32Array(bitWords);
    if (overmutedIds.length >= DEFAULT_BRIDGE_MIN_OVERMUTED_FOLLOWS) {
      const omFollowCounts = new Uint32Array(total);
      const bridgeCandidates: number[] = [];
      for (let i = 0; i < overmutedIds.length; i++) {
        this.forEachFollowerId(overmutedIds[i], (u) => {
          if (u === this.rootId || u < 0 || u >= total) return;
          const next = ++omFollowCounts[u];
          if (next === DEFAULT_BRIDGE_MIN_OVERMUTED_FOLLOWS) {
            bridgeCandidates.push(u);
          }
        });
      }
      for (let i = 0; i < bridgeCandidates.length; i++) {
        const u = bridgeCandidates[i];
        const totalFollows = this.followingCountById(u);
        if (
          totalFollows > 0 &&
          omFollowCounts[u] / totalFollows >= DEFAULT_BRIDGE_MIN_OVERMUTED_RATIO
        ) {
          nonPropBits[u >>> 5] |= 1 << (u & 31);
        }
      }
    }

    // Build overmute- and bridge-pruned visible BFS from root so accounts reachable ONLY
    // through overmuted intermediaries or bad-neighborhood bridges are excluded from the
    // visible graph, follow-distance lists, isInSocialGraph, and live event ingress.
    const visDistances = new Int32Array(total).fill(-1);
    const visQueue = new Uint32Array(total);
    const visOffsets: number[] = [0];
    const hasOverlay = this.followOverlay.size > 0;
    const followOffsets = this.followOffsets;
    const followTargets = this.followTargets;

    let vHead = 0;
    let vTail = 0;
    if (this.rootId >= 0 && this.rootId < total) {
      visDistances[this.rootId] = 0;
      visQueue[vTail++] = this.rootId;
    }

    let vCurDist = 0;
    while (vHead < vTail) {
      const u = visQueue[vHead++];
      const du = visDistances[u];
      while (du > vCurDist) {
        visOffsets.push(vHead - 1);
        vCurDist++;
      }
      if (u !== this.rootId && ((nonPropBits[u >>> 5] >>> (u & 31)) & 1) === 1) {
        continue;
      }
      const nextDist = du + 1;

      const over = hasOverlay ? this.followOverlay.get(u) : undefined;
      if (over !== undefined) {
        for (let i = 0; i < over.length; i++) {
          const v = over[i];
          if (visDistances[v] === -1 && ((bits[v >>> 5] >>> (v & 31)) & 1) === 0) {
            visDistances[v] = nextDist;
            visQueue[vTail++] = v;
          }
        }
      } else if (u < baseN) {
        const s = followOffsets[u];
        const e = followOffsets[u + 1];
        for (let p = s; p < e; p++) {
          const v = followTargets[p];
          if (visDistances[v] === -1 && ((bits[v >>> 5] >>> (v & 31)) & 1) === 0) {
            visDistances[v] = nextDist;
            visQueue[vTail++] = v;
          }
        }
      }
    }
    visOffsets.push(vTail);

    const visMaxDist = Math.max(0, visOffsets.length - 2);
    const visByDist = new Uint32Array(visMaxDist + 1);
    for (let d = 0; d <= visMaxDist; d++) {
      visByDist[d] = visOffsets[d + 1] - visOffsets[d];
    }

    this.overmutedBits = bits;
    this.nonPropBits = nonPropBits;
    this.overmutedIds = overmutedIds;
    this.cachedOvermutedPubKeys = null;
    this.cachedMutualFriendCounts = null;
    this.cachedPprScores = null;
    this.visibleDistances = visDistances;
    this.visibleBfsOrder = visQueue;
    this.visibleDistanceOffsets = Uint32Array.from(visOffsets);
    this.visibleMaxDistance = visMaxDist;
    this.visibleCountByDistance = visByDist;
    this.visibleReachableCount = vTail;
  }

  private activeDistances(): Int32Array {
    return this.includeOvermuted ? this.distances : this.visibleDistances;
  }

  private activeBfsOrder(): Uint32Array {
    return this.includeOvermuted ? this.bfsOrder : this.visibleBfsOrder;
  }

  private activeDistanceOffsets(): Uint32Array {
    return this.includeOvermuted ? this.distanceOffsets : this.visibleDistanceOffsets;
  }

  private activeMaxDistance(): number {
    return this.includeOvermuted ? this.maxDistance : this.visibleMaxDistance;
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
    this.cachedMutualFriendCounts = null;
    this.cachedPprScores = null;
    return true;
  }

  private isHiddenById(id: number): boolean {
    return !this.includeOvermuted && this.isOvermutedById(id);
  }

  getOvermutedPubKeys(): string[] {
    if (this.cachedOvermutedPubKeys !== null) {
      return this.cachedOvermutedPubKeys;
    }
    const len = this.overmutedIds.length;
    const out = new Array<string>(len);
    const baseN = this.baseNodeCount;
    const isPubkey = this.isPubkey;
    const pubkeyBytes = this.pubkeyBytes;
    if (ASCII_DECODER !== null && len >= 64) {
      const hexAsciiBytes = new Uint8Array(len * 64);
      const hexAscii16 = new Uint16Array(hexAsciiBytes.buffer);
      const batchIndices = new Int32Array(len);
      let batchCount = 0;
      for (let i = 0; i < len; i++) {
        const gid = this.overmutedIds[i];
        if (gid < baseN && isPubkey[gid] === 1) {
          const src = gid * 32;
          const dst = batchCount * 32;
          for (let j = 0; j < 32; j++) {
            hexAscii16[dst + j] = BYTE_HEX_U16[pubkeyBytes[src + j]];
          }
          batchIndices[batchCount++] = i;
        } else {
          out[i] = this.strOf(gid);
        }
      }
      if (batchCount > 0) {
        const joined = ASCII_DECODER.decode(hexAsciiBytes.subarray(0, batchCount * 64));
        for (let k = 0; k < batchCount; k++) {
          const off = k * 64;
          out[batchIndices[k]] = joined.slice(off, off + 64);
        }
      }
    } else {
      for (let i = 0; i < len; i++) {
        out[i] = this.strOf(this.overmutedIds[i]);
      }
    }
    this.cachedOvermutedPubKeys = out;
    return out;
  }

  /**
   * Compute exact followedByFriendsCount for every node in a single ~1ms forward pass
   * over root's visible direct follows, cached until the next graph/root mutation.
   */
  private getCachedMutualFriendCounts(): Uint16Array {
    if (this.cachedMutualFriendCounts !== null) {
      return this.cachedMutualFriendCounts;
    }
    const total = this.totalNodeCount;
    const counts = new Uint16Array(total);
    const baseN = this.baseNodeCount;
    const followOffsets = this.followOffsets;
    const followTargets = this.followTargets;
    const hasFollowOverlay = this.followOverlay.size > 0;
    const includeOvermuted = this.includeOvermuted;
    const overmutedBits = this.overmutedBits;
    const overmutedBitsLen = overmutedBits.length;
    const rootId = this.rootId;

    const visitFriend = (friendId: number) => {
      if (
        !includeOvermuted &&
        friendId !== rootId &&
        (friendId >>> 5) < overmutedBitsLen &&
        ((overmutedBits[friendId >>> 5] >>> (friendId & 31)) & 1) === 1
      ) {
        return;
      }
      if (hasFollowOverlay) {
        const over = this.followOverlay.get(friendId);
        if (over !== undefined) {
          for (let k = 0; k < over.length; k++) {
            const v = over[k];
            if (counts[v] < 65535) counts[v]++;
          }
          return;
        }
      }
      if (friendId < baseN) {
        const fs = followOffsets[friendId];
        const fe = followOffsets[friendId + 1];
        for (let p = fs; p < fe; p++) {
          const v = followTargets[p];
          if (counts[v] < 65535) counts[v]++;
        }
      }
    };
    this.forEachFollowedId(rootId, visitFriend);
    this.cachedMutualFriendCounts = counts;
    return counts;
  }

  /**
   * Personalized PageRank directly over the flat CSR arrays, respecting overmuted
   * exclusions and non-propagating bad-neighborhood bridges. Cached per (root, version).
   */
  computePageRankScores(
    onProgress?: (fraction: number) => void
  ): { scores: Float32Array; directSeed: number } {
    if (this.cachedPprScores !== null) {
      onProgress?.(1);
      return this.cachedPprScores;
    }
    const total = this.totalNodeCount;
    const rootId = this.rootId;
    const activeOrder = this.activeBfsOrder();
    const activeCount = this.includeOvermuted ? this.reachableCount : this.visibleReachableCount;
    if (activeCount <= 1 || rootId < 0 || rootId >= total) {
      const empty = { scores: new Float32Array(total), directSeed: 0 };
      if (rootId >= 0 && rootId < total) empty.scores[rootId] = 1;
      this.cachedPprScores = empty;
      onProgress?.(1);
      return empty;
    }

    const baseN = this.baseNodeCount;
    const followOffsets = this.followOffsets;
    const followTargets = this.followTargets;
    const hasOverlay = this.followOverlay.size > 0;
    const includeOvermuted = this.includeOvermuted;
    const overmutedBits = this.overmutedBits;
    const overmutedBitsLen = overmutedBits.length;
    const nonPropBits = this.nonPropBits;
    const nonPropBitsLen = nonPropBits.length;
    const damping = 0.5;
    const restart = 1 - damping;
    const tolerance = 1e-7;
    const maxIterations = 24;

    const scales = new Float64Array(total);
    let rootCleanOutDeg = 0;

    for (let k = 0; k < activeCount; k++) {
      const u = activeOrder[k];
      if (
        !includeOvermuted &&
        u !== rootId &&
        (u >>> 5) < nonPropBitsLen &&
        ((nonPropBits[u >>> 5] >>> (u & 31)) & 1) === 1
      ) {
        continue;
      }
      let deg = 0;
      const over = hasOverlay ? this.followOverlay.get(u) : undefined;
      if (over !== undefined) {
        if (includeOvermuted) {
          deg = over.length;
        } else {
          for (let j = 0; j < over.length; j++) {
            const v = over[j];
            if (v === u) continue;
            if (v !== rootId && (v >>> 5) < overmutedBitsLen && ((overmutedBits[v >>> 5] >>> (v & 31)) & 1) === 1) {
              continue;
            }
            deg++;
          }
        }
      } else if (u < baseN) {
        const s = followOffsets[u];
        const e = followOffsets[u + 1];
        if (includeOvermuted) {
          deg = e - s;
        } else {
          for (let p = s; p < e; p++) {
            const v = followTargets[p];
            if (v === u) continue;
            if (v !== rootId && (v >>> 5) < overmutedBitsLen && ((overmutedBits[v >>> 5] >>> (v & 31)) & 1) === 1) {
              continue;
            }
            deg++;
          }
        }
      }
      if (u === rootId) rootCleanOutDeg = deg;
      if (deg > 0) scales[u] = damping / deg;
    }

    let cur = new Float64Array(total);
    let nxt = new Float64Array(total);
    cur[rootId] = 1;

    let iterations = 0;
    let residual = Infinity;
    let lastReportMs = performance.now();
    while (iterations < maxIterations && residual > tolerance) {
      let danglingSum = 0;
      for (let k = 0; k < activeCount; k++) {
        const u = activeOrder[k];
        const val = cur[u];
        if (val === 0) continue;
        const sc = scales[u];
        if (sc === 0) {
          danglingSum += val;
          continue;
        }
        const contrib = val * sc;
        const over = hasOverlay ? this.followOverlay.get(u) : undefined;
        if (over !== undefined) {
          for (let j = 0; j < over.length; j++) {
            const v = over[j];
            if (v === u) continue;
            if (!includeOvermuted && v !== rootId && (v >>> 5) < overmutedBitsLen && ((overmutedBits[v >>> 5] >>> (v & 31)) & 1) === 1) {
              continue;
            }
            nxt[v] += contrib;
          }
        } else if (u < baseN) {
          const s = followOffsets[u];
          const e = followOffsets[u + 1];
          if (includeOvermuted) {
            for (let p = s; p < e; p++) {
              nxt[followTargets[p]] += contrib;
            }
          } else {
            for (let p = s; p < e; p++) {
              const v = followTargets[p];
              if (v === u) continue;
              if (v !== rootId && (v >>> 5) < overmutedBitsLen && ((overmutedBits[v >>> 5] >>> (v & 31)) & 1) === 1) {
                continue;
              }
              nxt[v] += contrib;
            }
          }
        }
      }
      nxt[rootId] += restart + damping * danglingSum;
      residual = 0;
      for (let k = 0; k < activeCount; k++) {
        const u = activeOrder[k];
        const diff = nxt[u] - cur[u];
        residual += diff < 0 ? -diff : diff;
        cur[u] = 0;
      }
      const tmp = cur;
      cur = nxt;
      nxt = tmp;
      iterations++;
      if (onProgress) {
        const now = performance.now();
        if (now - lastReportMs >= 30 || iterations === maxIterations || residual <= tolerance) {
          lastReportMs = now;
          onProgress(Math.min(1, iterations / Math.max(iterations, 16)));
        }
      }
    }

    const scores = new Float32Array(total);
    for (let k = 0; k < activeCount; k++) {
      const u = activeOrder[k];
      scores[u] = cur[u];
    }
    const directSeed = rootCleanOutDeg > 0 ? (restart * damping) / rootCleanOutDeg : 0;
    const result = { scores, directSeed };
    this.cachedPprScores = result;
    onProgress?.(1);
    return result;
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
    const maxD = this.activeMaxDistance();
    if (distance < 0 || distance > maxD) return 0;
    const offsets = this.activeDistanceOffsets();
    return offsets[distance + 1] - offsets[distance];
  }

  /** Reachable graph stats excluding overmuted users and overmuted-only paths unless `includeOvermuted` is enabled. */
  visibleSize(): CompactGraphSize {
    if (this.includeOvermuted) {
      return this.size();
    }
    const sizeByDistance: Record<number, number> = {};
    for (let d = 0; d <= this.visibleMaxDistance; d++) {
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
    const dist = this.activeDistances();
    if (id < 0 || id >= dist.length) return 1000;
    const d = dist[id];
    return d === -1 ? 1000 : d;
  }

  getFollowDistance(pubkey: string): number {
    const id = this.idOf(pubkey);
    if (id < 0 || id >= this.distances.length) return 1000;
    const d = this.distances[id];
    return d === -1 ? 1000 : d;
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
    const maxD = this.activeMaxDistance();
    if (distance < 0 || distance > maxD || count <= 0) return [];
    const offsets = this.activeDistanceOffsets();
    const order = this.activeBfsOrder();
    const start = offsets[distance];
    const end = offsets[distance + 1];
    const bucketLen = end - start;
    if (bucketLen === 0) return [];
    if (bucketLen <= count) {
      const out: number[] = [];
      for (let i = start; i < end; i++) {
        out.push(order[i]);
      }
      return out;
    }
    // Exact Floyd sampling directly over the contiguous visible slice.
    const chosen = new Set<number>();
    const out: number[] = [];
    for (let j = bucketLen - count; j < bucketLen; j++) {
      const r = Math.floor(Math.random() * (j + 1));
      const pick = chosen.has(r) ? j : r;
      chosen.add(pick);
      out.push(order[start + pick]);
    }
    return out;
  }

  /**
   * Collect all visible node IDs at `distance`.
   * When `shuffleSeed === 0`, orders by follower count descending;
   * when `shuffleSeed !== 0` (and `distance > 0`), applies a deterministic seeded shuffle
   * so horizontal infinite scroll pages through every user at that distance without duplicates.
   */
  getDistanceUserIds(distance: number, shuffleSeed = 0, andAbove = false): Uint32Array {
    const activeMax = this.activeMaxDistance();
    if (distance < 0 || distance > activeMax) return new Uint32Array(0);
    const maxD = andAbove ? activeMax : distance;
    const offsets = this.activeDistanceOffsets();
    const order = this.activeBfsOrder();
    const startAll = offsets[distance];
    const endAll = offsets[maxD + 1];
    const visibleLen = endAll - startAll;
    if (visibleLen <= 0) return new Uint32Array(0);

    const result = order.slice(startAll, endAll);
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
   * Collect followed, follower, muted, or muter node IDs for `pubKey`.
   * When `shuffleSeed === 0`, orders by closeness to the current root (follow distance
   * ascending) then follower count descending; when `shuffleSeed !== 0`, applies a
   * deterministic seeded Fisher-Yates shuffle so horizontal infinite scroll pages cleanly.
   */
  getSortedRelationIds(
    pubKey: string,
    relation: "following" | "followers" | "muted" | "mutedBy",
    shuffleSeed = 0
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

    if (shuffleSeed !== 0) {
      const relationSalt =
        relation === "following"
          ? 1
          : relation === "followers"
            ? 2
            : relation === "muted"
              ? 3
              : 4;
      const result = Uint32Array.from(ids);
      let state = (shuffleSeed ^ Math.imul(relationSalt, 0x9e3779b1)) >>> 0;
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

    const dist = this.activeDistances();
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
    const activeMax = this.activeMaxDistance();
    if (distance < 0 || distance > activeMax || count <= 0) return [];
    const offsets = this.activeDistanceOffsets();
    const order = this.activeBfsOrder();
    const start = offsets[distance];
    const end = offsets[distance + 1];
    const topIds: number[] = [];
    const topScores: number[] = [];
    for (let i = start; i < end; i++) {
      const id = order[i];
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
  extractVisualSubgraph(
    options: VisualSubgraphOptions,
    onProgress?: SubgraphProgressCallback
  ): VisualSubgraphData {
    const totalNodes = this.totalNodeCount;
    const activeMaxDist = this.activeMaxDistance();
    const activeDistArr = this.activeDistances();
    const activeOffsets = this.activeDistanceOffsets();
    const activeOrder = this.activeBfsOrder();
    const maxDist = Math.max(1, Math.min(options.maxDistance, Math.max(1, activeMaxDist)));
    const requestedLimit = options.nodeLimit;
    const nodeLimit =
      requestedLimit <= 0 || !Number.isFinite(requestedLimit)
        ? Math.max(1, totalNodes)
        : Math.max(10, Math.min(requestedLimit, Math.max(1, totalNodes)));
    const focusGraphId = options.focusPubKey ? this.idOf(options.focusPubKey) : -1;
    const usePprBuilder = options.builder !== "bfs";
    let lastProgressMs = 0;
    const reportProgress = (stage: string, progress: number, force = false) => {
      if (!onProgress) return;
      const now = performance.now();
      if (force || now - lastProgressMs >= 30) {
        lastProgressMs = now;
        onProgress({ stage, progress: Math.max(0, Math.min(1, progress)) });
      }
    };
    reportProgress("Selecting nodes", 0.02, true);

    const baseN = this.baseNodeCount;
    const followOffsets = this.followOffsets;
    const followTargets = this.followTargets;
    const followerOffsets = this.followerOffsets;
    const followerSources = this.followerSources;
    const hasFollowOverlay = this.followOverlay.size > 0;
    const hasFollowerDeltas = this.addedFollowers.size > 0 || this.removedFollowers.size > 0;
    const includeOvermuted = this.includeOvermuted;
    const overmutedBits = this.overmutedBits;
    const overmutedBitsLen = overmutedBits.length;
    const rootId = this.rootId;
    const rootBits = this.rootFollowBits;
    const rootBitsLen = rootBits.length;
    const maxLen = activeDistArr.length;

    const isHiddenFast = (gid: number): boolean => {
      if (includeOvermuted || gid === rootId || gid < 0) return false;
      const word = gid >>> 5;
      return word < overmutedBitsLen && ((overmutedBits[word] >>> (gid & 31)) & 1) === 1;
    };

    const isFollowingFast = (follower: number, target: number): boolean => {
      if (follower === rootId) {
        const w = target >>> 5;
        return w < rootBitsLen && ((rootBits[w] >>> (target & 31)) & 1) === 1;
      }
      if (hasFollowOverlay) {
        const over = this.followOverlay.get(follower);
        if (over !== undefined) {
          return binarySearchRange(over, 0, over.length, target);
        }
      }
      if (follower >= baseN) return false;
      let lo = followOffsets[follower];
      let hi = followOffsets[follower + 1];
      if (lo === hi) return false;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const v = followTargets[mid];
        if (v === target) return true;
        if (v < target) lo = mid + 1;
        else hi = mid;
      }
      return false;
    };

    const userCountByDistance: number[] = [];
    for (let d = 0; d <= activeMaxDist; d++) {
      userCountByDistance.push(activeOffsets[d + 1] - activeOffsets[d]);
    }

    // Flat Int32Array replaces JS Map<number, number> for O(1) L1-cached node lookups (~10x faster)
    const selectedIdx = new Int32Array(totalNodes);
    selectedIdx.fill(-1);
    const selectedIds = new Uint32Array(Math.min(nodeLimit, Math.max(1, totalNodes)));
    let nodeCount = 0;

    const addNode = (gid: number): number => {
      const existing = selectedIdx[gid];
      if (existing !== -1) return existing;
      const idx = nodeCount++;
      selectedIds[idx] = gid;
      selectedIdx[gid] = idx;
      return idx;
    };

    addNode(rootId);
    if (
      focusGraphId !== -1 &&
      focusGraphId !== rootId &&
      focusGraphId < activeDistArr.length &&
      activeDistArr[focusGraphId] >= 0 &&
      !isHiddenFast(focusGraphId)
    ) {
      addNode(focusGraphId);
    }

    // Allocate budget cleanly across distances 1..maxDist so close rings always stay rich
    // while deeper rings still get represented when requested.
    const remainingTotal = Math.max(0, nodeLimit - nodeCount);
    const availablePerDist: number[] = [];
    for (let d = 1; d <= maxDist; d++) {
      availablePerDist.push(d <= activeMaxDist ? activeOffsets[d + 1] - activeOffsets[d] : 0);
    }

    const quotaPerDist: number[] = new Array(maxDist).fill(0);
    if (maxDist === 1) {
      quotaPerDist[0] = Math.min(availablePerDist[0], remainingTotal);
    } else {
      // Reserve up to 55% of budget for distance 1 (all direct follows if they fit),
      // and split remaining budget across distances 2..maxDist (favoring closer rings).
      const d1Cap = Math.min(
        availablePerDist[0],
        Math.max(Math.floor(remainingTotal * 0.55), Math.min(450, remainingTotal))
      );
      quotaPerDist[0] = d1Cap;
      const rem = remainingTotal - d1Cap;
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
        let used = 0;
        for (let i = 0; i < maxDist; i++) used += quotaPerDist[i];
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

    // Score & pick top non-overmuted nodes at each distance without sorting the entire bucket.
    const bfsOrder = activeOrder;
    const mutualCountsAll = this.getCachedMutualFriendCounts();
    let needsDeepRanking = false;
    for (let d = 2; d <= maxDist; d++) {
      const want = quotaPerDist[d - 1];
      if (want > 0 && d <= activeMaxDist && activeOffsets[d + 1] - activeOffsets[d] > want) {
        needsDeepRanking = true;
        break;
      }
    }
    const pprData =
      usePprBuilder && needsDeepRanking
        ? this.computePageRankScores((frac) =>
            reportProgress("Ranking graph", 0.04 + frac * 0.24)
          )
        : null;
    const pprScores = pprData?.scores ?? null;
    const pprInvSeed =
      pprData && pprData.directSeed > 0 ? 1 / pprData.directSeed : 0;

    reportProgress("Selecting nodes", pprData ? 0.3 : 0.12, true);
    for (let d = 1; d <= maxDist; d++) {
      const want = quotaPerDist[d - 1];
      if (want <= 0 || d > activeMaxDist) continue;
      const start = activeOffsets[d];
      const end = activeOffsets[d + 1];
      const visibleLen = end - start;
      if (visibleLen === 0) continue;

      if (visibleLen <= want) {
        for (let i = start; i < end && nodeCount < nodeLimit; i++) {
          addNode(bfsOrder[i]);
        }
        continue;
      }

      const candidates = new Uint32Array(visibleLen);
      const scores = new Float32Array(visibleLen);
      let candCount = 0;
      for (let i = start; i < end; i++) {
        const gid = bfsOrder[i];
        const followers =
          !hasFollowerDeltas && gid < baseN
            ? followerOffsets[gid + 1] - followerOffsets[gid]
            : this.followerCountById(gid);
        let s: number;
        if (d === 1) {
          s = Math.log1p(followers) * 2.5;
          if (isFollowingFast(gid, rootId)) s += 6;
          const following =
            !hasFollowOverlay && gid < baseN
              ? followOffsets[gid + 1] - followOffsets[gid]
              : this.followingCountById(gid);
          s += Math.log1p(following) * 0.4;
        } else if (pprScores !== null && pprInvSeed > 0) {
          // Personalized PageRank score resists Sybil follow-rings while favoring strong WoT support.
          const relRank = pprScores[gid] * pprInvSeed;
          s = Math.log10(relRank + 1e-12) * 3.5 + Math.log1p(followers) * 0.35;
          if (d === 2) {
            const mutual = gid < mutualCountsAll.length ? mutualCountsAll[gid] : 0;
            if (mutual > 0) s += Math.log1p(mutual) * 2.5;
          }
        } else {
          s = Math.log1p(followers) * 2.5;
          if (d === 2) {
            const mutual = gid < mutualCountsAll.length ? mutualCountsAll[gid] : 0;
            if (mutual > 0) s += Math.log1p(mutual) * 5.0;
          }
        }
        candidates[candCount] = gid;
        scores[candCount] = s;
        candCount++;
      }
      if (candCount === 0) continue;

      // O(N) 256-bin histogram top-K selection (immune to massive score ties on 1M+ graphs)
      let minScore = scores[0];
      let maxScore = scores[0];
      for (let i = 1; i < candCount; i++) {
        const s = scores[i];
        if (s < minScore) minScore = s;
        else if (s > maxScore) maxScore = s;
      }
      if (maxScore <= minScore) {
        for (let i = 0; i < candCount && nodeCount < nodeLimit && i < want; i++) {
          addNode(candidates[i]);
        }
        continue;
      }

      const BINS = 256;
      const hist = new Uint32Array(BINS);
      const binScale = (BINS - 1) / (maxScore - minScore);
      for (let i = 0; i < candCount; i++) {
        hist[((scores[i] - minScore) * binScale) | 0]++;
      }

      let acc = 0;
      let cutBin = BINS - 1;
      for (let b = BINS - 1; b >= 0; b--) {
        acc += hist[b];
        if (acc >= want) {
          cutBin = b;
          break;
        }
      }

      let taken = 0;
      const boundaryIndices: number[] = [];
      for (let i = 0; i < candCount; i++) {
        const bin = ((scores[i] - minScore) * binScale) | 0;
        if (bin > cutBin) {
          if (nodeCount < nodeLimit) {
            addNode(candidates[i]);
            taken++;
          }
        } else if (bin === cutBin) {
          boundaryIndices.push(i);
        }
      }
      const needFromBoundary = Math.min(want - taken, nodeLimit - nodeCount);
      if (needFromBoundary > 0 && boundaryIndices.length > 0) {
        if (boundaryIndices.length > needFromBoundary && boundaryIndices.length <= 16_000) {
          boundaryIndices.sort((a, b) => scores[b] - scores[a]);
        }
        for (let i = 0; i < needFromBoundary && i < boundaryIndices.length; i++) {
          addNode(candidates[boundaryIndices[i]]);
        }
      }
    }

    const pubKeys: string[] = new Array(nodeCount);
    const distances = new Uint8Array(nodeCount);
    const followerCounts = new Uint32Array(nodeCount);
    const followingCounts = new Uint32Array(nodeCount);
    const mutualFriendCounts = new Uint32Array(nodeCount);
    const specificity = new Float32Array(nodeCount);
    const distArr = activeDistArr;
    const isPubkey = this.isPubkey;
    const pubkeyBytes = this.pubkeyBytes;

    // Batch-encode 32-byte pubkeys via a single flat ASCII buffer + TextDecoder (~6x faster & zero ConsString GC)
    const useBatchHex = ASCII_DECODER !== null && nodeCount >= 128;
    let hexAsciiBytes: Uint8Array | null = null;
    let hexAscii16: Uint16Array | null = null;
    let batchHexIndices: Int32Array | null = null;
    let batchHexCount = 0;
    if (useBatchHex) {
      hexAsciiBytes = new Uint8Array(nodeCount * 64);
      hexAscii16 = new Uint16Array(hexAsciiBytes.buffer);
      batchHexIndices = new Int32Array(nodeCount);
    }

    for (let i = 0; i < nodeCount; i++) {
      const gid = selectedIds[i];
      if (gid < baseN && isPubkey[gid] === 1) {
        if (hexAscii16 && batchHexIndices) {
          const src = gid * 32;
          const dst = batchHexCount * 32;
          for (let j = 0; j < 32; j++) {
            hexAscii16[dst + j] = BYTE_HEX_U16[pubkeyBytes[src + j]];
          }
          batchHexIndices[batchHexCount++] = i;
        } else {
          pubKeys[i] = hexAt(pubkeyBytes, gid * 32, 32);
        }
      } else {
        pubKeys[i] = this.strOf(gid);
      }
      const rawDist = gid < distArr.length ? distArr[gid] : -1;
      distances[i] = rawDist < 0 || rawDist >= 255 ? 255 : rawDist;
      const fc =
        !hasFollowerDeltas && gid < baseN
          ? followerOffsets[gid + 1] - followerOffsets[gid]
          : this.followerCountById(gid);
      followerCounts[i] = fc;
      followingCounts[i] =
        !hasFollowOverlay && gid < baseN
          ? followOffsets[gid + 1] - followOffsets[gid]
          : this.followingCountById(gid);
      specificity[i] = 10 / Math.log10(fc + 25);
    }

    if (hexAsciiBytes && batchHexIndices && batchHexCount > 0 && ASCII_DECODER) {
      const joined = ASCII_DECODER.decode(hexAsciiBytes.subarray(0, batchHexCount * 64));
      for (let k = 0; k < batchHexCount; k++) {
        const off = k * 64;
        pubKeys[batchHexIndices[k]] = joined.slice(off, off + 64);
      }
    }

    // Copy exact followedByFriendsCount from cached 1ms forward pass over root's direct follows.
    const mutualLen = mutualCountsAll.length;
    for (let i = 1; i < nodeCount; i++) {
      const gid = selectedIds[i];
      if (gid < mutualLen) mutualFriendCounts[i] = mutualCountsAll[gid];
    }
    reportProgress("Building edges", 0.42, true);

    // Extract visual edges with an adaptive per-node cap so small and huge (25k–1M+) graphs
    // stay connected and render crisp structure without starving spanning edges or creating a hairball.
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
                : nodeCount <= 100_000
                  ? Math.floor(nodeCount * 1.9)
                  : Math.floor(nodeCount * 1.5);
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
                : nodeCount <= 100_000
                  ? 2
                  : 1;

    const edgesBuf = new Uint32Array(maxTotalEdges * 2);
    const edgeDistBuf = new Uint8Array(maxTotalEdges);
    const edgeFlagBuf = new Uint8Array(maxTotalEdges);
    let edgeCount = 0;

    // Flat open-addressing Float64 hash set for O(1) zero-GC edge deduplication (~10x faster than JS Set)
    let hashCap = 1024;
    const minHashCap = Math.max(1024, maxTotalEdges * 2 + 16);
    while (hashCap < minHashCap) hashCap <<= 1;
    const hashMask = hashCap - 1;
    const seenTable = new Float64Array(hashCap);
    const edgeKeyStride = nodeCount + 1;

    const tryMarkSeen = (a: number, b: number): boolean => {
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = lo * edgeKeyStride + hi + 1;
      let slot = (Math.imul(lo, 2654435761) ^ Math.imul(hi, 2246822519)) & hashMask;
      while (true) {
        const cur = seenTable[slot];
        if (cur === 0) {
          seenTable[slot] = key;
          return true;
        }
        if (cur === key) return false;
        slot = (slot + 1) & hashMask;
      }
    };

    // Always include tree-spanning edges from closer rings first so every visible node stays connected!
    const hasIncoming = new Uint8Array(nodeCount);
    hasIncoming[0] = 1;
    let connectedCount = 1;

    const emitEdge = (uIdx: number, vIdx: number, uDist: number, isMutual: boolean): boolean => {
      if (edgeCount >= maxTotalEdges) return false;
      if (isMutual) {
        if (!tryMarkSeen(uIdx, vIdx)) return false;
      }
      const vDist = distances[vIdx];
      edgesBuf[edgeCount * 2] = uIdx;
      edgesBuf[edgeCount * 2 + 1] = vIdx;
      edgeDistBuf[edgeCount] = uDist < vDist ? uDist : vDist;
      edgeFlagBuf[edgeCount] = isMutual ? 1 : 0;
      edgeCount++;
      if (hasIncoming[vIdx] === 0) {
        hasIncoming[vIdx] = 1;
        connectedCount++;
      }
      return true;
    };

    // Tiny fixed-size top-K insertion buffers eliminate per-node Array.sort() completely!
    const topV = new Int32Array(perNodeEdgeCap);
    const topMut = new Uint8Array(perNodeEdgeCap);
    const topScore = new Float32Array(perNodeEdgeCap);

    // Pass 1: root's edges + spanning parent edges + prioritized mutual/peer community edges.
    const edgeProgressStride = Math.max(1024, nodeCount >> 4);
    for (let i = 0; i < nodeCount && edgeCount < maxTotalEdges; i++) {
      if (onProgress && i > 0 && (i & 1023) === 0 && i % edgeProgressStride === 0) {
        reportProgress("Building edges", 0.42 + 0.46 * (i / nodeCount));
      }
      const uGid = selectedIds[i];
      const uDist = distances[i];

      if (i === 0) {
        const rootCap = Math.min(nodeCount, 500);
        let added = 0;
        const visitRootTarget = (vGid: number) => {
          if (edgeCount >= maxTotalEdges) return;
          const vIdx = selectedIdx[vGid];
          if (vIdx <= 0) return;
          const isMutual = isFollowingFast(vGid, uGid);
          const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
          if (!isSpanning && added >= rootCap) return;
          if (emitEdge(0, vIdx, uDist, isMutual)) added++;
        };
        this.forEachFollowedId(uGid, visitRootTarget);
        continue;
      }

      const cap = perNodeEdgeCap;
      let topCount = 0;
      let cutoff = -1;

      const insertTopCandidate = (vIdx: number, isMut: number, score: number) => {
        if (topCount < cap) {
          let pos = topCount++;
          while (pos > 0 && topScore[pos - 1] < score) {
            topScore[pos] = topScore[pos - 1];
            topV[pos] = topV[pos - 1];
            topMut[pos] = topMut[pos - 1];
            pos--;
          }
          topScore[pos] = score;
          topV[pos] = vIdx;
          topMut[pos] = isMut;
          if (topCount === cap) cutoff = topScore[cap - 1];
        } else if (score > cutoff) {
          let pos = cap - 1;
          while (pos > 0 && topScore[pos - 1] < score) {
            topScore[pos] = topScore[pos - 1];
            topV[pos] = topV[pos - 1];
            topMut[pos] = topMut[pos - 1];
            pos--;
          }
          topScore[pos] = score;
          topV[pos] = vIdx;
          topMut[pos] = isMut;
          cutoff = topScore[cap - 1];
        }
      };

      // Fast L1-sequential path for base CSR nodes without overlay mutations:
      // Both followTargets[u] and followerSources[u] are strictly sorted ascending,
      // so checking mutual edges is a sequential two-pointer merge with ZERO random binary searches!
      if (!hasFollowOverlay && !hasFollowerDeltas && uGid < baseN) {
        const fs = followOffsets[uGid];
        const fe = followOffsets[uGid + 1];
        if (fs === fe) continue;
        const rs = followerOffsets[uGid];
        const re = followerOffsets[uGid + 1];
        const outDeg = fe - fs;
        const inDeg = re - rs;

        if (inDeg === 0) {
          // Node has 0 followers -> zero edges can be mutual! Pure sequential scan.
          for (let p = fs; p < fe && edgeCount < maxTotalEdges; p++) {
            const vIdx = selectedIdx[followTargets[p]];
            if (vIdx === -1 || vIdx === i) continue;
            if (distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0) {
              emitEdge(i, vIdx, uDist, false);
            } else {
              const spec = specificity[vIdx];
              if (topCount < cap || spec > cutoff) {
                insertTopCandidate(vIdx, 0, spec);
              }
            }
          }
        } else if (inDeg <= outDeg * 6) {
          // Sequential two-pointer merge over followTargets[fs..fe] and followerSources[rs..re]
          let rp = rs;
          for (let p = fs; p < fe && edgeCount < maxTotalEdges; p++) {
            const vGid = followTargets[p];
            const vIdx = selectedIdx[vGid];
            if (vIdx === -1 || vIdx === i) continue;
            const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
            const spec = specificity[vIdx];
            if (!isSpanning && topCount === cap && 100 + spec <= cutoff) continue;

            if (rp < re && followerSources[rp] < vGid) {
              rp = gallopLowerBound(followerSources, rp, re, vGid);
            }
            const isMutual = rp < re && followerSources[rp] === vGid;
            if (isSpanning) {
              emitEdge(i, vIdx, uDist, isMutual);
            } else {
              const score = (isMutual ? 100 : 0) + spec;
              if (topCount < cap || score > cutoff) {
                insertTopCandidate(vIdx, isMutual ? 1 : 0, score);
              }
            }
          }
        } else {
          // Celebrity node with huge inDeg >> outDeg: binary-search the smaller of followerSources[u] or followTargets[v]
          for (let p = fs; p < fe && edgeCount < maxTotalEdges; p++) {
            const vGid = followTargets[p];
            const vIdx = selectedIdx[vGid];
            if (vIdx === -1 || vIdx === i) continue;
            const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
            const spec = specificity[vIdx];
            if (!isSpanning && topCount === cap && 100 + spec <= cutoff) continue;

            const vOutDeg = followOffsets[vGid + 1] - followOffsets[vGid];
            const isMutual =
              vOutDeg === 0
                ? false
                : vOutDeg < inDeg
                  ? binarySearchRange(followTargets, followOffsets[vGid], followOffsets[vGid + 1], uGid)
                  : binarySearchRange(followerSources, rs, re, vGid);
            if (isSpanning) {
              emitEdge(i, vIdx, uDist, isMutual);
            } else {
              const score = (isMutual ? 100 : 0) + spec;
              if (topCount < cap || score > cutoff) {
                insertTopCandidate(vIdx, isMutual ? 1 : 0, score);
              }
            }
          }
        }
      } else {
        const considerTarget = (vGid: number) => {
          const vIdx = selectedIdx[vGid];
          if (vIdx === -1 || vIdx === i) return;
          const isSpanning = distances[vIdx] === uDist + 1 && hasIncoming[vIdx] === 0;
          const spec = specificity[vIdx];
          if (!isSpanning && topCount === cap && 100 + spec <= cutoff) return;

          const isMutual = isFollowingFast(vGid, uGid);
          if (isSpanning) {
            emitEdge(i, vIdx, uDist, isMutual);
            return;
          }
          const score = (isMutual ? 100 : 0) + spec;
          if (topCount < cap || score > cutoff) {
            insertTopCandidate(vIdx, isMutual ? 1 : 0, score);
          }
        };

        const over = hasFollowOverlay ? this.followOverlay.get(uGid) : undefined;
        if (over !== undefined) {
          for (let k = 0; k < over.length && edgeCount < maxTotalEdges; k++) {
            considerTarget(over[k]);
          }
        } else if (uGid < baseN) {
          const fs = followOffsets[uGid];
          const fe = followOffsets[uGid + 1];
          for (let p = fs; p < fe && edgeCount < maxTotalEdges; p++) {
            considerTarget(followTargets[p]);
          }
        }
      }

      for (let k = 0; k < topCount && edgeCount < maxTotalEdges; k++) {
        const vIdx = topV[k];
        if (hasIncoming[vIdx] === 0 || edgeCount + (nodeCount - connectedCount) < maxTotalEdges) {
          emitEdge(i, vIdx, uDist, topMut[k] !== 0);
        }
      }
    }

    // Pass 2: if any distance > 0 node was left without a visible edge,
    // connect it to its highest-follower visible follower (keeps no floating orphans).
    for (let vIdx = 1; vIdx < nodeCount && edgeCount < maxTotalEdges; vIdx++) {
      if (hasIncoming[vIdx]) continue;
      const vGid = selectedIds[vIdx];
      let bestParent = -1;
      let bestDist = 255;
      let bestFollowers = -1;

      const considerFollower = (uGid: number) => {
        const uIdx = selectedIdx[uGid];
        if (uIdx === -1 || uIdx === vIdx) return;
        const ud = distances[uIdx];
        const uf = followerCounts[uIdx];
        if (ud < bestDist || (ud === bestDist && uf > bestFollowers)) {
          bestParent = uIdx;
          bestDist = ud;
          bestFollowers = uf;
        }
      };

      if (!hasFollowerDeltas && vGid < baseN) {
        const fs = followerOffsets[vGid];
        const fe = followerOffsets[vGid + 1];
        for (let p = fs; p < fe; p++) {
          considerFollower(followerSources[p]);
        }
      } else {
        this.forEachFollowerId(vGid, considerFollower);
      }

      if (bestParent !== -1) {
        edgesBuf[edgeCount * 2] = bestParent;
        edgesBuf[edgeCount * 2 + 1] = vIdx;
        edgeDistBuf[edgeCount] = bestDist;
        edgeFlagBuf[edgeCount] = isFollowingFast(vGid, selectedIds[bestParent]) ? 1 : 0;
        edgeCount++;
        hasIncoming[vIdx] = 1;
      }
    }

    this.lastVisualSelectedIdx = selectedIdx;
    reportProgress("Building edges", 1, true);

    return {
      nodeCount,
      edgeCount,
      rootIndex: 0,
      focusIndex: focusGraphId !== -1 ? selectedIdx[focusGraphId] : -1,
      pubKeys,
      overmutedPubKeys: includeOvermuted ? [] : this.getOvermutedPubKeys(),
      distances,
      followerCounts,
      followingCounts,
      mutualFriendCounts,
      edges: edgesBuf.slice(0, edgeCount * 2),
      edgeDistances: edgeDistBuf.slice(0, edgeCount),
      edgeFlags: edgeFlagBuf.slice(0, edgeCount),
      userCountByDistance,
    };
  }

  /**
   * Compute a single user's real spotlight connections (mutual, outgoing, incoming) on demand
   * from the full CSR graph, prioritized and capped for clean rendering across the currently
   * extracted visual subgraph without inflating the background graph's edge budget.
   */
  getNodeSpotlightConnections(
    pubKey: string,
    options: {
      maxTotal?: number;
      maxMutual?: number;
      maxOutgoing?: number;
      maxIncoming?: number;
    } = {}
  ): SpotlightConnectionsResult {
    const normalized = pubKey.toLowerCase();
    const uGid = this.idOf(normalized);
    if (uGid < 0) {
      return {
        pubKey: normalized,
        mutualCount: 0,
        outgoingCount: 0,
        incomingCount: 0,
        visibleMutualCount: 0,
        visibleOutgoingCount: 0,
        visibleIncomingCount: 0,
        connections: [],
      };
    }

    const baseMaxMutual = Math.max(0, options.maxMutual ?? 160);
    const baseMaxOutgoing = Math.max(0, options.maxOutgoing ?? 140);
    const baseMaxIncoming = Math.max(0, options.maxIncoming ?? 140);
    const defaultTotal = baseMaxMutual + baseMaxOutgoing + baseMaxIncoming;
    const maxTotal =
      options.maxTotal !== undefined
        ? Math.max(12, Math.min(600, options.maxTotal))
        : Math.max(12, Math.min(600, defaultTotal));
    const cappedMaxMutual = Math.min(maxTotal, baseMaxMutual);
    const cappedMaxOutgoing = Math.min(maxTotal, baseMaxOutgoing);
    const cappedMaxIncoming = Math.min(maxTotal, baseMaxIncoming);

    const visIdx = this.lastVisualSelectedIdx;
    const isVisible = (gid: number): boolean =>
      visIdx === null || (gid >= 0 && gid < visIdx.length && visIdx[gid] >= 0);

    const rankScore = (gid: number): number => {
      const d = this.getDistanceById(gid);
      const distBonus =
        d === 0 ? 10_000 : d === 1 ? 5_000 : d === 2 ? 1_500 : d === 3 ? 400 : 0;
      return distBonus + Math.log2(this.followerCountById(gid) + 2) * 120;
    };

    const followingSet = new Set<number>();
    this.forEachFollowedId(uGid, (v) => {
      if (v !== uGid && !this.isHiddenById(v)) {
        followingSet.add(v);
      }
    });

    const mutualSet = new Set<number>();
    const visMutuals: Array<{ id: number; score: number }> = [];
    const visIncoming: Array<{ id: number; score: number }> = [];
    let mutualCount = 0;
    let incomingCount = 0;

    this.forEachFollowerId(uGid, (v) => {
      if (v === uGid || this.isHiddenById(v)) return;
      if (followingSet.has(v)) {
        if (!mutualSet.has(v)) {
          mutualSet.add(v);
          mutualCount++;
          if (isVisible(v)) {
            visMutuals.push({ id: v, score: rankScore(v) });
          }
        }
      } else {
        incomingCount++;
        if (isVisible(v)) {
          visIncoming.push({ id: v, score: rankScore(v) });
        }
      }
    });

    const visOutgoing: Array<{ id: number; score: number }> = [];
    let outgoingCount = 0;
    for (const v of followingSet) {
      if (mutualSet.has(v)) continue;
      outgoingCount++;
      if (isVisible(v)) {
        visOutgoing.push({ id: v, score: rankScore(v) });
      }
    }

    const byScoreDesc = (a: { score: number }, b: { score: number }) => b.score - a.score;
    visMutuals.sort(byScoreDesc);
    visOutgoing.sort(byScoreDesc);
    visIncoming.sort(byScoreDesc);

    // Let unused mutual/outgoing slots flow into the other categories while capping incoming hubs.
    const takeMutual = Math.min(
      visMutuals.length,
      Math.min(maxTotal, cappedMaxMutual + Math.max(0, cappedMaxOutgoing - visOutgoing.length))
    );
    const remAfterMutual = maxTotal - takeMutual;
    const takeOutgoing = Math.min(
      visOutgoing.length,
      Math.min(remAfterMutual, cappedMaxOutgoing + Math.max(0, cappedMaxMutual - takeMutual))
    );
    const remAfterOut = maxTotal - takeMutual - takeOutgoing;
    const takeIncoming = Math.min(visIncoming.length, Math.min(remAfterOut, cappedMaxIncoming));

    const connections: SpotlightConnectionItem[] = [];
    for (let i = 0; i < takeMutual; i++) {
      connections.push({ pubKey: this.strOf(visMutuals[i].id), dir: 1 });
    }
    for (let i = 0; i < takeOutgoing; i++) {
      connections.push({ pubKey: this.strOf(visOutgoing[i].id), dir: 2 });
    }
    for (let i = 0; i < takeIncoming; i++) {
      connections.push({ pubKey: this.strOf(visIncoming[i].id), dir: 3 });
    }

    return {
      pubKey: normalized,
      mutualCount,
      outgoingCount,
      incomingCount,
      visibleMutualCount: visMutuals.length,
      visibleOutgoingCount: visOutgoing.length,
      visibleIncomingCount: visIncoming.length,
      connections,
    };
  }
}
