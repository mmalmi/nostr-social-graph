<script lang="ts" generics="T extends string | number">
  import { portal } from "../utils/infiniteScroll";
  import {
    GLASS_PILL_BASE,
    GLASS_PILL_IDLE,
    GLASS_PILL_OPEN,
    type GlassSelectOption,
  } from "./glassControls";

  interface Props {
    ariaLabel: string;
    label?: string;
    title?: string;
    value: T;
    options: readonly GlassSelectOption<T>[];
    onChange: (value: T) => void;
    minMenuWidth?: number;
  }

  let {
    ariaLabel,
    label = undefined,
    title = undefined,
    value,
    options,
    onChange,
    minMenuWidth = 124,
  }: Props = $props();

  let open = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let menuTop = $state(0);
  let menuLeft = $state(0);
  let menuWidth = $state(124);

  const activeOption = $derived(options.find((opt) => opt.value === value) ?? options[0]);

  function updatePosition() {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const width = Math.max(minMenuWidth, Math.round(rect.width));
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    menuTop = Math.round(rect.bottom + 8);
    menuLeft = Math.max(8, Math.min(Math.round(rect.left), maxLeft));
    menuWidth = width;
  }

  $effect(() => {
    if (!open) return;
    updatePosition();

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if ((triggerEl && triggerEl.contains(target)) || (menuEl && menuEl.contains(target))) {
        return;
      }
      open = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        open = false;
        triggerEl?.focus();
      }
    };
    const onResizeOrScroll = () => updatePosition();

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
    };
  });
</script>

<button
  bind:this={triggerEl}
  type="button"
  aria-label={ariaLabel}
  aria-haspopup="listbox"
  aria-expanded={open}
  {title}
  onclick={() => {
    open = !open;
  }}
  class={`${GLASS_PILL_BASE} ${open ? GLASS_PILL_OPEN : GLASS_PILL_IDLE}`}
>
  {#if label}
    <span class="text-slate-400 font-normal">{label}</span>
  {/if}
  <span class="tabular-nums">{activeOption?.label ?? String(value)}</span>
  <svg
    viewBox="0 0 20 20"
    fill="currentColor"
    class={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform duration-150 ${
      open ? "rotate-180 text-violet-200" : ""
    }`}
    aria-hidden="true"
  >
    <path
      fill-rule="evenodd"
      d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
      clip-rule="evenodd"
    />
  </svg>
</button>

{#if open}
  <div
    use:portal
    bind:this={menuEl}
    role="listbox"
    aria-label={ariaLabel}
    style={`top:${menuTop}px;left:${menuLeft}px;min-width:${menuWidth}px`}
    class="fixed z-50 rounded-2xl border glass-popover p-1.5 flex flex-col gap-0.5 text-slate-100 select-none"
  >
    {#each options as opt (String(opt.value))}
      {@const selected = opt.value === value}
      <button
        type="button"
        role="option"
        aria-selected={selected}
        onclick={() => {
          onChange(opt.value);
          open = false;
        }}
        class={`flex items-center justify-between gap-3 w-full px-2.5 py-1.5 rounded-xl text-xs text-left transition-colors cursor-pointer ${
          selected
            ? "bg-violet-500/25 text-white font-semibold"
            : "text-slate-200 hover:bg-slate-800/80 hover:text-white font-medium"
        }`}
      >
        <span class="flex items-center gap-2 min-w-0">
          <span class="inline-flex items-center justify-center w-3.5 h-3.5 shrink-0">
            {#if selected}
              <svg
                viewBox="0 0 16 16"
                fill="currentColor"
                class="w-3.5 h-3.5 text-violet-300"
                aria-hidden="true"
              >
                <path
                  fill-rule="evenodd"
                  d="M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z"
                  clip-rule="evenodd"
                />
              </svg>
            {/if}
          </span>
          <span class="truncate">{opt.label}</span>
        </span>
        {#if opt.meta}
          <span class="text-[11px] text-slate-400 tabular-nums shrink-0">{opt.meta}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}
