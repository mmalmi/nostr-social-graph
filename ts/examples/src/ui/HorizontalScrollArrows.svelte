<script lang="ts">
  import { scrollHorizontalByPage } from "../utils/infiniteScroll";

  interface Props {
    target: HTMLElement | null;
    compact?: boolean;
  }

  let { target, compact = false }: Props = $props();
</script>

<button
  type="button"
  tabindex="-1"
  data-scroll-chevron="left"
  aria-label="Scroll left"
  title="Scroll left"
  onclick={(e) => {
    e.stopPropagation();
    scrollHorizontalByPage(target, -1);
  }}
  class={`hscroll-arrow hscroll-arrow-left ${compact ? "hscroll-arrow-compact" : ""}`}
>
  <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 shrink-0" aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M11.78 5.22a.75.75 0 0 1 0 1.06L8.06 10l3.72 3.72a.75.75 0 1 1-1.06 1.06l-4.25-4.25a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0Z"
      clip-rule="evenodd"
    />
  </svg>
</button>
<button
  type="button"
  tabindex="-1"
  data-scroll-chevron="right"
  aria-label="Scroll right"
  title="Scroll right"
  onclick={(e) => {
    e.stopPropagation();
    scrollHorizontalByPage(target, 1);
  }}
  class={`hscroll-arrow hscroll-arrow-right ${compact ? "hscroll-arrow-compact" : ""}`}
>
  <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 shrink-0" aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
      clip-rule="evenodd"
    />
  </svg>
</button>
