<script lang="ts" module>
  export type MenuPage = "root" | "account" | "network" | "graph" | "data" | "about";

  export const MENU_PAGE_TITLES: Record<Exclude<MenuPage, "root">, string> = {
    account: "Account",
    network: "Network & Relays",
    graph: "Social Graph",
    data: "Data",
    about: "About",
  };
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import type { AuthSnapshot, GraphAccount } from "../utils/auth";
  import { resolveDisplayName } from "../utils/coolName";
  import { appSettings, liveNetworkState } from "../utils/stores";
  import type { GraphStatusSnapshot } from "../worker/protocol";
  import type { SignInModalMode } from "../ui/SignInModal.svelte";
  import AboutPanel from "./AboutPanel.svelte";
  import SettingsPanel from "./SettingsPanel.svelte";
  import Stats from "./Stats.svelte";

  interface Props {
    menuPage: MenuPage;
    auth: AuthSnapshot;
    status: GraphStatusSnapshot;
    isHomeRoot: boolean;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    onNavigateMenuPage: (next: MenuPage) => void;
    onClose: () => void;
    onSelectUser: (pubkey: string) => void;
    onOpenSignIn: (mode?: SignInModalMode) => void;
    onSwitchAccount: (account: GraphAccount) => void;
    onSignOut: (account: GraphAccount) => void;
    onResetToDefault: () => void;
  }

  let {
    menuPage,
    auth,
    status,
    isHomeRoot,
    onScrollEl = undefined,
    onNavigateMenuPage,
    onClose,
    onSelectUser,
    onOpenSignIn,
    onSwitchAccount,
    onSignOut,
    onResetToDefault,
  }: Props = $props();

  let scrollEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const el = scrollEl;
    const cb = onScrollEl;
    untrack(() => cb?.(el));
    return () => {
      untrack(() => cb?.(null));
    };
  });

  const signedInAccount = $derived(auth.activeAccount);
  const connectedRelaysCount = $derived(
    Object.values($liveNetworkState.relayStates).filter((s) => s === "connected").length
  );
  const activeRelaysCount = $derived(
    $appSettings.relays.length - $appSettings.disabledRelays.length
  );
</script>

<!-- Side menu with subpage navigation -->
<div
  data-sheet-handle="true"
  class="shrink-0 flex items-center justify-between gap-2 px-4 pt-1.5 md:pt-3.5 pb-2.5 border-b border-slate-700/55 select-none"
>
  {#if menuPage === "root"}
    <div class="flex items-center gap-2.5 min-w-0">
      <img
        src={`${import.meta.env.BASE_URL}icon-192.png`}
        alt=""
        width={24}
        height={24}
        class="w-6 h-6 rounded-lg shadow-sm shrink-0"
      />
      <span class="text-sm font-semibold text-white truncate">Nostr Social Graph</span>
    </div>
  {:else}
    <div class="flex items-center gap-1.5 min-w-0">
      <button
        type="button"
        data-testid="menu-back"
        onclick={() => onNavigateMenuPage("root")}
        class="inline-flex items-center justify-center w-8 h-8 -ml-1.5 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/75 transition-colors cursor-pointer shrink-0"
        aria-label="Back to menu"
        title="Back to menu"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>
      <span class="text-sm font-semibold text-white truncate">
        {MENU_PAGE_TITLES[menuPage]}
      </span>
      {#if menuPage === "data" && status.loading}
        <span class="loading loading-spinner loading-xs text-violet-400 shrink-0"></span>
      {/if}
    </div>
  {/if}
  <button
    type="button"
    onclick={onClose}
    class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
    aria-label="Close menu"
    title="Close (Esc)"
  >
    <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
      <path
        d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z"
      />
    </svg>
  </button>
</div>

<div
  bind:this={scrollEl}
  class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 flex flex-col gap-4"
>
  {#if menuPage === "root"}
    <nav
      aria-label="Menu sections"
      class="rounded-2xl glass-card divide-y divide-slate-800/75 overflow-hidden select-none"
    >
      <button
        type="button"
        data-testid="menu-item-account"
        onclick={() => onNavigateMenuPage("account")}
        class="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
      >
        <span class="flex items-center gap-3 min-w-0">
          <span
            class="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
              <path
                d="M10 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3.465 14.493a1.23 1.23 0 0 0 .41 1.412A9.957 9.957 0 0 0 10 18c2.31 0 4.438-.784 6.131-2.1.43-.333.604-.903.408-1.41a7.002 7.002 0 0 0-13.074.003Z"
              />
            </svg>
          </span>
          <span class="min-w-0">
            <span class="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
              Account
            </span>
            <span class="block text-[11px] text-slate-400 truncate mt-0.5">
              {signedInAccount
                ? signedInAccount.name || resolveDisplayName(undefined, signedInAccount.pubkey).text
                : "Sign in with Nostr"}
            </span>
          </span>
        </span>
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          class="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>

      <button
        type="button"
        data-testid="menu-item-network"
        onclick={() => onNavigateMenuPage("network")}
        class="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
      >
        <span class="flex items-center gap-3 min-w-0">
          <span
            class="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
              <path
                fill-rule="evenodd"
                d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM4.332 8.027a6.012 6.012 0 0 1 1.912-2.706C6.512 5.73 6.974 6 7.5 6A1.5 1.5 0 0 1 9 7.5V8a2 2 0 0 0 4 0 2 2 0 0 1 1.523-1.943A5.977 5.977 0 0 1 16 10c0 .34-.028.675-.083 1H15a2 2 0 0 0-2 2v2.197A5.973 5.973 0 0 1 10 16v-2a2 2 0 0 0-2-2 2 2 0 0 1-2-2 2 2 0 0 0-1.668-1.973Z"
                clip-rule="evenodd"
              />
            </svg>
          </span>
          <span class="min-w-0">
            <span class="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
              Network &amp; Relays
            </span>
            <span class="block text-[11px] text-slate-400 truncate mt-0.5">
              {$liveNetworkState.active
                ? `${connectedRelaysCount} connected relays${$appSettings.enableP2P ? ` · ${$liveNetworkState.peerCount} P2P` : ""}`
                : `${activeRelaysCount} relays & peer network`}
            </span>
          </span>
        </span>
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          class="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>

      <button
        type="button"
        data-testid="menu-item-graph"
        onclick={() => onNavigateMenuPage("graph")}
        class="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
      >
        <span class="flex items-center gap-3 min-w-0">
          <span
            class="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
              <path
                d="M13 4.5a2.5 2.5 0 1 1 .702 1.737L6.97 9.604a2.518 2.518 0 0 1 0 .792l6.733 3.367a2.5 2.5 0 1 1-.671 1.341l-6.733-3.367a2.5 2.5 0 1 1 0-3.475l6.733-3.366A2.52 2.52 0 0 1 13 4.5Z"
              />
            </svg>
          </span>
          <span class="min-w-0">
            <span class="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
              Social Graph
            </span>
            <span class="block text-[11px] text-slate-400 truncate mt-0.5">
              Avatars, mutes &amp; rankings
            </span>
          </span>
        </span>
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          class="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>

      <button
        type="button"
        data-testid="menu-item-data"
        onclick={() => onNavigateMenuPage("data")}
        class="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
      >
        <span class="flex items-center gap-3 min-w-0">
          <span
            class="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
              <path d="M10 2C5.86 2 3 3.34 3 5v2c0 1.66 2.86 3 7 3s7-1.34 7-3V5c0-1.66-2.86-3-7-3Z" />
              <path
                d="M3 9.76V12c0 1.66 2.86 3 7 3s7-1.34 7-3V9.76c-1.62 1.08-4.18 1.74-7 1.74s-5.38-.66-7-1.74Z"
              />
              <path
                d="M3 14.76V16c0 1.66 2.86 3 7 3s7-1.34 7-3v-1.24c-1.62 1.08-4.18 1.74-7 1.74s-5.38-.66-7-1.74Z"
              />
            </svg>
          </span>
          <span class="min-w-0">
            <span class="flex items-center gap-2 text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
              <span>Data</span>
              {#if status.loading}
                <span class="loading loading-spinner loading-xs text-violet-400"></span>
              {/if}
            </span>
            <span class="block text-[11px] text-slate-400 truncate mt-0.5">
              {status.ready
                ? `${status.stats.users.toLocaleString()} users · ${status.stats.follows.toLocaleString()} follows`
                : status.progressStage || "Dataset presets & .bin import"}
            </span>
          </span>
        </span>
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          class="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>

      <button
        type="button"
        data-testid="menu-item-about"
        onclick={() => onNavigateMenuPage("about")}
        class="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-slate-800/45 transition-colors cursor-pointer group"
      >
        <span class="flex items-center gap-3 min-w-0">
          <span
            class="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
              <path
                fill-rule="evenodd"
                d="M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-7-4a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM9 9a.75.75 0 0 0 0 1.5h.253a.25.25 0 0 1 .244.304l-.459 2.066A1.75 1.75 0 0 0 10.747 15H11a.75.75 0 0 0 0-1.5h-.253a.25.25 0 0 1-.244-.304l.459-2.066A1.75 1.75 0 0 0 9.253 9H9Z"
                clip-rule="evenodd"
              />
            </svg>
          </span>
          <span class="min-w-0">
            <span class="block text-sm font-semibold text-slate-100 group-hover:text-white leading-tight">
              About
            </span>
            <span class="block text-[11px] text-slate-400 truncate mt-0.5">
              Web of trust, repos &amp; stack.iris.to
            </span>
          </span>
        </span>
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          class="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>
    </nav>
  {:else if menuPage === "account" || menuPage === "network" || menuPage === "graph"}
    <SettingsPanel
      {auth}
      {status}
      section={menuPage}
      {onSelectUser}
      {onOpenSignIn}
      {onSwitchAccount}
      {onSignOut}
      {onResetToDefault}
      {isHomeRoot}
    />
  {:else if menuPage === "data"}
    <Stats {status} embedded={true} />
  {:else}
    <AboutPanel />
  {/if}
</div>
