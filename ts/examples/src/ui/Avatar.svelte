<script lang="ts">
  import Minidenticon from "@iris/svelte-ui/Minidenticon.svelte";
  import ProxyImg from "./ProxyImg.svelte";
  import Badge from "./Badge.svelte";
  import { useLiveProfile } from "../utils/liveProfile.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import {
    getCachedProxyUrl,
    isProxyUrlLoaded,
    normalizeAvatarProxyWidth,
  } from "../utils/proxyUrlCache";

  interface Props {
    width?: number;
    pubKey: string;
    name?: string;
    nip05?: string;
    picture?: string;
    distance?: number;
    followedByFriendsCount?: number;
    showBadge?: boolean;
    showTooltip?: boolean;
    lookupIfMissing?: boolean;
    highlightInGraph?: boolean;
    loading?: "lazy" | "eager";
  }

  let {
    width = 44,
    pubKey,
    name = undefined,
    nip05 = undefined,
    picture = undefined,
    distance = undefined,
    followedByFriendsCount = undefined,
    showBadge = true,
    showTooltip = true,
    lookupIfMissing = true,
    highlightInGraph = true,
    loading = "lazy",
  }: Props = $props();

  const normalizedPk = $derived(pubKey.toLowerCase());
  const proxyWidth = $derived(normalizeAvatarProxyWidth(width));
  const liveProfile = useLiveProfile(() => ({ pubKey, name, nip05, picture, lookupIfMissing }));

  let loadedFor = $state<{ pk: string; src: string } | null>(null);
  let failedFor = $state<{ pk: string; src: string } | null>(null);
  let settledFor = $state<{ pk: string; src: string } | null>(null);

  const effectivePicture = $derived(liveProfile.picture);
  const cachedResolvedUrl = $derived(
    effectivePicture ? getCachedProxyUrl(effectivePicture, proxyWidth, true) : undefined
  );
  const isAlreadyLoaded = $derived(
    Boolean(effectivePicture) &&
      ((loadedFor?.pk === normalizedPk && loadedFor.src === effectivePicture) ||
        isProxyUrlLoaded(cachedResolvedUrl))
  );
  const isFailed = $derived(
    Boolean(effectivePicture) &&
      failedFor?.pk === normalizedPk &&
      failedFor.src === effectivePicture
  );
  // If a user's avatar URL changes live on the same pubKey, keep showing their previous loaded
  // photo underneath while the new URL finishes loading so the avatar never flashes Minidenticon.
  const fallbackLoadedPicture = $derived(
    settledFor?.pk === normalizedPk &&
      settledFor.src !== effectivePicture &&
      !isAlreadyLoaded
      ? settledFor.src
      : null
  );

  const tooltip = $derived(
    showTooltip
      ? distance !== undefined && distance < 1000
        ? `${liveProfile.resolved.text} (${distance}°)`
        : liveProfile.resolved.text
      : ""
  );

  $effect(() => {
    const pk = pubKey;
    const hi = highlightInGraph;
    if (!hi) return;
    return () => clearHoveredGraphUser(pk);
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="aspect-square rounded-full bg-slate-800/80 flex items-center justify-center select-none relative shrink-0"
  style={`width:${width}px;height:${width}px`}
  onmouseenter={highlightInGraph ? () => setHoveredGraphUser(pubKey) : undefined}
  onmouseleave={highlightInGraph ? () => clearHoveredGraphUser(pubKey) : undefined}
>
  {#if showBadge && distance !== undefined && distance <= 2}
    <Badge
      {distance}
      {followedByFriendsCount}
      size={16}
      className="absolute top-0 right-0 z-10 translate-x-1/4 -translate-y-1/4"
    />
  {/if}
  <div
    class="w-full h-full rounded-full overflow-hidden aspect-square relative"
    title={tooltip || undefined}
  >
    <Minidenticon seed={pubKey} size={width} class="w-full h-full" />
    {#if fallbackLoadedPicture}
      <ProxyImg
        width={proxyWidth}
        square={true}
        src={fallbackLoadedPicture}
        loading="eager"
        decoding="sync"
        alt=""
        className="absolute inset-0 w-full h-full object-cover opacity-100 pointer-events-none"
        hideBroken={true}
      />
    {/if}
    {#if effectivePicture && !isFailed}
      <ProxyImg
        width={proxyWidth}
        square={true}
        src={effectivePicture}
        loading={isAlreadyLoaded ? "eager" : loading}
        decoding={isAlreadyLoaded ? "sync" : "async"}
        alt=""
        className={`absolute inset-0 w-full h-full object-cover ${
          isAlreadyLoaded
            ? "opacity-100"
            : "opacity-0 pointer-events-none transition-opacity duration-150"
        }`}
        onLoad={() => {
          loadedFor = { pk: normalizedPk, src: effectivePicture };
          settledFor = { pk: normalizedPk, src: effectivePicture };
        }}
        onError={() => {
          failedFor = { pk: normalizedPk, src: effectivePicture };
        }}
        hideBroken={true}
      />
    {/if}
  </div>
</div>
