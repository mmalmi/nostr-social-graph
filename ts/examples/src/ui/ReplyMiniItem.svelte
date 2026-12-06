<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import Avatar from "./Avatar.svelte";
  import DistancePill from "./DistancePill.svelte";
  import NoteMediaGrid from "./NoteMediaGrid.svelte";
  import NoteRichSegments from "./NoteRichSegments.svelte";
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
    extractImetaMedia,
    formatRelativeNoteTime,
    mergeNoteMedia,
    parseNoteContent,
    type EngagementNostrEvent,
  } from "../utils/noteParser";
  import { routeLink, routerHref } from "../utils/router";

  interface Props {
    event: EngagementNostrEvent;
    author?: PostAuthorMeta;
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    onOpenThread?: (event: NostrEvent) => void;
  }

  let { event, author = undefined, onOpenMedia = undefined, onOpenThread = undefined }: Props =
    $props();

  const parsed = $derived(parseNoteContent(event.content, event.tags));
  const replyMedia = $derived(mergeNoteMedia(parsed.media, extractImetaMedia(event.tags)));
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

  function handleReplyClick(e: MouseEvent) {
    if (!onOpenThread) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
    e.preventDefault();
    e.stopPropagation();
    onOpenThread(event);
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  data-testid="post-reply-item"
  onclick={onOpenThread ? handleReplyClick : undefined}
  class={`flex flex-col gap-1 py-1.5 first:pt-1 border-t border-slate-800/55 first:border-t-0 rounded-lg px-1 -mx-1 transition-colors ${
    onOpenThread ? "cursor-pointer hover:bg-slate-800/45" : ""
  }`}
>
  <div class="flex items-center justify-between gap-2 text-[10.5px] text-slate-400">
    <a
      href={routerHref(authorPath)}
      use:routeLink={authorPath}
      onmouseenter={() => setHoveredGraphUser(authorPubKey)}
      onmouseleave={() => clearHoveredGraphUser(authorPubKey)}
      class="flex items-center gap-1.5 min-w-0 flex-1 group"
    >
      <Avatar
        width={18}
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
        className="text-[11px] min-w-0 truncate"
      />
      {#if author?.distance !== undefined}
        <DistancePill distance={author.distance} followedByFriendsCount={author.mutualCount} />
      {/if}
    </a>
    <a
      href={routerHref(threadPath)}
      use:routeLink={threadPath}
      onpointerdown={() => primeKnownEvent(event)}
      class="shrink-0 hover:text-slate-200 transition-colors"
      title={new Date(event.created_at * 1000).toLocaleString()}
    >
      {timeLabel}
    </a>
  </div>

  {#if parsed.segments.length > 0}
    <div
      class="text-[11.5px] leading-[17px] text-slate-200/90 whitespace-pre-wrap break-words [overflow-wrap:anywhere] pl-6"
    >
      <NoteRichSegments segments={parsed.segments} compact={true} />
    </div>
  {/if}

  <NoteMediaGrid
    media={replyMedia}
    {onOpenMedia}
    compact={true}
    className="pl-6"
    imageTestId="reply-media-image"
    videoExpandTestId="reply-media-video-expand"
  />
</div>
