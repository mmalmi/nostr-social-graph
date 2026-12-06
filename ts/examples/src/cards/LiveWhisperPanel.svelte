<script lang="ts" module>
  import type { LiveEventCategory, LiveEventPreview } from "../utils/liveActivityStream";

  export interface LiveWhisperItem {
    id: number;
    ts: number;
    category: LiveEventCategory;
    preview?: LiveEventPreview;
    srcIdx: number;
    srcPubKey: string;
    srcName: string;
    srcNip05?: string;
    srcPicture: string | null;
    srcDistance: number;
    srcMutual: number;
    dstIdx?: number;
    dstPubKey?: string;
    dstName?: string;
    dstNip05?: string;
    dstPicture?: string | null;
    dstDistance?: number;
    dstMutual?: number;
    actionLabel?: string;
  }
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import Avatar from "../ui/Avatar.svelte";
  import Badge from "../ui/Badge.svelte";
  import UserName from "../ui/UserName.svelte";
  import {
    formatZapAmount,
    type ExchangeRateCurrency,
    type ExchangeRateSnapshot,
  } from "../utils/exchangeRates";
  import WhisperEventIcon, { LIVE_CATEGORY_META } from "./WhisperEventIcon.svelte";

  interface Props {
    hideOnMobileSheet: string;
    liveEnabled: boolean;
    liveActive: boolean;
    liveConnected: boolean;
    liveFeedOpen: boolean;
    liveFeed: readonly LiveWhisperItem[];
    liveOpenedAt: number;
    livePinned: boolean;
    liveUnreadCount: number;
    primaryCurrency: ExchangeRateCurrency;
    exchangeRates: ExchangeRateSnapshot | null;
    liveComposerUser?: { pubKey: string; name?: string } | null;
    canComposeNote: boolean;
    liveNoteDraft: string;
    livePostError: string | null;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    onToggleLiveEnabled: () => void;
    onToggleLiveFeedOpen: () => void;
    onFeedWheelOrPointerDown: () => void;
    onFeedScroll: () => void;
    onScrollToBottom: () => void;
    onSelectWhisperUser: (pubKey: string, fallbackIdx: number) => void;
    onFocusWhisperPost: (item: LiveWhisperItem) => void;
    onNoteDraftChange: (value: string) => void;
    onSubmitLiveNote: (e: SubmitEvent) => void;
  }

  let {
    hideOnMobileSheet,
    liveEnabled,
    liveActive,
    liveConnected,
    liveFeedOpen,
    liveFeed,
    liveOpenedAt,
    livePinned,
    liveUnreadCount,
    primaryCurrency,
    exchangeRates,
    liveComposerUser = null,
    canComposeNote,
    liveNoteDraft,
    livePostError,
    onScrollEl = undefined,
    onToggleLiveEnabled,
    onToggleLiveFeedOpen,
    onFeedWheelOrPointerDown,
    onFeedScroll,
    onScrollToBottom,
    onSelectWhisperUser,
    onFocusWhisperPost,
    onNoteDraftChange,
    onSubmitLiveNote,
  }: Props = $props();

  let scrollEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const el = scrollEl;
    const cb = onScrollEl;
    untrack(() => cb?.(el));
    return () => {
      untrack(() => cb?.(null));
    };
  });

  const reversedFeed = $derived(liveFeed.slice().reverse());

  function previewTextFor(item: LiveWhisperItem): string | undefined {
    if (item.preview?.zapSats) {
      const amt = formatZapAmount(item.preview.zapSats, primaryCurrency, exchangeRates);
      return item.preview.zapComment ? `${amt} · ${item.preview.zapComment}` : amt;
    }
    return item.preview?.text;
  }
</script>

<div
  class={`${hideOnMobileSheet} pointer-events-auto absolute bottom-11 left-3 md:left-4 z-20 flex-col items-start text-left ${
    liveFeedOpen ? "w-[calc(100vw-5.25rem)] md:w-[320px] xl:w-[348px]" : "w-auto"
  }`}
>
  <div
    class={`w-full overflow-hidden border glass-control transition-colors ${
      liveFeedOpen ? "rounded-2xl" : "rounded-full"
    }`}
  >
    <!-- Card header: Live checkbox toggles stream independently of expand/collapse chevron -->
    <div class="w-full flex items-center justify-between gap-1 px-2 py-1 text-xs font-medium text-slate-100">
      <button
        type="button"
        role="checkbox"
        aria-checked={liveEnabled}
        data-testid="live-enabled-checkbox"
        onclick={onToggleLiveEnabled}
        title={liveEnabled
          ? "Pause live Nostr activity on the graph"
          : "Enable live Nostr activity on the graph"}
        class="flex items-center gap-1.5 py-0.5 pl-0.5 pr-1 rounded-full text-left hover:text-white transition-colors cursor-pointer shrink-0"
      >
        <span
          class={`inline-flex items-center justify-center w-3.5 h-3.5 rounded-[4px] border transition-colors shrink-0 ${
            liveEnabled
              ? "bg-violet-500 border-violet-400 text-white"
              : "bg-slate-900/60 border-slate-500/70 text-transparent"
          }`}
          aria-hidden="true"
        >
          <svg viewBox="0 0 16 16" fill="currentColor" class="w-2.5 h-2.5">
            <path
              fill-rule="evenodd"
              d="M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z"
              clip-rule="evenodd"
            />
          </svg>
        </span>
        <span
          class={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
            !liveActive
              ? "bg-slate-500"
              : liveConnected
                ? "bg-emerald-400 animate-pulse"
                : "bg-amber-400 animate-pulse"
          }`}
        ></span>
        <span class={liveEnabled ? "text-slate-100" : "text-slate-400"}>Live</span>
      </button>
      <button
        type="button"
        data-testid="live-widget-toggle"
        onclick={onToggleLiveFeedOpen}
        aria-expanded={liveFeedOpen}
        aria-label={liveFeedOpen ? "Collapse live feed" : "Expand live feed"}
        title={liveFeedOpen ? "Collapse live feed" : "Expand live feed"}
        class="flex-1 flex items-center justify-end py-0.5 pl-1.5 pr-0.5 text-slate-400 hover:text-white transition-colors cursor-pointer min-w-[22px]"
      >
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          class={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
            liveFeedOpen ? "rotate-0" : "rotate-180"
          }`}
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
            clip-rule="evenodd"
          />
        </svg>
      </button>
    </div>

    <!-- Fixed-size scrollable live event preview list (column-reverse anchored to bottom) -->
    {#if liveFeedOpen}
      <div class="relative border-t border-slate-700/50">
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          bind:this={scrollEl}
          data-testid="live-feed-scroll"
          onwheel={onFeedWheelOrPointerDown}
          onpointerdown={onFeedWheelOrPointerDown}
          onscroll={onFeedScroll}
          class="px-2 py-1.5 h-[116px] overflow-y-auto overscroll-contain flex flex-col-reverse items-stretch gap-0.5 text-left"
        >
          {#if reversedFeed.length === 0}
            <div class="px-1 py-0.5 text-[11px] text-slate-400">
              {!liveActive
                ? "Live activity paused."
                : liveConnected
                  ? "Listening for live events…"
                  : "Connecting to relays…"}
            </div>
          {:else}
            {#each reversedFeed as item, revIdx (item.id)}
              {@const rowOpacity = revIdx < 3 ? "opacity-100" : "opacity-85"}
              {@const shouldAnimate = item.ts >= liveOpenedAt}
              {@const displayPreviewText = previewTextFor(item)}
              <div
                data-testid="live-whisper-row"
                class={shouldAnimate
                  ? "live-whisper-slot live-whisper-slot-enter"
                  : "live-whisper-slot"}
              >
                <div class="min-h-0 overflow-hidden">
                  <div
                    class={`${
                      shouldAnimate ? "live-whisper-enter " : ""
                    }flex items-center justify-start text-left gap-1.5 rounded-lg px-1 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800/55 hover:opacity-100 transition-colors max-w-full ${rowOpacity}`}
                    title={item.actionLabel ||
                      item.preview?.text ||
                      LIVE_CATEGORY_META[item.category].title}
                  >
                    {#if item.preview?.event || item.preview?.eventId || item.preview?.irisUrl}
                      <button
                        type="button"
                        data-testid="live-whisper-post-icon"
                        onclick={() => onFocusWhisperPost(item)}
                        class="inline-flex items-center shrink-0 hover:scale-110 transition-transform cursor-pointer"
                        title="Focus post in profile"
                        aria-label="Focus post in profile"
                      >
                        <WhisperEventIcon category={item.category} preview={item.preview} />
                      </button>
                    {:else}
                      <WhisperEventIcon category={item.category} preview={item.preview} />
                    {/if}

                    <button
                      type="button"
                      onclick={() => onSelectWhisperUser(item.srcPubKey, item.srcIdx)}
                      class="inline-flex items-center justify-start gap-1 shrink-0 hover:text-white transition-colors cursor-pointer"
                    >
                      <Avatar
                        width={15}
                        pubKey={item.srcPubKey}
                        name={item.srcName}
                        nip05={item.srcNip05}
                        picture={item.srcPicture ?? undefined}
                        showBadge={false}
                        showTooltip={false}
                      />
                      <UserName
                        pubKey={item.srcPubKey}
                        name={item.srcName}
                        nip05={item.srcNip05}
                        className="truncate max-w-[92px] text-left"
                      />
                      <Badge
                        size={8}
                        distance={item.srcDistance}
                        followedByFriendsCount={item.srcMutual}
                        className="shrink-0"
                      />
                    </button>

                    {#if item.dstPubKey}
                      {#if item.actionLabel}
                        <span data-testid="live-whisper-action" class="text-slate-400 shrink-0">
                          {item.actionLabel}
                        </span>
                      {:else}
                        <span class="text-slate-500 shrink-0">→</span>
                      {/if}
                      <button
                        type="button"
                        onclick={() => onSelectWhisperUser(item.dstPubKey!, item.dstIdx ?? -1)}
                        class="inline-flex items-center justify-start gap-1 shrink-0 hover:text-white transition-colors cursor-pointer"
                      >
                        <Avatar
                          width={15}
                          pubKey={item.dstPubKey}
                          name={item.dstName}
                          nip05={item.dstNip05}
                          picture={item.dstPicture ?? undefined}
                          showBadge={false}
                          showTooltip={false}
                        />
                        <UserName
                          pubKey={item.dstPubKey}
                          name={item.dstName}
                          nip05={item.dstNip05}
                          className="truncate max-w-[92px] text-left"
                        />
                        <Badge
                          size={8}
                          distance={item.dstDistance}
                          followedByFriendsCount={item.dstMutual}
                          className="shrink-0"
                        />
                      </button>
                    {/if}

                    {#if displayPreviewText}
                      <button
                        type="button"
                        data-testid="live-whisper-post-btn"
                        onclick={() => onFocusWhisperPost(item)}
                        class="truncate min-w-0 flex-1 text-left text-[10.5px] text-slate-400 hover:text-violet-200 hover:underline pl-0.5 transition-colors cursor-pointer"
                        title={`Focus post in profile: ${displayPreviewText}`}
                      >
                        {displayPreviewText}
                      </button>
                    {:else if item.preview?.event || item.preview?.eventId || item.preview?.irisUrl}
                      <button
                        type="button"
                        data-testid="live-whisper-post-btn"
                        onclick={() => onFocusWhisperPost(item)}
                        class="min-w-0 flex-1 h-4 cursor-pointer"
                        title="Focus post in profile"
                        aria-label="Focus post in profile"
                      ></button>
                    {/if}
                  </div>
                </div>
              </div>
            {/each}
          {/if}
        </div>

        {#if !livePinned}
          <button
            type="button"
            data-testid="live-scroll-bottom"
            onclick={onScrollToBottom}
            aria-label="Scroll to latest live events"
            title="Back to latest"
            class="absolute bottom-2 right-2 z-10 inline-flex items-center justify-center gap-1 h-7 min-w-7 px-1.5 rounded-full border glass-popover text-slate-100 hover:text-white hover:border-violet-400/70 transition-colors cursor-pointer"
          >
            {#if liveUnreadCount > 0}
              <span class="text-[10px] font-semibold tabular-nums text-violet-200 pl-0.5">
                {liveUnreadCount > 99 ? "99+" : liveUnreadCount}
              </span>
            {/if}
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 shrink-0" aria-hidden="true">
              <path
                fill-rule="evenodd"
                d="M10 3a.75.75 0 0 1 .75.75v10.638l3.96-4.158a.75.75 0 1 1 1.08 1.04l-5.25 5.5a.75.75 0 0 1-1.08 0l-5.25-5.5a.75.75 0 1 1 1.08-1.04l3.96 4.158V3.75A.75.75 0 0 1 10 3Z"
                clip-rule="evenodd"
              />
            </svg>
          </button>
        {/if}
      </div>
    {/if}

    <!-- Simple optimistic Nostr note composer when signed in with write access -->
    {#if liveFeedOpen && liveComposerUser && canComposeNote}
      <div class="border-t border-slate-700/50 px-2 py-1.5 flex flex-col gap-1">
        <form onsubmit={onSubmitLiveNote} class="flex items-center gap-1.5">
          <input
            type="text"
            data-testid="live-note-input"
            aria-label="What's up?"
            value={liveNoteDraft}
            oninput={(e) => onNoteDraftChange((e.currentTarget as HTMLInputElement).value)}
            onkeydown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                (e.currentTarget as HTMLInputElement).blur();
              }
            }}
            placeholder="What's up?"
            maxlength={500}
            class="min-w-0 flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-400 focus:outline-none select-text px-1.5 py-0.5"
          />
          <button
            type="submit"
            data-testid="live-note-send"
            disabled={!liveNoteDraft.trim()}
            aria-label="Send note"
            title="Post to Nostr"
            class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-violet-500/35 hover:bg-violet-500/50 border border-violet-400/55 text-white transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
              <path
                d="M3.105 2.288a.75.75 0 0 0-.826.95l1.414 4.926A1.5 1.5 0 0 0 5.135 9.25h6.115a.75.75 0 0 1 0 1.5H5.135a1.5 1.5 0 0 0-1.442 1.086l-1.414 4.926a.75.75 0 0 0 .826.95 28.897 28.897 0 0 0 15.293-7.155.75.75 0 0 0 0-1.114A28.897 28.897 0 0 0 3.105 2.288Z"
              />
            </svg>
          </button>
        </form>
        {#if livePostError}
          <div class="px-1.5 text-[10px] text-rose-300 truncate" role="alert">
            {livePostError}
          </div>
        {/if}
      </div>
    {/if}
  </div>
</div>
