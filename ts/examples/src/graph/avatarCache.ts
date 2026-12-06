import { DEFAULT_IMGPROXY_CONFIG, generateProxyUrl } from "@iris/svelte-ui/imgproxy";

// Bounded LRU image cache with priority queueing for crisp circular avatars on the
// graph Canvas2D overlay. Strictly routes all external images through imgproxy.iris.to
// (matching iris-social / iris-kit) with zero fallback to raw third-party origins.

const MAX_CACHED = 160;
const MAX_CONCURRENT = 5;
const MAX_FAILED = 512;

async function toProxyUrl(rawUrl: string): Promise<string> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:image/") || lower.startsWith("blob:")) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }
  if (parsed.origin === DEFAULT_IMGPROXY_CONFIG.url) {
    return trimmed;
  }
  return generateProxyUrl(trimmed, { width: 48, height: 48, square: true });
}

export class AvatarCache {
  private cache = new Map<string, HTMLImageElement>();
  private inFlight = new Set<string>();
  private failed = new Set<string>();
  private pending = new Map<string, number>(); // rawUrl -> priority
  private onReady: () => void;
  private destroyed = false;

  constructor(onReady: () => void) {
    this.onReady = onReady;
  }

  /**
   * Returns a decoded image ready for Canvas2D `drawImage`, or `null` while loading.
   * Enqueues loading with the given priority (higher = fetched sooner).
   */
  getOrLoad(rawUrl: string, priority: number): HTMLImageElement | null {
    if (this.destroyed || !rawUrl) return null;

    const existing = this.cache.get(rawUrl);
    if (existing) {
      // Refresh LRU recency
      this.cache.delete(rawUrl);
      this.cache.set(rawUrl, existing);
      return existing;
    }

    if (this.failed.has(rawUrl) || this.inFlight.has(rawUrl)) {
      return null;
    }

    const prevPriority = this.pending.get(rawUrl);
    if (prevPriority === undefined || priority > prevPriority) {
      this.pending.set(rawUrl, priority);
    }
    this.pump();
    return null;
  }

  private pump(): void {
    if (this.destroyed) return;
    while (this.inFlight.size < MAX_CONCURRENT && this.pending.size > 0) {
      let bestUrl = "";
      let bestPriority = -Infinity;
      for (const [url, prio] of this.pending) {
        if (prio > bestPriority) {
          bestPriority = prio;
          bestUrl = url;
        }
      }
      if (!bestUrl) break;
      this.pending.delete(bestUrl);
      this.startLoad(bestUrl);
    }
  }

  private startLoad(rawUrl: string): void {
    this.inFlight.add(rawUrl);
    void toProxyUrl(rawUrl).then((src) => {
      if (this.destroyed) {
        this.inFlight.delete(rawUrl);
        return;
      }
      if (!src) {
        this.inFlight.delete(rawUrl);
        this.markFailed(rawUrl);
        this.pump();
        return;
      }
      const img = new Image();
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";

      img.onload = () => {
        if (this.destroyed) return;
        this.inFlight.delete(rawUrl);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          this.insert(rawUrl, img);
          this.onReady();
        } else {
          this.markFailed(rawUrl);
        }
        this.pump();
      };

      img.onerror = () => {
        if (this.destroyed) return;
        this.inFlight.delete(rawUrl);
        this.markFailed(rawUrl);
        this.pump();
      };

      img.src = src;
    });
  }

  private insert(rawUrl: string, img: HTMLImageElement): void {
    if (this.cache.has(rawUrl)) {
      this.cache.delete(rawUrl);
    } else if (this.cache.size >= MAX_CACHED) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(rawUrl, img);
  }

  private markFailed(rawUrl: string): void {
    if (this.failed.size >= MAX_FAILED) {
      const oldest = this.failed.values().next().value;
      if (oldest !== undefined) this.failed.delete(oldest);
    }
    this.failed.add(rawUrl);
  }

  clearPending(): void {
    this.pending.clear();
  }

  destroy(): void {
    this.destroyed = true;
    this.pending.clear();
    this.inFlight.clear();
    this.cache.clear();
    this.failed.clear();
  }
}
