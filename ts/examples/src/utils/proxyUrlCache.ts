import { DEFAULT_IMGPROXY_CONFIG, resolveImgProxyUrl } from "@iris/svelte-ui/imgproxy";

const MAX_URL_CACHE = 4_000;
const MAX_LOADED_CACHE = 4_000;

const resolvedUrlCache = new Map<string, string>();
const loadedProxyUrls = new Set<string>();

function normalizeDirectUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    return trimmed.startsWith("//") ? "" : trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:image/") || lower.startsWith("blob:")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    if (parsed.origin === DEFAULT_IMGPROXY_CONFIG.url) {
      return trimmed;
    }
  } catch {
    return "";
  }
  return null;
}

function makeCacheKey(raw: string, width?: number, square = false): string {
  return `${width ? Math.round(width) : 0}\0${square ? 1 : 0}\0${raw}`;
}

function rememberUrl(key: string, url: string): void {
  if (resolvedUrlCache.has(key)) {
    resolvedUrlCache.delete(key);
  } else if (resolvedUrlCache.size >= MAX_URL_CACHE) {
    const oldest = resolvedUrlCache.keys().next().value;
    if (oldest !== undefined) resolvedUrlCache.delete(oldest);
  }
  resolvedUrlCache.set(key, url);
}

/**
 * Unify small circular avatars (<= 48px CSS) onto one 48px@2x (96x96px) imgproxy bucket
 * so avatars loaded in strips, topbar, search, whispers, or the WebGL graph canvas are
 * instant browser memory-cache hits when opened in ProfileCard.
 */
export function normalizeAvatarProxyWidth(width: number): number {
  return width <= 48 ? 48 : Math.round(width);
}

/**
 * Synchronously return a cached signed imgproxy URL (or safe direct URL) if already known,
 * preventing empty-frame flashes on mount or profile switches.
 */
export function getCachedProxyUrl(
  src: string,
  width?: number,
  square = false
): string | undefined {
  const raw = (src ?? "").trim();
  if (!raw) return "";
  const direct = normalizeDirectUrl(raw);
  if (direct !== null) return direct;
  return resolvedUrlCache.get(makeCacheKey(raw, width, square));
}

export async function resolveCachedProxyUrl(
  src: string,
  width?: number,
  square = false
): Promise<string> {
  const raw = (src ?? "").trim();
  if (!raw) return "";
  const direct = normalizeDirectUrl(raw);
  if (direct !== null) return direct;

  const key = makeCacheKey(raw, width, square);
  const existing = resolvedUrlCache.get(key);
  if (existing !== undefined) return existing;

  const url = await resolveImgProxyUrl(
    raw,
    width ? { width, height: width, square, dpr: 2 } : { dpr: 2 },
    { enabled: true, fallbackToOriginal: false }
  );
  if (url) {
    rememberUrl(key, url);
  }
  return url;
}

export function markProxyUrlLoaded(resolvedUrl: string): void {
  if (!resolvedUrl) return;
  if (loadedProxyUrls.has(resolvedUrl)) {
    loadedProxyUrls.delete(resolvedUrl);
  } else if (loadedProxyUrls.size >= MAX_LOADED_CACHE) {
    const oldest = loadedProxyUrls.values().next().value;
    if (oldest !== undefined) loadedProxyUrls.delete(oldest);
  }
  loadedProxyUrls.add(resolvedUrl);
}

export function isProxyUrlLoaded(resolvedUrl: string | undefined): boolean {
  return Boolean(resolvedUrl) && loadedProxyUrls.has(resolvedUrl!);
}
