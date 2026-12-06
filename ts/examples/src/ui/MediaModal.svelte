<script lang="ts">
  import { portal } from "../utils/infiniteScroll";
  import {
    buildMediaModalSlides,
    isCarouselControlTarget,
    wrapMediaIndex,
    type MediaModalItem,
  } from "../utils/mediaModal";
  import ModalSlideMedia from "./ModalSlideMedia.svelte";

  const SWIPE_MIN_DISTANCE_PX = 56;
  const SWIPE_QUICK_DISTANCE_PX = 28;
  const SWIPE_QUICK_DURATION_MS = 260;
  const DIRECTION_LOCK_DISTANCE_PX = 8;
  const SETTLE_DURATION_MS = 180;

  interface Props {
    open: boolean;
    items: MediaModalItem[];
    index: number;
    onClose: () => void;
    onIndexChange?: (index: number) => void;
  }

  let { open, items, index, onClose, onIndexChange = undefined }: Props = $props();

  const itemsKey = $derived(items.map((item) => `${item.kind}:${item.url}`).join("\n"));

  let centerSlot = $state(0);
  let dragX = $state(0);
  let settleStep = $state<number | null>(null);
  let dragging = $state(false);
  let carouselEl = $state<HTMLDivElement | null>(null);

  let prevOpen = false;
  let prevItemsKey = "";
  let prevPropIndex: number | null = null;
  let pointerId: number | null = null;
  let pointerStartX = 0;
  let pointerStartY = 0;
  let pointerStartedAt = 0;
  let pointerDirection: "pending" | "horizontal" | "vertical" = "pending";
  let dragXVal = 0;
  let settleStepVal: number | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressClickUntil = 0;

  function clearSettleTimer() {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  function resetPointer() {
    pointerId = null;
    pointerDirection = "pending";
    pointerStartX = 0;
    pointerStartY = 0;
    pointerStartedAt = 0;
    dragging = false;
  }

  $effect(() => {
    const curOpen = open;
    const curItemsKey = itemsKey;
    const curIndex = index;
    const len = items.length;
    const opened = curOpen && !prevOpen;
    const itemsChanged = curItemsKey !== prevItemsKey;
    prevOpen = curOpen;
    prevItemsKey = curItemsKey;

    if (!curOpen) {
      clearSettleTimer();
      resetPointer();
      dragXVal = 0;
      dragX = 0;
      settleStepVal = null;
      settleStep = null;
      prevPropIndex = null;
      return;
    }

    if (!opened && !itemsChanged && curIndex === prevPropIndex) {
      return;
    }
    prevPropIndex = curIndex;

    if (settleStepVal !== null && !opened && !itemsChanged) {
      return;
    }

    const next = wrapMediaIndex(curIndex, len);
    if (opened || itemsChanged) {
      clearSettleTimer();
      settleStepVal = null;
      settleStep = null;
      dragXVal = 0;
      dragX = 0;
      centerSlot = next;
    } else if (wrapMediaIndex(centerSlot, len) !== next) {
      let updated = next;
      if (wrapMediaIndex(centerSlot + 1, len) === next) updated = centerSlot + 1;
      else if (wrapMediaIndex(centerSlot - 1, len) === next) updated = centerSlot - 1;
      centerSlot = updated;
    }
  });

  $effect(() => {
    return () => clearSettleTimer();
  });

  $effect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;
    const root = document.documentElement;
    const body = document.body;
    const prevHtmlOverflow = root.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    const prevBodyPaddingRight = body.style.paddingRight;
    const scrollbarWidth = Math.max(0, window.innerWidth - root.clientWidth);
    root.style.overflow = "hidden";
    body.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }
    return () => {
      root.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
      body.style.paddingRight = prevBodyPaddingRight;
    };
  });

  function finishNavigation() {
    const step = settleStepVal;
    if (step === null) return;
    clearSettleTimer();
    settleStepVal = null;
    settleStep = null;
    if (step !== 0) {
      const nextSlot = centerSlot + step;
      centerSlot = nextSlot;
      const wrapped = wrapMediaIndex(nextSlot, items.length);
      prevPropIndex = wrapped;
      onIndexChange?.(wrapped);
    }
  }

  function settle(step: number) {
    clearSettleTimer();
    settleStepVal = step;
    settleStep = step;
    dragXVal = 0;
    dragX = 0;
    settleTimer = setTimeout(finishNavigation, SETTLE_DURATION_MS + 80);
  }

  function stepCarousel(delta: number, fromGesture = false) {
    if (items.length <= 1 || settleStepVal !== null) return;
    settle(delta);
    if (!fromGesture) {
      suppressClickUntil = Date.now() + SETTLE_DURATION_MS + 80;
    }
  }

  $effect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          Boolean(event.target.closest("input, textarea, select")))
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (typeof document !== "undefined" && document.fullscreenElement) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopImmediatePropagation();
        stepCarousel(-1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopImmediatePropagation();
        stepCarousel(1);
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (
          lower === "w" ||
          lower === "a" ||
          lower === "s" ||
          lower === "d" ||
          lower === "q" ||
          lower === "e"
        ) {
          event.stopImmediatePropagation();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });

  $effect(() => {
    const node = carouselEl;
    if (!open || !node) return;
    const handleTouchMove = (event: TouchEvent) => {
      if (pointerDirection === "horizontal" && event.cancelable) {
        event.preventDefault();
      }
    };
    node.addEventListener("touchmove", handleTouchMove, { passive: false });
    return () => node.removeEventListener("touchmove", handleTouchMove);
  });

  function handlePointerDown(event: PointerEvent) {
    if (
      items.length <= 1 ||
      settleStepVal !== null ||
      !event.isPrimary ||
      event.button !== 0 ||
      isCarouselControlTarget(event.target)
    ) {
      return;
    }
    pointerId = event.pointerId;
    pointerStartX = event.clientX;
    pointerStartY = event.clientY;
    pointerStartedAt = Date.now();
    pointerDirection = "pending";
    dragXVal = 0;
    dragX = 0;
    dragging = true;
    if (event.pointerType === "mouse") {
      event.preventDefault();
    }
  }

  function handlePointerMove(event: PointerEvent) {
    if (pointerId !== event.pointerId) return;
    const deltaX = event.clientX - pointerStartX;
    const deltaY = event.clientY - pointerStartY;
    if (
      pointerDirection === "pending" &&
      Math.hypot(deltaX, deltaY) >= DIRECTION_LOCK_DISTANCE_PX
    ) {
      pointerDirection = Math.abs(deltaX) > Math.abs(deltaY) ? "horizontal" : "vertical";
    }
    if (pointerDirection === "vertical") {
      dragXVal = 0;
      dragX = 0;
      resetPointer();
      return;
    }
    if (pointerDirection === "horizontal") {
      try {
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      event.preventDefault();
      dragXVal = deltaX;
      dragX = deltaX;
      if (Math.abs(deltaX) >= DIRECTION_LOCK_DISTANCE_PX) {
        suppressClickUntil = Date.now() + 300;
      }
    }
  }

  function handlePointerUp(event: PointerEvent) {
    if (pointerId !== event.pointerId) return;
    const deltaX = event.clientX - pointerStartX;
    const deltaY = event.clientY - pointerStartY;
    const elapsed = Date.now() - pointerStartedAt;
    const isHorizontal =
      pointerDirection === "horizontal" ||
      (pointerDirection === "pending" && Math.abs(deltaX) > Math.abs(deltaY));
    const shouldNavigate =
      isHorizontal &&
      (Math.abs(deltaX) >= SWIPE_MIN_DISTANCE_PX ||
        (elapsed <= SWIPE_QUICK_DURATION_MS && Math.abs(deltaX) >= SWIPE_QUICK_DISTANCE_PX));

    if (isHorizontal && Math.abs(deltaX) >= DIRECTION_LOCK_DISTANCE_PX) {
      suppressClickUntil = Date.now() + 300;
    }
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    const currentDragX = dragXVal;
    resetPointer();

    if (!shouldNavigate) {
      if (Math.abs(currentDragX) < 1) {
        dragXVal = 0;
        dragX = 0;
        return;
      }
      settle(0);
      return;
    }

    event.preventDefault();
    stepCarousel(deltaX < 0 ? 1 : -1, true);
  }

  function handlePointerCancel(event: PointerEvent) {
    if (pointerId !== event.pointerId) return;
    resetPointer();
    dragXVal = 0;
    dragX = 0;
  }

  function handleCarouselClickCapture(event: MouseEvent) {
    if (Date.now() < suppressClickUntil || settleStepVal !== null) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function handleActiveSlideClick(event: MouseEvent) {
    if (Date.now() < suppressClickUntil || settleStepVal !== null) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.target === event.currentTarget) {
      onClose();
    }
  }

  const slides = $derived(buildMediaModalSlides(centerSlot, items));
  const activeSlide = $derived(slides[0]);
  const settling = $derived(settleStep !== null);
</script>

{#if open && slides.length > 0 && activeSlide}
  <div
    use:portal
    data-testid="media-modal"
    role="dialog"
    aria-modal="true"
    aria-label="Media viewer"
    class="fixed inset-0 z-[90] flex bg-black/95 select-none"
  >
    <section
      data-testid="media-modal-viewer"
      aria-label="Media viewer"
      class="relative flex-1 min-h-0 min-w-0 touch-pan-y select-none bg-black/95"
    >
      <button
        type="button"
        data-testid="media-modal-backdrop"
        aria-label="Close media modal backdrop"
        onclick={onClose}
        class="absolute inset-0 z-0 cursor-default bg-transparent"
      ></button>

      <button
        type="button"
        data-testid="media-modal-close"
        aria-label="Close media modal"
        title="Close (Esc)"
        onclick={onClose}
        class="absolute left-3 top-3 z-30 grid h-11 w-11 place-items-center rounded-full bg-black/50 text-white transition hover:bg-black/75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white cursor-pointer"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-5 h-5" aria-hidden="true">
          <path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" />
        </svg>
      </button>

      <div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-4 py-14 sm:px-10 sm:py-16">
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          bind:this={carouselEl}
          data-testid="media-carousel"
          role="region"
          aria-label="Media carousel"
          onpointerdown={handlePointerDown}
          onpointermove={handlePointerMove}
          onpointerup={handlePointerUp}
          onpointercancel={handlePointerCancel}
          onclickcapture={handleCarouselClickCapture}
          ondragstart={(e) => e.preventDefault()}
          class={`pointer-events-auto relative h-full min-h-0 w-full touch-pan-y select-none overflow-hidden ${
            items.length > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : ""
          }`}
        >
          {#each slides as slide (slide.key)}
            {@const isActive = slide.position === 0}
            <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
            <div
              data-testid={isActive ? "media-carousel-backdrop" : undefined}
              aria-hidden={isActive ? undefined : true}
              style={`transition-duration:${settling ? `${SETTLE_DURATION_MS}ms` : "0ms"};transform:translate3d(calc(${(slide.position - (settleStep ?? 0)) * 100}% + ${dragX}px), 0, 0)`}
              ontransitionend={(event) => {
                if (
                  isActive &&
                  event.target === event.currentTarget &&
                  event.propertyName === "transform"
                ) {
                  finishNavigation();
                }
              }}
              onclick={isActive ? handleActiveSlideClick : undefined}
              class={`absolute inset-0 flex items-center justify-center ${
                isActive ? "" : "pointer-events-none"
              } ${settling ? "transition-transform ease-out" : ""}`}
            >
              <ModalSlideMedia item={slide.item} active={isActive} />
            </div>
          {/each}

          {#if items.length > 1}
            <button
              data-carousel-control
              data-testid="media-modal-prev"
              type="button"
              aria-label="Previous media item"
              onclick={() => stepCarousel(-1)}
              class="absolute left-3 top-1/2 z-20 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white shadow-lg transition hover:bg-black/75 cursor-pointer"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" class="w-5 h-5" aria-hidden="true">
                <path
                  fill-rule="evenodd"
                  d="M11.78 5.22a.75.75 0 0 1 0 1.06L8.06 10l3.72 3.72a.75.75 0 1 1-1.06 1.06l-4.25-4.25a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0Z"
                  clip-rule="evenodd"
                />
              </svg>
            </button>
            <button
              data-carousel-control
              data-testid="media-modal-next"
              type="button"
              aria-label="Next media item"
              onclick={() => stepCarousel(1)}
              class="absolute right-3 top-1/2 z-20 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white shadow-lg transition hover:bg-black/75 cursor-pointer"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" class="w-5 h-5" aria-hidden="true">
                <path
                  fill-rule="evenodd"
                  d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                  clip-rule="evenodd"
                />
              </svg>
            </button>
            <div
              data-testid="media-modal-counter"
              class="pointer-events-none absolute bottom-3 left-3 z-20 rounded-full bg-black/60 px-2.5 py-1 text-xs font-semibold text-white tabular-nums"
            >
              {activeSlide.index + 1} / {items.length}
            </div>
          {/if}
        </div>
      </div>
    </section>
  </div>
{/if}
