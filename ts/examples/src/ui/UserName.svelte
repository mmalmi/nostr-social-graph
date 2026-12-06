<script lang="ts">
  import { useLiveProfile } from "../utils/liveProfile.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";

  interface Props {
    pubKey: string;
    name?: string;
    nip05?: string;
    className?: string;
    realClassName?: string;
    placeholderClassName?: string;
    showTitle?: boolean;
    lookupIfMissing?: boolean;
    highlightInGraph?: boolean;
    highlightQuery?: string;
  }

  let {
    pubKey,
    name = undefined,
    nip05 = undefined,
    className = "",
    realClassName = "font-medium text-slate-100",
    placeholderClassName = "italic font-normal text-slate-400",
    showTitle = false,
    lookupIfMissing = true,
    highlightInGraph = true,
    highlightQuery = "",
  }: Props = $props();

  const liveProfile = useLiveProfile(() => ({ pubKey, name, nip05, lookupIfMissing }));

  const toneClass = $derived(
    liveProfile.resolved.isPlaceholder ? placeholderClassName : realClassName
  );

  const title = $derived(
    showTitle
      ? liveProfile.resolved.isPlaceholder
        ? `${liveProfile.resolved.text} (generated placeholder name)`
        : liveProfile.resolved.text
      : undefined
  );

  const highlightParts = $derived.by(() => {
    const text = liveProfile.resolved.text;
    const q = highlightQuery.trim();
    if (!q) return null;
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lowerQ = q.toLowerCase();
    return text.split(new RegExp(`(${safe})`, "gi")).map((part) => ({
      text: part,
      match: part.toLowerCase() === lowerQ,
    }));
  });

  $effect(() => {
    const pk = pubKey;
    const hi = highlightInGraph;
    if (!hi) return;
    return () => clearHoveredGraphUser(pk);
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<span
  class={`${className} ${toneClass}`.trim()}
  {title}
  onmouseenter={highlightInGraph ? () => setHoveredGraphUser(pubKey) : undefined}
  onmouseleave={highlightInGraph ? () => clearHoveredGraphUser(pubKey) : undefined}
>
  {#if highlightParts}
    {#each highlightParts as part}
      {#if part.match}
        <b class="text-violet-300 font-semibold">{part.text}</b>
      {:else}
        {part.text}
      {/if}
    {/each}
  {:else}
    {liveProfile.resolved.text}
  {/if}
</span>
