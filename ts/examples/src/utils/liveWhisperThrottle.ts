export interface LiveWhisperThrottleOptions {
  /** Minimum ms between two Live widget rows from the same author (default 10s). */
  authorCooldownMs?: number;
  /** Sliding window length for per-author burst cap (default 60s). */
  authorWindowMs?: number;
  /** Max Live widget rows from any single author within `authorWindowMs` (default 3). */
  maxPerAuthorInWindow?: number;
  /** Max consecutive rows from the same author before requiring another author or a quiet gap (default 2). */
  maxConsecutivePerAuthor?: number;
  /** Quiet gap after which consecutive-author suppression relaxes (default 45s). */
  consecutiveResetMs?: number;
  /** Minimum ms between any two Live widget rows to tame sudden multi-author relay bursts (default 350ms). */
  globalMinIntervalMs?: number;
  /** Bounded cap on tracked author buckets to keep long sessions constant-memory (default 512). */
  maxTrackedAuthors?: number;
}

const DEFAULTS: Required<LiveWhisperThrottleOptions> = {
  authorCooldownMs: 10_000,
  authorWindowMs: 60_000,
  maxPerAuthorInWindow: 3,
  maxConsecutivePerAuthor: 2,
  consecutiveResetMs: 45_000,
  globalMinIntervalMs: 350,
  maxTrackedAuthors: 512,
};

/**
 * Throttles incoming Live widget rows to prevent any single author (e.g. rapid-fire likers,
 * multi-mention posts, or automated bots) or sudden relay replay bursts from flooding the feed.
 */
export interface LiveWhisperAllowOptions {
  /** Bypass global inter-event pacing (for rare high-signal graph mutations like follow/unfollow/mute). */
  bypassGlobal?: boolean;
  /** Bypass per-author cooldown (e.g. liking a post then following the author seconds later). */
  bypassAuthorCooldown?: boolean;
}

export class LiveWhisperThrottle {
  private readonly cfg: Required<LiveWhisperThrottleOptions>;
  private readonly authorTimestamps = new Map<string, number[]>();
  private lastGlobalTs = -Infinity;
  private lastAuthor: string | null = null;
  private lastAuthorTs = -Infinity;
  private consecutiveCount = 0;

  constructor(options?: LiveWhisperThrottleOptions) {
    this.cfg = { ...DEFAULTS, ...options };
  }

  /**
   * Returns true and records the event if this live whisper should be shown in the widget,
   * or false if it should be suppressed due to per-author cooldown, burst cap, consecutive cap,
   * or global burst pacing.
   */
  allow(srcPubKey: string, now: number, options?: LiveWhisperAllowOptions): boolean {
    const pk = srcPubKey.trim().toLowerCase();
    if (!pk) return false;

    if (!options?.bypassGlobal && now - this.lastGlobalTs < this.cfg.globalMinIntervalMs) {
      return false;
    }

    const recent = this.pruneAuthor(pk, now);
    if (recent.length > 0) {
      const prevTs = recent[recent.length - 1];
      if (!options?.bypassAuthorCooldown && now - prevTs < this.cfg.authorCooldownMs) {
        return false;
      }
      if (recent.length >= this.cfg.maxPerAuthorInWindow) {
        return false;
      }
    }

    if (
      !options?.bypassAuthorCooldown &&
      this.lastAuthor === pk &&
      this.consecutiveCount >= this.cfg.maxConsecutivePerAuthor &&
      now - this.lastAuthorTs < this.cfg.consecutiveResetMs
    ) {
      return false;
    }

    this.recordAccepted(pk, now);
    return true;
  }

  /**
   * Record an unconditionally accepted item (e.g. the user's own composer post) so immediate
   * relay echoes from the same author respect the throttle state.
   */
  recordAccepted(srcPubKey: string, now: number): void {
    const pk = srcPubKey.trim().toLowerCase();
    if (!pk) return;

    const recent = this.pruneAuthor(pk, now);
    recent.push(now);
    this.setAuthorBucket(pk, recent);

    if (this.lastAuthor === pk && now - this.lastAuthorTs < this.cfg.consecutiveResetMs) {
      this.consecutiveCount += 1;
    } else {
      this.lastAuthor = pk;
      this.consecutiveCount = 1;
    }
    this.lastAuthorTs = now;
    this.lastGlobalTs = now;
  }

  reset(): void {
    this.authorTimestamps.clear();
    this.lastGlobalTs = -Infinity;
    this.lastAuthor = null;
    this.lastAuthorTs = -Infinity;
    this.consecutiveCount = 0;
  }

  private pruneAuthor(pk: string, now: number): number[] {
    const existing = this.authorTimestamps.get(pk);
    if (!existing) return [];
    const cutoff = now - this.cfg.authorWindowMs;
    let firstValid = 0;
    while (firstValid < existing.length && existing[firstValid] <= cutoff) {
      firstValid++;
    }
    const kept = firstValid > 0 ? existing.slice(firstValid) : existing;
    if (kept.length === 0) {
      this.authorTimestamps.delete(pk);
    } else if (firstValid > 0) {
      this.authorTimestamps.set(pk, kept);
    }
    return kept;
  }

  private setAuthorBucket(pk: string, timestamps: number[]): void {
    if (this.authorTimestamps.has(pk)) {
      this.authorTimestamps.delete(pk);
    } else if (this.authorTimestamps.size >= this.cfg.maxTrackedAuthors) {
      const oldest = this.authorTimestamps.keys().next().value;
      if (oldest !== undefined) this.authorTimestamps.delete(oldest);
    }
    this.authorTimestamps.set(pk, timestamps);
  }
}
