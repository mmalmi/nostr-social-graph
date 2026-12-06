import { useEffect, useRef } from "react";

/**
 * Non-passive wheel listener for horizontal scrollers: converts vertical mouse-wheel
 * deltas to horizontal scroll and stops propagation so parent cards do not scroll.
 */
export function useHorizontalWheelScroll(
  ref: React.RefObject<HTMLElement | null>,
  active = true
): void {
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [ref, active]);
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
