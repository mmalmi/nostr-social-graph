<script lang="ts" module>
  import type { LiveEventCategory } from "../utils/liveActivityStream";

  export const LIVE_CATEGORY_META: Record<
    LiveEventCategory,
    { glyph: string; color: string; title: string }
  > = {
    note: { glyph: "", color: "#4df0ff", title: "Note" },
    zap: { glyph: "⚡", color: "#ffde3d", title: "Zap" },
    reaction: { glyph: "♥", color: "#ff70a3", title: "Reaction" },
    repost: { glyph: "↗", color: "#38f2a6", title: "Repost" },
    other: { glyph: "", color: "#c7adff", title: "Event" },
  };
</script>

<script lang="ts">
  import CustomEmoji from "../ui/CustomEmoji.svelte";
  import type { LiveEventIcon, LiveEventPreview } from "../utils/liveActivityStream";

  interface Props {
    category: LiveEventCategory;
    preview?: LiveEventPreview;
  }

  let { category, preview = undefined }: Props = $props();

  const cat = $derived(LIVE_CATEGORY_META[category]);
  const icon = $derived<LiveEventIcon>(
    preview?.icon ??
      (category === "zap"
        ? "zap"
        : category === "reaction"
          ? "reaction"
          : category === "repost"
            ? "repost"
            : category === "note"
              ? "note"
              : "other")
  );
  const cls = "w-3 h-3 shrink-0";
</script>

{#if icon === "reaction" && preview?.reactionShortcode && preview?.reactionEmojiUrl}
  <CustomEmoji shortcode={preview.reactionShortcode} url={preview.reactionEmojiUrl} size={14} />
{:else if icon === "reaction" && preview?.reactionEmoji}
  <span
    class="shrink-0 leading-none text-[11px] max-w-[3.5rem] truncate"
    title={preview.reactionEmoji}
  >
    {preview.reactionEmoji}
  </span>
{:else if icon === "zap"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      d="M11.983 1.907a.75.75 0 00-1.292-.657l-8.5 9.5A.75.75 0 002.75 12h6.572l-1.305 6.093a.75.75 0 001.292.657l8.5-9.5A.75.75 0 0017.25 8h-6.572l1.305-6.093z"
    />
  </svg>
{:else if icon === "reaction"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      d="M9.653 16.915l-.005-.003-.019-.01a20.759 20.759 0 01-1.162-.682 22.045 22.045 0 01-2.582-1.9C4.045 12.733 2 10.352 2 7.5a4.5 4.5 0 018-2.828A4.5 4.5 0 0118 7.5c0 2.852-2.044 5.233-3.885 6.82a22.049 22.049 0 01-3.744 2.582l-.019.01-.005.003h-.002a.739.739 0 01-.69.001l-.002-.001z"
    />
  </svg>
{:else if icon === "repost"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M15.312 11.424a5.5 5.5 0 01-9.201 2.466l-.312-.311h2.433a.75.75 0 000-1.5H3.989a.75.75 0 00-.75.75v4.242a.75.75 0 001.5 0v-2.43l.31.31a7 7 0 0011.712-3.138.75.75 0 00-1.449-.39zm1.23-3.723a.75.75 0 00.219-.53V2.929a.75.75 0 00-1.5 0V5.36l-.31-.31A7 7 0 003.239 8.188a.75.75 0 101.448.389A5.5 5.5 0 0113.89 6.11l.311.31h-2.432a.75.75 0 000 1.5h4.243a.75.75 0 00.53-.219z"
      clip-rule="evenodd"
    />
  </svg>
{:else if icon === "photo"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M1 5.25A2.25 2.25 0 013.25 3h13.5A2.25 2.25 0 0119 5.25v9.5A2.25 2.25 0 0116.75 17H3.25A2.25 2.25 0 011 14.75v-9.5zm1.5 5.81v3.69c0 .414.336.75.75.75h13.5a.75.75 0 00.75-.75v-2.69l-2.22-2.219a.75.75 0 00-1.06 0l-1.91 1.909.47.47a.75.75 0 11-1.06 1.06L6.53 8.091a.75.75 0 00-1.06 0l-2.97 2.97zM12 7a1 1 0 11-2 0 1 1 0 012 0z"
      clip-rule="evenodd"
    />
  </svg>
{:else if icon === "video"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      d="M3.25 4A2.25 2.25 0 001 6.25v7.5A2.25 2.25 0 003.25 16h7.5A2.25 2.25 0 0013 13.75v-7.5A2.25 2.25 0 0010.75 4h-7.5zM19 4.75a.75.75 0 00-1.28-.53l-3 3a.75.75 0 00-.22.53v4.5c0 .199.079.39.22.53l3 3a.75.75 0 001.28-.53V4.75z"
    />
  </svg>
{:else if icon === "article"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color="#7dd3fc" aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M4.5 2A1.5 1.5 0 003 3.5v13A1.5 1.5 0 004.5 18h11a1.5 1.5 0 001.5-1.5V7.621a1.5 1.5 0 00-.44-1.06l-4.12-4.122A1.5 1.5 0 0011.378 2H4.5zm2.25 8.5a.75.75 0 000 1.5h6.5a.75.75 0 000-1.5h-6.5zm0 3a.75.75 0 000 1.5h6.5a.75.75 0 000-1.5h-6.5z"
      clip-rule="evenodd"
    />
  </svg>
{:else if icon === "listing"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color="#fbbf24" aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M5.5 3A2.5 2.5 0 003 5.5v2.879a2.5 2.5 0 00.732 1.767l6.5 6.5a2.5 2.5 0 003.536 0l2.878-2.878a2.5 2.5 0 000-3.536l-6.5-6.5A2.5 2.5 0 008.38 3H5.5zM6 7a1 1 0 100-2 1 1 0 000 2z"
      clip-rule="evenodd"
    />
  </svg>
{:else if icon === "follow"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color="#a78bfa" aria-hidden="true">
    <path
      d="M11 5a3 3 0 11-6 0 3 3 0 016 0zM2.615 16.428a1.224 1.224 0 01-.569-1.175 6.002 6.002 0 0111.908 0c.058.467-.172.92-.57 1.174A9.953 9.953 0 018 18a9.953 9.953 0 01-5.385-1.572zM16.25 5.75a.75.75 0 00-1.5 0v2h-2a.75.75 0 000 1.5h2v2a.75.75 0 001.5 0v-2h2a.75.75 0 000-1.5h-2v-2z"
    />
  </svg>
{:else if icon === "unfollow"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color="#fb7185" aria-hidden="true">
    <path
      d="M11 5a3 3 0 11-6 0 3 3 0 016 0zM2.046 15.253c-.058.468.172.92.57 1.175A9.953 9.953 0 008 18c1.982 0 3.83-.578 5.384-1.573.398-.254.628-.707.57-1.175a6.001 6.001 0 00-11.908 0zM12.75 7.75a.75.75 0 000 1.5h5.5a.75.75 0 000-1.5h-5.5z"
    />
  </svg>
{:else if icon === "mute"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color="#fb7185" aria-hidden="true">
    <path
      d="M10.047 3.062a.75.75 0 01.453.688v12.5a.75.75 0 01-1.264.546L5.203 13H2.667a.75.75 0 01-.7-.48A6.985 6.985 0 011.5 10c0-.887.165-1.737.468-2.52a.75.75 0 01.7-.48h2.535l4.033-3.796a.75.75 0 01.811-.142zM13.78 7.22a.75.75 0 10-1.06 1.06L14.44 10l-1.72 1.72a.75.75 0 101.06 1.06l1.72-1.72 1.72 1.72a.75.75 0 101.06-1.06L16.56 10l1.72-1.72a.75.75 0 10-1.06-1.06L15.5 8.94l-1.72-1.72z"
    />
  </svg>
{:else if icon === "note"}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      fill-rule="evenodd"
      d="M10 2c-4.418 0-8 3.134-8 7 0 1.76.743 3.37 1.97 4.6a7.54 7.54 0 01-1.368 2.495.75.75 0 00.562 1.242 9.96 9.96 0 004.265-1.084A9.2 9.2 0 0010 16c4.418 0 8-3.134 8-7s-3.582-7-8-7z"
      clip-rule="evenodd"
    />
  </svg>
{:else}
  <svg viewBox="0 0 20 20" fill="currentColor" class={cls} style:color={cat.color} aria-hidden="true">
    <path
      d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401z"
    />
  </svg>
{/if}
