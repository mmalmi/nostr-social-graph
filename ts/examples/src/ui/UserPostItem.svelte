<script lang="ts" module>
  import type { ReactionDisplay } from "../utils/noteParser";

  export interface PostContextBadge {
    kind: "repost" | "like";
    reaction?: ReactionDisplay;
    actorPubKey?: string;
    isViewerActor?: boolean;
    createdAt: number;
  }
</script>

<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import Avatar from "./Avatar.svelte";
  import DistancePill from "./DistancePill.svelte";
  import NoteEngagementBar from "./NoteEngagementBar.svelte";
  import NoteMediaGrid from "./NoteMediaGrid.svelte";
  import NoteRichSegments from "./NoteRichSegments.svelte";
  import ReactionGlyph from "./ReactionGlyph.svelte";
  import ReplyMiniItem from "./ReplyMiniItem.svelte";
  import UserName from "./UserName.svelte";
  import {
    encodeThreadRoutePath,
    hasActiveTextSelection,
    primeKnownEvent,
    shouldIgnorePostCardClick,
  } from "../utils/cardRouteStack";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import type { MediaModalItem } from "../utils/mediaModal";
  import type { PostAuthorMeta } from "../utils/noteEngagementCache";
  import {
    EMPTY_NOTE_ENGAGEMENT,
    buildIrisNoteUrl,
    extractImetaMedia,
    formatRelativeNoteTime,
    isReplyEvent,
    mergeNoteMedia,
    parseNoteContent,
    type NoteEngagementSummary,
  } from "../utils/noteParser";
  import { routeLink, routerHref } from "../utils/router";
  import { graphClient } from "../worker/graphClient";

  const INITIAL_VISIBLE_REPLIES = 5;

  interface Props {
    event: NostrEvent;
    author?: PostAuthorMeta;
    highlighted?: boolean;
    contextBadge?: PostContextBadge;
    engagement?: NoteEngagementSummary;
    repliesOpen?: boolean;
    canWrite?: boolean;
    viewerPubKey?: string | null;
    resolveReplyAuthor?: (pubKey: string) => PostAuthorMeta | undefined;
    onToggleReplies: (event: NostrEvent) => void;
    onLike: (event: NostrEvent, content?: string, emojiTag?: string[]) => void;
    onRepost: (event: NostrEvent) => void;
    onZap: (event: NostrEvent, author?: PostAuthorMeta) => void;
    onSubmitReply: (event: NostrEvent, content: string) => Promise<void>;
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    onOpenThread?: (event: NostrEvent) => void;
    onRequireSignIn?: () => void;
  }

  let {
    event,
    author = undefined,
    highlighted = false,
    contextBadge = undefined,
    engagement = EMPTY_NOTE_ENGAGEMENT,
    repliesOpen = false,
    canWrite = false,
    viewerPubKey = null,
    resolveReplyAuthor = undefined,
    onToggleReplies,
    onLike,
    onRepost,
    onZap,
    onSubmitReply,
    onOpenMedia = undefined,
    onOpenThread = undefined,
    onRequireSignIn = undefined,
  }: Props = $props();

  let expanded = $state(false);
  let replyDraft = $state("");
  let replySubmitting = $state(false);
  let showAllReplies = $state(false);

  $effect(() => {
    if (highlighted) expanded = true;
  });

  const sortedReplies = $derived.by(() => {
    if (!repliesOpen || engagement.replyEvents.length <= 1) return engagement.replyEvents;
    return [...engagement.replyEvents].sort((a, b) => {
      const aPk = a.pubkey.toLowerCase();
      const bPk = b.pubkey.toLowerCase();
      const aRank =
        viewerPubKey && aPk === viewerPubKey ? -1 : (resolveReplyAuthor?.(aPk)?.distance ?? 1000);
      const bRank =
        viewerPubKey && bPk === viewerPubKey ? -1 : (resolveReplyAuthor?.(bPk)?.distance ?? 1000);
      if (aRank !== bRank) return aRank - bRank;
      return b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id);
    });
  });

  const visibleReplies = $derived(
    showAllReplies ? sortedReplies : sortedReplies.slice(0, INITIAL_VISIBLE_REPLIES)
  );

  const parsed = $derived(parseNoteContent(event.content, event.tags));
  const media = $derived(mergeNoteMedia(parsed.media, extractImetaMedia(event.tags)));
  const isReply = $derived(isReplyEvent(event.tags));
  const irisUrl = $derived(buildIrisNoteUrl(event));
  const threadPath = $derived(encodeThreadRoutePath(event));
  const timeLabel = $derived(formatRelativeNoteTime(event.created_at));
  const authorPubKey = $derived(event.pubkey.toLowerCase());
  const authorPath = $derived.by(() => {
    try {
      return `/${nip19.npubEncode(authorPubKey)}`;
    } catch {
      return `/${authorPubKey}`;
    }
  });

  const canCollapse = $derived.by(() => {
    let plainTextLength = 0;
    let lineBreaks = 0;
    for (const seg of parsed.segments) {
      if (seg.type === "text") {
        plainTextLength += seg.text.length;
        lineBreaks += seg.text.match(/\n/g)?.length ?? 0;
      } else if (seg.type === "link") {
        plainTextLength += seg.label.length;
      } else if (seg.type === "hashtag") {
        plainTextLength += seg.tag.length + 1;
      } else {
        plainTextLength += 12;
      }
    }
    return plainTextLength > 260 || lineBreaks >= 5;
  });

  function handleArticleClick(e: MouseEvent) {
    if (!onOpenThread) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
    e.preventDefault();
    onOpenThread(event);
  }

  function handleArticleKeyDown(e: KeyboardEvent) {
    if (!onOpenThread) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    if (shouldIgnorePostCardClick(e.target)) return;
    e.preventDefault();
    onOpenThread(event);
  }

  function handleReplyFormSubmit(e: SubmitEvent) {
    e.preventDefault();
    const trimmed = replyDraft.trim();
    if (!trimmed || replySubmitting) return;
    replyDraft = "";
    replySubmitting = true;
    void onSubmitReply(event, trimmed).finally(() => {
      replySubmitting = false;
    });
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role, a11y_no_noninteractive_tabindex -->
<article
  data-testid="profile-post-item"
  data-post-id={event.id.toLowerCase()}
  data-focused={highlighted ? "true" : undefined}
  role={onOpenThread ? "link" : undefined}
  tabindex={onOpenThread ? 0 : undefined}
  aria-label={onOpenThread ? "Open thread" : undefined}
  onclick={onOpenThread ? handleArticleClick : undefined}
  onkeydown={onOpenThread ? handleArticleKeyDown : undefined}
  class={`rounded-xl glass-card p-3 flex flex-col gap-2 text-xs transition-colors duration-150 [contain:layout_style] ${
    onOpenThread
      ? "cursor-pointer hover:border-slate-500/70 hover:bg-slate-800/45 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400/70"
      : ""
  } ${highlighted ? "ring-2 ring-violet-400/80 bg-violet-500/15" : ""}`}
>
  {#if contextBadge}
    <div class="flex h-4 leading-4 items-center gap-1.5 text-[10.5px] text-slate-400 -mb-0.5">
      {#if contextBadge.kind === "repost"}
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-3 h-3 text-emerald-400 shrink-0" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M15.312 11.424a5.5 5.5 0 01-9.201 2.466l-.312-.311h2.433a.75.75 0 000-1.5H3.989a.75.75 0 00-.75.75v4.242a.75.75 0 001.5 0v-2.43l.31.31a7 7 0 0011.712-3.138.75.75 0 00-1.449-.39zm1.23-3.723a.75.75 0 00.219-.53V2.929a.75.75 0 00-1.5 0V5.36l-.31-.31A7 7 0 003.239 8.188a.75.75 0 101.448.389A5.5 5.5 0 0113.89 6.11l.311.31h-2.432a.75.75 0 000 1.5h4.243a.75.75 0 00.53-.219z"
            clip-rule="evenodd"
          />
        </svg>
        <span class="truncate">
          {#if contextBadge.isViewerActor}
            You reposted
          {:else if contextBadge.actorPubKey}
            <UserName
              pubKey={contextBadge.actorPubKey}
              realClassName="font-medium text-slate-300"
              placeholderClassName="italic text-slate-400"
            />
            {" "}reposted
          {:else}
            Reposted
          {/if}
        </span>
      {:else}
        <span data-testid="post-reaction-badge" class="inline-flex items-center gap-1.5 min-w-0">
          <ReactionGlyph reaction={contextBadge.reaction ?? { kind: "default-like" }} size={14} />
          <span class="truncate">
            {#if contextBadge.isViewerActor}
              {(contextBadge.reaction?.kind ?? "default-like") === "default-like"
                ? "You liked"
                : "You reacted"}
            {:else if contextBadge.actorPubKey}
              <UserName
                pubKey={contextBadge.actorPubKey}
                realClassName="font-medium text-slate-300"
                placeholderClassName="italic text-slate-400"
              />
              {" "}
              {(contextBadge.reaction?.kind ?? "default-like") === "default-like"
                ? "liked"
                : "reacted"}
            {:else if (contextBadge.reaction?.kind ?? "default-like") === "default-like"}
              Liked
            {:else}
              Reacted
            {/if}
          </span>
        </span>
      {/if}
      <span class="text-slate-500">· {formatRelativeNoteTime(contextBadge.createdAt)}</span>
    </div>
  {/if}

  <div class="flex h-[22px] leading-[22px] items-center justify-between gap-2 text-[11px] text-slate-400">
    <a
      href={routerHref(authorPath)}
      use:routeLink={authorPath}
      data-testid="profile-post-author"
      onmouseenter={() => {
        setHoveredGraphUser(authorPubKey);
        graphClient.prefetchProfileCard(authorPubKey);
      }}
      onpointerdown={() => graphClient.prefetchProfileCard(authorPubKey)}
      onmouseleave={() => clearHoveredGraphUser(authorPubKey)}
      class="flex items-center gap-1.5 min-w-0 flex-1 group"
    >
      <Avatar
        width={22}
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
        className="text-xs min-w-0 truncate"
      />
      {#if author?.distance !== undefined}
        <DistancePill
          distance={author.distance}
          followedByFriendsCount={author.mutualCount}
          testId="profile-post-distance"
        />
      {/if}
    </a>

    <div class="flex items-center gap-1.5 shrink-0">
      {#if isReply}
        <span class="px-1.5 py-0.5 rounded-full bg-slate-800/70 border border-slate-700/60 text-[10px] text-slate-300">
          Reply
        </span>
      {/if}
      <a
        href={routerHref(threadPath)}
        use:routeLink={threadPath}
        onpointerdown={() => primeKnownEvent(event)}
        class="hover:text-slate-200 transition-colors"
        title={new Date(event.created_at * 1000).toLocaleString()}
      >
        {timeLabel}
      </a>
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

  {#if parsed.segments.length > 0}
    <div class="flex flex-col gap-1">
      <div
        class={`leading-[19px] text-slate-200/95 whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${
          canCollapse && !expanded ? "line-clamp-5 overflow-hidden" : ""
        }`}
      >
        <NoteRichSegments segments={parsed.segments} />
      </div>
      {#if canCollapse}
        <button
          type="button"
          onclick={() => {
            expanded = !expanded;
          }}
          class="self-start text-[11px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      {/if}
    </div>
  {/if}

  <NoteMediaGrid {media} {onOpenMedia} />

  <NoteEngagementBar
    {engagement}
    {irisUrl}
    {repliesOpen}
    onToggleReplies={() => onToggleReplies(event)}
    onRepost={() => onRepost(event)}
    onLike={(content, emojiTag) => onLike(event, content, emojiTag)}
    onZap={() => onZap(event, author)}
  />

  {#if repliesOpen}
    <div
      data-testid="post-replies-panel"
      class="flex flex-col gap-1.5 pt-1.5 pl-2 border-l border-slate-700/60"
    >
      {#if canWrite}
        <form onsubmit={handleReplyFormSubmit} class="flex items-center gap-1.5">
          <input
            type="text"
            data-testid="post-reply-input"
            aria-label="Write a reply"
            placeholder="Write a reply…"
            bind:value={replyDraft}
            maxlength={500}
            class="min-w-0 flex-1 rounded-full bg-slate-900/70 border border-slate-700/65 px-2.5 py-1 text-[11.5px] text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-violet-400/70"
          />
          <button
            type="submit"
            data-testid="post-reply-send"
            disabled={!replyDraft.trim() || replySubmitting}
            aria-label="Send reply"
            class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-violet-500/35 hover:bg-violet-500/50 border border-violet-400/55 text-white transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-3 h-3" aria-hidden="true">
              <path d="M3.105 2.288a.75.75 0 0 0-.826.95l1.414 4.926A1.5 1.5 0 0 0 5.135 9.25h6.115a.75.75 0 0 1 0 1.5H5.135a1.5 1.5 0 0 0-1.442 1.086l-1.414 4.926a.75.75 0 0 0 .826.95 28.897 28.897 0 0 0 15.293-7.155.75.75 0 0 0 0-1.114A28.897 28.897 0 0 0 3.105 2.288Z" />
            </svg>
          </button>
        </form>
      {:else if onRequireSignIn}
        <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400 pb-0.5">
          <span>
            {engagement.replyEvents.length > 0
              ? `${engagement.replyEvents.length} ${
                  engagement.replyEvents.length === 1 ? "reply" : "replies"
                }`
              : "Replies"}
          </span>
          <button
            type="button"
            onclick={onRequireSignIn}
            class="text-violet-300 hover:text-violet-200 font-medium cursor-pointer"
          >
            Sign in to reply
          </button>
        </div>
      {/if}

      {#if sortedReplies.length > 0}
        <div class="flex flex-col">
          {#each visibleReplies as reply (reply.id)}
            <ReplyMiniItem
              event={reply}
              author={resolveReplyAuthor?.(reply.pubkey.toLowerCase())}
              {onOpenMedia}
              {onOpenThread}
            />
          {/each}
          {#if !showAllReplies && sortedReplies.length > INITIAL_VISIBLE_REPLIES}
            <button
              type="button"
              onclick={() => {
                showAllReplies = true;
              }}
              class="self-start pt-1 text-[11px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer"
            >
              Show all {sortedReplies.length} replies
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</article>
