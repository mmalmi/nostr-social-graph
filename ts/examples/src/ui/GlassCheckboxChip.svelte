<script lang="ts">
  import { GLASS_PILL_BASE, GLASS_PILL_IDLE } from "./glassControls";

  interface Props {
    label: string;
    checked: boolean;
    onToggle: () => void;
    title?: string;
  }

  let { label, checked, onToggle, title = undefined }: Props = $props();
</script>

<button
  type="button"
  role="checkbox"
  aria-checked={checked}
  onclick={onToggle}
  {title}
  class={`${GLASS_PILL_BASE} ${
    checked
      ? "glass-control glass-control-interactive text-slate-100 hover:text-white"
      : GLASS_PILL_IDLE
  }`}
>
  <span
    class={`inline-flex items-center justify-center w-3.5 h-3.5 rounded-[4px] border transition-colors shrink-0 ${
      checked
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
  <span>{label}</span>
</button>
