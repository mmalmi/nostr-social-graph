import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { blurhashToDataUrl, selectModalImagePlaceholder } from "../utils/blurhash";
import ProxyImg from "./ProxyImg";

export interface MediaModalItem {
  kind: "image" | "video";
  url: string;
  alt?: string;
  blurhash?: string;
  width?: number;
  height?: number;
}

export interface MediaModalProps {
  open: boolean;
  items: MediaModalItem[];
  index: number;
  onClose: () => void;
  onIndexChange?: (index: number) => void;
}

type CarouselSlide = {
  item: MediaModalItem;
  index: number;
  position: -1 | 0 | 1;
  key: string;
};

const SWIPE_MIN_DISTANCE_PX = 56;
const SWIPE_QUICK_DISTANCE_PX = 28;
const SWIPE_QUICK_DURATION_MS = 260;
const DIRECTION_LOCK_DISTANCE_PX = 8;
const SETTLE_DURATION_MS = 180;

export function wrapMediaIndex(value: number, length: number): number {
  if (length <= 0) return 0;
  return ((value % length) + length) % length;
}

export function buildMediaModalSlides(
  centerSlot: number,
  items: MediaModalItem[]
): CarouselSlide[] {
  if (items.length === 0) return [];
  // Active item first in DOM order so focus, screen readers, and test selectors hit it first.
  const positions: Array<-1 | 0 | 1> = items.length === 1 ? [0] : [0, -1, 1];
  return positions.map((position) => {
    const slot = centerSlot + position;
    const index = wrapMediaIndex(slot, items.length);
    const item = items[index]!;
    const key = `${items.length === 2 ? slot : index}:${item.kind}:${item.url}`;
    return { item, index, position, key };
  });
}

function isCarouselControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("[data-carousel-control], video, audio, iframe, input, textarea, select"))
  );
}

const ModalSlideMedia: React.FC<{
  item: MediaModalItem;
  active: boolean;
}> = React.memo(({ item, active }) => {
  const [imageError, setImageError] = useState(false);
  const [fullLoaded, setFullLoaded] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const placeholder = useMemo(
    () =>
      item.kind === "image"
        ? selectModalImagePlaceholder({
            url: item.url,
            blurhash: item.blurhash,
            width: item.width,
            height: item.height,
          })
        : null,
    [item.kind, item.url, item.blurhash, item.width, item.height]
  );

  const videoPoster = useMemo(
    () =>
      item.kind === "video" && item.blurhash
        ? blurhashToDataUrl(item.blurhash, item.width, item.height) ?? undefined
        : undefined,
    [item.kind, item.blurhash, item.width, item.height]
  );

  useEffect(() => {
    setImageError(false);
    setFullLoaded(false);
  }, [item.url]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (!active) {
      el.pause();
    }
  }, [active]);

  if (item.kind === "video") {
    return (
      <video
        ref={videoRef}
        data-testid={active ? "media-modal-video" : undefined}
        src={item.url}
        poster={videoPoster}
        controls
        playsInline
        autoPlay={active}
        preload={active ? "auto" : "metadata"}
        className="block max-h-[86vh] max-w-full object-contain rounded-lg bg-black"
      />
    );
  }

  if (imageError) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-2xl bg-slate-900/90 border border-slate-700/60 px-6 py-5 text-sm text-slate-300">
        <span>Could not load image</span>
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs font-medium text-violet-300 hover:text-violet-200 underline"
        >
          Open original URL
        </a>
      </div>
    );
  }

  const showPlaceholder = !fullLoaded && placeholder !== null;
  const placeholderAspect = placeholder?.aspectRatio;
  const placeholderFrameStyle: React.CSSProperties | undefined =
    showPlaceholder && placeholderAspect
      ? {
          aspectRatio: `${placeholderAspect}`,
          width: `min(90vw, calc(86vh * ${placeholderAspect.toFixed(4)}))`,
          maxHeight: "86vh",
        }
      : undefined;

  return (
    <div
      data-testid={active ? "media-modal-image" : undefined}
      style={placeholderFrameStyle}
      className="relative inline-flex max-w-full max-h-[86vh] items-center justify-center overflow-hidden bg-transparent"
    >
      {showPlaceholder && (
        <img
          data-testid={active ? "media-modal-placeholder" : undefined}
          data-placeholder-kind={placeholder.kind}
          src={placeholder.src}
          alt=""
          aria-hidden="true"
          draggable={false}
          className={`block w-full h-full object-cover select-none pointer-events-none ${
            placeholder.kind === "thumbnail" ? "blur-md scale-[1.03]" : "scale-[1.02]"
          }`}
        />
      )}
      <ProxyImg
        src={item.url}
        alt={item.alt ?? ""}
        loading="eager"
        draggable={false}
        onLoad={() => setFullLoaded(true)}
        onError={() => setImageError(true)}
        className={`${
          showPlaceholder
            ? "absolute inset-0 w-full h-full object-contain opacity-0"
            : "block max-h-[86vh] max-w-full object-contain opacity-100"
        } select-none transition-opacity duration-200`}
      />
    </div>
  );
});

const MediaModal: React.FC<MediaModalProps> = ({
  open,
  items,
  index,
  onClose,
  onIndexChange,
}) => {
  const itemsKey = useMemo(
    () => items.map((item) => `${item.kind}:${item.url}`).join("\n"),
    [items]
  );

  const [centerSlot, setCenterSlot] = useState(() => wrapMediaIndex(index, items.length));
  const [dragX, setDragX] = useState(0);
  const [settleStep, setSettleStep] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const carouselRef = useRef<HTMLDivElement | null>(null);
  const prevOpenRef = useRef(false);
  const prevItemsKeyRef = useRef(itemsKey);
  const prevPropIndexRef = useRef<number | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const pointerStartXRef = useRef(0);
  const pointerStartYRef = useRef(0);
  const pointerStartedAtRef = useRef(0);
  const pointerDirectionRef = useRef<"pending" | "horizontal" | "vertical">("pending");
  const dragXRef = useRef(0);
  const settleStepRef = useRef<number | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickUntilRef = useRef(0);
  const centerSlotRef = useRef(centerSlot);
  centerSlotRef.current = centerSlot;

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const resetPointer = useCallback(() => {
    pointerIdRef.current = null;
    pointerDirectionRef.current = "pending";
    pointerStartXRef.current = 0;
    pointerStartYRef.current = 0;
    pointerStartedAtRef.current = 0;
    setDragging(false);
  }, []);

  // Sync open / items / index props cleanly
  useEffect(() => {
    const opened = open && !prevOpenRef.current;
    const itemsChanged = itemsKey !== prevItemsKeyRef.current;
    prevOpenRef.current = open;
    prevItemsKeyRef.current = itemsKey;

    if (!open) {
      clearSettleTimer();
      resetPointer();
      dragXRef.current = 0;
      setDragX(0);
      settleStepRef.current = null;
      setSettleStep(null);
      prevPropIndexRef.current = null;
      return;
    }

    if (!opened && !itemsChanged && index === prevPropIndexRef.current) {
      return;
    }
    prevPropIndexRef.current = index;

    if (settleStepRef.current !== null && !opened && !itemsChanged) {
      return;
    }

    const next = wrapMediaIndex(index, items.length);
    if (opened || itemsChanged) {
      clearSettleTimer();
      settleStepRef.current = null;
      setSettleStep(null);
      dragXRef.current = 0;
      setDragX(0);
      centerSlotRef.current = next;
      setCenterSlot(next);
    } else {
      const cur = centerSlotRef.current;
      if (wrapMediaIndex(cur, items.length) !== next) {
        let updated = next;
        if (wrapMediaIndex(cur + 1, items.length) === next) updated = cur + 1;
        else if (wrapMediaIndex(cur - 1, items.length) === next) updated = cur - 1;
        centerSlotRef.current = updated;
        setCenterSlot(updated);
      }
    }
  }, [open, index, items.length, itemsKey, clearSettleTimer, resetPointer]);

  useEffect(() => {
    return () => {
      clearSettleTimer();
    };
  }, [clearSettleTimer]);

  // Document scroll lock while open
  useEffect(() => {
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
  }, [open]);

  const finishNavigation = useCallback(() => {
    const step = settleStepRef.current;
    if (step === null) return;
    clearSettleTimer();
    settleStepRef.current = null;
    setSettleStep(null);
    if (step !== 0) {
      const nextSlot = centerSlotRef.current + step;
      centerSlotRef.current = nextSlot;
      setCenterSlot(nextSlot);
      const wrapped = wrapMediaIndex(nextSlot, items.length);
      prevPropIndexRef.current = wrapped;
      onIndexChange?.(wrapped);
    }
  }, [clearSettleTimer, items.length, onIndexChange]);

  const settle = useCallback(
    (step: number) => {
      clearSettleTimer();
      settleStepRef.current = step;
      setSettleStep(step);
      dragXRef.current = 0;
      setDragX(0);
      settleTimerRef.current = setTimeout(finishNavigation, SETTLE_DURATION_MS + 80);
    },
    [clearSettleTimer, finishNavigation]
  );

  const navigate = useCallback(
    (delta: number, fromGesture = false) => {
      if (items.length <= 1 || settleStepRef.current !== null) return;
      settle(delta);
      if (!fromGesture) {
        suppressClickUntilRef.current = Date.now() + SETTLE_DURATION_MS + 80;
      }
    },
    [items.length, settle]
  );

  // Capture-phase keyboard handler so Escape & arrows never leak to graph / ProfileCard behind modal
  useEffect(() => {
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
        navigate(-1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopImmediatePropagation();
        navigate(1);
        return;
      }
      // Prevent WASD/QE graph camera shortcuts while viewing media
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
  }, [open, onClose, navigate]);

  // Prevent iOS Safari native pan from cancelling an active horizontal swipe
  useEffect(() => {
    const node = carouselRef.current;
    if (!open || !node) return;
    const handleTouchMove = (event: TouchEvent) => {
      if (pointerDirectionRef.current === "horizontal" && event.cancelable) {
        event.preventDefault();
      }
    };
    node.addEventListener("touchmove", handleTouchMove, { passive: false });
    return () => node.removeEventListener("touchmove", handleTouchMove);
  }, [open]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (
        items.length <= 1 ||
        settleStepRef.current !== null ||
        !event.isPrimary ||
        event.button !== 0 ||
        isCarouselControlTarget(event.target)
      ) {
        return;
      }
      pointerIdRef.current = event.pointerId;
      pointerStartXRef.current = event.clientX;
      pointerStartYRef.current = event.clientY;
      pointerStartedAtRef.current = Date.now();
      pointerDirectionRef.current = "pending";
      dragXRef.current = 0;
      setDragX(0);
      setDragging(true);
      if (event.pointerType === "mouse") {
        event.preventDefault();
      }
    },
    [items.length]
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (pointerIdRef.current !== event.pointerId) return;
      const deltaX = event.clientX - pointerStartXRef.current;
      const deltaY = event.clientY - pointerStartYRef.current;
      if (
        pointerDirectionRef.current === "pending" &&
        Math.hypot(deltaX, deltaY) >= DIRECTION_LOCK_DISTANCE_PX
      ) {
        pointerDirectionRef.current =
          Math.abs(deltaX) > Math.abs(deltaY) ? "horizontal" : "vertical";
      }
      if (pointerDirectionRef.current === "vertical") {
        dragXRef.current = 0;
        setDragX(0);
        resetPointer();
        return;
      }
      if (pointerDirectionRef.current === "horizontal") {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // ignore if capture is rejected
        }
        event.preventDefault();
        dragXRef.current = deltaX;
        setDragX(deltaX);
        if (Math.abs(deltaX) >= DIRECTION_LOCK_DISTANCE_PX) {
          suppressClickUntilRef.current = Date.now() + 300;
        }
      }
    },
    [resetPointer]
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (pointerIdRef.current !== event.pointerId) return;
      const deltaX = event.clientX - pointerStartXRef.current;
      const deltaY = event.clientY - pointerStartYRef.current;
      const elapsed = Date.now() - pointerStartedAtRef.current;
      const isHorizontal =
        pointerDirectionRef.current === "horizontal" ||
        (pointerDirectionRef.current === "pending" && Math.abs(deltaX) > Math.abs(deltaY));
      const shouldNavigate =
        isHorizontal &&
        (Math.abs(deltaX) >= SWIPE_MIN_DISTANCE_PX ||
          (elapsed <= SWIPE_QUICK_DURATION_MS && Math.abs(deltaX) >= SWIPE_QUICK_DISTANCE_PX));

      if (isHorizontal && Math.abs(deltaX) >= DIRECTION_LOCK_DISTANCE_PX) {
        suppressClickUntilRef.current = Date.now() + 300;
      }
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      const currentDragX = dragXRef.current;
      resetPointer();

      if (!shouldNavigate) {
        if (Math.abs(currentDragX) < 1) {
          dragXRef.current = 0;
          setDragX(0);
          return;
        }
        settle(0);
        return;
      }

      event.preventDefault();
      navigate(deltaX < 0 ? 1 : -1, true);
    },
    [navigate, resetPointer, settle]
  );

  const handlePointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (pointerIdRef.current !== event.pointerId) return;
      resetPointer();
      dragXRef.current = 0;
      setDragX(0);
    },
    [resetPointer]
  );

  const handleCarouselClickCapture = useCallback((event: React.MouseEvent) => {
    if (Date.now() < suppressClickUntilRef.current || settleStepRef.current !== null) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  const handleActiveSlideClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (Date.now() < suppressClickUntilRef.current || settleStepRef.current !== null) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose]
  );

  const slides = useMemo(
    () => buildMediaModalSlides(centerSlot, items),
    [centerSlot, items]
  );

  if (!open || slides.length === 0 || typeof document === "undefined") {
    return null;
  }

  const activeSlide = slides[0]!;
  const settling = settleStep !== null;

  return createPortal(
    <div
      data-testid="media-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Media viewer"
      className="fixed inset-0 z-[90] flex bg-black/95 select-none"
    >
      <section
        data-testid="media-modal-viewer"
        aria-label="Media viewer"
        className="relative flex-1 min-h-0 min-w-0 touch-pan-y select-none bg-black/95"
      >
        <button
          type="button"
          data-testid="media-modal-backdrop"
          aria-label="Close media modal backdrop"
          onClick={onClose}
          className="absolute inset-0 z-0 cursor-default bg-transparent"
        />

        <button
          type="button"
          data-testid="media-modal-close"
          aria-label="Close media modal"
          title="Close (Esc)"
          onClick={onClose}
          className="absolute left-3 top-3 z-30 grid h-11 w-11 place-items-center rounded-full bg-black/50 text-white transition hover:bg-black/75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white cursor-pointer"
        >
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            className="w-5 h-5"
            aria-hidden="true"
          >
            <path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" />
          </svg>
        </button>

        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-4 py-14 sm:px-10 sm:py-16">
          <div
            ref={carouselRef}
            data-testid="media-carousel"
            role="region"
            aria-label="Media carousel"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onClickCapture={handleCarouselClickCapture}
            onDragStart={(e) => e.preventDefault()}
            className={`pointer-events-auto relative h-full min-h-0 w-full touch-pan-y select-none overflow-hidden ${
              items.length > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : ""
            }`}
          >
            {slides.map((slide) => {
              const isActive = slide.position === 0;
              return (
                <div
                  key={slide.key}
                  data-testid={isActive ? "media-carousel-backdrop" : undefined}
                  aria-hidden={isActive ? undefined : true}
                  style={{
                    transitionDuration: settling ? `${SETTLE_DURATION_MS}ms` : "0ms",
                    transform: `translate3d(calc(${
                      (slide.position - (settleStep ?? 0)) * 100
                    }% + ${dragX}px), 0, 0)`,
                  }}
                  onTransitionEnd={(event) => {
                    if (
                      isActive &&
                      event.target === event.currentTarget &&
                      event.propertyName === "transform"
                    ) {
                      finishNavigation();
                    }
                  }}
                  onClick={isActive ? handleActiveSlideClick : undefined}
                  className={`absolute inset-0 flex items-center justify-center ${
                    isActive ? "" : "pointer-events-none"
                  } ${settling ? "transition-transform ease-out" : ""}`}
                >
                  <ModalSlideMedia item={slide.item} active={isActive} />
                </div>
              );
            })}

            {items.length > 1 && (
              <>
                <button
                  data-carousel-control
                  data-testid="media-modal-prev"
                  type="button"
                  aria-label="Previous media item"
                  onClick={() => navigate(-1)}
                  className="absolute left-3 top-1/2 z-20 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white shadow-lg transition hover:bg-black/75 cursor-pointer"
                >
                  <svg
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    className="w-5 h-5"
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      d="M11.78 5.22a.75.75 0 0 1 0 1.06L8.06 10l3.72 3.72a.75.75 0 1 1-1.06 1.06l-4.25-4.25a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0Z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>
                <button
                  data-carousel-control
                  data-testid="media-modal-next"
                  type="button"
                  aria-label="Next media item"
                  onClick={() => navigate(1)}
                  className="absolute right-3 top-1/2 z-20 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white shadow-lg transition hover:bg-black/75 cursor-pointer"
                >
                  <svg
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    className="w-5 h-5"
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>
                <div
                  data-testid="media-modal-counter"
                  className="pointer-events-none absolute bottom-3 left-3 z-20 rounded-full bg-black/60 px-2.5 py-1 text-xs font-semibold text-white tabular-nums"
                >
                  {activeSlide.index + 1} / {items.length}
                </div>
              </>
            )}
          </div>
        </div>
      </section>
    </div>,
    document.body
  );
};

export default MediaModal;
