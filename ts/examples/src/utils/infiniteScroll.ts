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
 * Only genuinely horizontal gestures (`|deltaX| > |deltaY|`) or explicit `Shift + wheel`
 * are captured; vertical scrolls return `0` so they propagate naturally to vertical ancestors.
 */
export function resolveHorizontalWheelDelta(event: {
  deltaX: number;
  deltaY: number;
  shiftKey?: boolean;
}): number {
  const absX = Math.abs(event.deltaX);
  const absY = Math.abs(event.deltaY);
  if (event.shiftKey && absY > 0 && absX === 0) {
    return event.deltaY;
  }
  if (absX > 0 && absX > absY) {
    return event.deltaX;
  }
  return 0;
}

/**
 * Svelte action: wheel listener + dynamic overflow edge fadeout mask
 * for horizontal scrollers. Captures horizontal wheel / Shift+wheel gestures
 * without blocking vertical scroll propagation to parent containers.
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
      const delta = resolveHorizontalWheelDelta(e);
      if (delta === 0) return;
      e.preventDefault();
      e.stopPropagation();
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

    cleanup = () => {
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
      const root = resolveRoot();
      const sRect = sentinel.getBoundingClientRect();
      if (current.axis === "horizontal") {
        const rightBound = root ? root.getBoundingClientRect().right : window.innerWidth;
        if (sRect.left <= rightBound + prefetchPx) {
          current.onLoadMore();
        }
      } else {
        const bottomBound = root ? root.getBoundingClientRect().bottom : window.innerHeight;
        if (sRect.top <= bottomBound + prefetchPx) {
          current.onLoadMore();
        }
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
        if (entries.some((e) => e.isIntersecting)) {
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
