<script lang="ts">
  import { DISTANCE_PALETTE_CSS } from "../graph/palette";
  import Badge from "./Badge.svelte";
  import { formatDistanceTooltip, getSocialDistanceIndicator } from "./badge";

  interface Props {
    distance: number;
    followedByFriendsCount?: number;
    testId?: string;
    className?: string;
  }

  let {
    distance,
    followedByFriendsCount = 0,
    testId = undefined,
    className = "",
  }: Props = $props();

  const indicator = $derived(getSocialDistanceIndicator(distance, followedByFriendsCount));
</script>

{#if indicator.kind === "checkmark"}
  <span data-testid={testId} class={`shrink-0 inline-flex items-center ${className}`.trim()}>
    <Badge {distance} {followedByFriendsCount} size={14} />
  </span>
{:else if indicator.kind === "number"}
  <span
    data-testid={testId}
    title={formatDistanceTooltip(distance, followedByFriendsCount)}
    class={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full bg-slate-800/80 border border-slate-700/70 text-[10px] font-medium text-slate-200 tabular-nums select-none ${className}`.trim()}
  >
    <span
      class="inline-block w-1.5 h-1.5 rounded-full"
      style={`background-color:${DISTANCE_PALETTE_CSS[Math.min(distance, 5)]}`}
    ></span>
    {indicator.label}
  </span>
{/if}
