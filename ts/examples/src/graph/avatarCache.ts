import {
  markProxyUrlLoaded,
  resolveCachedProxyUrl,
} from "../utils/proxyUrlCache";

// Bounded LRU image cache with priority queueing for crisp circular avatars on the
// graph Canvas2D overlay. Strictly routes all external images through imgproxy.iris.to
// (matching iris-social / iris-kit) with zero fallback to raw third-party origins.

const MAX_CACHED = 600;
const MAX_CONCURRENT = 6;
const MAX_FAILED = 512;
const FAILED_COOLDOWN_MS = 30_000;
const CIRCLE_SPRITE_SIZE = 64;

export type CachedAvatarSprite = HTMLCanvasElement | HTMLImageElement;

function bakeCircularAvatar(img: HTMLImageElement): CachedAvatarSprite {
  if (typeof document === "undefined") return img;
  try {
    const c = document.createElement("canvas");
    c.width = CIRCLE_SPRITE_SIZE;
    c.height = CIRCLE_SPRITE_SIZE;
    const ctx = c.getContext("2d");
    if (!ctx) return img;
    const half = CIRCLE_SPRITE_SIZE * 0.5;
    ctx.fillStyle = "#090b13";
    ctx.beginPath();
    ctx.arc(half, half, half, 0, Math.PI * 2);
    ctx.fill();
    ctx.save();
    ctx.beginPath();
    ctx.arc(half, half, half - 0.5, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, 0, 0, CIRCLE_SPRITE_SIZE, CIRCLE_SPRITE_SIZE);
    ctx.restore();
    return c;
  } catch {
    return img;
  }
}

function toProxyUrl(rawUrl: string): Promise<string> {
  return resolveCachedProxyUrl(rawUrl, 48, true);
}

export class AvatarCache {
  private cache = new Map<string, CachedAvatarSprite>();
  private inFlight = new Set<string>();
  private failedUntil = new Map<string, number>();
  private pending = new Map<string, number>(); // rawUrl -> priority
  private frameWanted = new Map<string, number>();
  private frameActive = false;
  private onReady: () => void;
  private destroyed = false;

  constructor(onReady: () => void) {
    this.onReady = onReady;
  }

  /**
   * Begin collecting visible avatar requests for the current render frame.
   * Call `endFrame()` once all visible candidates are registered so stale off-screen
   * URLs from prior camera positions are pruned immediately instead of starving visible avatars.
   */
  beginFrame(): void {
    this.frameActive = true;
    this.frameWanted.clear();
  }

  endFrame(): void {
    if (!this.frameActive) return;
    this.frameActive = false;
    this.pending.clear();
    for (const [url, prio] of this.frameWanted) {
      this.pending.set(url, prio);
    }
    this.frameWanted.clear();
    this.pump();
  }

  isFailed(rawUrl: string): boolean {
    if (!rawUrl) return true;
    const exp = this.failedUntil.get(rawUrl);
    if (exp === undefined) return false;
    if (Date.now() < exp) return true;
    this.failedUntil.delete(rawUrl);
    return false;
  }

  /**
   * Returns a decoded image ready for Canvas2D `drawImage`, or `null` while loading.
   * Enqueues loading with the given priority (higher = fetched sooner).
   */
  getOrLoad(rawUrl: string, priority: number): CachedAvatarSprite | null {
    if (this.destroyed || !rawUrl) return null;

    const existing = this.cache.get(rawUrl);
    if (existing) {
      // Refresh LRU recency
      this.cache.delete(rawUrl);
      this.cache.set(rawUrl, existing);
      return existing;
    }

    const failedExp = this.failedUntil.get(rawUrl);
    if (failedExp !== undefined) {
      if (Date.now() < failedExp) {
        return null;
      }
      this.failedUntil.delete(rawUrl);
    }

    if (this.inFlight.has(rawUrl)) {
      return null;
    }

    if (this.frameActive) {
      const prevPriority = this.frameWanted.get(rawUrl);
      if (prevPriority === undefined || priority > prevPriority) {
        this.frameWanted.set(rawUrl, priority);
      }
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
          markProxyUrlLoaded(src);
          this.failedUntil.delete(rawUrl);
          this.insert(rawUrl, bakeCircularAvatar(img));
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

  private insert(rawUrl: string, img: CachedAvatarSprite): void {
    if (this.cache.has(rawUrl)) {
      this.cache.delete(rawUrl);
    } else if (this.cache.size >= MAX_CACHED) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(rawUrl, img);
  }

  private markFailed(rawUrl: string): void {
    if (this.failedUntil.has(rawUrl)) {
      this.failedUntil.delete(rawUrl);
    } else if (this.failedUntil.size >= MAX_FAILED) {
      const oldest = this.failedUntil.keys().next().value;
      if (oldest !== undefined) this.failedUntil.delete(oldest);
    }
    this.failedUntil.set(rawUrl, Date.now() + FAILED_COOLDOWN_MS);
  }

  clearPending(): void {
    this.pending.clear();
    this.frameWanted.clear();
  }

  destroy(): void {
    this.destroyed = true;
    this.frameActive = false;
    this.pending.clear();
    this.frameWanted.clear();
    this.inFlight.clear();
    this.cache.clear();
    this.failedUntil.clear();
  }
}
