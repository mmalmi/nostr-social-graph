<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import CustomEmoji from "./CustomEmoji.svelte";
  import UserName from "./UserName.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import type { NoteSegment } from "../utils/noteParser";
  import { routeLink, routerHref } from "../utils/router";

  interface Props {
    segments: readonly NoteSegment[];
    compact?: boolean;
  }

  let { segments, compact = false }: Props = $props();

  function encodeMentionPath(pubkey: string, fallback: string): string {
    try {
      return `/${nip19.npubEncode(pubkey)}`;
    } catch {
      return `/${fallback}`;
    }
  }
</script>

{#each segments as seg}
  {#if seg.type === "text"}
    {seg.text}
  {:else if seg.type === "mention"}
    {@const mentionPath = encodeMentionPath(seg.pubkey, seg.bech32)}
    <a
      href={routerHref(mentionPath)}
      use:routeLink={mentionPath}
      onmouseenter={() => setHoveredGraphUser(seg.pubkey)}
      onmouseleave={() => clearHoveredGraphUser(seg.pubkey)}
      class="text-violet-300 hover:text-violet-200 hover:underline font-medium"
    >
      @<UserName
        pubKey={seg.pubkey}
        realClassName="text-violet-300 font-medium"
        placeholderClassName="text-violet-300/80 italic"
      />
    </a>
  {:else if seg.type === "event-ref"}
    {@const isThreadRef = /^(?:note1|nevent1)/i.test(seg.bech32)}
    {@const refClass = compact
      ? "text-violet-300 hover:underline"
      : "inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-800/75 border border-slate-700/70 text-[11px] text-violet-300 hover:text-violet-200 hover:border-violet-400/50 transition-colors"}
    {#if isThreadRef}
      {@const threadPath = `/${seg.bech32}`}
      <a href={routerHref(threadPath)} use:routeLink={threadPath} class={refClass}>{seg.label}</a>
    {:else}
      <a href={seg.irisUrl} target="_blank" rel="noopener noreferrer" class={refClass}>
        {seg.label}
      </a>
    {/if}
  {:else if seg.type === "hashtag"}
    <span class="text-violet-300/90 font-medium">#{seg.tag}</span>
  {:else if seg.type === "custom-emoji"}
    <CustomEmoji
      shortcode={seg.shortcode}
      url={seg.url}
      size={compact ? 15 : 16}
      className={compact ? "" : "mx-0.5"}
    />
  {:else}
    <a
      href={seg.url}
      target="_blank"
      rel="noopener noreferrer"
      class="text-violet-300 hover:text-violet-200 hover:underline"
    >
      {seg.label}
    </a>
  {/if}
{/each}
