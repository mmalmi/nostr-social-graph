<script lang="ts">
  import HorizontalAvatarStrip from "./HorizontalAvatarStrip.svelte";
  import { DISTANCE_PALETTE_CSS } from "../graph/palette";
  import { graphClient } from "../worker/graphClient";

  interface Props {
    distance: number;
    andAbove?: boolean;
    count: number;
    pubKey: string;
    layoutVersion: number;
    shuffleSeed?: number;
    ready: boolean;
    active?: boolean;
    testId?: string;
  }

  let {
    distance,
    andAbove = false,
    count,
    pubKey,
    layoutVersion,
    shuffleSeed = 0,
    ready,
    active = true,
    testId = undefined,
  }: Props = $props();

  const label = $derived(
    distance === 0
      ? "Origin"
      : distance === 1
        ? "Following"
        : andAbove
          ? `Degree ${distance}+`
          : `Degree ${distance}`
  );

  function fetchPage(offset: number, limit: number) {
    return graphClient.getDistanceUsersPage(distance, offset, limit, shuffleSeed, andAbove);
  }

  function getCachedFirstPage() {
    return graphClient.getCachedFirstDistancePage(distance, andAbove, shuffleSeed);
  }
</script>

<HorizontalAvatarStrip
  testId={testId ?? `profile-distance-${andAbove ? `${distance}-plus` : distance}-strip`}
  totalCount={count}
  resetKey={`${pubKey}:dist:${distance}:${andAbove ? "plus" : "eq"}:${shuffleSeed}:${layoutVersion}`}
  {ready}
  {active}
  {fetchPage}
  {getCachedFirstPage}
  pageSize={24}
  avatarSize={34}
  showDistancePillOn3Plus={false}
  headerClassName="flex items-center justify-between gap-2 min-h-[20px] w-full overflow-hidden"
>
  {#snippet headerLeft()}
    <div class="flex items-center gap-1.5 text-xs shrink-0">
      <span
        class="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold text-white shrink-0 tabular-nums"
        style={`background-color:${DISTANCE_PALETTE_CSS[Math.min(distance, DISTANCE_PALETTE_CSS.length - 1)]}`}
      >
        {andAbove ? `${distance}+` : distance}
      </span>
      <span class="text-slate-400 font-medium">{label}</span>
      <span class="font-semibold text-slate-100 tabular-nums">
        {count.toLocaleString()}
      </span>
    </div>
  {/snippet}
</HorizontalAvatarStrip>
