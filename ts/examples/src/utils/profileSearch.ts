import { ProfileSearchIndex } from "../../../scripts/profileSearchIndex";
import { BlossomStore, nhashDecode, type BlossomServer } from "../../../scripts/hashtreeAdapter";

export type SearchProfile = {
  pubKey: string;
  name: string;
  nip05?: string;
};

export type SearchHit = {
  item: SearchProfile;
  score: number;
};

type SearchOptions = {
  limit?: number;
  fullMatch?: boolean;
};

const DEFAULT_BLOSSOM_SERVERS: BlossomServer[] = [
  { url: "https://upload.iris.to", read: false, write: true },
  { url: "https://cdn.iris.to", read: true, write: false },
];

function inferBlossomRole(url: string): Pick<BlossomServer, "read" | "write"> {
  try {
    const host = new URL(url).hostname;
    if (host.startsWith("upload.")) return { read: false, write: true };
    if (host.startsWith("cdn.") || host.startsWith("hashtree.")) return { read: true, write: false };
  } catch {
    // Fall through to defaults.
  }
  return { read: true, write: false };
}

export function parseBlossomServers(raw?: string | null): BlossomServer[] {
  if (!raw) return DEFAULT_BLOSSOM_SERVERS;
  const urls = raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (urls.length === 0) return DEFAULT_BLOSSOM_SERVERS;
  return urls.map((url) => ({ url, ...inferBlossomRole(url) }));
}

function resolveIndexRef(): string | null {
  const raw =
    import.meta.env.VITE_PROFILE_SEARCH_INDEX ?? import.meta.env.VITE_PROFILE_SEARCH_NHASH;
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}

export function createHashtreeProfileSearch(
  indexRef: string | null = resolveIndexRef(),
  blossomServersRaw: string | null = (import.meta.env.VITE_BLOSSOM_SERVERS ?? null) as string | null
) {
  if (!indexRef || !indexRef.startsWith("nhash1")) return null;
  try {
    const root = nhashDecode(indexRef);
    const store = new BlossomStore({ servers: parseBlossomServers(blossomServersRaw) });
    const index = new ProfileSearchIndex(store);
    return { index, root };
  } catch (error) {
    console.warn("Invalid profile search index ref:", error);
    return null;
  }
}

const HASHTREE_SEARCH = createHashtreeProfileSearch();

export async function searchProfiles(
  query: string,
  options: SearchOptions = {}
): Promise<SearchHit[]> {
  const trimmed = query.trim();
  if (!trimmed || !HASHTREE_SEARCH) return [];

  const results = await HASHTREE_SEARCH.index.search(HASHTREE_SEARCH.root, trimmed, {
    limit: options.limit,
    fullMatch: options.fullMatch,
  });

  return results.map((result) => ({
    item: { pubKey: result.id, name: result.id },
    score: 1 / Math.max(result.score, 1),
  }));
}
