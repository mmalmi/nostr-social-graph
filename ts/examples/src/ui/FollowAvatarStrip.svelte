<script lang="ts">
  import HorizontalAvatarStrip from "./HorizontalAvatarStrip.svelte";
  import { graphClient } from "../worker/graphClient";
  import type { RelationKind } from "../worker/protocol";

  interface Props {
    pubKey: string;
    relation: RelationKind;
    label: string;
    totalCount: number;
    graphVersion: number;
    shuffleSeed?: number;
    ready: boolean;
    testId?: string;
  }

  let {
    pubKey,
    relation,
    label,
    totalCount,
    graphVersion,
    shuffleSeed = 0,
    ready,
    testId = undefined,
  }: Props = $props();

  function fetchPage(offset: number, limit: number) {
    return graphClient.getRelationsPage(pubKey, relation, offset, limit, shuffleSeed);
  }

  function getCachedFirstPage() {
    return shuffleSeed === 0
      ? graphClient.getCachedFirstRelationsPage(pubKey, relation)
      : undefined;
  }
</script>

<HorizontalAvatarStrip
  {testId}
  {totalCount}
  resetKey={`${pubKey}:${relation}:${shuffleSeed}:${graphVersion}`}
  {ready}
  {fetchPage}
  {getCachedFirstPage}
>
  {#snippet headerLeft()}
    <div class="flex items-center gap-1.5 text-xs shrink-0">
      <span class="text-slate-400 font-medium">{label}</span>
      <span class="font-semibold text-slate-100 tabular-nums">
        {totalCount.toLocaleString()}
      </span>
    </div>
  {/snippet}
</HorizontalAvatarStrip>
