<script lang="ts">
  import HorizontalAvatarStrip from "./HorizontalAvatarStrip.svelte";
  import { graphClient } from "../worker/graphClient";
  import type { RelationKind } from "../worker/protocol";

  interface Props {
    pubKey: string;
    relation: RelationKind;
    label: string;
    totalCount: number;
    layoutVersion: number;
    shuffleSeed?: number;
    ready: boolean;
    active?: boolean;
    testId?: string;
  }

  let {
    pubKey,
    relation,
    label,
    totalCount,
    layoutVersion,
    shuffleSeed = 0,
    ready,
    active = true,
    testId = undefined,
  }: Props = $props();

  function fetchPage(offset: number, limit: number) {
    return graphClient.getRelationsPage(pubKey, relation, offset, limit, shuffleSeed);
  }

  function getCachedFirstPage() {
    return graphClient.getCachedFirstRelationsPage(pubKey, relation, shuffleSeed);
  }
</script>

<HorizontalAvatarStrip
  {testId}
  {totalCount}
  resetKey={`${pubKey}:${relation}:${shuffleSeed}:${layoutVersion}`}
  {ready}
  {active}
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
