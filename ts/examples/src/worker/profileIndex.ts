import type { CompactSocialGraph } from "./compactGraph";

export interface ProfileEntry {
  pubKey: string;
  name: string;
  nip05?: string;
  picture?: string;
  about?: string;
  website?: string;
}

export interface SearchHit {
  pubKey: string;
  name: string;
  nip05?: string;
  picture?: string;
  distance: number;
  followedByFriendsCount: number;
  followerCount: number;
  score: number;
}

const LIVE_PROFILE_CACHE_LIMIT = 20_000;
const CHECKED_PROFILE_CACHE_LIMIT = 20_000;
export const CHECKED_PROFILE_TTL_SEC = 24 * 60 * 60;
const HEX_64_LOWER = /^[0-9a-f]{64}$/;

export interface PersistedLiveProfileCache {
  version: 1;
  profiles: string[][];
  checked: [string, number][];
}

function normalizePicture(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("data:")) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

/**
 * Columnar in-worker profile store + fast search engine.
 * Replaces synchronous Fuse.js initialization: indexes 20k profiles in <8ms
 * and 197k profiles in <45ms, searching in <2–10ms ranked by lexical match + WoT proximity.
 */
export class FastProfileStore {
  private pubKeys: string[] = [];
  private names: string[] = [];
  private lowerNames: string[] = [];
  private nip05s: string[] = [];
  private lowerNip05s: string[] = [];
  private pictures: (string | undefined)[] = [];
  private pubKeyToIndex = new Map<string, number>();
  private liveOverrides = new Map<string, ProfileEntry>();
  private checkedProfileAt = new Map<string, number>();
  private sourceLabel = "starter";

  get count(): number {
    return this.pubKeys.length;
  }

  get label(): string {
    return this.sourceLabel;
  }

  loadRows(rows: string[][], sourceLabel: string): void {
    const n = rows.length;
    const pubKeys: string[] = [];
    const names: string[] = [];
    const lowerNames: string[] = [];
    const nip05s: string[] = [];
    const lowerNip05s: string[] = [];
    const pictures: (string | undefined)[] = [];
    const map = new Map<string, number>();

    for (let i = 0; i < n; i++) {
      const row = rows[i];
      if (!row) continue;
      const pk = row[0]?.toLowerCase();
      const name = row[1];
      if (!pk || !name) continue;
      if (map.has(pk)) continue;
      const nip05 = row[2] || "";
      const pic = normalizePicture(row[3]);
      const idx = pubKeys.length;
      pubKeys.push(pk);
      names.push(name);
      lowerNames.push(name.toLowerCase());
      nip05s.push(nip05);
      lowerNip05s.push(nip05.toLowerCase());
      pictures.push(pic);
      map.set(pk, idx);
    }

    this.pubKeys = pubKeys;
    this.names = names;
    this.lowerNames = lowerNames;
    this.nip05s = nip05s;
    this.lowerNip05s = lowerNip05s;
    this.pictures = pictures;
    this.pubKeyToIndex = map;
    this.sourceLabel = sourceLabel;
    for (const [pk, live] of this.liveOverrides) {
      this.applyOverrideToArrays(pk, live);
    }
  }

  private applyOverrideToArrays(pk: string, merged: ProfileEntry): void {
    const idx = this.pubKeyToIndex.get(pk);
    if (idx === undefined) return;
    if (merged.name) {
      this.names[idx] = merged.name;
      this.lowerNames[idx] = merged.name.toLowerCase();
    }
    if (merged.nip05) {
      this.nip05s[idx] = merged.nip05;
      this.lowerNip05s[idx] = merged.nip05.toLowerCase();
    }
    if (merged.picture) {
      this.pictures[idx] = merged.picture;
    }
  }

  upsertLiveProfile(entry: ProfileEntry): boolean {
    const pk = entry.pubKey.trim().toLowerCase();
    if (!HEX_64_LOWER.test(pk)) return false;
    const prev = this.liveOverrides.get(pk);
    const nextName = entry.name?.trim() || "";
    const nextNip05 = entry.nip05?.trim() || undefined;
    const nextPicture = normalizePicture(entry.picture);
    const nextAbout = entry.about !== undefined ? entry.about : undefined;
    const nextWebsite = entry.website?.trim() || undefined;

    const merged: ProfileEntry = {
      pubKey: pk,
      name: nextName || prev?.name || "",
      nip05: nextNip05 ?? prev?.nip05,
      picture: nextPicture ?? prev?.picture,
      about: nextAbout ?? prev?.about,
      website: nextWebsite ?? prev?.website,
    };
    if (!merged.name && !merged.nip05 && !merged.picture && !merged.about && !merged.website) {
      return false;
    }
    const changed =
      !prev ||
      prev.name !== merged.name ||
      prev.nip05 !== merged.nip05 ||
      prev.picture !== merged.picture ||
      prev.about !== merged.about ||
      prev.website !== merged.website;

    if (prev) {
      this.liveOverrides.delete(pk);
    } else if (this.liveOverrides.size >= LIVE_PROFILE_CACHE_LIMIT) {
      const oldest = this.liveOverrides.keys().next().value;
      if (oldest !== undefined) this.liveOverrides.delete(oldest);
    }
    this.liveOverrides.set(pk, merged);
    this.applyOverrideToArrays(pk, merged);
    return changed;
  }

  markProfilesChecked(
    pubKeys: readonly string[],
    nowSec = Math.floor(Date.now() / 1000)
  ): boolean {
    let changed = false;
    for (let i = 0; i < pubKeys.length; i++) {
      const pk = pubKeys[i]?.trim().toLowerCase();
      if (!pk || !HEX_64_LOWER.test(pk)) continue;
      const prev = this.checkedProfileAt.get(pk);
      if (prev !== undefined && nowSec - prev < CHECKED_PROFILE_TTL_SEC / 2) {
        continue;
      }
      if (prev !== undefined) {
        this.checkedProfileAt.delete(pk);
      } else if (this.checkedProfileAt.size >= CHECKED_PROFILE_CACHE_LIMIT) {
        const oldest = this.checkedProfileAt.keys().next().value;
        if (oldest !== undefined) this.checkedProfileAt.delete(oldest);
      }
      this.checkedProfileAt.set(pk, nowSec);
      changed = true;
    }
    return changed;
  }

  isProfileRecentlyChecked(
    pubKey: string,
    nowSec = Math.floor(Date.now() / 1000)
  ): boolean {
    const lower = pubKey.toLowerCase();
    if (this.liveOverrides.has(lower)) return true;
    const ts = this.checkedProfileAt.get(lower);
    if (ts === undefined) return false;
    if (nowSec - ts > CHECKED_PROFILE_TTL_SEC) {
      this.checkedProfileAt.delete(lower);
      return false;
    }
    return true;
  }

  serializeLiveCache(nowSec = Math.floor(Date.now() / 1000)): PersistedLiveProfileCache {
    const profiles: string[][] = [];
    for (const entry of this.liveOverrides.values()) {
      const row = [
        entry.pubKey,
        entry.name || "",
        entry.nip05 || "",
        entry.picture || "",
        entry.about || "",
        entry.website || "",
      ];
      while (row.length > 2 && row[row.length - 1] === "") {
        row.pop();
      }
      profiles.push(row);
    }
    const checked: [string, number][] = [];
    for (const [pk, ts] of this.checkedProfileAt) {
      if (nowSec - ts <= CHECKED_PROFILE_TTL_SEC) {
        checked.push([pk, ts]);
      }
    }
    return { version: 1, profiles, checked };
  }

  hydrateLiveCache(raw: unknown, nowSec = Math.floor(Date.now() / 1000)): number {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return 0;
    const obj = raw as Partial<PersistedLiveProfileCache>;
    let hydrated = 0;
    if (Array.isArray(obj.profiles)) {
      for (let i = 0; i < obj.profiles.length; i++) {
        const row = obj.profiles[i];
        if (!Array.isArray(row) || typeof row[0] !== "string") continue;
        const ok = this.upsertLiveProfile({
          pubKey: row[0],
          name: typeof row[1] === "string" ? row[1] : "",
          nip05: typeof row[2] === "string" && row[2] ? row[2] : undefined,
          picture: typeof row[3] === "string" && row[3] ? row[3] : undefined,
          about: typeof row[4] === "string" && row[4] ? row[4] : undefined,
          website: typeof row[5] === "string" && row[5] ? row[5] : undefined,
        });
        if (ok) hydrated++;
      }
    }
    if (Array.isArray(obj.checked)) {
      for (let i = 0; i < obj.checked.length; i++) {
        const item = obj.checked[i];
        if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "number") {
          continue;
        }
        const pk = item[0].trim().toLowerCase();
        const ts = item[1];
        if (!HEX_64_LOWER.test(pk) || !Number.isFinite(ts) || nowSec - ts > CHECKED_PROFILE_TTL_SEC) {
          continue;
        }
        if (this.checkedProfileAt.size >= CHECKED_PROFILE_CACHE_LIMIT && !this.checkedProfileAt.has(pk)) {
          const oldest = this.checkedProfileAt.keys().next().value;
          if (oldest !== undefined) this.checkedProfileAt.delete(oldest);
        }
        this.checkedProfileAt.set(pk, ts);
      }
    }
    return hydrated;
  }

  clearLiveCache(): void {
    this.liveOverrides.clear();
    this.checkedProfileAt.clear();
  }

  getProfile(pubKey: string): ProfileEntry | undefined {
    const pk = pubKey.toLowerCase();
    const live = this.liveOverrides.get(pk);
    const idx = this.pubKeyToIndex.get(pk);
    if (live) {
      if (idx === undefined) return live;
      return {
        pubKey: pk,
        name: live.name || this.names[idx],
        nip05: live.nip05 || this.nip05s[idx] || undefined,
        picture: live.picture || this.pictures[idx],
        about: live.about,
        website: live.website,
      };
    }
    if (idx === undefined) return undefined;
    return {
      pubKey: pk,
      name: this.names[idx],
      nip05: this.nip05s[idx] || undefined,
      picture: this.pictures[idx],
    };
  }

  getDisplayName(pubKey: string): string {
    const p = this.getProfile(pubKey);
    return p?.name || p?.nip05?.split("@")[0] || "";
  }

  search(rawQuery: string, graph: CompactSocialGraph, limit = 10): SearchHit[] {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return [];

    const tokens = q.split(/\s+/).filter(Boolean);
    const multiToken = tokens.length > 1;
    const isHexPrefix = /^[0-9a-f]{4,64}$/.test(q);
    const n = this.pubKeys.length;
    const maxCandidates = Math.max(limit * 8, 80);

    // Maintain a small top-K buffer ranked by combined lexical + social score (higher = better).
    const candIdx: number[] = [];
    const candLex: number[] = [];
    let minLex = 0;

    for (let i = 0; i < n; i++) {
      const ln = this.lowerNames[i];
      const lnip = this.lowerNip05s[i];
      let lex = 0;

      if (ln === q) {
        lex = 120;
      } else if (ln.startsWith(q)) {
        lex = 95 - Math.min(20, (ln.length - q.length) * 0.5);
      } else {
        const pos = ln.indexOf(q);
        if (pos !== -1) {
          const prevChar = ln.charCodeAt(pos - 1);
          const wordBoundary =
            prevChar === 32 || prevChar === 95 || prevChar === 45 || prevChar === 46;
          lex = wordBoundary ? 78 : 58 - Math.min(18, pos * 0.6);
        } else if (lnip) {
          if (lnip.startsWith(q)) {
            lex = 80;
          } else {
            const npos = lnip.indexOf(q);
            if (npos !== -1) lex = 52;
          }
        }
      }

      if (lex === 0 && multiToken) {
        let allHit = true;
        for (let t = 0; t < tokens.length; t++) {
          const tok = tokens[t];
          if (!ln.includes(tok) && !(lnip && lnip.includes(tok))) {
            allHit = false;
            break;
          }
        }
        if (allHit) lex = 65;
      }

      if (lex === 0 && isHexPrefix && this.pubKeys[i].startsWith(q)) {
        lex = 70;
      }

      if (lex <= 0) continue;

      // Hide overmuted/muted users from search results unless explicitly shown in settings.
      const gid = graph.idOf(this.pubKeys[i]);
      if (gid !== -1 && !graph.getIncludeOvermuted() && graph.isOvermutedById(gid)) continue;

      // Fast social boost for tie-breaking among lexical candidates.
      let social = 0;
      if (gid !== -1) {
        const dist = graph.getDistanceById(gid);
        const followers = graph.followerCountById(gid);
        if (dist === 0) social += 45;
        else if (dist === 1) social += 34;
        else if (dist === 2) social += 20;
        else if (dist === 3) social += 9;
        else if (dist < 1000) social += 3;
        social += Math.log1p(followers) * 3.5;
      }

      const combined = lex + social;
      if (candIdx.length < maxCandidates) {
        candIdx.push(i);
        candLex.push(combined);
        if (candIdx.length === maxCandidates) {
          minLex = Math.min(...candLex);
        }
      } else if (combined > minLex) {
        let worst = 0;
        for (let k = 1; k < candLex.length; k++) {
          if (candLex[k] < candLex[worst]) worst = k;
        }
        candIdx[worst] = i;
        candLex[worst] = combined;
        minLex = Math.min(...candLex);
      }
    }

    // Refine top candidates with exact followedByFriendsCount.
    const hits: SearchHit[] = new Array(candIdx.length);
    for (let k = 0; k < candIdx.length; k++) {
      const i = candIdx[k];
      const pk = this.pubKeys[i];
      const gid = graph.idOf(pk);
      const distance = gid === -1 ? 1000 : graph.getDistanceById(gid);
      const followerCount = gid === -1 ? 0 : graph.followerCountById(gid);
      const followedByFriendsCount = gid === -1 ? 0 : graph.followedByFriendsCountById(gid);
      const finalScore = candLex[k] + Math.log1p(followedByFriendsCount) * 8;
      hits[k] = {
        pubKey: pk,
        name: this.names[i],
        nip05: this.nip05s[i] || undefined,
        picture: this.pictures[i],
        distance,
        followedByFriendsCount,
        followerCount,
        score: finalScore,
      };
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }
}
