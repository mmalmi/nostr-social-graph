<script lang="ts">
  import { resolveImgProxyUrl } from "@iris/svelte-ui/imgproxy";
  import { blurhashToDataUrl, rememberLoadedImageThumbnail } from "../utils/blurhash";

  interface Props {
    src: string;
    className?: string;
    style?: string;
    width?: number;
    square?: boolean;
    blurhash?: string;
    mediaWidth?: number;
    mediaHeight?: number;
    onError?: () => void;
    onLoad?: () => void;
    onClick?: (ev: MouseEvent) => void;
    alt?: string;
    hideBroken?: boolean;
    loading?: "lazy" | "eager";
    draggable?: boolean;
  }

  let {
    src,
    className = "",
    style = "",
    width = undefined,
    square = false,
    blurhash = undefined,
    mediaWidth = undefined,
    mediaHeight = undefined,
    onError = undefined,
    onLoad = undefined,
    onClick = undefined,
    alt = "",
    loading = "lazy",
    draggable = undefined,
  }: Props = $props();

  let resolvedSrc = $state("");
  let loadFailed = $state(false);
  let loaded = $state(false);
  let imgEl = $state<HTMLImageElement | null>(null);

  const blurhashUrl = $derived(
    blurhash ? blurhashToDataUrl(blurhash, mediaWidth, mediaHeight) : null
  );

  $effect(() => {
    const raw = (src ?? "").trim();
    const w = width;
    const sq = square;
    let cancelled = false;
    loadFailed = false;
    loaded = false;
    resolvedSrc = "";

    if (!raw) return;

    void resolveImgProxyUrl(
      raw,
      w ? { width: w, height: w, square: sq, dpr: 2 } : { dpr: 2 },
      { enabled: true, fallbackToOriginal: false }
    ).then((url) => {
      if (cancelled) return;
      if (url) {
        resolvedSrc = url;
      } else {
        loadFailed = true;
        onError?.();
      }
    });

    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const el = imgEl;
    const url = resolvedSrc;
    if (el && url && el.complete && el.naturalWidth > 0) {
      rememberLoadedImageThumbnail(src, {
        src: url,
        width: el.naturalWidth,
        height: el.naturalHeight,
        square: Boolean(square),
      });
      loaded = true;
      onLoad?.();
    }
  });

  const mergedStyle = $derived.by(() => {
    if (!loaded && blurhashUrl) {
      const parts: string[] = [];
      if (style) parts.push(style);
      parts.push(`background-image:url(${blurhashUrl})`);
      parts.push("background-size:cover");
      parts.push("background-position:center");
      if (mediaWidth && mediaHeight && !style.includes("aspect-ratio")) {
        parts.push(`aspect-ratio:${mediaWidth} / ${mediaHeight}`);
      }
      return parts.join(";");
    }
    return style || undefined;
  });

  function handleLoad(ev: Event) {
    const img = ev.currentTarget as HTMLImageElement;
    if (resolvedSrc && img.naturalWidth > 0 && img.naturalHeight > 0) {
      rememberLoadedImageThumbnail(src, {
        src: resolvedSrc,
        width: img.naturalWidth,
        height: img.naturalHeight,
        square: Boolean(square),
      });
    }
    loaded = true;
    onLoad?.();
  }

  function handleError() {
    loadFailed = true;
    onError?.();
  }
</script>

{#if resolvedSrc && !loadFailed}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <img
    bind:this={imgEl}
    src={resolvedSrc}
    {loading}
    decoding="async"
    {draggable}
    referrerpolicy="no-referrer"
    onerror={handleError}
    onload={handleLoad}
    onclick={onClick}
    class={className || undefined}
    style={mergedStyle}
    {alt}
  />
{/if}
