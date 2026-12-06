export type MobileSheetDetent = "closed" | "half" | "full";

export interface MobileSheetMetrics {
  halfHeight: number;
  fullHeight: number;
}

export const MOBILE_SHEET_HALF_RATIO = 0.46;
export const MOBILE_SHEET_FULL_RATIO = 0.86;

export function computeMobileSheetMetrics(viewportHeight: number): MobileSheetMetrics {
  const vh = Math.max(320, Number.isFinite(viewportHeight) ? viewportHeight : 800);
  return {
    halfHeight: Math.round(vh * MOBILE_SHEET_HALF_RATIO),
    fullHeight: Math.round(vh * MOBILE_SHEET_FULL_RATIO),
  };
}

/**
 * Compute continuous sheet CSS geometry (`heightPx` + `translateYPx`) for any visible height
 * from `0` (hidden below bottom edge) through `halfHeight` up to `fullHeight` (+ rubber band).
 *
 * - Above `halfHeight`: height grows 1:1 with finger so inner scroll always reaches the bottom edge.
 * - Below `halfHeight`: height holds at `halfHeight` and the sheet slides downward via `translateY`
 *   so headers and action buttons never squish while dismissing.
 * - Above `fullHeight`: applies gentle tactile rubber-band resistance.
 */
export function computeMobileSheetVisual(
  visibleHeight: number,
  metrics: MobileSheetMetrics
): { heightPx: number; translateYPx: number } {
  const { halfHeight, fullHeight } = metrics;
  if (visibleHeight <= halfHeight) {
    const clamped = Math.max(0, visibleHeight);
    return {
      heightPx: halfHeight,
      translateYPx: Math.round(halfHeight - clamped),
    };
  }
  if (visibleHeight <= fullHeight) {
    return {
      heightPx: Math.round(visibleHeight),
      translateYPx: 0,
    };
  }
  const over = visibleHeight - fullHeight;
  const damped = Math.min(36, over * 0.22);
  return {
    heightPx: Math.round(fullHeight + damped),
    translateYPx: 0,
  };
}

/**
 * Resolve which detent (`closed`, `half`, `full`) the mobile bottom sheet should smoothly slide to
 * on release, combining current visible height with recent release velocity (`velocityY` in px/ms,
 * positive = downward, negative = upward).
 */
export function resolveMobileSheetDetent(params: {
  visibleHeight: number;
  velocityY: number;
  startDetent: "half" | "full";
  metrics: MobileSheetMetrics;
}): MobileSheetDetent {
  const { visibleHeight, velocityY, startDetent, metrics } = params;
  const { halfHeight, fullHeight } = metrics;

  const clampedVel = Math.max(-2.2, Math.min(2.2, Number.isFinite(velocityY) ? velocityY : 0));
  const projectedH = visibleHeight - clampedVel * 150;

  // A moderate downward flick from full steps cleanly to half rather than skipping past it,
  // while a fast/deep swipe down closes directly.
  if (
    startDetent === "full" &&
    clampedVel > 0.4 &&
    clampedVel < 1.35 &&
    visibleHeight > halfHeight * 0.68
  ) {
    return "half";
  }

  const targets: { detent: MobileSheetDetent; h: number }[] = [
    { detent: "closed", h: 0 },
    { detent: "half", h: halfHeight },
    { detent: "full", h: fullHeight },
  ];

  let best: MobileSheetDetent = "half";
  let bestDist = Infinity;
  for (const target of targets) {
    const dist = Math.abs(projectedH - target.h);
    if (dist < bestDist) {
      bestDist = dist;
      best = target.detent;
    }
  }
  return best;
}
