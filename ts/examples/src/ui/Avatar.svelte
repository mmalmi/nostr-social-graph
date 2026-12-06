<script lang="ts" module>
  const loadedImgUrls = new Set<string>();
  const MAX_LOADED_IMG_CACHE = 2000;

  function markImgLoaded(src: string): void {
    if (loadedImgUrls.size >= MAX_LOADED_IMG_CACHE) {
      const oldest = loadedImgUrls.values().next().value;
      if (oldest !== undefined) loadedImgUrls.delete(oldest);
    }
    loadedImgUrls.add(src);
  }
</script>

<script lang="ts">
  import Minidenticon from "@iris/svelte-ui/Minidenticon.svelte";
  import ProxyImg from "./ProxyImg.svelte";
  import Badge from "./Badge.svelte";
  import { useLiveProfile } from "../utils/liveProfile.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";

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
  }: Props = $props();

  const liveProfile = useLiveProfile(() => ({ pubKey, name, nip05, picture, lookupIfMissing }));

  let loadedSrc = $state<string | null>(null);
  let failedSrc = $state<string | null>(null);

  const effectivePicture = $derived(liveProfile.picture);
  const isLoaded = $derived(
    Boolean(effectivePicture) &&
      (loadedSrc === effectivePicture || loadedImgUrls.has(effectivePicture!))
  );
  const isFailed = $derived(Boolean(effectivePicture) && failedSrc === effectivePicture);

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
    {#if effectivePicture && !isFailed}
      {#key effectivePicture}
        <ProxyImg
          {width}
          square={true}
          src={effectivePicture}
          alt=""
          className={`absolute inset-0 w-full h-full object-cover ${
            isLoaded ? "opacity-100" : "opacity-0 pointer-events-none transition-opacity duration-150"
          }`}
          onLoad={() => {
            markImgLoaded(effectivePicture);
            loadedSrc = effectivePicture;
          }}
          onError={() => {
            failedSrc = effectivePicture;
          }}
          hideBroken={true}
        />
      {/key}
    {/if}
  </div>
</div>
