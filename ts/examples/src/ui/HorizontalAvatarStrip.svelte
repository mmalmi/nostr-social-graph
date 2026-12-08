<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import * as nip19 from "nostr-tools/nip19";
  import Avatar from "./Avatar.svelte";
  import DistancePill from "./DistancePill.svelte";
  import HorizontalScrollArrows from "./HorizontalScrollArrows.svelte";
  import UserName from "./UserName.svelte";
  import { horizontalWheelScroll, infiniteScrollSentinel } from "../utils/infiniteScroll";
  import { routeLink, routerHref } from "../utils/router";
  import { resolveDisplayName } from "../utils/coolName";
  import { DISTANCE_PALETTE_CSS } from "../graph/palette";
  import { graphClient } from "../worker/graphClient";
  import type { RelationsPage, RelationUserItem } from "../worker/protocol";

  const DEFAULT_PAGE_SIZE = 32;

  function abbreviateBio(about?: string, maxChars = 84): string {
    if (!about) return "";
    const compact = about.replace(/\s+/g, " ").trim();
    if (!compact) return "";
    const chars = Array.from(compact);
    return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}…` : compact;
  }

  function distanceSummaryLabel(distance: number, followedByFriendsCount: number): string {
    if (distance === 0) return "0° · Origin";
    if (distance === 1) return "1° · Following";
    if (distance === 2) {
      return followedByFriendsCount > 0 ? `2° · ${followedByFriendsCount} mutual` : "2°";
    }
    if (distance < 1000) return `${distance}°`;
    return "Outside graph";
  }

  function encodeNpub(pk: string): string {
    try {
      return nip19.npubEncode(pk);
    } catch {
      return pk;
    }
  }

  function tileTitle(user: RelationUserItem, includeBio: boolean): string {
    const resolved = resolveDisplayName(user.name, user.pubKey, user.nip05);
    const distText = distanceSummaryLabel(user.distance, user.followedByFriendsCount);
    const bioSnippet = includeBio ? abbreviateBio(user.about) : "";
    return bioSnippet ? `${resolved.text} (${distText}) — ${bioSnippet}` : `${resolved.text} (${distText})`;
  }

  interface Props {
    headerLeft: Snippet;
    totalCount: number;
    resetKey: string;
    ready: boolean;
    active?: boolean;
    fetchPage: (offset: number, limit: number) => Promise<RelationsPage>;
    getCachedFirstPage?: () => RelationsPage | undefined;
    pageSize?: number;
    avatarSize?: number;
    selectedPubKey?: string;
    showDistancePillOn3Plus?: boolean;
    includeBioInTitle?: boolean;
    className?: string;
    headerClassName?: string;
    stripClassName?: string;
    testId?: string;
  }

  let {
    headerLeft,
    totalCount,
    resetKey,
    ready,
    active = true,
    fetchPage,
    getCachedFirstPage = undefined,
    pageSize = DEFAULT_PAGE_SIZE,
    avatarSize = 34,
    selectedPubKey = undefined,
    showDistancePillOn3Plus = true,
    includeBioInTitle = true,
    className = "flex flex-col gap-1",
    headerClassName = "flex items-center justify-between gap-2 min-h-[18px] w-full overflow-hidden",
    stripClassName = "flex items-center gap-2 overflow-x-auto overscroll-x-contain no-scrollbar py-2 px-1.5 min-h-[50px]",
    testId = undefined,
  }: Props = $props();

  let items = $state<RelationUserItem[]>([]);
  let hasMore = $state(false);
  let loadedResetKey = $state("");
  let loading = $state(false);
  let hovered = $state<RelationUserItem | null>(null);
  let scrollEl = $state<HTMLDivElement | null>(null);

  let loadingFlag = false;
  let offsetVal = 0;
  let hasMoreFlag = false;
  let genVal = 0;
  let lastLoadedResetKey = "";
  let pubKeyIndex = new Map<string, number>();

  // Synchronously read cached first page before $effect commits so prefetched or previously
  // visited profiles render their avatar strips on Frame 0 with zero empty-strip pop-in.
  const syncCachedPage = $derived(
    ready && totalCount > 0 && loadedResetKey !== resetKey ? getCachedFirstPage?.() : undefined
  );
  const visibleItems = $derived(
    loadedResetKey === resetKey
      ? items
      : syncCachedPage
        ? dedupeItems([], syncCachedPage.items)
        : []
  );
  const visibleHasMore = $derived(
    loadedResetKey === resetKey
      ? hasMore
      : Boolean(syncCachedPage && syncCachedPage.hasMore && syncCachedPage.items.length > 0)
  );

  function dedupeItems(base: RelationUserItem[], incoming: RelationUserItem[]): RelationUserItem[] {
    const seen = new Set<string>();
    const out: RelationUserItem[] = [];
    for (const item of base) {
      const k = item.pubKey.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(item);
      }
    }
    for (const item of incoming) {
      const k = item.pubKey.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(item);
      }
    }
    return out;
  }

  $effect(() => {
    const idxMap = new Map<string, number>();
    for (let i = 0; i < items.length; i++) {
      idxMap.set(items[i].pubKey.toLowerCase(), i);
    }
    pubKeyIndex = idxMap;
  });

  async function loadMore(reset = false, targetResetKey = lastLoadedResetKey) {
    if (!ready) return;
    if (!reset && (loadingFlag || !hasMoreFlag)) return;
    const myGen = reset ? ++genVal : genVal;
    const nextOffset = reset ? 0 : offsetVal;

    loadingFlag = true;
    loading = true;
    try {
      const page = await fetchPage(nextOffset, pageSize);
      if (myGen !== genVal) return;
      offsetVal = nextOffset + page.items.length;
      // Guard against infinite spinner if backend returns an empty page while claiming hasMore.
      const nextHasMore = page.hasMore && page.items.length > 0;
      hasMoreFlag = nextHasMore;
      hasMore = nextHasMore;
      items = reset ? dedupeItems([], page.items) : dedupeItems(items, page.items);
      if (reset) {
        loadedResetKey = targetResetKey;
      }
    } catch (err) {
      console.warn("Failed to load avatar strip page:", err);
      if (myGen === genVal && !reset) {
        hasMoreFlag = false;
        hasMore = false;
      }
    } finally {
      if (myGen === genVal) {
        loadingFlag = false;
        loading = false;
      }
    }
  }

  $effect(() => {
    if (!active) return;
    const rk = resetKey;
    const tc = totalCount;
    const r = ready;
    if (!r || tc === 0) {
      genVal++;
      loadingFlag = false;
      loading = false;
      offsetVal = 0;
      hasMoreFlag = false;
      lastLoadedResetKey = "";
      loadedResetKey = "";
      hovered = null;
      items = [];
      hasMore = false;
      return;
    }
    // Only reset scroll & list when resetKey genuinely changes (or recovering from 0 items),
    // NOT when totalCount drifts slightly from live graph activity while scrolling.
    if (rk === lastLoadedResetKey && untrack(() => items.length > 0 || loadingFlag)) {
      return;
    }
    lastLoadedResetKey = rk;
    hovered = null;
    const el = untrack(() => scrollEl);
    if (el) el.scrollLeft = 0;
    const cached = untrack(() => getCachedFirstPage?.());
    if (cached) {
      genVal++;
      loadingFlag = false;
      loading = false;
      offsetVal = cached.items.length;
      hasMoreFlag = cached.hasMore && cached.items.length > 0;
      items = dedupeItems([], cached.items);
      hasMore = hasMoreFlag;
      loadedResetKey = rk;
      return;
    }
    offsetVal = 0;
    hasMoreFlag = false;
    untrack(() => {
      void loadMore(true, rk);
    });
  });

  $effect(() => {
    return graphClient.subscribeProfiles((profile) => {
      const pk = profile.pubKey.toLowerCase();
      const idx = pubKeyIndex.get(pk);
      if (idx === undefined) return;
      const item = items[idx];
      if (!item || item.pubKey.toLowerCase() !== pk) return;
      const nextName = profile.name || item.name;
      const nextNip05 = profile.nip05 ?? item.nip05;
      const nextPic = profile.picture ?? item.picture;
      const nextAbout = profile.about ?? item.about;
      if (
        nextName === item.name &&
        nextNip05 === item.nip05 &&
        nextPic === item.picture &&
        nextAbout === item.about
      ) {
        return;
      }
      const copy = items.slice();
      copy[idx] = {
        ...item,
        name: nextName,
        nip05: nextNip05,
        picture: nextPic,
        about: nextAbout,
      };
      items = copy;
    });
  });

  const normalizedSelected = $derived(selectedPubKey?.toLowerCase());
</script>

<div data-testid={testId} class={`select-none ${className}`.trim()}>
  <div class={headerClassName}>
    {@render headerLeft()}
    {#if hovered}
      <div
        data-testid="avatar-strip-hover-preview"
        class="flex flex-1 items-center justify-end gap-1.5 min-w-0 text-[11px] overflow-hidden"
      >
        <UserName
          pubKey={hovered.pubKey}
          name={hovered.name}
          nip05={hovered.nip05}
          className="min-w-0 truncate"
        />
        <DistancePill
          distance={hovered.distance}
          followedByFriendsCount={hovered.followedByFriendsCount}
          testId="avatar-strip-hover-degree"
        />
      </div>
    {/if}
  </div>

  {#if totalCount > 0}
    <div class="hscroll-wrap relative min-w-0">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        bind:this={scrollEl}
        use:horizontalWheelScroll={{ active: totalCount > 0 }}
        onmouseleave={() => {
          hovered = null;
        }}
        class={stripClassName}
      >
      {#each visibleItems as user (user.pubKey)}
        {@const appPath = `/${encodeNpub(user.pubKey)}`}
        {@const isActive =
          normalizedSelected !== undefined && user.pubKey.toLowerCase() === normalizedSelected}
        <a
          href={routerHref(appPath)}
          use:routeLink={appPath}
          title={tileTitle(user, includeBioInTitle)}
          onmouseenter={() => {
            hovered = user;
            graphClient.prefetchProfileCard(user.pubKey);
          }}
          onfocus={() => {
            hovered = user;
            graphClient.prefetchProfileCard(user.pubKey);
          }}
          onpointerdown={() => graphClient.prefetchProfileCard(user.pubKey)}
          class={`relative shrink-0 rounded-full transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 ${
            isActive ? "ring-2 ring-violet-400 ring-offset-1 ring-offset-[#0d1220]" : ""
          }`}
        >
          <Avatar
            width={avatarSize}
            pubKey={user.pubKey}
            name={user.name}
            nip05={user.nip05}
            picture={user.picture}
            distance={user.distance}
            followedByFriendsCount={user.followedByFriendsCount}
            showBadge={user.distance <= 2}
            showTooltip={false}
          />
          {#if showDistancePillOn3Plus && user.distance >= 3 && user.distance < 1000}
            <span
              class="pointer-events-none absolute -top-0.5 -right-0.5 z-10 inline-flex items-center justify-center h-[14px] min-w-[14px] px-0.5 rounded-full text-[8.5px] font-bold text-slate-950 shadow-sm leading-none"
              style={`background-color:${DISTANCE_PALETTE_CSS[Math.min(user.distance, 5)]}`}
            >
              {user.distance}°
            </span>
          {/if}
        </a>
      {/each}
      {#if visibleHasMore}
        <div
          use:infiniteScrollSentinel={{
            root: scrollEl,
            enabled: active && totalCount > 0 && visibleHasMore,
            axis: "horizontal",
            prefetchPx: 160,
            recheckKey: `${active ? 1 : 0}:${visibleItems.length}:${loading ? 1 : 0}`,
            onLoadMore: () => void loadMore(false),
          }}
          class="shrink-0 w-6 h-8 flex items-center justify-center"
        >
          {#if loading}
            <span class="delayed-loading inline-flex">
              <span class="loading-spinner loading-xs text-slate-400"></span>
            </span>
          {/if}
        </div>
      {/if}
      </div>
      <HorizontalScrollArrows target={scrollEl} />
    </div>
  {/if}
</div>
