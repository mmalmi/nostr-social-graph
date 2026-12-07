<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import { untrack } from "svelte";
  import MediaModal from "../ui/MediaModal.svelte";
  import ZapModal, { type ZapModalTarget } from "../ui/ZapModal.svelte";
  import {
    getKnownEvent,
    primeKnownEvent,
    primeKnownEvents,
  } from "../utils/cardRouteStack";
  import { resolveDisplayName } from "../utils/coolName";
  import {
    fetchEventById,
    fetchNoteEngagementEvents,
    requestMissingProfiles,
  } from "../utils/liveNostr";
  import type { MediaModalItem } from "../utils/mediaModal";
  import {
    getCachedNoteEngagement,
    updateSharedNoteEngagement,
  } from "../utils/noteEngagementCache";
  import {
    EMPTY_NOTE_ENGAGEMENT,
    buildIrisNoteUrl,
    extractEngagementActorPubkey,
    extractReactionDisplay,
    getDirectReplyTargetId,
    getThreadRootEventId,
    mergeNoteEngagement,
    summarizeNoteEngagements,
    type NoteEngagementSummary,
  } from "../utils/noteParser";
  import { settingsStore } from "../utils/settings";
  import {
    planThreadViewportAnchor,
    presentThreadReplies,
    shouldRenderThreadContextEmbeds,
    type ThreadReplyPresentation,
  } from "../utils/threadStability";
  import { graphClient } from "../worker/graphClient";
  import ThreadNoteCard, { type ThreadAuthorMeta } from "./ThreadNoteCard.svelte";

  const MAX_ANCESTOR_HOPS = 6;

  function seedKnownAncestors(event: NostrEvent | null): NostrEvent[] {
    if (!event) return [];
    const chain: NostrEvent[] = [];
    const visited = new Set<string>([event.id.toLowerCase()]);
    let cur: NostrEvent = event;
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
      const directParent = getDirectReplyTargetId(cur.tags);
      const rootFallback = hop === 0 ? getThreadRootEventId(cur.tags) : null;
      const targetId =
        directParent && !visited.has(directParent)
          ? directParent
          : rootFallback && !visited.has(rootFallback)
            ? rootFallback
            : null;
      if (!targetId) break;
      visited.add(targetId);
      const known = getKnownEvent(targetId);
      if (!known) break;
      chain.unshift(known);
      cur = known;
    }
    return chain;
  }

  function seedCachedAuthors(pubKeys: readonly (string | null | undefined)[]): {
    authors: Record<string, ThreadAuthorMeta>;
    fullKeys: Set<string>;
  } {
    const authors: Record<string, ThreadAuthorMeta> = {};
    const fullKeys = new Set<string>();
    for (let i = 0; i < pubKeys.length; i++) {
      const raw = pubKeys[i];
      if (!raw) continue;
      const pk = raw.toLowerCase();
      if (authors[pk]) continue;
      const summary = graphClient.getCachedProfileSummary(pk);
      if (summary) {
        fullKeys.add(pk);
        authors[pk] = {
          name: summary.profile.name,
          nip05: summary.profile.nip05,
          picture: summary.profile.picture,
          distance: summary.distance,
          mutualCount: summary.followedByFriendsCount,
        };
      } else {
        const profile = graphClient.getCachedProfile(pk);
        if (profile) {
          authors[pk] = {
            name: profile.name,
            nip05: profile.nip05,
            picture: profile.picture,
          };
        }
      }
    }
    return { authors, fullKeys };
  }

  interface Props {
    eventId: string;
    authorHint?: string;
    relaysHint?: readonly string[];
    active?: boolean;
    currentUser: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    graphVersion: number;
    ready: boolean;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    onBack: () => void;
    onClose?: () => void;
    onOpenThread: (event: NostrEvent) => void;
    onAuthorResolved?: (pubKey: string) => void;
    onLikePost?: (
      target: NostrEvent,
      content?: string,
      emojiTag?: string[]
    ) => Promise<NostrEvent | null>;
    onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
    onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
    onRequireSignIn?: () => void;
  }

  let {
    eventId,
    authorHint = undefined,
    relaysHint = undefined,
    active = true,
    currentUser,
    signedInPubKey = null,
    canWrite = false,
    graphVersion,
    ready,
    onScrollEl = undefined,
    onBack,
    onClose = undefined,
    onOpenThread,
    onAuthorResolved = undefined,
    onLikePost = undefined,
    onRepostPost = undefined,
    onReplyPost = undefined,
    onRequireSignIn = undefined,
  }: Props = $props();

  const normalizedEventId = $derived(eventId.toLowerCase());
  const normalizedViewer = $derived(signedInPubKey?.toLowerCase() ?? null);

  function computeSeed(evId: string, hint: string | undefined) {
    const known = getKnownEvent(evId);
    const knownAncestors = seedKnownAncestors(known);
    const cachedEng = getCachedNoteEngagement(evId);
    const seededAuthors = seedCachedAuthors([
      hint,
      known?.pubkey,
      ...knownAncestors.map((ev) => ev.pubkey),
      ...(cachedEng?.replyEvents.map((ev) => ev.pubkey) ?? []),
    ]);
    return { known, knownAncestors, cachedEng, seededAuthors };
  }

  const initialSeed = untrack(() => computeSeed(eventId.toLowerCase(), authorHint));

  let mainEvent = $state<NostrEvent | null>(initialSeed.known);
  let loadingMain = $state<boolean>(!initialSeed.known);
  let ancestors = $state<NostrEvent[]>(initialSeed.knownAncestors);
  let engagements = $state<Record<string, NoteEngagementSummary>>(
    initialSeed.cachedEng ? { [untrack(() => eventId.toLowerCase())]: initialSeed.cachedEng } : {}
  );
  let resolvedAuthors = $state<Record<string, ThreadAuthorMeta>>(initialSeed.seededAuthors.authors);
  let replyDraft = $state("");
  let replySubmitting = $state(false);
  let mediaModal = $state<{ items: MediaModalItem[]; index: number } | null>(null);
  let zapTarget = $state<ZapModalTarget | null>(null);
  let replyPresentation = $state<ThreadReplyPresentation>({
    shown: initialSeed.cachedEng?.replyEvents ?? [],
    held: new Set(),
  });

  let localScrollEl = $state<HTMLDivElement | null>(null);
  let innerContentEl = $state<HTMLDivElement | null>(null);
  let mainNoteWrapEl = $state<HTMLDivElement | null>(null);
  let replyListEl = $state<HTMLDivElement | null>(null);
  let replyInputEl = $state<HTMLInputElement | null>(null);

  let prevEventId = untrack(() => eventId.toLowerCase());
  let anchorBottomReserve = 0;
  let resolvedAuthorKeys = new Set<string>(initialSeed.seededAuthors.fullKeys);
  const requestedAuthorPks = new Set<string>();
  let replyOrder = new Map<string, number>();
  let ancestorAnchor: { mainTopBefore: number } | null = null;
  let replyPresentationVal: ThreadReplyPresentation = {
    shown: initialSeed.cachedEng?.replyEvents ?? [],
    held: new Set(),
  };
  const queriedSubEngagementIds = new Set<string>();

  $effect(() => {
    const el = localScrollEl;
    const cb = onScrollEl;
    untrack(() => cb?.(el));
    return () => {
      untrack(() => cb?.(null));
    };
  });

  const effectiveRelays = $derived.by(() => {
    const activeRelays = settingsStore.getActiveRelays();
    if (!relaysHint || relaysHint.length === 0) return activeRelays;
    return Array.from(new Set([...relaysHint, ...activeRelays])).slice(0, 8);
  });

  // Reset per-thread state ONLY if eventId changes on a reused instance.
  $effect(() => {
    const id = normalizedEventId;
    const hint = authorHint;
    if (prevEventId === id) return;
    prevEventId = id;
    const seed = computeSeed(id, hint);
    resolvedAuthorKeys = new Set(seed.seededAuthors.fullKeys);
    requestedAuthorPks.clear();
    anchorBottomReserve = 0;
    if (innerContentEl) {
      innerContentEl.style.paddingBottom = "";
    }
    mainEvent = seed.known;
    loadingMain = !seed.known;
    ancestors = seed.knownAncestors;
    engagements = seed.cachedEng ? { [id]: seed.cachedEng } : {};
    resolvedAuthors = seed.seededAuthors.authors;
    replyDraft = "";
    mediaModal = null;
    zapTarget = null;
    replyOrder = new Map();
    ancestorAnchor = null;
    const resetPres: ThreadReplyPresentation = {
      shown: seed.cachedEng?.replyEvents ?? [],
      held: new Set(),
    };
    replyPresentationVal = resetPres;
    replyPresentation = resetPres;
  });

  async function hydrateAuthorSummaries(
    rawPubKeys: readonly (string | null | undefined)[]
  ): Promise<Record<string, ThreadAuthorMeta>> {
    const syncHits: Record<string, ThreadAuthorMeta> = {};
    const missing: string[] = [];
    for (let i = 0; i < rawPubKeys.length; i++) {
      const raw = rawPubKeys[i];
      if (!raw) continue;
      const pk = raw.toLowerCase();
      if (resolvedAuthorKeys.has(pk) || requestedAuthorPks.has(pk)) continue;
      const cached = graphClient.getCachedProfileSummary(pk);
      if (cached) {
        resolvedAuthorKeys.add(pk);
        syncHits[pk] = {
          name: cached.profile.name,
          nip05: cached.profile.nip05,
          picture: cached.profile.picture,
          distance: cached.distance,
          mutualCount: cached.followedByFriendsCount,
        };
      } else {
        requestedAuthorPks.add(pk);
        missing.push(pk);
      }
    }

    if (missing.length === 0) return syncHits;

    const entries = await Promise.all(
      missing.map(async (pk) => {
        try {
          const summary = await graphClient.getProfileSummary(pk);
          return [
            pk,
            {
              name: summary.profile.name,
              nip05: summary.profile.nip05,
              picture: summary.profile.picture,
              distance: summary.distance,
              mutualCount: summary.followedByFriendsCount,
            } satisfies ThreadAuthorMeta,
          ] as const;
        } catch {
          requestedAuthorPks.delete(pk);
          return null;
        }
      })
    );

    const updates: Record<string, ThreadAuthorMeta> = { ...syncHits };
    const needRelayKind0: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const [pk, meta] = entry;
      resolvedAuthorKeys.add(pk);
      updates[pk] = meta;
      if (!meta.name || !meta.picture) needRelayKind0.push(pk);
    }
    if (needRelayKind0.length > 0) {
      requestMissingProfiles(needRelayKind0, (profile) => {
        void graphClient.upsertProfile(profile);
      });
    }
    return updates;
  }

  const resolvedMainAuthor = $derived(
    mainEvent?.pubkey?.toLowerCase() ?? authorHint?.toLowerCase() ?? null
  );

  // Notify parent of author pubkey so the graph star stays selected.
  $effect(() => {
    if (active && resolvedMainAuthor && onAuthorResolved) {
      onAuthorResolved(resolvedMainAuthor);
    }
  });

  // Update document title when active.
  $effect(() => {
    if (!active || typeof document === "undefined") return;
    if (resolvedMainAuthor) {
      const meta = resolvedAuthors[resolvedMainAuthor];
      const name = resolveDisplayName(meta?.name, resolvedMainAuthor, meta?.nip05).text;
      document.title = `Post by ${name} · Nostr Social Graph`;
    } else {
      document.title = "Thread · Nostr Social Graph";
    }
  });

  // Fetch main note if not already cached.
  $effect(() => {
    const id = normalizedEventId;
    const relays = effectiveRelays;
    const known = getKnownEvent(id);
    if (known) {
      mainEvent = known;
      loadingMain = false;
      return;
    }
    let cancelled = false;
    loadingMain = true;
    const req = fetchEventById(id, {
      relays,
      timeoutMs: 4_500,
    });
    void req.promise.then((ev) => {
      if (cancelled) return;
      if (ev) {
        primeKnownEvent(ev);
        mainEvent = ev;
      }
      loadingMain = false;
    });
    return () => {
      cancelled = true;
      req.cancel();
    };
  });

  // Walk parent / ancestor chain upward from mainEvent, hydrating authors & committing with viewport anchor.
  $effect(() => {
    const ev = mainEvent;
    const relays = effectiveRelays;
    const isActive = active;
    if (!ev) return;
    let cancelled = false;
    const activeCancels: (() => void)[] = [];

    const captureMainNoteAnchor = () => {
      const scroller = localScrollEl;
      const mainEl = mainNoteWrapEl;
      if (isActive && scroller && mainEl) {
        ancestorAnchor = {
          mainTopBefore: mainEl.getBoundingClientRect().top,
        };
      }
    };

    const loadAncestors = async () => {
      const chain: NostrEvent[] = [];
      const visited = new Set<string>([ev.id.toLowerCase()]);
      let cur: NostrEvent = ev;

      for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
        if (cancelled) return;
        const directParent = getDirectReplyTargetId(cur.tags);
        const rootFallback = hop === 0 ? getThreadRootEventId(cur.tags) : null;
        const targetId =
          directParent && !visited.has(directParent)
            ? directParent
            : rootFallback && !visited.has(rootFallback)
              ? rootFallback
              : null;
        if (!targetId) break;
        visited.add(targetId);

        let parentEv = getKnownEvent(targetId);
        if (!parentEv) {
          const req = fetchEventById(targetId, {
            relays,
            timeoutMs: 3_500,
          });
          activeCancels.push(req.cancel);
          parentEv = await req.promise;
          if (cancelled) return;
          if (parentEv) primeKnownEvent(parentEv);
        }

        if (!parentEv) {
          if (rootFallback && rootFallback !== targetId && !visited.has(rootFallback)) {
            visited.add(rootFallback);
            let rootEv = getKnownEvent(rootFallback);
            if (!rootEv) {
              const req = fetchEventById(rootFallback, {
                relays,
                timeoutMs: 3_500,
              });
              activeCancels.push(req.cancel);
              rootEv = await req.promise;
              if (cancelled) return;
              if (rootEv) primeKnownEvent(rootEv);
            }
            if (rootEv) {
              chain.unshift(rootEv);
            }
          }
          break;
        }

        chain.unshift(parentEv);
        cur = parentEv;
      }

      if (cancelled || chain.length === 0) return;

      const authorUpdates = await hydrateAuthorSummaries(chain.map((a) => a.pubkey));
      if (cancelled) return;

      const prevAnc = untrack(() => ancestors);
      const same =
        prevAnc.length === chain.length &&
        prevAnc.every((a, idx) => a.id.toLowerCase() === chain[idx].id.toLowerCase());
      if (!same) {
        captureMainNoteAnchor();
        ancestors = chain;
      }
      if (Object.keys(authorUpdates).length > 0) {
        resolvedAuthors = { ...untrack(() => resolvedAuthors), ...authorUpdates };
      }
    };

    void loadAncestors();
    return () => {
      cancelled = true;
      for (const cancel of activeCancels) cancel();
    };
  });

  // Keep the focused main note at the EXACT same viewport pixel when late ancestors prepend above it
  // (works even at scrollTop === 0 on short threads via bottom reserve on innerContentEl).
  $effect(() => {
    void ancestors;
    const isActive = active;
    const anchor = ancestorAnchor;
    if (!anchor) return;
    ancestorAnchor = null;
    const scroller = localScrollEl;
    const mainEl = mainNoteWrapEl;
    if (!scroller || !mainEl || !isActive) return;

    const inner = innerContentEl;
    const verticalPad =
      (parseFloat(getComputedStyle(scroller).paddingTop) || 0) +
      (parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
    const actualContentHeight = inner ? inner.offsetHeight + verticalPad : scroller.scrollHeight;

    const plan = planThreadViewportAnchor({
      anchorTopBefore: anchor.mainTopBefore,
      anchorTopAfter: mainEl.getBoundingClientRect().top,
      clientHeight: scroller.clientHeight,
      currentOffset: scroller.scrollTop,
      scrollHeight: actualContentHeight,
    });
    if (!plan) return;

    if (plan.bottomReservePx > 0) {
      anchorBottomReserve += plan.bottomReservePx;
      if (inner) {
        inner.style.paddingBottom = `${Math.ceil(anchorBottomReserve)}px`;
      }
      scroller.setAttribute("data-thread-anchor-reserve", String(Math.round(anchorBottomReserve)));
    }
    scroller.scrollTop = plan.targetOffset;
    const shortfall = plan.targetOffset - scroller.scrollTop;
    if (shortfall > 1 && inner) {
      anchorBottomReserve += shortfall;
      inner.style.paddingBottom = `${Math.ceil(anchorBottomReserve)}px`;
      scroller.setAttribute("data-thread-anchor-reserve", String(Math.round(anchorBottomReserve)));
      scroller.scrollTop = plan.targetOffset;
    }
  });

  // Fetch main note engagements (replies, reactions, reposts, zaps) filtered by social graph.
  $effect(() => {
    const id = normalizedEventId;
    const viewer = normalizedViewer;
    const _cu = currentUser;
    const _gv = graphVersion;
    void _cu;
    void _gv;
    if (!ready) return;
    let cancelled = false;

    const applyRaw = async (rawEvents: NostrEvent[]) => {
      if (cancelled || rawEvents.length === 0) return;
      const actors: string[] = [];
      for (const ev of rawEvents) {
        const actor = extractEngagementActorPubkey(ev);
        if (actor) actors.push(actor);
      }
      const allowed = await graphClient.filterSocialGraphPubKeys(actors);
      if (cancelled) return;
      const summaries = summarizeNoteEngagements([id], rawEvents, viewer, (pk) => allowed.has(pk));
      const summary = summaries.get(id);
      if (!summary) return;
      if (summary.replyEvents.length > 0) {
        primeKnownEvents(summary.replyEvents);
      }

      const replyAuthorUpdates =
        summary.replyEvents.length > 0
          ? await hydrateAuthorSummaries(summary.replyEvents.map((ev) => ev.pubkey))
          : {};
      if (cancelled) return;

      const merged = updateSharedNoteEngagement(id, summary);
      if (Object.keys(replyAuthorUpdates).length > 0) {
        resolvedAuthors = { ...untrack(() => resolvedAuthors), ...replyAuthorUpdates };
      }
      const prevEng = untrack(() => engagements);
      engagements = {
        ...prevEng,
        [id]: mergeNoteEngagement(prevEng[id], merged),
      };
    };

    const req = fetchNoteEngagementEvents([id], {
      limit: 180,
      timeoutMs: 4_000,
      onUpdate: (evs) => {
        void applyRaw(evs);
      },
    });

    void req.promise.then(async (evs) => {
      await applyRaw(evs);
    });

    return () => {
      cancelled = true;
      req.cancel();
    };
  });

  const mainEngagement = $derived(engagements[normalizedEventId] ?? EMPTY_NOTE_ENGAGEMENT);

  // Clear sub-engagement queried set when thread or graph changes.
  $effect(() => {
    void normalizedEventId;
    void currentUser;
    void graphVersion;
    queriedSubEngagementIds.clear();
  });

  // Fetch engagement stats for ancestor & reply cards so every card shows live counts.
  $effect(() => {
    const id = normalizedEventId;
    const viewer = normalizedViewer;
    const ancList = ancestors;
    const replyList = mainEngagement.replyEvents;
    if (!ready) return;
    const candidateIds: string[] = [];
    for (const ev of ancList) candidateIds.push(ev.id.toLowerCase());
    for (const ev of replyList) candidateIds.push(ev.id.toLowerCase());

    const missing = candidateIds.filter((cid) => cid !== id && !queriedSubEngagementIds.has(cid));
    if (missing.length === 0) return;
    const batch = missing.slice(0, 20);
    for (const cid of batch) queriedSubEngagementIds.add(cid);

    let cancelled = false;
    const applyBatch = async (rawEvents: NostrEvent[]) => {
      if (cancelled || rawEvents.length === 0) return;
      const actors: string[] = [];
      for (const ev of rawEvents) {
        const actor = extractEngagementActorPubkey(ev);
        if (actor) actors.push(actor);
      }
      const allowed = await graphClient.filterSocialGraphPubKeys(actors);
      if (cancelled) return;
      const summaries = summarizeNoteEngagements(batch, rawEvents, viewer, (pk) => allowed.has(pk));
      const next = { ...untrack(() => engagements) };
      for (const [cid, summary] of summaries) {
        next[cid] = mergeNoteEngagement(next[cid], summary);
      }
      engagements = next;
    };

    const req = fetchNoteEngagementEvents(batch, {
      limit: 120,
      timeoutMs: 3_000,
      onUpdate: (evs) => {
        void applyBatch(evs);
      },
    });
    void req.promise.then((evs) => applyBatch(evs));

    return () => {
      cancelled = true;
      req.cancel();
    };
  });

  // Batch-resolve any remaining author metadata.
  $effect(() => {
    const _gv = graphVersion;
    void _gv;
    const pks: (string | null | undefined)[] = [
      authorHint,
      mainEvent?.pubkey,
      ...ancestors.map((ev) => ev.pubkey),
      ...mainEngagement.replyEvents.map((ev) => ev.pubkey),
    ];
    let cancelled = false;
    void hydrateAuthorSummaries(pks).then((updates) => {
      if (!cancelled && Object.keys(updates).length > 0) {
        resolvedAuthors = { ...untrack(() => resolvedAuthors), ...updates };
      }
    });
    return () => {
      cancelled = true;
    };
  });

  // Live kind-0 author profile updates.
  $effect(() => {
    return graphClient.subscribeProfiles((profile) => {
      if (!resolvedAuthorKeys.has(profile.pubKey)) return;
      const prev = untrack(() => resolvedAuthors);
      const cur = prev[profile.pubKey];
      if (!cur) return;
      resolvedAuthors = {
        ...prev,
        [profile.pubKey]: {
          ...cur,
          name: profile.name || cur.name,
          nip05: profile.nip05 ?? cur.nip05,
          picture: profile.picture ?? cur.picture,
        },
      };
    });
  });

  // Stable social-graph closeness sorting for replies (closest friends first, latched per reply).
  const rankedReplies = $derived.by(() => {
    const list = mainEngagement.replyEvents;
    if (list.length <= 1) return list;
    const viewer = normalizedViewer;
    const authorsMap = resolvedAuthors;
    const rankOf = (ev: NostrEvent): number => {
      const id = ev.id.toLowerCase();
      const latched = replyOrder.get(id);
      if (latched !== undefined) return latched;
      const pk = ev.pubkey.toLowerCase();
      const meta = authorsMap[pk];
      const rank = viewer && pk === viewer ? -1 : (meta?.distance ?? 1000);
      if (meta !== undefined || (viewer && pk === viewer)) {
        replyOrder.set(id, rank);
      }
      return rank;
    };
    return [...list].sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra !== rb) return ra - rb;
      return b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id);
    });
  });

  // Lock already-painted visible replies in place so streaming relay updates never reshuffle rows.
  $effect(() => {
    const ranked = rankedReplies;
    const viewer = normalizedViewer;
    const isActive = active;
    const listEl = replyListEl;
    const scroller = localScrollEl;
    let protectedCount = replyPresentationVal.shown.length;
    if (isActive && listEl && listEl.children.length > 0) {
      const bottom = Math.min(
        window.innerHeight,
        scroller?.getBoundingClientRect().bottom ?? Infinity
      );
      let first = 0;
      let end = listEl.children.length;
      while (first < end) {
        const mid = Math.floor((first + end) / 2);
        if (listEl.children[mid].getBoundingClientRect().top < bottom) {
          first = mid + 1;
        } else {
          end = mid;
        }
      }
      protectedCount = first;
    }

    const next = presentThreadReplies(replyPresentationVal, ranked, protectedCount, viewer);
    const prev = replyPresentationVal;
    const sameShown =
      prev.shown.length === next.shown.length &&
      prev.shown.every((ev, idx) => ev.id === next.shown[idx].id);
    const sameHeld =
      prev.held.size === next.held.size &&
      Array.from(next.held).every((id) => prev.held.has(id));
    if (!sameShown || !sameHeld) {
      replyPresentationVal = next;
      replyPresentation = next;
    }
  });

  function handleShowHeldReplies() {
    const next: ThreadReplyPresentation = { shown: rankedReplies.slice(), held: new Set() };
    replyPresentationVal = next;
    replyPresentation = next;
  }

  const sortedReplies = $derived(replyPresentation.shown);
  const heldReplyCount = $derived(replyPresentation.held.size);

  function handleLike(targetEvent: NostrEvent, content = "+", emojiTag?: string[]) {
    if (!canWrite || !onLikePost || !normalizedViewer) {
      onRequireSignIn?.();
      return;
    }
    const normalizedContent = content.trim() || "+";
    const noteId = targetEvent.id.toLowerCase();
    const display = extractReactionDisplay(
      normalizedContent,
      emojiTag ? [emojiTag] : undefined
    );
    const incoming: NoteEngagementSummary = {
      ...EMPTY_NOTE_ENGAGEMENT,
      reactionCount: 1,
      viewerReacted: true,
      viewerReactionContent: normalizedContent === "+" ? undefined : normalizedContent,
      viewerReactionShortcode: display.kind === "custom-emoji" ? display.shortcode : undefined,
      viewerReactionEmojiUrl: display.kind === "custom-emoji" ? display.url : undefined,
      reactionAuthors: [normalizedViewer],
    };
    const merged = updateSharedNoteEngagement(noteId, incoming);
    engagements = {
      ...engagements,
      [noteId]: mergeNoteEngagement(engagements[noteId], merged),
    };
    void onLikePost(targetEvent, normalizedContent, emojiTag).catch(() => {});
  }

  function handleRepost(targetEvent: NostrEvent) {
    if (!canWrite || !onRepostPost || !normalizedViewer) {
      onRequireSignIn?.();
      return;
    }
    const noteId = targetEvent.id.toLowerCase();
    const incoming: NoteEngagementSummary = {
      ...EMPTY_NOTE_ENGAGEMENT,
      repostCount: 1,
      viewerReposted: true,
      repostAuthors: [normalizedViewer],
    };
    const merged = updateSharedNoteEngagement(noteId, incoming);
    engagements = {
      ...engagements,
      [noteId]: mergeNoteEngagement(engagements[noteId], merged),
    };
    void onRepostPost(targetEvent).catch(() => {});
  }

  function handleZap(targetEvent: NostrEvent, author?: ThreadAuthorMeta) {
    zapTarget = {
      recipientPubKey: targetEvent.pubkey.toLowerCase(),
      recipientName: author?.name,
      recipientNip05: author?.nip05,
      recipientPicture: author?.picture,
      recipientDistance: author?.distance,
      recipientMutualCount: author?.mutualCount,
      targetEvent,
    };
  }

  function handleZapPaid(amountSats: number, paidTarget: ZapModalTarget) {
    const noteId = paidTarget.targetEvent?.id?.toLowerCase();
    if (!noteId) return;
    const cur = engagements[noteId] ?? getCachedNoteEngagement(noteId) ?? EMPTY_NOTE_ENGAGEMENT;
    const incoming: NoteEngagementSummary = {
      ...EMPTY_NOTE_ENGAGEMENT,
      zapCount: cur.zapCount + 1,
      zapSats: cur.zapSats + amountSats,
      viewerZapped: true,
    };
    const merged = updateSharedNoteEngagement(noteId, incoming);
    engagements = {
      ...engagements,
      [noteId]: mergeNoteEngagement(cur, merged),
    };
  }

  function handleReplyButtonClick(targetEvent: NostrEvent) {
    if (targetEvent.id.toLowerCase() === normalizedEventId) {
      if (canWrite) {
        replyInputEl?.focus();
      } else {
        onRequireSignIn?.();
      }
    } else {
      onOpenThread(targetEvent);
    }
  }

  async function handleSubmitReply(e: SubmitEvent) {
    e.preventDefault();
    if (!mainEvent || replySubmitting) return;
    const trimmed = replyDraft.trim();
    if (!trimmed) return;
    if (!canWrite || !onReplyPost) {
      onRequireSignIn?.();
      return;
    }
    replyDraft = "";
    replySubmitting = true;
    try {
      const signed = await onReplyPost(mainEvent, trimmed);
      if (signed) {
        primeKnownEvent(signed);
        const merged = updateSharedNoteEngagement(normalizedEventId, {
          ...EMPTY_NOTE_ENGAGEMENT,
          replyCount: 1,
          replyEvents: [signed],
        });
        engagements = {
          ...engagements,
          [normalizedEventId]: mergeNoteEngagement(engagements[normalizedEventId], merged),
        };
      }
    } catch {
      replyDraft = trimmed;
    } finally {
      replySubmitting = false;
    }
  }

  function handleOpenMedia(items: MediaModalItem[], index: number) {
    if (items.length === 0) return;
    mediaModal = { items, index };
  }

  const irisFallbackUrl = $derived.by(() => {
    if (mainEvent) return buildIrisNoteUrl(mainEvent);
    try {
      return `https://social.iris.to/${nip19.noteEncode(normalizedEventId)}`;
    } catch {
      return `https://social.iris.to/${normalizedEventId}`;
    }
  });

  const replyCount = $derived(Math.max(mainEngagement.replyCount, sortedReplies.length));
</script>

<div class="flex-1 min-h-0 flex flex-col">
  <!-- Sticky Thread Header (constant single-row height so reply count never shifts layout) -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    data-testid="thread-sticky-header"
    data-sheet-handle="true"
    onclick={(e) => {
      if ((e.target as HTMLElement | null)?.closest("button, a")) return;
      localScrollEl?.scrollTo({ top: 0, behavior: "smooth" });
    }}
    title="Scroll to top"
    class="shrink-0 h-[50px] flex items-center justify-between gap-2 px-3 border-b border-slate-700/55 cursor-pointer select-none"
  >
    <div class="flex items-center gap-2 min-w-0">
      <button
        type="button"
        data-testid="card-back-btn"
        onclick={onBack}
        aria-label="Go back"
        title="Back"
        class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>
      <div class="flex items-baseline gap-1.5 min-w-0">
        <span class="text-sm font-semibold text-white leading-tight">Thread</span>
        {#if replyCount > 0}
          <span class="text-[11px] text-slate-400 leading-tight tabular-nums truncate">
            · {replyCount} {replyCount === 1 ? "reply" : "replies"}
          </span>
        {/if}
      </div>
    </div>

    <div class="flex items-center gap-1 shrink-0">
      <a
        href={irisFallbackUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Open thread on Iris"
        title="Open on social.iris.to"
        class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-violet-300 hover:bg-slate-800/80 transition-colors"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M5.22 14.78a.75.75 0 001.06 0l7.22-7.22v5.69a.75.75 0 001.5 0v-7.5a.75.75 0 00-.75-.75h-7.5a.75.75 0 000 1.5h5.69l-7.22 7.22a.75.75 0 000 1.06z"
            clip-rule="evenodd"
          />
        </svg>
      </a>
      {#if onClose}
        <button
          type="button"
          onclick={onClose}
          class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
          aria-label="Close thread"
          title="Close (Esc)"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path
              d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z"
            />
          </svg>
        </button>
      {/if}
    </div>
  </div>

  <!-- Scrollable Thread Body -->
  <div
    bind:this={localScrollEl}
    data-testid="thread-scroll-body"
    class="flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-3.5 py-3"
  >
    <div bind:this={innerContentEl} class="flex flex-col gap-2.5">
      {#if loadingMain && !mainEvent}
        <div data-testid="thread-main-loading" class="delayed-loading rounded-xl glass-card p-3.5 flex flex-col gap-2.5" role="status">
          <div class="flex items-center gap-2">
            <div class="w-7 h-7 rounded-full bg-slate-700/60 animate-pulse"></div>
            <div class="h-3 w-28 rounded bg-slate-700/60 animate-pulse"></div>
          </div>
          <div class="h-3 w-full rounded bg-slate-700/45 animate-pulse"></div>
          <div class="h-3 w-4/5 rounded bg-slate-700/45 animate-pulse"></div>
        </div>
      {:else if !mainEvent}
        <div
          data-testid="thread-not-found"
          class="rounded-xl glass-card p-4 flex flex-col gap-2.5 text-xs text-slate-300"
        >
          <div>Post not found on connected relays.</div>
          <a
            href={irisFallbackUrl}
            target="_blank"
            rel="noopener noreferrer"
            class="self-start inline-flex items-center gap-1 px-3 py-1.5 rounded-full glass-btn-primary text-xs font-medium"
          >
            <span>Open on Iris</span>
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
              <path
                fill-rule="evenodd"
                d="M5.22 14.78a.75.75 0 001.06 0l7.22-7.22v5.69a.75.75 0 001.5 0v-7.5a.75.75 0 00-.75-.75h-7.5a.75.75 0 000 1.5h5.69l-7.22 7.22a.75.75 0 000 1.06z"
                clip-rule="evenodd"
              />
            </svg>
          </a>
        </div>
      {:else}
        <!-- Ancestors -->
        {#if ancestors.length > 0}
          <div data-testid="thread-ancestors" class="flex flex-col">
            {#each ancestors as ancestor, ancestorIdx (ancestor.id.toLowerCase())}
              {@const id = ancestor.id.toLowerCase()}
              {@const pk = ancestor.pubkey.toLowerCase()}
              <ThreadNoteCard
                event={ancestor}
                author={resolvedAuthors[pk]}
                variant="ancestor"
                engagement={engagements[id]}
                showConnectorBelow={true}
                showEmbeds={shouldRenderThreadContextEmbeds(ancestorIdx, ancestors.length)}
                {onOpenThread}
                onReplyClick={handleReplyButtonClick}
                onLike={handleLike}
                onRepost={handleRepost}
                onZap={handleZap}
                onOpenMedia={handleOpenMedia}
              />
            {/each}
          </div>
        {/if}

        <!-- Main focused post -->
        <div bind:this={mainNoteWrapEl}>
          <ThreadNoteCard
            event={mainEvent}
            author={resolvedAuthors[mainEvent.pubkey.toLowerCase()]}
            variant="main"
            engagement={mainEngagement}
            onReplyClick={handleReplyButtonClick}
            onLike={handleLike}
            onRepost={handleRepost}
            onZap={handleZap}
            onOpenMedia={handleOpenMedia}
          />
        </div>

        <!-- Reply Composer -->
        <div data-testid="thread-reply-composer" class="pt-1 border-t border-slate-800/75">
          {#if canWrite}
            <form onsubmit={(e) => void handleSubmitReply(e)} class="flex items-center gap-1.5">
              <input
                bind:this={replyInputEl}
                type="text"
                data-testid="thread-reply-input"
                aria-label="Reply to post"
                placeholder="Write a reply…"
                bind:value={replyDraft}
                maxlength={500}
                class="min-w-0 flex-1 rounded-full glass-input px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-400"
              />
              <button
                type="submit"
                data-testid="thread-reply-send"
                disabled={!replyDraft.trim() || replySubmitting}
                aria-label="Send reply"
                class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-violet-500/35 hover:bg-violet-500/50 border border-violet-400/55 text-white transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0"
              >
                <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
                  <path
                    d="M3.105 2.288a.75.75 0 0 0-.826.95l1.414 4.926A1.5 1.5 0 0 0 5.135 9.25h6.115a.75.75 0 0 1 0 1.5H5.135a1.5 1.5 0 0 0-1.442 1.086l-1.414 4.926a.75.75 0 0 0 .826.95 28.897 28.897 0 0 0 15.293-7.155.75.75 0 0 0 0-1.114A28.897 28.897 0 0 0 3.105 2.288Z"
                  />
                </svg>
              </button>
            </form>
          {:else}
            <button
              type="button"
              onclick={onRequireSignIn}
              class="text-xs font-medium text-violet-300 hover:text-violet-200 transition-colors cursor-pointer py-0.5 select-none"
            >
              Sign in to reply
            </button>
          {/if}
        </div>

        <!-- Replies -->
        {#if heldReplyCount > 0}
          <button
            type="button"
            data-testid="thread-show-held-replies"
            onclick={handleShowHeldReplies}
            class="self-center px-3 py-1 rounded-full glass-btn-primary text-[11px] font-medium cursor-pointer select-none"
          >
            Show {heldReplyCount} more {heldReplyCount === 1 ? "reply" : "replies"}
          </button>
        {/if}
        {#if sortedReplies.length > 0}
          <div bind:this={replyListEl} data-testid="thread-replies" class="flex flex-col gap-2">
            {#each sortedReplies as reply (reply.id.toLowerCase())}
              {@const id = reply.id.toLowerCase()}
              {@const pk = reply.pubkey.toLowerCase()}
              <ThreadNoteCard
                event={reply}
                author={resolvedAuthors[pk]}
                variant="reply"
                engagement={engagements[id]}
                {onOpenThread}
                onReplyClick={handleReplyButtonClick}
                onLike={handleLike}
                onRepost={handleRepost}
                onZap={handleZap}
                onOpenMedia={handleOpenMedia}
              />
            {/each}
          </div>
        {/if}
      {/if}
    </div>
  </div>

  <MediaModal
    open={mediaModal !== null}
    items={mediaModal?.items ?? []}
    index={mediaModal?.index ?? 0}
    onClose={() => {
      mediaModal = null;
    }}
    onIndexChange={(idx) => {
      if (mediaModal) mediaModal = { ...mediaModal, index: idx };
    }}
  />

  <ZapModal
    open={zapTarget !== null}
    target={zapTarget}
    onClose={() => {
      zapTarget = null;
    }}
    onPaid={handleZapPaid}
  />
</div>
