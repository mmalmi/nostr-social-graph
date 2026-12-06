export interface ViewportMissingCandidate {
  index: number;
  pubKey: string;
  missingName: boolean;
  missingPicture: boolean;
  rawScreenR: number;
  followerCount: number;
  distance: number;
  /** Squared normalized distance from viewport center (0 at center, ~2 at corners). */
  centerDistSq: number;
}

export interface ViewportPrefetchDecisionInput {
  visibleCount: number;
  zoomRatio: number;
  is3D: boolean;
  spotlightActive: boolean;
  maxCandidateRawR: number;
}

export const VIEWPORT_PREFETCH_SMALL_SCREEN_MAX = 260;
export const VIEWPORT_PREFETCH_MODERATE_SCREEN_MAX = 500;
export const VIEWPORT_PREFETCH_2D_ZOOM_MIN = 1.85;
export const VIEWPORT_PREFETCH_2D_MODERATE_ZOOM_MIN = 1.45;
export const VIEWPORT_PREFETCH_3D_RAW_R_MIN = 4.0;
export const VIEWPORT_PREFETCH_MAX_BATCH = 40;

/**
 * Decide whether the current viewport is zoomed close enough to dots — or shows
 * few enough dots on screen — to eagerly fetch missing kind-0 profiles from relays.
 */
export function shouldEagerlyFetchViewportProfiles(
  input: ViewportPrefetchDecisionInput
): boolean {
  if (input.spotlightActive) return true;
  if (input.visibleCount <= 0) return false;
  if (input.visibleCount <= VIEWPORT_PREFETCH_SMALL_SCREEN_MAX) return true;
  if (input.is3D) {
    return input.maxCandidateRawR >= VIEWPORT_PREFETCH_3D_RAW_R_MIN;
  }
  if (input.zoomRatio >= VIEWPORT_PREFETCH_2D_ZOOM_MIN) return true;
  return (
    input.zoomRatio >= VIEWPORT_PREFETCH_2D_MODERATE_ZOOM_MIN &&
    input.visibleCount <= VIEWPORT_PREFETCH_MODERATE_SCREEN_MAX
  );
}

/**
 * Prioritize and cap visible missing-profile pubkeys for a single batched kind-0 lookup.
 * Prioritizes completely unnamed stars first, then visually prominent/centered dots,
 * then higher-follower / closer-hop nodes.
 */
export function selectViewportMissingProfiles(
  candidates: readonly ViewportMissingCandidate[],
  alreadyRequested: ReadonlySet<string>,
  maxBatch = VIEWPORT_PREFETCH_MAX_BATCH
): string[] {
  if (candidates.length === 0 || maxBatch <= 0) return [];

  const scored: { pubKey: string; score: number }[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!c.missingName && !c.missingPicture) continue;
    const pk = c.pubKey.toLowerCase();
    if (!pk || seen.has(pk) || alreadyRequested.has(pk)) continue;
    seen.add(pk);

    const nameBonus = c.missingName ? 60 : 0;
    const sizeScore = Math.min(18, Math.max(0, c.rawScreenR)) * 5.5;
    const centerScore = (1.5 - Math.min(1.5, Math.max(0, c.centerDistSq))) * 22;
    const followerScore = Math.log10(Math.max(0, c.followerCount) + 1) * 14;
    const hopScore = c.distance <= 1 ? 16 : c.distance === 2 ? 8 : 0;

    scored.push({
      pubKey: pk,
      score: nameBonus + sizeScore + centerScore + followerScore + hopScore,
    });
  }

  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score);

  const count = Math.min(maxBatch, scored.length);
  const out = new Array<string>(count);
  for (let i = 0; i < count; i++) {
    out[i] = scored[i].pubKey;
  }
  return out;
}
