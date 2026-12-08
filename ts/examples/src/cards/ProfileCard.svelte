<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import { untrack } from "svelte";
  import Avatar from "../ui/Avatar.svelte";
  import Badge from "../ui/Badge.svelte";
  import { formatProfileDistanceLabel } from "../ui/badge";
  import DistanceAvatarStrip from "../ui/DistanceAvatarStrip.svelte";
  import FollowAvatarStrip from "../ui/FollowAvatarStrip.svelte";
  import MediaModal from "../ui/MediaModal.svelte";
  import NoteRichSegments from "../ui/NoteRichSegments.svelte";
  import UserName from "../ui/UserName.svelte";
  import UserPostsFeed from "../ui/UserPostsFeed.svelte";
  import ZapModal, { type ZapModalTarget } from "../ui/ZapModal.svelte";
  import { resolveDisplayName } from "../utils/coolName";
  import { portal } from "../utils/infiniteScroll";
  import { fetchUserLiveFromRelays } from "../utils/liveNostr";
  import type { MediaModalItem } from "../utils/mediaModal";
  import type { FocusedPostRequest } from "../utils/noteEngagementCache";
  import { parseNoteContent } from "../utils/noteParser";
  import {
    areExploreBucketsEqual,
    areProfileSummariesEqual,
  } from "../utils/profileStability";
  import { settingsStore } from "../utils/settings";
  import { appSettings } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";
  import type { ExploreBucket, ProfileEntry, ProfileSummary } from "../worker/protocol";

  const PRIMARY_DISTANCE_MAX = 3;

  function randomNonZeroSeed(prev = 0): number {
    const next = ((Math.random() * 0xffffffff) >>> 0) || 1;
    return next === prev ? ((prev + 1) >>> 0) || 1 : next;
  }

  function formatDegreeRange(buckets: ExploreBucket[]): string {
    const first = buckets[0];
    const last = buckets[buckets.length - 1];
    if (!first || !last) return "";
    const fmt = (b: ExploreBucket) => (b.andAbove ? `${b.distance}+` : `${b.distance}`);
    return buckets.length === 1 ? fmt(first) : `${fmt(first)}–${fmt(last)}`;
  }

  interface Props {
    pubKey: string;
    currentUser: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    isSignedInFollowing?: boolean;
    followError?: string | null;
    onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
    onLikePost?: (
      target: NostrEvent,
      content?: string,
      emojiTag?: string[]
    ) => Promise<NostrEvent | null>;
    onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
    onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
    onRequireSignIn?: () => void;
    graphVersion: number;
    layoutVersion: number;
    ready: boolean;
    active?: boolean;
    embedded?: boolean;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    focusedPost?: FocusedPostRequest | null;
    onBack?: () => void;
    onClose?: () => void;
    onOpenThread?: (event: NostrEvent) => void;
    viewAsSelectedUser: () => void;
    onCenterSelectedUser: () => void;
  }

  let {
    pubKey,
    currentUser,
    signedInPubKey = null,
    canWrite = false,
    isSignedInFollowing = false,
    followError = null,
    onToggleFollow = undefined,
    onLikePost = undefined,
    onRepostPost = undefined,
    onReplyPost = undefined,
    onRequireSignIn = undefined,
    graphVersion,
    layoutVersion,
    ready,
    active = true,
    embedded = false,
    onScrollEl = undefined,
    focusedPost = null,
    onBack = undefined,
    onClose = undefined,
    onOpenThread = undefined,
    viewAsSelectedUser,
    onCenterSelectedUser,
  }: Props = $props();

  const normalizedPubKey = $derived(pubKey.toLowerCase());
  const normalizedCurrentUser = $derived(currentUser.toLowerCase());
  const cachedSummary = $derived(
    ready ? graphClient.getCachedProfileSummary(normalizedPubKey) : undefined
  );

  let summary = $state<ProfileSummary | null>(
    untrack(() => (ready ? graphClient.getCachedProfileSummary(pubKey.toLowerCase()) ?? null : null))
  );
  let liveProfile = $state<ProfileEntry | undefined>(
    untrack(() => graphClient.getKnownProfile(pubKey.toLowerCase()))
  );
  let copied = $state(false);
  let aboutExpanded = $state(false);
  let aboutOverflows = $state(false);
  let shuffleSeed = $state(0);
  let listRefreshSeq = $state(0);
  const stripLayoutVersion = $derived(layoutVersion + listRefreshSeq);
  let followingShuffleSeed = $state(
    untrack(() => graphClient.getDefaultFollowingSeed(pubKey.toLowerCase()))
  );
  let moreDegreesExpanded = $state(false);
  let lastResetPubKey = untrack(() => pubKey.toLowerCase());
  let lastResetCurrentUser = untrack(() => currentUser.toLowerCase());
  let distanceState = $state<{ root: string; buckets: ExploreBucket[] } | null>(
    untrack(() => {
      const root = currentUser.toLowerCase();
      if (!ready || pubKey.toLowerCase() !== root || graphClient.getStatus().root !== root) {
        return null;
      }
      const cached = graphClient.getCachedExploreSummary();
      return cached ? { root, buckets: cached } : null;
    })
  );

  let aboutEl = $state<HTMLDivElement | null>(null);
  let internalScrollEl = $state<HTMLDivElement | null>(null);

  let followHovered = $state(false);
  let linkCopied = $state(false);
  let shareMenuOpen = $state(false);
  let mediaModal = $state<{ items: MediaModalItem[]; index: number } | null>(null);
  let zapTarget = $state<ZapModalTarget | null>(null);
  let lastPaidZap = $state<{ noteId: string; amountSats: number; seq: number } | null>(null);
  let shareMenuPos = $state<{ top: number; left: number }>({ top: 0, left: 0 });

  let shareTriggerEl = $state<HTMLButtonElement | null>(null);
  let shareMenuEl = $state<HTMLDivElement | null>(null);
  let linkCopiedTimer: ReturnType<typeof setTimeout> | null = null;
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  // Report scroll body element to parent (for scroll preservation across cardStack).
  $effect(() => {
    const el = internalScrollEl;
    const cb = onScrollEl;
    untrack(() => cb?.(el));
    return () => {
      untrack(() => cb?.(null));
    };
  });

  // Use synchronous cached summary when switching between users so the card never flashes empty
  // or triggers redundant missing-profile lookups during the ~2ms worker round-trip.
  const activeSummary = $derived(
    summary !== null && summary.pubKey === normalizedPubKey
      ? summary
      : cachedSummary ?? null
  );
  const displaySummary = $derived(activeSummary ?? summary);
  const cardPubKey = $derived(displaySummary?.pubKey ?? normalizedPubKey);
  const summaryMatchesUser = $derived(activeSummary !== null);
  const missingFollows = $derived(summaryMatchesUser && activeSummary!.followingCount === 0);
  const isViewingAsUser = $derived(cardPubKey === normalizedCurrentUser);

  // Synchronously consult main-thread graph hints (visual subgraph / strips / search / cached summary)
  // so distance badges, checkmarks, View-as state, and Connections counts render on Frame 0.
  const knownGraphHint = $derived(ready ? graphClient.getKnownGraphHint(cardPubKey) : undefined);
  const effectiveDistance = $derived(
    displaySummary?.distance ?? knownGraphHint?.distance ?? (isViewingAsUser ? 0 : undefined)
  );
  const effectiveFollowedByFriendsCount = $derived(
    displaySummary?.followedByFriendsCount ?? knownGraphHint?.followedByFriendsCount ?? 0
  );
  const effectiveFollowingCount = $derived(
    displaySummary?.followingCount ?? knownGraphHint?.followingCount
  );
  const effectiveFollowerCount = $derived(
    displaySummary?.followerCount ?? knownGraphHint?.followerCount
  );

  // Synchronously merge best-known main-thread profile (live kind 0 > worker summary > cached strip/graph/search)
  // so avatar, name, about, and website render on Frame 0 with zero placeholder flash.
  const knownProfile = $derived(graphClient.getKnownProfile(cardPubKey));
  const activeLiveProfile = $derived(liveProfile?.pubKey === cardPubKey ? liveProfile : undefined);
  const headerName = $derived(
    activeLiveProfile?.name || displaySummary?.profile.name || knownProfile?.name || ""
  );
  const headerNip05 = $derived(
    activeLiveProfile?.nip05 ?? displaySummary?.profile.nip05 ?? knownProfile?.nip05
  );
  const headerPicture = $derived(
    activeLiveProfile?.picture ?? displaySummary?.profile.picture ?? knownProfile?.picture
  );
  const headerAbout = $derived(
    activeLiveProfile?.about ?? displaySummary?.profile.about ?? knownProfile?.about
  );
  const headerWebsite = $derived(
    activeLiveProfile?.website ?? displaySummary?.profile.website ?? knownProfile?.website
  );
  const hasKnownIdentity = $derived(Boolean(headerName || headerNip05));

  const npub = $derived.by(() => {
    try {
      return nip19.npubEncode(cardPubKey);
    } catch {
      return cardPubKey;
    }
  });

  const resolvedTitleName = $derived(
    resolveDisplayName(headerName, cardPubKey, headerNip05).text
  );

  // Reset per-profile UI state only when navigating to a different pubKey (not on initial mount).
  $effect(() => {
    const pk = normalizedPubKey;
    if (pk === lastResetPubKey) return;
    lastResetPubKey = pk;
    copied = false;
    aboutExpanded = false;
    shuffleSeed = 0;
    followingShuffleSeed = graphClient.getDefaultFollowingSeed(pk);
    moreDegreesExpanded = false;
    mediaModal = null;
    zapTarget = null;
    const fp = untrack(() => focusedPost);
    if (fp?.pubKey.toLowerCase() !== pk) {
      untrack(() => internalScrollEl)?.scrollTo({ top: 0 });
    }
  });

  $effect(() => {
    const cu = normalizedCurrentUser;
    if (cu === lastResetCurrentUser) return;
    lastResetCurrentUser = cu;
    shuffleSeed = 0;
    followingShuffleSeed = randomNonZeroSeed(untrack(() => followingShuffleSeed));
    moreDegreesExpanded = false;
  });

  $effect(() => {
    void normalizedPubKey;
    void isSignedInFollowing;
    followHovered = false;
    shareMenuOpen = false;
    linkCopied = false;
  });

  // Load follow-distance buckets when viewing the active root user's profile.
  $effect(() => {
    const _v = graphVersion;
    void _v;
    if (!ready || !isViewingAsUser) return;
    if (graphClient.getStatus().root !== normalizedCurrentUser) return;
    const root = normalizedCurrentUser;
    let cancelled = false;
    const cached = graphClient.getCachedExploreSummary();
    if (cached) {
      const prev = untrack(() => distanceState);
      if (prev?.root !== root || !areExploreBucketsEqual(prev.buckets, cached)) {
        distanceState = { root, buckets: cached };
      }
    }
    graphClient
      .getExploreSummary(0, false)
      .then((buckets) => {
        if (!cancelled) {
          const prev = untrack(() => distanceState);
          if (prev?.root !== root || !areExploreBucketsEqual(prev.buckets, buckets)) {
            distanceState = { root, buckets };
          }
        }
      })
      .catch((err) => console.warn("Failed to load follow distances:", err));
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (!active || typeof document === "undefined") return;
    document.title = `${resolvedTitleName} - Nostr Social Graph`;
  });

  // Load profile summary from graph worker.
  $effect(() => {
    const _v = graphVersion;
    const _cu = currentUser;
    void _v;
    void _cu;
    if (!ready) return;
    const pk = normalizedPubKey;
    let cancelled = false;
    const cached = graphClient.getCachedProfileSummary(pk);
    if (cached && !areProfileSummariesEqual(untrack(() => summary), cached)) {
      summary = cached;
    }
    graphClient
      .getProfileSummary(pk)
      .then((res) => {
        if (!cancelled && !areProfileSummariesEqual(untrack(() => summary), res)) {
          summary = res;
        }
      })
      .catch((err) => console.warn("Failed to load profile summary:", err));
    return () => {
      cancelled = true;
    };
  });

  // Keep profile header & bio synced immediately when live kind 0 arrives from anywhere,
  // even before `getProfileSummary` finishes.
  $effect(() => {
    const pk = normalizedPubKey;
    liveProfile = graphClient.getKnownProfile(pk);
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey !== pk) return;
      liveProfile = profile;
      if (!summary || summary.pubKey !== pk) return;
      summary = {
        ...summary,
        profile: {
          ...summary.profile,
          name: profile.name || summary.profile.name,
          nip05: profile.nip05 ?? summary.profile.nip05,
          picture: profile.picture ?? summary.profile.picture,
          about: profile.about ?? summary.profile.about,
          website: profile.website ?? summary.profile.website,
        },
      };
    });
  });

  // Live kind 0 & kind 3 refresh from Nostr relays; force lookup if we don't have their follow list yet.
  $effect(() => {
    if (!ready || !summaryMatchesUser) return;
    if (!settingsStore.getState().relayGraphUpdates && !missingFollows) return;
    const pk = normalizedPubKey;
    const force = missingFollows;
    let cancelled = false;
    const stop = fetchUserLiveFromRelays(
      pk,
      {
        onProfile: (liveProfile) => {
          void graphClient.upsertProfile(liveProfile);
        },
        onListEvent: async (event) => {
          // Only trigger a graph layout refresh when the active root's own list changes;
          // refreshing another viewed user's kind 3/10000 updates their profile & spotlight in place
          // without shifting the background graph 1-3 seconds after selecting them.
          const affectsRoot = pk === normalizedCurrentUser;
          const changed = await graphClient.applyEvents([event], affectsRoot);
          if (cancelled || !changed) return;
          if (!affectsRoot) {
            listRefreshSeq += 1;
          }
          const fresh = await graphClient.getProfileSummary(pk);
          if (!cancelled) {
            summary = fresh;
          }
        },
      },
      { force }
    );
    return () => {
      cancelled = true;
      stop();
    };
  });

  const website = $derived.by(() => {
    const raw = headerWebsite?.trim();
    if (!raw) return null;
    try {
      const normalized =
        raw.startsWith("http://") || raw.startsWith("https://") ? raw : `https://${raw}`;
      return new URL(normalized).toString();
    } catch {
      return null;
    }
  });

  const aboutRaw = $derived(headerAbout?.trim() || "");
  const aboutCollapsed = $derived(aboutRaw ? aboutRaw.replace(/\s+/g, " ") : "");
  const aboutExpandedText = $derived(
    aboutRaw.length > 1500 ? `${aboutRaw.slice(0, 1500)}…` : aboutRaw
  );
  const aboutSegments = $derived(
    parseNoteContent(aboutExpanded ? aboutExpandedText : aboutCollapsed, undefined, {
      liftMedia: false,
    }).segments
  );

  $effect(() => {
    const expanded = aboutExpanded;
    const collapsed = aboutCollapsed;
    const raw = aboutRaw;
    const el = aboutEl;
    if (expanded) return;
    if (!el || !collapsed) {
      aboutOverflows = false;
      return;
    }
    aboutOverflows = el.scrollHeight > el.clientHeight + 1 || raw.includes("\n");
  });

  const hasFollows = $derived(
    effectiveFollowingCount !== undefined && effectiveFollowingCount > 0
  );
  const knownZeroFollows = $derived(
    effectiveFollowingCount !== undefined && effectiveFollowingCount === 0
  );
  const canRenderConnectionsStrips = $derived(
    displaySummary !== null ||
      (effectiveFollowingCount !== undefined && effectiveFollowerCount !== undefined)
  );
  const normalizedSignedIn = $derived(signedInPubKey?.toLowerCase() ?? null);
  const showFollowButton = $derived(
    Boolean(normalizedSignedIn && canWrite && onToggleFollow && cardPubKey !== normalizedSignedIn)
  );
  const viewingAsSignedIn = $derived(
    !normalizedSignedIn || normalizedCurrentUser === normalizedSignedIn
  );

  const shareUrl = $derived.by(() => {
    const base = import.meta.env.BASE_URL || "/";
    if (typeof window === "undefined") return `https://graph.iris.to/${npub}`;
    return new URL(`${base.replace(/\/?$/, "/")}${npub}`, window.location.origin).toString();
  });

  const canNativeShare = $derived.by(() => {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function") return false;
    try {
      return !navigator.canShare || navigator.canShare({ url: shareUrl });
    } catch {
      return false;
    }
  });

  // Cleanup copy timers on unmount.
  $effect(() => {
    return () => {
      if (linkCopiedTimer) clearTimeout(linkCopiedTimer);
      if (copiedTimer) clearTimeout(copiedTimer);
    };
  });

  // Share menu positioning & dismiss handlers.
  $effect(() => {
    void displaySummary;
    void aboutExpanded;
    if (!shareMenuOpen) return;
    const updateShareMenuPos = () => {
      const trigger = shareTriggerEl;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuWidth = 148;
      const menuHeight = 84;
      const left = Math.max(8, Math.min(Math.round(rect.left), window.innerWidth - menuWidth - 8));
      const below = Math.round(rect.bottom + 6);
      const top =
        below + menuHeight < window.innerHeight
          ? below
          : Math.max(8, Math.round(rect.top - menuHeight - 6));
      shareMenuPos = { top, left };
    };
    updateShareMenuPos();
    window.addEventListener("resize", updateShareMenuPos);
    window.addEventListener("scroll", updateShareMenuPos, true);
    return () => {
      window.removeEventListener("resize", updateShareMenuPos);
      window.removeEventListener("scroll", updateShareMenuPos, true);
    };
  });

  $effect(() => {
    if (!shareMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        (shareTriggerEl && shareTriggerEl.contains(target)) ||
        (shareMenuEl && shareMenuEl.contains(target))
      ) {
        return;
      }
      shareMenuOpen = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        shareMenuOpen = false;
        shareTriggerEl?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  });

  // Distance-graph derived lists (for viewing-as root profile).
  const activeDistanceBuckets = $derived.by(() => {
    void ready;
    void graphVersion;
    if (isViewingAsUser && distanceState?.root === normalizedCurrentUser) {
      return distanceState.buckets;
    }
    if (isViewingAsUser && graphClient.getStatus().root === normalizedCurrentUser) {
      return graphClient.getCachedExploreSummary() ?? null;
    }
    return null;
  });

  const reachableDistanceBuckets = $derived(
    activeDistanceBuckets
      ? activeDistanceBuckets.filter((b) => b.distance >= 1 && b.count > 0)
      : null
  );

  const primaryDistanceBuckets = $derived(
    reachableDistanceBuckets
      ? reachableDistanceBuckets.filter((b) => b.distance <= PRIMARY_DISTANCE_MAX && !b.andAbove)
      : []
  );

  const extraDistanceBuckets = $derived(
    reachableDistanceBuckets
      ? reachableDistanceBuckets.filter(
          (b) => b.distance > PRIMARY_DISTANCE_MAX || Boolean(b.andAbove)
        )
      : []
  );

  const extraDegreesCount = $derived(
    extraDistanceBuckets.reduce((sum, b) => sum + b.count, 0)
  );
  const extraDegreesRange = $derived(formatDegreeRange(extraDistanceBuckets));
  const showDistanceGraph = $derived(
    isViewingAsUser && reachableDistanceBuckets !== null && reachableDistanceBuckets.length > 0
  );

  const canShuffle = $derived(
    (effectiveFollowingCount ?? 0) > 1 ||
      (effectiveFollowerCount ?? 0) > 1 ||
      (showDistanceGraph && reachableDistanceBuckets!.some((b) => b.count > 1)) ||
      (displaySummary !== null &&
        $appSettings.showMutes &&
        (displaySummary.mutedCount > 1 || displaySummary.mutedByCount > 1))
  );

  const feedAuthor = $derived(
    displaySummary || knownGraphHint
      ? {
          name: headerName,
          nip05: headerNip05,
          picture: headerPicture,
          distance: effectiveDistance,
          mutualCount: effectiveFollowedByFriendsCount,
        }
      : undefined
  );

  function handleShuffle() {
    shuffleSeed = randomNonZeroSeed(shuffleSeed);
    followingShuffleSeed = randomNonZeroSeed(followingShuffleSeed);
  }

  function handleOpenMedia(items: MediaModalItem[], index: number) {
    if (items.length === 0) return;
    mediaModal = { items, index };
  }

  function handleCloseMedia() {
    mediaModal = null;
  }

  function handleMediaIndexChange(index: number) {
    if (mediaModal) mediaModal = { ...mediaModal, index };
  }

  function handleOpenZap(target: ZapModalTarget) {
    zapTarget = target;
  }

  function handleCloseZap() {
    zapTarget = null;
  }

  function handleZapPaid(amountSats: number, paidTarget: ZapModalTarget) {
    if (paidTarget.targetEvent?.id) {
      const noteId = paidTarget.targetEvent.id.toLowerCase();
      lastPaidZap = {
        noteId,
        amountSats,
        seq: (lastPaidZap?.seq ?? 0) + 1,
      };
    }
  }

  async function copyProfileLink() {
    shareMenuOpen = false;
    if ((await copyToClipboard(shareUrl)) === "copied") {
      linkCopied = true;
      if (linkCopiedTimer) clearTimeout(linkCopiedTimer);
      linkCopiedTimer = setTimeout(() => {
        linkCopied = false;
      }, 1800);
    }
  }

  async function handleNativeShare() {
    shareMenuOpen = false;
    try {
      await navigator.share({
        title: headerName || "Nostr profile",
        url: shareUrl,
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        void copyProfileLink();
      }
    }
  }

  async function copyNpub() {
    if ((await copyToClipboard(npub)) === "copied") {
      copied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copied = false;
      }, 1400);
    }
  }
</script>

<div
  class={embedded
    ? "flex-1 min-h-0 flex flex-col"
    : "flex flex-col gap-4 p-5 rounded-2xl border glass-panel"}
>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    data-testid="profile-sticky-header"
    data-sheet-handle={embedded ? "true" : undefined}
    onclick={(e) => {
      if (!embedded) return;
      if ((e.target as HTMLElement | null)?.closest("button, a")) return;
      internalScrollEl?.scrollTo({ top: 0, behavior: "smooth" });
    }}
    title={embedded ? "Scroll to top" : undefined}
    class={embedded
      ? "shrink-0 flex flex-row gap-2.5 justify-between items-center px-4 pt-1.5 md:pt-3.5 pb-3 border-b border-slate-700/55 cursor-pointer select-none"
      : "flex flex-row gap-2.5 justify-between items-start min-h-[48px] select-none"}
  >
    <div class="flex flex-row gap-2.5 items-center min-w-0">
      {#if onBack}
        <button
          type="button"
          data-testid="card-back-btn"
          onclick={onBack}
          aria-label="Go back"
          title="Back"
          class="inline-flex items-center justify-center w-8 h-8 -ml-1 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path
              fill-rule="evenodd"
              d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
              clip-rule="evenodd"
            />
          </svg>
        </button>
      {/if}
      <button
        type="button"
        data-testid={headerPicture ? "profile-avatar-button" : undefined}
        disabled={!headerPicture}
        aria-label={headerPicture ? "View profile photo" : undefined}
        title={headerPicture ? "View profile photo" : undefined}
        onclick={() => {
          if (!headerPicture) return;
          handleOpenMedia(
            [
              {
                kind: "image",
                url: headerPicture,
                alt: headerName || "Profile photo",
              },
            ],
            0
          );
        }}
        class={`rounded-full p-0 border-0 bg-transparent shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400 ${
          headerPicture ? "cursor-zoom-in" : "cursor-default"
        }`}
      >
        <Avatar
          width={48}
          pubKey={cardPubKey}
          name={headerName || undefined}
          nip05={headerNip05}
          picture={headerPicture}
          distance={effectiveDistance}
          followedByFriendsCount={effectiveFollowedByFriendsCount}
          lookupIfMissing={displaySummary !== null}
          loading="eager"
        />
      </button>
      <div class="min-w-0">
        <div class="text-base sm:text-lg truncate min-h-[28px] leading-7">
          {#if hasKnownIdentity || summaryMatchesUser}
            <UserName
              pubKey={cardPubKey}
              name={headerName || undefined}
              nip05={headerNip05}
              realClassName="font-semibold text-slate-100"
              placeholderClassName="italic font-normal text-slate-400"
              showTitle={true}
              lookupIfMissing={displaySummary !== null}
            />
          {:else}
            <span
              class="delayed-loading inline-block h-4 w-32 rounded bg-slate-800/75 align-middle"
              aria-hidden="true"
            ></span>
          {/if}
        </div>
      </div>
    </div>
    {#if onClose}
      <div class="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onclick={onClose}
          class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
          aria-label="Close profile"
          title="Close (Esc)"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path
              d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z"
            />
          </svg>
        </button>
      </div>
    {/if}
  </div>

  <div
    bind:this={internalScrollEl}
    data-testid="profile-scroll-body"
    class={embedded
      ? "flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-4 py-3 flex flex-col gap-3"
      : "flex flex-col gap-4"}
  >
    <div class="flex flex-col gap-1.5 select-none">
      <div class="flex items-center gap-2 flex-wrap">
        {#if showFollowButton}
          <button
            type="button"
            data-testid="profile-follow-btn"
            onmouseenter={() => {
              followHovered = true;
            }}
            onmouseleave={() => {
              followHovered = false;
            }}
            onclick={() => {
              followHovered = false;
              onToggleFollow?.(cardPubKey, !isSignedInFollowing);
            }}
            class={`inline-flex items-center justify-center gap-1.5 min-w-[92px] px-3.5 py-1.5 rounded-full border text-xs font-semibold transition-colors cursor-pointer ${
              isSignedInFollowing
                ? followHovered
                  ? "bg-rose-500/25 border-rose-400/60 text-rose-100"
                  : "bg-slate-800/80 border-slate-500/70 text-slate-100"
                : "bg-violet-500/35 hover:bg-violet-500/45 border-violet-400/60 text-white"
            }`}
          >
            {isSignedInFollowing ? (followHovered ? "Unfollow" : "Following") : "Follow"}
          </button>
        {/if}

        {#if cardPubKey !== normalizedCurrentUser}
          <button
            type="button"
            disabled={knownZeroFollows}
            aria-disabled={!hasFollows ? "true" : undefined}
            class={`inline-flex items-center justify-center gap-1.5 min-w-[74px] px-3 py-1.5 rounded-full border text-xs font-semibold transition-colors ${
              !knownZeroFollows
                ? showFollowButton
                  ? "bg-slate-800/80 hover:bg-slate-700/90 border-slate-600/65 text-slate-100 cursor-pointer"
                  : "bg-violet-500/35 hover:bg-violet-500/45 border-violet-400/60 text-white cursor-pointer"
                : "bg-slate-800/45 border-slate-700/55 text-slate-400 opacity-60 cursor-not-allowed"
            }`}
            onclick={() => {
              if (hasFollows) viewAsSelectedUser();
            }}
            title={!knownZeroFollows
              ? "View graph from this user's perspective (also refreshes follow list)"
              : "No follow list found for this user"}
          >
            View as
          </button>
        {/if}

        <button
          type="button"
          data-testid="profile-center-btn"
          onclick={onCenterSelectedUser}
          title="Center graph on this user"
          class="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-full bg-slate-800/80 hover:bg-slate-700/90 border border-slate-600/65 text-xs font-semibold text-slate-100 transition-colors cursor-pointer"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 shrink-0" aria-hidden="true">
            <path
              fill-rule="evenodd"
              d="M10 2a.75.75 0 01.75.75v1.31a6.002 6.002 0 015.19 5.19h1.31a.75.75 0 010 1.5h-1.31a6.002 6.002 0 01-5.19 5.19v1.31a.75.75 0 01-1.5 0v-1.31a6.002 6.002 0 01-5.19-5.19H2.75a.75.75 0 010-1.5h1.31a6.002 6.002 0 015.19-5.19V2.75A.75.75 0 0110 2zm0 3.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zm0 2.5a2 2 0 100 4 2 2 0 000-4z"
              clip-rule="evenodd"
            />
          </svg>
          <span>Center</span>
        </button>

        <a
          href={`https://social.iris.to/${npub}`}
          data-testid="profile-open-iris-btn"
          title="Open profile on social.iris.to"
          class="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-full border border-slate-600/65 bg-slate-800/80 hover:bg-slate-700/90 text-xs font-semibold text-slate-100 transition-colors"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>Iris</span>
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            class="w-3.5 h-3.5 shrink-0"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M5.22 14.78a.75.75 0 001.06 0l7.22-7.22v5.69a.75.75 0 001.5 0v-7.5a.75.75 0 00-.75-.75h-7.5a.75.75 0 000 1.5h5.69l-7.22 7.22a.75.75 0 000 1.06z"
              clip-rule="evenodd"
            />
          </svg>
        </a>
      </div>
      {#if showFollowButton && followError}
        <div
          role="alert"
          class="rounded-xl bg-rose-500/15 border border-rose-400/40 px-2.5 py-1.5 text-[11px] text-rose-200"
        >
          {followError}
        </div>
      {/if}
    </div>

    <!-- Constant-height profile bio & website slot to eliminate layout shift across users -->
    <div data-testid="profile-about-box" class="flex flex-col gap-1">
      <div
        bind:this={aboutEl}
        class={`text-xs leading-[19px] text-slate-300/90 break-words [overflow-wrap:anywhere] transition-opacity duration-150 ${
          aboutCollapsed ? "opacity-100" : "opacity-0"
        } ${
          aboutExpanded
            ? "min-h-[57px] max-h-[240px] overflow-y-auto whitespace-pre-wrap pr-0.5"
            : "h-[57px] overflow-hidden line-clamp-3"
        }`}
      >
        {#if aboutSegments.length > 0}
          <NoteRichSegments segments={aboutSegments} compact={true} />
        {/if}
      </div>
      <div class="h-[18px] flex items-center justify-between gap-2 text-xs">
        <div class="min-w-0 truncate">
          {#if website}
            <a
              class="hover:underline text-violet-300"
              href={website}
              target="_blank"
              rel="noopener noreferrer"
            >
              {website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
            </a>
          {/if}
        </div>
        {#if aboutOverflows || aboutExpanded}
          <button
            type="button"
            data-testid="profile-about-toggle"
            onclick={() => {
              aboutExpanded = !aboutExpanded;
            }}
            class="shrink-0 text-[11px] font-medium text-violet-300 hover:text-violet-200 transition-colors cursor-pointer"
          >
            {aboutExpanded ? "Show less" : "Show more"}
          </button>
        {/if}
      </div>
    </div>

    <!-- Always reserve the 24px relationship & distance badge slot so Tip/Share/Copy never shift -->
    <div class="flex flex-row flex-wrap gap-1.5 items-center min-h-[24px] select-none">
      {#if effectiveDistance !== undefined}
        {@const profileDistanceLabel = formatProfileDistanceLabel(
          effectiveDistance,
          effectiveFollowedByFriendsCount,
          viewingAsSignedIn
        )}
        {#if profileDistanceLabel}
          <div
            data-testid="profile-distance-badge"
            class="inline-flex items-center gap-1.5 text-xs text-slate-200"
          >
            <Badge
              distance={effectiveDistance}
              followedByFriendsCount={effectiveFollowedByFriendsCount}
              size={15}
            />
            <span>{profileDistanceLabel}</span>
          </div>
        {:else if effectiveDistance < 1000}
          <div
            data-testid="profile-distance-badge"
            class="px-2.5 py-0.5 rounded-full bg-slate-800/65 border border-slate-700/70 text-[11px] text-slate-200"
          >
            Distance: <b class="text-white">{effectiveDistance}°</b>
          </div>
        {:else}
          <div
            data-testid="profile-distance-badge"
            class="px-2.5 py-0.5 rounded-full bg-slate-800/55 border border-slate-700/60 text-[11px] text-slate-400"
          >
            Outside follow graph
          </div>
        {/if}
      {/if}

      {#if !viewingAsSignedIn && normalizedSignedIn && cardPubKey !== normalizedSignedIn && isSignedInFollowing}
        <div
          class="px-2.5 py-0.5 rounded-full bg-sky-500/20 border border-sky-400/45 text-[11px] font-medium text-sky-200"
        >
          → You follow
        </div>
      {/if}

      {#if displaySummary}
        {#if viewingAsSignedIn && displaySummary.pubKey !== normalizedCurrentUser && displaySummary.isFollowingRoot}
          <div
            class="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/45 text-[11px] font-medium text-amber-200"
          >
            ← Follows you
          </div>
        {/if}

        {#if $appSettings.showMutes}
          {#if displaySummary.isMutedByRoot}
            <div
              class="px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/45 text-[11px] font-medium text-rose-200"
            >
              Muted by you
            </div>
          {:else if displaySummary.isOvermuted}
            <div
              class="px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/45 text-[11px] font-medium text-rose-200"
            >
              Overmuted
            </div>
          {/if}
          {#if displaySummary.mutedByCount > 0}
            <div
              data-testid="profile-muted-by-badge"
              class="px-2.5 py-0.5 rounded-full bg-slate-800/55 border border-slate-700/60 text-[11px] text-slate-400"
            >
              Muted by {displaySummary.mutedByCount.toLocaleString()}
            </div>
          {/if}
          {#if displaySummary.mutedByFriendsCount > 0}
            <div
              class="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/45 text-[11px] text-amber-200"
            >
              Muted by {displaySummary.mutedByFriendsCount} of your follows
            </div>
          {/if}
        {/if}
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-2 select-none">
      <button
        type="button"
        data-testid="profile-tip-btn"
        onclick={() =>
          handleOpenZap({
            recipientPubKey: cardPubKey,
            recipientName: displaySummary?.profile.name,
            recipientNip05: displaySummary?.profile.nip05,
            recipientPicture: displaySummary?.profile.picture,
            recipientDistance: displaySummary?.distance,
            recipientMutualCount: displaySummary?.followedByFriendsCount,
          })}
        title="Send a Lightning tip"
        class="inline-flex items-center justify-center gap-1 px-2.5 py-1 rounded-full glass-btn text-xs font-medium text-amber-200 hover:text-amber-100 cursor-pointer"
      >
        <svg
          viewBox="0 0 16 17"
          fill="currentColor"
          class="w-3.5 h-3.5 text-amber-400 shrink-0"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            clip-rule="evenodd"
            d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
          />
        </svg>
        <span>Tip</span>
      </button>
      <button
        bind:this={shareTriggerEl}
        type="button"
        data-testid="profile-share-btn"
        onclick={() => {
          if (canNativeShare) {
            shareMenuOpen = !shareMenuOpen;
          } else {
            void copyProfileLink();
          }
        }}
        aria-expanded={canNativeShare ? shareMenuOpen : undefined}
        title={canNativeShare ? "Share profile" : `Copy link (${shareUrl})`}
        class="inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-full glass-btn text-xs font-medium cursor-pointer"
      >
        {#if linkCopied}
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            class="w-3.5 h-3.5 text-emerald-400 shrink-0"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z"
              clip-rule="evenodd"
            />
          </svg>
        {:else}
          <svg
            viewBox="0 0 24 24"
            fill="currentColor"
            class="w-3.5 h-3.5 opacity-80 shrink-0"
            aria-hidden="true"
          >
            <path
              d="M12 2.58582L18.2071 8.79292L16.7929 10.2071L13 6.41424V16H11V6.41424L7.20711 10.2071L5.79289 8.79292L12 2.58582ZM3 18V14H5V18C5 18.5523 5.44772 19 6 19H18C18.5523 19 19 18.5523 19 18V14H21V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18Z"
            />
          </svg>
        {/if}
        <span class="inline-grid">
          <span class={`col-start-1 row-start-1 ${linkCopied ? "invisible" : ""}`}>Share</span>
          <span class={`col-start-1 row-start-1 text-center ${linkCopied ? "" : "invisible"}`}>
            Copied
          </span>
        </span>
      </button>
      <button
        type="button"
        onclick={copyNpub}
        title={`Copy ${npub}`}
        class="inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-full glass-btn text-xs font-medium cursor-pointer"
      >
        <span class="inline-grid">
          <span class={`col-start-1 row-start-1 ${copied ? "invisible" : ""}`}>Copy ID</span>
          <span class={`col-start-1 row-start-1 text-center ${copied ? "" : "invisible"}`}>
            Copied
          </span>
        </span>
        {#if copied}
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            class="w-3.5 h-3.5 text-emerald-400 shrink-0"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z"
              clip-rule="evenodd"
            />
          </svg>
        {:else}
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            class="w-3.5 h-3.5 opacity-65 shrink-0"
            aria-hidden="true"
          >
            <path d="M7 3.5A1.5 1.5 0 018.5 2h6A1.5 1.5 0 0116 3.5v8a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 017 11.5v-8z" />
            <path
              d="M4.5 6A1.5 1.5 0 003 7.5v8A1.5 1.5 0 004.5 17h6a1.5 1.5 0 001.5-1.5V14h-1.5v1.5h-6v-8H6V6H4.5z"
            />
          </svg>
        {/if}
      </button>
    </div>

    <!-- Connections / Graph by follow distance strips with unified Shuffle (constant outer frame) -->
    <div class="flex flex-col gap-2.5 pt-1.5 border-t border-slate-800/75 select-none">
      <div class="flex items-center justify-between gap-2 min-h-[22px]">
        <span class="uppercase text-[11px] text-slate-400 font-semibold tracking-wider">
          {isViewingAsUser ? "Graph by follow distance" : "Connections"}
        </span>
        {#if canShuffle}
          <button
            type="button"
            data-testid="profile-shuffle-btn"
            onclick={handleShuffle}
            title="Shuffle lists"
            class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-800/65 hover:bg-slate-700/80 border border-slate-600/50 text-[11px] font-medium text-slate-200 hover:text-white transition-colors cursor-pointer"
          >
            <svg
              viewBox="0 0 24 24"
              fill="currentColor"
              class="w-3 h-3 opacity-85 shrink-0"
              aria-hidden="true"
            >
              <path
                d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"
              />
            </svg>
            <span>Shuffle</span>
          </button>
        {/if}
      </div>

      {#if showDistanceGraph}
        <div data-testid="profile-distance-section" class="flex flex-col gap-2.5">
          {#each primaryDistanceBuckets as b (b.andAbove ? `${b.distance}+` : b.distance)}
            <DistanceAvatarStrip
              distance={b.distance}
              andAbove={b.andAbove}
              count={b.count}
              pubKey={cardPubKey}
              layoutVersion={stripLayoutVersion}
              shuffleSeed={b.distance === 1 && !b.andAbove ? followingShuffleSeed : shuffleSeed}
              {ready}
              {active}
            />
          {/each}
          {#if moreDegreesExpanded}
            {#each extraDistanceBuckets as b (b.andAbove ? `${b.distance}+` : b.distance)}
              <DistanceAvatarStrip
                distance={b.distance}
                andAbove={b.andAbove}
                count={b.count}
                pubKey={cardPubKey}
                layoutVersion={stripLayoutVersion}
                shuffleSeed={b.distance === 1 && !b.andAbove ? followingShuffleSeed : shuffleSeed}
                {ready}
                {active}
              />
            {/each}
          {/if}
          {#if extraDistanceBuckets.length > 0}
            <button
              type="button"
              data-testid="profile-more-degrees-toggle"
              aria-expanded={moreDegreesExpanded}
              onclick={() => {
                moreDegreesExpanded = !moreDegreesExpanded;
              }}
              class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-slate-800/45 hover:bg-slate-800/75 border border-slate-700/50 text-xs text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              <span class="font-medium">
                {moreDegreesExpanded
                  ? "Show fewer degrees"
                  : `More degrees (${extraDegreesRange})`}
              </span>
              <span class="inline-flex items-center gap-1.5 text-slate-400 tabular-nums shrink-0">
                {#if !moreDegreesExpanded}
                  <span>{extraDegreesCount.toLocaleString()}</span>
                {/if}
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  class={`w-3.5 h-3.5 transition-transform duration-150 ${
                    moreDegreesExpanded ? "rotate-180" : ""
                  }`}
                  aria-hidden="true"
                >
                  <path
                    fill-rule="evenodd"
                    d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                    clip-rule="evenodd"
                  />
                </svg>
              </span>
            </button>
          {/if}
        </div>
      {:else if canRenderConnectionsStrips && !isViewingAsUser}
        <FollowAvatarStrip
          testId="profile-following-strip"
          pubKey={cardPubKey}
          relation="following"
          label="Following"
          totalCount={effectiveFollowingCount ?? 0}
          layoutVersion={stripLayoutVersion}
          shuffleSeed={followingShuffleSeed}
          {ready}
          {active}
        />
      {:else if !isViewingAsUser}
        <div
          data-testid="profile-connections-loading"
          class="flex flex-col gap-2.5 min-h-[154px]"
          aria-hidden="true"
        >
          <div class="delayed-loading flex flex-col gap-2.5">
            <div class="skeleton h-[72px] w-full rounded-xl"></div>
            <div class="skeleton h-[72px] w-full rounded-xl"></div>
          </div>
        </div>
      {/if}

      {#if canRenderConnectionsStrips}
        <div
          class={showDistanceGraph
            ? "flex flex-col gap-2.5 pt-2.5 border-t border-slate-800/70"
            : "flex flex-col gap-2.5"}
        >
          <FollowAvatarStrip
            testId="profile-followers-strip"
            pubKey={cardPubKey}
            relation="followers"
            label="Known followers"
            totalCount={effectiveFollowerCount ?? 0}
            layoutVersion={stripLayoutVersion}
            {shuffleSeed}
            {ready}
            {active}
          />
          {#if displaySummary && $appSettings.showMutes}
            <FollowAvatarStrip
              testId="profile-mute-list-strip"
              pubKey={displaySummary.pubKey}
              relation="muted"
              label="Mute list"
              totalCount={displaySummary.mutedCount}
              layoutVersion={stripLayoutVersion}
              {shuffleSeed}
              {ready}
              {active}
            />
            <FollowAvatarStrip
              testId="profile-muted-by-strip"
              pubKey={displaySummary.pubKey}
              relation="mutedBy"
              label="Muted by"
              totalCount={displaySummary.mutedByCount}
              layoutVersion={stripLayoutVersion}
              {shuffleSeed}
              {ready}
              {active}
            />
          {/if}
        </div>
      {:else if isViewingAsUser && showDistanceGraph}
        <div
          class="flex flex-col gap-2.5 pt-2.5 border-t border-slate-800/70 min-h-[82px]"
          aria-hidden="true"
        ></div>
      {:else if isViewingAsUser && !showDistanceGraph}
        <div
          data-testid="profile-connections-loading"
          class="flex flex-col gap-2.5 min-h-[154px]"
          aria-hidden="true"
        >
          <div class="delayed-loading flex flex-col gap-2.5">
            <div class="skeleton h-[72px] w-full rounded-xl"></div>
            <div class="skeleton h-[72px] w-full rounded-xl"></div>
          </div>
        </div>
      {/if}
    </div>

    <UserPostsFeed
      pubKey={cardPubKey}
      {active}
      author={feedAuthor}
      {focusedPost}
      viewerPubKey={signedInPubKey ?? currentUser}
      {signedInPubKey}
      {canWrite}
      {onLikePost}
      {onRepostPost}
      {onReplyPost}
      onOpenMedia={handleOpenMedia}
      onOpenZap={handleOpenZap}
      {onOpenThread}
      {lastPaidZap}
      {onRequireSignIn}
    />
  </div>

  <MediaModal
    open={mediaModal !== null}
    items={mediaModal?.items ?? []}
    index={mediaModal?.index ?? 0}
    onClose={handleCloseMedia}
    onIndexChange={handleMediaIndexChange}
  />

  <ZapModal
    open={zapTarget !== null}
    target={zapTarget}
    onClose={handleCloseZap}
    onPaid={handleZapPaid}
  />

  {#if shareMenuOpen && canNativeShare}
    <div
      use:portal
      bind:this={shareMenuEl}
      role="menu"
      aria-label="Share profile"
      data-testid="profile-share-menu"
      style:top={`${shareMenuPos.top}px`}
      style:left={`${shareMenuPos.left}px`}
      style:min-width="148px"
      class="fixed z-50 rounded-2xl border glass-popover p-1.5 flex flex-col gap-0.5 text-slate-100 select-none"
    >
      <button
        type="button"
        role="menuitem"
        data-testid="profile-share-copy-link"
        onclick={() => void copyProfileLink()}
        class="w-full px-3 py-2 rounded-xl text-xs font-medium text-left text-slate-200 hover:bg-slate-800/75 hover:text-white transition-colors cursor-pointer"
      >
        Copy link
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="profile-share-native"
        onclick={() => void handleNativeShare()}
        class="w-full px-3 py-2 rounded-xl text-xs font-medium text-left text-slate-200 hover:bg-slate-800/75 hover:text-white transition-colors cursor-pointer"
      >
        Share via…
      </button>
    </div>
  {/if}
</div>
