<script lang="ts">
  import CustomEmoji from "./CustomEmoji.svelte";
  import type { ReactionDisplay } from "../utils/noteParser";

  interface Props {
    reaction: ReactionDisplay;
    size?: number;
    heartClassName?: string;
  }

  let { reaction, size = 14, heartClassName = "text-rose-400" }: Props = $props();
</script>

{#if reaction.kind === "custom-emoji"}
  <CustomEmoji shortcode={reaction.shortcode} url={reaction.url} {size} />
{:else if reaction.kind === "text"}
  <span
    data-testid="reaction-emoji-text"
    class="inline-block max-w-[4.5rem] truncate leading-none text-[12px]"
    title={reaction.text}
  >
    {reaction.text}
  </span>
{:else}
  <svg
    viewBox="0 0 20 20"
    fill="currentColor"
    style={`width:${size}px;height:${size}px`}
    class={`shrink-0 ${heartClassName}`}
    aria-hidden="true"
  >
    <path d="M9.653 16.915l-.005-.003-.019-.01a20.759 20.759 0 01-1.162-.682 22.045 22.045 0 01-2.582-1.9C4.045 12.733 2 10.352 2 7.5a4.5 4.5 0 018-2.828A4.5 4.5 0 0118 7.5c0 2.852-2.044 5.233-3.885 6.82a22.049 22.049 0 01-3.744 2.582l-.019.01-.005.003h-.002a.739.739 0 01-.69.001l-.002-.001z" />
  </svg>
{/if}
