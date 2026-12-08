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

export interface HorizontalWheelScrollParams {
  active?: boolean;
  fadePx?: number;
}

/**
 * Resolve horizontal scroll delta for a wheel event over a horizontal scroller.
 * Captures genuinely horizontal gestures (`|deltaX| > |deltaY|`), explicit `Shift + wheel`,
 * and—only when `allowVerticalFallback` is true (no vertically scrollable ancestor)—plain
 * vertical wheel gestures. Inside vertical scrollers, vertical wheel returns `0` so it
 * propagates naturally.
 */
export function resolveHorizontalWheelDelta(
  event: {
    deltaX: number;
    deltaY: number;
    shiftKey?: boolean;
  },
  options?: { allowVerticalFallback?: boolean }
): number {
  const absX = Math.abs(event.deltaX);
  const absY = Math.abs(event.deltaY);
  if (event.shiftKey && absY > 0 && absX === 0) {
    return event.deltaY;
  }
  if (absX > 0 && absX > absY) {
    return event.deltaX;
  }
  if (options?.allowVerticalFallback && absY > 0 && absY >= absX) {
    return event.deltaY;
  }
  return 0;
}

/**
 * Returns true if any ancestor of `el` is a vertical scroll container or the document itself
 * scrolls vertically. Used to decide whether plain vertical wheel should propagate vertically
 * or fall back to horizontal scrolling on standalone horizontal bars.
 */
export function hasVerticallyScrollableAncestor(el: HTMLElement | null): boolean {
  if (!el || typeof window === "undefined") return false;
  let cur = el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const overflowY = window.getComputedStyle(cur).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return true;
    }
    cur = cur.parentElement;
  }
  const docEl = document.scrollingElement || document.documentElement;
  if (docEl && docEl.scrollHeight > docEl.clientHeight + 1) {
    const bodyOverflowY = document.body ? window.getComputedStyle(document.body).overflowY : "";
    const htmlOverflowY = window.getComputedStyle(document.documentElement).overflowY;
    if (bodyOverflowY !== "hidden" && htmlOverflowY !== "hidden") {
      return true;
    }
  }
  return false;
}

/**
 * Scroll a horizontal strip by one visual page (~72% of viewport width) in `direction`.
 */
export function scrollHorizontalByPage(el: HTMLElement | null, direction: -1 | 1): void {
  if (!el) return;
  const step = Math.max(120, Math.round(el.clientWidth * 0.72));
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  el.scrollBy({
    left: direction * step,
    behavior: reducedMotion ? "auto" : "smooth",
  });
}

const MOUSE_DRAG_THRESHOLD_PX = 6;

/**
 * Svelte action: wheel listener + mouse click-drag + dynamic overflow edge fadeout mask
 * for horizontal scrollers. Captures horizontal wheel / Shift+wheel gestures, falls back
 * to vertical wheel only when there is no vertically scrollable ancestor, and supports
 * left-click mouse dragging without blocking clicks on interactive children.
 */
export function horizontalWheelScroll(
  el: HTMLElement,
  params: HorizontalWheelScrollParams | boolean = true
) {
  let cleanup: (() => void) | null = null;
  let lastConfigKey = "";

  const setup = (next: HorizontalWheelScrollParams | boolean) => {
    const active = typeof next === "boolean" ? next : (next.active ?? true);
    const fadePx = typeof next === "boolean" ? 28 : (next.fadePx ?? 28);
    const configKey = `${active ? 1 : 0}:${fadePx}`;
    if (configKey === lastConfigKey && (cleanup !== null || !active)) return;
    lastConfigKey = configKey;
    cleanup?.();
    cleanup = null;
    if (!active) return;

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
      const allowVerticalFallback = !hasVerticallyScrollableAncestor(el);
      const delta = resolveHorizontalWheelDelta(e, { allowVerticalFallback });
      if (delta === 0) return;
      e.preventDefault();
      e.stopPropagation();
      el.scrollLeft += delta;
      syncOverflowFade();
    };

    let activeDragCleanup: (() => void) | null = null;
    let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;
    let suppressClickListener: ((ev: MouseEvent) => void) | null = null;

    const clearClickSuppressor = () => {
      if (suppressClickTimer !== null) {
        clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
      if (suppressClickListener) {
        el.removeEventListener("click", suppressClickListener, true);
        suppressClickListener = null;
      }
    };

    const onDragStart = (e: DragEvent) => {
      if (el.scrollWidth > el.clientWidth + 1) {
        e.preventDefault();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true'], [data-scroll-chevron]")) {
        return;
      }
      activeDragCleanup?.();
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startScrollLeft = el.scrollLeft;
      let dragging = false;

      const onPointerMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        if (!dragging) {
          if (Math.abs(dx) < MOUSE_DRAG_THRESHOLD_PX) return;
          dragging = true;
          el.dataset.dragging = "true";
        }
        el.scrollLeft = startScrollLeft - dx;
        syncOverflowFade();
      };

      const finishDrag = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        activeDragCleanup?.();
        if (dragging) {
          clearClickSuppressor();
          const suppressClick = (clickEv: MouseEvent) => {
            clickEv.preventDefault();
            clickEv.stopPropagation();
            clearClickSuppressor();
          };
          suppressClickListener = suppressClick;
          el.addEventListener("click", suppressClick, { capture: true, once: true });
          suppressClickTimer = setTimeout(clearClickSuppressor, 120);
        }
      };

      activeDragCleanup = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finishDrag);
        window.removeEventListener("pointercancel", finishDrag);
        delete el.dataset.dragging;
        activeDragCleanup = null;
      };

      window.addEventListener("pointermove", onPointerMove, { passive: true });
      window.addEventListener("pointerup", finishDrag, { passive: true });
      window.addEventListener("pointercancel", finishDrag, { passive: true });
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
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("dragstart", onDragStart);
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

    cleanup = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      activeDragCleanup?.();
      clearClickSuppressor();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("dragstart", onDragStart);
      el.removeEventListener("scroll", syncOverflowFade);
      window.removeEventListener("resize", scheduleSync);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      style.maskImage = "";
      style.webkitMaskImage = "";
      delete el.dataset.overflowFade;
      delete el.dataset.dragging;
    };
  };

  setup(params);

  return {
    update(next: HorizontalWheelScrollParams | boolean) {
      setup(next);
    },
    destroy() {
      cleanup?.();
    },
  };
}

export interface InfiniteScrollSentinelParams {
  root?: HTMLElement | null;
  enabled: boolean;
  axis: "horizontal" | "vertical";
  prefetchPx?: number;
  recheckKey?: number | string;
  onLoadMore: () => void;
}

export interface InfiniteScrollProximityParams {
  axis: "horizontal" | "vertical";
  sentinelRect: { left: number; top: number; width: number; height: number };
  rootRect?: { right: number; bottom: number; width: number; height: number } | null;
  viewportWidth: number;
  viewportHeight: number;
  prefetchPx: number;
}

/**
 * Pure proximity check for infinite-scroll sentinels.
 * Returns `false` for hidden (`display: none`) or zero-sized sentinels/scroll roots so
 * backgrounded route-stack cards never enter a runaway pagination loop on 0x0 rects.
 */
export function shouldTriggerInfiniteScrollProximity(
  params: InfiniteScrollProximityParams
): boolean {
  const { axis, sentinelRect, rootRect, viewportWidth, viewportHeight, prefetchPx } = params;
  if (sentinelRect.width <= 0 && sentinelRect.height <= 0) return false;
  if (rootRect && (rootRect.width <= 0 || rootRect.height <= 0)) return false;
  if (axis === "horizontal") {
    const rightBound = rootRect ? rootRect.right : viewportWidth;
    return sentinelRect.left <= rightBound + prefetchPx;
  }
  const bottomBound = rootRect ? rootRect.bottom : viewportHeight;
  return sentinelRect.top <= bottomBound + prefetchPx;
}

/**
 * Svelte action: IntersectionObserver-backed infinite scroll sentinel.
 */
export function infiniteScrollSentinel(
  sentinel: HTMLElement,
  initial: InfiniteScrollSentinelParams
) {
  let current = initial;
  let observer: IntersectionObserver | null = null;
  let scrollTarget: HTMLElement | null = null;
  let rafId: number | null = null;
  let lastObserverKey = "";

  const resolveRoot = (): HTMLElement | null => {
    if (current.root) return current.root;
    return current.axis === "vertical"
      ? (sentinel.closest(".overflow-y-auto") as HTMLElement | null)
      : (sentinel.closest(".overflow-x-auto") as HTMLElement | null);
  };

  const recheckProximity = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (!current.enabled) return;
    const prefetchPx = current.prefetchPx ?? 180;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (!current.enabled || !sentinel.isConnected) return;
      if (sentinel.getClientRects().length === 0) return;
      const root = resolveRoot();
      const sRect = sentinel.getBoundingClientRect();
      const rootRect = root ? root.getBoundingClientRect() : null;
      if (
        shouldTriggerInfiniteScrollProximity({
          axis: current.axis,
          sentinelRect: sRect,
          rootRect,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          prefetchPx,
        })
      ) {
        current.onLoadMore();
      }
    });
  };

  const onRootScroll = () => {
    recheckProximity();
  };

  const syncObserver = () => {
    const prefetchPx = current.prefetchPx ?? 180;
    const root = resolveRoot();
    const key = `${current.enabled}:${current.axis}:${prefetchPx}:${root ? "el" : "vp"}`;
    if (key === lastObserverKey && observer && scrollTarget === root) return;
    observer?.disconnect();
    observer = null;
    if (scrollTarget) {
      scrollTarget.removeEventListener("scroll", onRootScroll);
      scrollTarget = null;
    }
    lastObserverKey = key;
    if (!current.enabled) return;
    const rootMargin =
      current.axis === "horizontal" ? `0px ${prefetchPx}px 0px 0px` : `${prefetchPx}px 0px`;
    observer = new IntersectionObserver(
      (entries) => {
        if (sentinel.getClientRects().length === 0) return;
        if (root && (root.clientWidth <= 0 || root.clientHeight <= 0)) return;
        if (
          entries.some(
            (e) =>
              e.isIntersecting &&
              (e.boundingClientRect.width > 0 || e.boundingClientRect.height > 0)
          )
        ) {
          current.onLoadMore();
        }
      },
      { root: root instanceof Element ? root : null, rootMargin, threshold: 0.01 }
    );
    observer.observe(sentinel);
    if (root) {
      scrollTarget = root;
      root.addEventListener("scroll", onRootScroll, { passive: true });
    }
  };

  syncObserver();
  recheckProximity();

  return {
    update(next: InfiniteScrollSentinelParams) {
      const prevRecheck = current.recheckKey;
      const prevEnabled = current.enabled;
      const prevRoot = current.root;
      current = next;
      if (prevRoot !== next.root) lastObserverKey = "";
      syncObserver();
      if (next.enabled && (next.recheckKey !== prevRecheck || !prevEnabled)) {
        recheckProximity();
      }
    },
    destroy() {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      if (scrollTarget) {
        scrollTarget.removeEventListener("scroll", onRootScroll);
        scrollTarget = null;
      }
    },
  };
}

/**
 * Svelte action: teleports a DOM node into `document.body` (equivalent to React createPortal).
 */
export function portal(node: HTMLElement, target: HTMLElement | null = null) {
  const dest = target ?? (typeof document !== "undefined" ? document.body : null);
  if (dest && node.parentNode !== dest) {
    dest.appendChild(node);
  }
  return {
    destroy() {
      if (node.parentNode) {
        node.parentNode.removeChild(node);
      }
    },
  };
}
