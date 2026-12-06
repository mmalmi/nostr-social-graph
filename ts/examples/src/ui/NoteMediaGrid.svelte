<script lang="ts">
  import ProxyImg from "./ProxyImg.svelte";
  import { blurhashToDataUrl } from "../utils/blurhash";
  import { resolveStableMediaAspectRatio } from "../utils/feedStability";
  import type { MediaModalItem } from "../utils/mediaModal";
  import type { NoteMedia } from "../utils/noteParser";

  interface Props {
    media: readonly NoteMedia[];
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    compact?: boolean;
    large?: boolean;
    className?: string;
    imageTestId?: string;
    videoExpandTestId?: string;
  }

  let {
    media,
    onOpenMedia = undefined,
    compact = false,
    large = false,
    className = "",
    imageTestId = "post-media-image",
    videoExpandTestId = "post-media-video-expand",
  }: Props = $props();

  const maxHeightClass = $derived(compact ? "max-h-36" : large ? "max-h-72" : "max-h-52");
  const thumbWidth = $derived(compact ? 240 : large ? 480 : 320);

  function openMedia(idx: number) {
    if (!onOpenMedia) return;
    onOpenMedia(
      media.map((m) => ({
        kind: m.kind,
        url: m.url,
        alt: m.alt,
        blurhash: m.blurhash,
        width: m.width,
        height: m.height,
      })),
      idx
    );
  }
</script>

{#if media.length > 0}
  <div class={`grid gap-1.5 ${media.length > 1 ? "grid-cols-2" : "grid-cols-1"} ${className}`.trim()}>
    {#each media as item, idx (item.url)}
      {#if item.kind === "image"}
        {@const aspect = resolveStableMediaAspectRatio({
          width: item.width,
          height: item.height,
          isGrid: media.length > 1,
        })}
        {#if onOpenMedia}
          <button
            type="button"
            data-testid={imageTestId}
            aria-label="Open image"
            onclick={() => openMedia(idx)}
            style={`aspect-ratio:${aspect}`}
            class={`block w-full ${maxHeightClass} overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50 cursor-zoom-in p-0 text-left hover:border-slate-500/70 transition-colors`}
          >
            <ProxyImg
              src={item.url}
              width={thumbWidth}
              square={false}
              blurhash={item.blurhash}
              mediaWidth={item.width}
              mediaHeight={item.height}
              alt={item.alt ?? ""}
              className="w-full h-full object-cover block"
            />
          </button>
        {:else}
          <a
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            style={`aspect-ratio:${aspect}`}
            class={`block w-full ${maxHeightClass} overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50`}
          >
            <ProxyImg
              src={item.url}
              width={thumbWidth}
              square={false}
              blurhash={item.blurhash}
              mediaWidth={item.width}
              mediaHeight={item.height}
              alt={item.alt ?? ""}
              className="w-full h-full object-cover block"
            />
          </a>
        {/if}
      {:else}
        {@const poster = item.blurhash
          ? (blurhashToDataUrl(item.blurhash, item.width, item.height) ?? undefined)
          : undefined}
        <div
          class={`relative aspect-video ${maxHeightClass} w-full overflow-hidden rounded-lg bg-black/50 border border-slate-700/50`}
        >
          <!-- svelte-ignore a11y_media_has_caption -->
          <video
            src={item.url}
            {poster}
            controls
            playsinline
            preload="metadata"
            class="w-full h-full object-cover"
          ></video>
          {#if onOpenMedia}
            <button
              type="button"
              data-testid={videoExpandTestId}
              aria-label="Open video in media viewer"
              title="Open in media viewer"
              onclick={(e) => {
                const vid = (e.currentTarget as HTMLElement).parentElement?.querySelector("video");
                vid?.pause();
                openMedia(idx);
              }}
              class={`absolute ${compact ? "top-1.5 right-1.5 w-6 h-6" : "top-2 right-2 w-7 h-7"} inline-flex items-center justify-center rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 transition-colors cursor-pointer`}
            >
              <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
                <path d="M13.28 7.78l3.22-3.22v2.69a.75.75 0 001.5 0v-4.5a.75.75 0 00-.75-.75h-4.5a.75.75 0 000 1.5h2.69l-3.22 3.22a.75.75 0 001.06 1.06zM2 17.25v-4.5a.75.75 0 011.5 0v2.69l3.22-3.22a.75.75 0 011.06 1.06L4.56 16.5h2.69a.75.75 0 010 1.5h-4.5a.747.747 0 01-.75-.75z" />
              </svg>
            </button>
          {/if}
        </div>
      {/if}
    {/each}
  </div>
{/if}
