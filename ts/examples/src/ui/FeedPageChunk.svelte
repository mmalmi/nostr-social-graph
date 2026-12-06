<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    complete: boolean;
    itemKeysSignature: string;
    children: Snippet;
  }

  let { complete, itemKeysSignature, children }: Props = $props();

  let pageEl = $state<HTMLDivElement | null>(null);
  let parkedHeight = $state<number | null>(null);
  let parkedFlag = false;
  let measuredWidth = 0;
  let measuredSig = "";

  $effect(() => {
    const isComplete = complete;
    const sig = itemKeysSignature;
    if (parkedFlag && (!isComplete || sig !== measuredSig)) {
      parkedFlag = false;
      parkedHeight = null;
    }
  });

  $effect(() => {
    const el = pageEl;
    const sig = itemKeysSignature;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const scrollRoot = el.closest(".overflow-y-auto");

    const hasActiveInnerState = () => {
      if (el.contains(document.activeElement)) return true;
      if (el.querySelector('[aria-expanded="true"], [data-focused="true"]')) return true;
      const mediaEls = el.querySelectorAll<HTMLMediaElement>("audio, video");
      for (let i = 0; i < mediaEls.length; i++) {
        if (!mediaEls[i].paused || mediaEls[i].currentTime > 0) return true;
      }
      return false;
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry || !entry.boundingClientRect.width) return;
        if (entry.isIntersecting) {
          if (parkedFlag) {
            parkedFlag = false;
            parkedHeight = null;
          }
        } else if (
          complete &&
          !parkedFlag &&
          entry.boundingClientRect.height > 0 &&
          !hasActiveInnerState()
        ) {
          measuredWidth = entry.boundingClientRect.width;
          measuredSig = sig;
          parkedFlag = true;
          parkedHeight = entry.boundingClientRect.height;
        }
      },
      { root: scrollRoot instanceof Element ? scrollRoot : null, rootMargin: "1200px 0px" }
    );
    observer.observe(el);

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const w = entries[0]?.contentRect.width ?? 0;
            if (parkedFlag && w > 0 && Math.abs(w - measuredWidth) > 1) {
              parkedFlag = false;
              parkedHeight = null;
            }
          })
        : null;
    ro?.observe(el);

    return () => {
      observer.disconnect();
      ro?.disconnect();
    };
  });
</script>

<div
  bind:this={pageEl}
  data-feed-page-chunk="true"
  data-parked={parkedHeight !== null ? "true" : "false"}
  class="flex min-w-0 flex-col gap-2"
  style={parkedHeight !== null ? `height:${parkedHeight}px` : undefined}
>
  {#if parkedHeight === null}
    {@render children()}
  {/if}
</div>
