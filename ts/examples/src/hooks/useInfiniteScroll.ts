import { useEffect, useRef } from "react";

export type HorizontalOverflowSide = "none" | "left" | "right" | "both";

export function computeHorizontalOverflowState(params: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  thresholdPx?: number;
}): {
  side: HorizontalOverflowSide;
  canScrollLeft: boolean;
  canScrollRight: boolean;
} {
  const { scrollLeft, clientWidth, scrollWidth, thresholdPx = 2 } = params;
  if (clientWidth <= 0 || scrollWidth <= clientWidth + thresholdPx) {
    return { side: "none", canScrollLeft: false, canScrollRight: false };
  }
  const canScrollLeft = scrollLeft > thresholdPx;
  const canScrollRight = scrollLeft + clientWidth < scrollWidth - thresholdPx;
  const side: HorizontalOverflowSide =
    canScrollLeft && canScrollRight
      ? "both"
      : canScrollLeft
        ? "left"
        : canScrollRight
          ? "right"
          : "none";
  return { side, canScrollLeft, canScrollRight };
}

export function buildHorizontalOverflowMask(
  side: HorizontalOverflowSide,
  fadePx = 28
): string {
  const px = Math.max(8, Math.round(fadePx));
  switch (side) {
    case "right":
      return `linear-gradient(to right, #000 0%, #000 calc(100% - ${px}px), transparent 100%)`;
    case "left":
      return `linear-gradient(to right, transparent 0%, #000 ${px}px, #000 100%)`;
    case "both":
      return `linear-gradient(to right, transparent 0%, #000 ${px}px, #000 calc(100% - ${px}px), transparent 100%)`;
    default:
      return "";
  }
}

/**
 * Non-passive wheel listener + dynamic overflow edge fadeout mask for horizontal scrollers.
 * Converts vertical mouse-wheel deltas to horizontal scroll (without scrolling parent cards)
 * and fades whichever horizontal edge(s) currently have overflowing content.
 */
export function useHorizontalWheelScroll(
  ref: React.RefObject<HTMLElement | null>,
  active = true,
  fadePx = 28
): void {
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const style = el.style as CSSStyleDeclaration & { webkitMaskImage?: string };
    let lastMask = "";
    let lastSide: HorizontalOverflowSide | "" = "";

    const syncOverflowFade = () => {
      const { side } = computeHorizontalOverflowState({
        scrollLeft: el.scrollLeft,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
      });
      const clampedFade = Math.min(fadePx, Math.max(12, Math.floor(el.clientWidth * 0.22)));
      const nextMask = buildHorizontalOverflowMask(side, clampedFade);
      if (nextMask !== lastMask) {
        style.maskImage = nextMask;
        style.webkitMaskImage = nextMask;
        lastMask = nextMask;
      }
      if (side !== lastSide) {
        el.dataset.overflowFade = side;
        lastSide = side;
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      el.scrollLeft += delta;
      syncOverflowFade();
    };

    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncOverflowFade();
      });
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("scroll", syncOverflowFade, { passive: true });
    window.addEventListener("resize", scheduleSync);

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    resizeObserver?.observe(el);

    const mutationObserver =
      typeof MutationObserver !== "undefined" ? new MutationObserver(scheduleSync) : null;
    mutationObserver?.observe(el, { childList: true, subtree: true, characterData: true });

    syncOverflowFade();
    scheduleSync();

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", syncOverflowFade);
      window.removeEventListener("resize", scheduleSync);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      style.maskImage = "";
      style.webkitMaskImage = "";
      delete el.dataset.overflowFade;
    };
  }, [ref, active, fadePx]);
}

export interface UseInfiniteScrollSentinelOptions {
  sentinelRef: React.RefObject<HTMLElement | null>;
  /** Explicit scroll container ref; if omitted, resolves closest `.overflow-y-auto` ancestor or viewport. */
  rootRef?: React.RefObject<HTMLElement | null>;
  enabled: boolean;
  axis: "horizontal" | "vertical";
  /** Margin in pixels ahead of the scroll edge to prefetch the next page. */
  prefetchPx?: number;
  /** Re-checks sentinel visibility after a page finishes (without recreating the IntersectionObserver). */
  recheckKey?: number | string;
  onLoadMore: () => void;
}

/**
 * Shared IntersectionObserver-backed infinite scroll sentinel.
 * Keeps a single observer alive while `enabled` is true instead of tearing down and
 * recreating observers on every item count change, and checks sentinel proximity after
 * each page settles in case the viewport still has room for more items.
 */
export function useInfiniteScrollSentinel({
  sentinelRef,
  rootRef,
  enabled,
  axis,
  prefetchPx = 180,
  recheckKey,
  onLoadMore,
}: UseInfiniteScrollSentinelOptions): void {
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  useEffect(() => {
    if (!enabled) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const root =
      rootRef?.current ??
      (axis === "vertical"
        ? (sentinel.closest(".overflow-y-auto") as Element | null)
        : (sentinel.closest(".overflow-x-auto") as Element | null));
    const rootMargin =
      axis === "horizontal" ? `0px ${prefetchPx}px 0px 0px` : `${prefetchPx}px 0px`;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { root: root instanceof Element ? root : null, rootMargin, threshold: 0.01 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [enabled, axis, prefetchPx, sentinelRef, rootRef]);

  // If sentinel remains within prefetch distance right after a page settles, fetch again automatically.
  useEffect(() => {
    if (!enabled) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const raf = requestAnimationFrame(() => {
      const s = sentinelRef.current;
      if (!s) return;
      const root =
        rootRef?.current ??
        (axis === "vertical"
          ? (s.closest(".overflow-y-auto") as HTMLElement | null)
          : (s.closest(".overflow-x-auto") as HTMLElement | null));
      const sRect = s.getBoundingClientRect();
      if (axis === "horizontal") {
        const rightBound = root ? root.getBoundingClientRect().right : window.innerWidth;
        if (sRect.left <= rightBound + prefetchPx) {
          onLoadMoreRef.current();
        }
      } else {
        const bottomBound = root ? root.getBoundingClientRect().bottom : window.innerHeight;
        if (sRect.top <= bottomBound + prefetchPx) {
          onLoadMoreRef.current();
        }
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [enabled, axis, prefetchPx, recheckKey, sentinelRef, rootRef]);
}
