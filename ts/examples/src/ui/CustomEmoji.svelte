<script lang="ts">
  import ProxyImg from "./ProxyImg.svelte";

  interface Props {
    shortcode: string;
    url: string;
    size?: number;
    className?: string;
  }

  let { shortcode, url, size = 16, className = "" }: Props = $props();

  let failedSrc = $state<string | null>(null);
  const label = $derived(`:${shortcode}:`);
</script>

{#if failedSrc === url}
  <span
    data-testid="custom-emoji-fallback"
    role="img"
    aria-label={label}
    title={label}
    class={`inline-block max-w-[4.5rem] truncate text-[10px] leading-none text-slate-300 ${className}`.trim()}
  >
    {label}
  </span>
{:else}
  <span
    data-testid="custom-emoji"
    data-shortcode={shortcode}
    title={label}
    style={`width:${size}px;height:${size}px`}
    class={`inline-flex items-center justify-center shrink-0 align-middle ${className}`.trim()}
  >
    <ProxyImg
      src={url}
      width={Math.max(24, size * 2)}
      square={false}
      alt={label}
      className="w-full h-full object-contain block"
      onError={() => {
        failedSrc = url;
      }}
    />
  </span>
{/if}
