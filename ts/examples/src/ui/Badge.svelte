<script lang="ts">
  import SocialDistanceBadge from "@iris/svelte-ui/SocialDistanceBadge.svelte";

  interface Props {
    distance?: number;
    followedByFriendsCount?: number;
    size?: number;
    className?: string;
  }

  let {
    distance = 1000,
    followedByFriendsCount = 0,
    size = 16,
    className = "",
  }: Props = $props();

  const title = $derived.by(() => {
    if (distance === 0) return "Viewing as (distance 0)";
    if (distance === 1) return "Following (distance 1)";
    if (distance === 2) {
      return followedByFriendsCount > 0
        ? `Followed by ${followedByFriendsCount} of your follows`
        : "Followed by friends (distance 2)";
    }
    return "";
  });
</script>

{#if distance <= 2}
  <SocialDistanceBadge
    {distance}
    followedByFriends={followedByFriendsCount}
    {size}
    {title}
    class={`select-none ${className}`.trim()}
  />
{/if}
