<script lang="ts">
  import { blurhashToDataUrl, rememberLoadedImageThumbnail } from "../utils/blurhash";
  import {
    getCachedProxyUrl,
    isProxyUrlLoaded,
    markProxyUrlLoaded,
    resolveCachedProxyUrl,
  } from "../utils/proxyUrlCache";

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
    decoding?: "sync" | "async" | "auto";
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
    decoding = "async",
    draggable = undefined,
  }: Props = $props();

  const rawSrc = $derived((src ?? "").trim());
  const syncResolved = $derived(getCachedProxyUrl(rawSrc, width, square));

  let asyncResolved = $state<{ key: string; url: string } | null>(null);
  let failedKey = $state<string | null>(null);
  let loadedUrl = $state<string | null>(null);
  let imgEl = $state<HTMLImageElement | null>(null);

  const reqKey = $derived(`${rawSrc}\0${width ?? 0}\0${square ? 1 : 0}`);
  const resolvedSrc = $derived(
    syncResolved !== undefined
      ? syncResolved
      : asyncResolved?.key === reqKey
        ? asyncResolved.url
        : ""
  );
  const loadFailed = $derived(failedKey === reqKey);
  const loaded = $derived(
    Boolean(resolvedSrc) && (loadedUrl === resolvedSrc || isProxyUrlLoaded(resolvedSrc))
  );
  const effectiveLoading = $derived(loaded ? "eager" : loading);
  const effectiveDecoding = $derived(loaded ? "sync" : decoding);

  const blurhashUrl = $derived(
    blurhash ? blurhashToDataUrl(blurhash, mediaWidth, mediaHeight) : null
  );

  $effect(() => {
    const raw = rawSrc;
    const w = width;
    const sq = square;
    const key = reqKey;
    if (!raw || syncResolved !== undefined) {
      if (raw && syncResolved === "") {
        failedKey = key;
        onError?.();
      }
      return;
    }

    let cancelled = false;
    void resolveCachedProxyUrl(raw, w, sq).then((url) => {
      if (cancelled) return;
      if (url) {
        asyncResolved = { key, url };
      } else {
        failedKey = key;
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
    if (el && url && rawSrc && el.complete && el.naturalWidth > 0) {
      markProxyUrlLoaded(url);
      rememberLoadedImageThumbnail(rawSrc, {
        src: url,
        width: el.naturalWidth,
        height: el.naturalHeight,
        square: Boolean(square),
      });
      loadedUrl = url;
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
    if (resolvedSrc && rawSrc && img.naturalWidth > 0 && img.naturalHeight > 0) {
      markProxyUrlLoaded(resolvedSrc);
      rememberLoadedImageThumbnail(rawSrc, {
        src: resolvedSrc,
        width: img.naturalWidth,
        height: img.naturalHeight,
        square: Boolean(square),
      });
    }
    loadedUrl = resolvedSrc;
    onLoad?.();
  }

  function handleError() {
    failedKey = reqKey;
    onError?.();
  }
</script>

{#if resolvedSrc && !loadFailed}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <img
    bind:this={imgEl}
    src={resolvedSrc}
    loading={effectiveLoading}
    decoding={effectiveDecoding}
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
