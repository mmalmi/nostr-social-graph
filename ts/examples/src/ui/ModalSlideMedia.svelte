<script lang="ts">
  import { blurhashToDataUrl, selectModalImagePlaceholder } from "../utils/blurhash";
  import type { MediaModalItem } from "../utils/mediaModal";
  import ProxyImg from "./ProxyImg.svelte";

  interface Props {
    item: MediaModalItem;
    active: boolean;
  }

  let { item, active }: Props = $props();

  let imageError = $state(false);
  let fullLoaded = $state(false);
  let videoEl = $state<HTMLVideoElement | null>(null);

  const placeholder = $derived(
    item.kind === "image"
      ? selectModalImagePlaceholder({
          url: item.url,
          blurhash: item.blurhash,
          width: item.width,
          height: item.height,
        })
      : null
  );

  const videoPoster = $derived(
    item.kind === "video" && item.blurhash
      ? (blurhashToDataUrl(item.blurhash, item.width, item.height) ?? undefined)
      : undefined
  );

  $effect(() => {
    const _url = item.url;
    void _url;
    imageError = false;
    fullLoaded = false;
  });

  $effect(() => {
    if (!videoEl) return;
    if (!active) videoEl.pause();
  });

  const showPlaceholder = $derived(!fullLoaded && placeholder !== null);
  const placeholderFrameStyle = $derived(
    showPlaceholder && placeholder?.aspectRatio
      ? `aspect-ratio:${placeholder.aspectRatio};width:min(90vw, calc(86vh * ${placeholder.aspectRatio.toFixed(4)}));max-height:86vh`
      : undefined
  );
</script>

{#if item.kind === "video"}
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={videoEl}
    data-testid={active ? "media-modal-video" : undefined}
    src={item.url}
    poster={videoPoster}
    controls
    playsinline
    autoplay={active}
    preload={active ? "auto" : "metadata"}
    class="block max-h-[86vh] max-w-full object-contain rounded-lg bg-black"
  ></video>
{:else if imageError}
  <div
    class="flex flex-col items-center justify-center gap-2 rounded-2xl bg-slate-900/90 border border-slate-700/60 px-6 py-5 text-sm text-slate-300"
  >
    <span>Could not load image</span>
    <a
      href={item.url}
      target="_blank"
      rel="noopener noreferrer"
      class="text-xs font-medium text-violet-300 hover:text-violet-200 underline"
    >
      Open original URL
    </a>
  </div>
{:else}
  <div
    data-testid={active ? "media-modal-image" : undefined}
    style={placeholderFrameStyle}
    class="relative inline-flex max-w-full max-h-[86vh] items-center justify-center overflow-hidden bg-transparent"
  >
    {#if showPlaceholder && placeholder}
      <img
        data-testid={active ? "media-modal-placeholder" : undefined}
        data-placeholder-kind={placeholder.kind}
        src={placeholder.src}
        alt=""
        aria-hidden="true"
        draggable={false}
        class={`block w-full h-full object-cover select-none pointer-events-none ${
          placeholder.kind === "thumbnail" ? "blur-md scale-[1.03]" : "scale-[1.02]"
        }`}
      />
    {/if}
    <ProxyImg
      src={item.url}
      alt={item.alt ?? ""}
      loading="eager"
      draggable={false}
      onLoad={() => {
        fullLoaded = true;
      }}
      onError={() => {
        imageError = true;
      }}
      className={`${
        showPlaceholder
          ? "absolute inset-0 w-full h-full object-contain opacity-0"
          : "block max-h-[86vh] max-w-full object-contain opacity-100"
      } select-none transition-opacity duration-200`}
    />
  </div>
{/if}
