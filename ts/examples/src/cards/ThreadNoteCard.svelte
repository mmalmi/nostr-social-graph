<script lang="ts" module>
  export interface ThreadAuthorMeta {
    name?: string;
    nip05?: string;
    picture?: string;
    distance?: number;
    mutualCount?: number;
  }
</script>

<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import Avatar from "../ui/Avatar.svelte";
  import DistancePill from "../ui/DistancePill.svelte";
  import NoteEngagementBar from "../ui/NoteEngagementBar.svelte";
  import NoteMediaGrid from "../ui/NoteMediaGrid.svelte";
  import NoteRichSegments from "../ui/NoteRichSegments.svelte";
  import UserName from "../ui/UserName.svelte";
  import {
    encodeProfileRoutePath,
    encodeThreadRoutePath,
    hasActiveTextSelection,
    primeKnownEvent,
    shouldIgnorePostCardClick,
  } from "../utils/cardRouteStack";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import type { MediaModalItem } from "../utils/mediaModal";
  import {
    EMPTY_NOTE_ENGAGEMENT,
    buildIrisNoteUrl,
    extractImetaMedia,
    formatRelativeNoteTime,
    mergeNoteMedia,
    parseNoteContent,
    type NoteEngagementSummary,
  } from "../utils/noteParser";
  import { navigate, routeLink, routerHref } from "../utils/router";

  function formatFullNoteTimestamp(createdAtSec: number): string {
    try {
      return new Date(createdAtSec * 1000).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  interface Props {
    event: NostrEvent;
    author?: ThreadAuthorMeta;
    variant: "ancestor" | "main" | "reply";
    engagement?: NoteEngagementSummary;
    showConnectorBelow?: boolean;
    showEmbeds?: boolean;
    onOpenThread?: (event: NostrEvent) => void;
    onReplyClick: (event: NostrEvent) => void;
    onLike: (event: NostrEvent, content?: string, emojiTag?: string[]) => void;
    onRepost: (event: NostrEvent) => void;
    onZap: (event: NostrEvent, author?: ThreadAuthorMeta) => void;
    onOpenMedia: (items: MediaModalItem[], index: number) => void;
  }

  let {
    event,
    author = undefined,
    variant,
    engagement = EMPTY_NOTE_ENGAGEMENT,
    showConnectorBelow = false,
    showEmbeds = true,
    onOpenThread = undefined,
    onReplyClick,
    onLike,
    onRepost,
    onZap,
    onOpenMedia,
  }: Props = $props();

  const parsed = $derived(parseNoteContent(event.content, event.tags));
  const media = $derived(mergeNoteMedia(parsed.media, extractImetaMedia(event.tags)));
  const irisUrl = $derived(buildIrisNoteUrl(event));
  const threadPath = $derived(encodeThreadRoutePath(event));
  const authorPubKey = $derived(event.pubkey.toLowerCase());
  const authorPath = $derived(encodeProfileRoutePath(authorPubKey));
  const timeLabel = $derived(formatRelativeNoteTime(event.created_at));
  const fullTimeLabel = $derived(formatFullNoteTimestamp(event.created_at));

  const clickable = $derived(variant !== "main" && Boolean(onOpenThread));
  const testId = $derived(
    variant === "main"
      ? "thread-main-note"
      : variant === "ancestor"
        ? "thread-ancestor-item"
        : "thread-reply-item"
  );

  function handleCardClick(e: MouseEvent) {
    if (!clickable || !onOpenThread) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
    e.preventDefault();
    onOpenThread(event);
  }

  function handleCardKeyDown(e: KeyboardEvent) {
    if (!clickable || !onOpenThread) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    if (shouldIgnorePostCardClick(e.target)) return;
    e.preventDefault();
    onOpenThread(event);
  }

  function handleTimestampClick(e: MouseEvent) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    primeKnownEvent(event);
    navigate(threadPath);
  }
</script>

<div class="relative flex flex-col">
  <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role, a11y_no_noninteractive_tabindex -->
  <article
    data-testid={testId}
    data-post-id={event.id.toLowerCase()}
    role={clickable ? "link" : undefined}
    tabindex={clickable ? 0 : undefined}
    aria-label={clickable ? "Open thread" : undefined}
    onclick={clickable ? handleCardClick : undefined}
    onkeydown={clickable ? handleCardKeyDown : undefined}
    class={`rounded-xl glass-card p-3 flex flex-col gap-2 transition-colors duration-150 [contain:layout_style] ${
      variant === "main"
        ? "ring-1 ring-violet-400/50 bg-slate-900/65 text-[13px]"
        : "text-xs"
    } ${
      clickable
        ? "cursor-pointer hover:border-slate-500/70 hover:bg-slate-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400/70"
        : ""
    }`}
  >
    <!-- Author + timestamp row -->
    <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400">
      <a
        href={routerHref(authorPath)}
        use:routeLink={authorPath}
        data-testid={`${testId}-author`}
        onmouseenter={() => setHoveredGraphUser(authorPubKey)}
        onmouseleave={() => clearHoveredGraphUser(authorPubKey)}
        class="flex items-center gap-1.5 min-w-0 flex-1 group"
      >
        <Avatar
          width={variant === "main" ? 30 : 22}
          pubKey={authorPubKey}
          name={author?.name}
          nip05={author?.nip05}
          picture={author?.picture}
          distance={author?.distance}
          followedByFriendsCount={author?.mutualCount}
          showBadge={false}
          showTooltip={false}
          highlightInGraph={false}
        />
        <UserName
          pubKey={authorPubKey}
          name={author?.name}
          nip05={author?.nip05}
          className={`${
            variant === "main" ? "text-[13px] font-semibold" : "text-xs"
          } min-w-0 truncate`}
        />
        {#if author?.distance !== undefined}
          <DistancePill
            distance={author.distance}
            followedByFriendsCount={author.mutualCount}
          />
        {/if}
      </a>

      <div class="flex items-center gap-1.5 shrink-0">
        {#if variant === "main"}
          <span class="text-slate-400" title={fullTimeLabel}>{timeLabel}</span>
        {:else}
          <a
            href={routerHref(threadPath)}
            onclick={handleTimestampClick}
            class="hover:text-slate-200 transition-colors"
            title={fullTimeLabel}
          >
            {timeLabel}
          </a>
        {/if}
        <a
          href={irisUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="inline-flex items-center text-slate-500 hover:text-violet-300 transition-colors shrink-0"
          title="Open post on social.iris.to"
          aria-label="Open post on social.iris.to"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
            <path
              fill-rule="evenodd"
              d="M5.22 14.78a.75.75 0 0 0 1.06 0l7.22-7.22v5.69a.75.75 0 0 0 1.5 0v-7.5a.75.75 0 0 0-.75-.75h-7.5a.75.75 0 0 0 0 1.5h5.69l-7.22 7.22a.75.75 0 0 0 0 1.06Z"
              clip-rule="evenodd"
            />
          </svg>
        </a>
      </div>
    </div>

    <!-- Content -->
    {#if parsed.segments.length > 0}
      <div
        class={`${
          variant === "main" ? "leading-[21px] text-slate-100" : "leading-[19px] text-slate-200/95"
        } whitespace-pre-wrap break-words [overflow-wrap:anywhere]`}
      >
        <NoteRichSegments segments={parsed.segments} />
      </div>
    {/if}

    <!-- Media -->
    {#if showEmbeds && media.length > 0}
      <NoteMediaGrid {media} {onOpenMedia} />
    {/if}

    {#if variant === "main" && fullTimeLabel}
      <div class="text-[11px] text-slate-400/90 pt-0.5">{fullTimeLabel}</div>
    {/if}

    <NoteEngagementBar
      {engagement}
      {irisUrl}
      repliesOpen={variant === "main"}
      onToggleReplies={() => onReplyClick(event)}
      onRepost={() => onRepost(event)}
      onLike={(content, emojiTag) => onLike(event, content, emojiTag)}
      onZap={() => onZap(event, author)}
    />
  </article>

  {#if showConnectorBelow}
    <div class="h-3 pl-6 flex items-stretch pointer-events-none" aria-hidden="true">
      <div class="w-0.5 bg-slate-600/65 rounded-full"></div>
    </div>
  {/if}
</div>
