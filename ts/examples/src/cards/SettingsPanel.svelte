<script lang="ts" module>
  export type SettingsSection = "account" | "network" | "graph";
</script>

<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import {
    accountMethodLabel,
    authStore,
    canWriteAccount,
    type AuthSnapshot,
    type GraphAccount,
  } from "../utils/auth";
  import {
    getSharedLoginBackupUrl,
    getSharedLoginOrigin,
    isSharedLoginEnabled,
  } from "../utils/sharedLogin";
  import {
    CURRENCY_LABELS,
    EXCHANGE_RATE_CURRENCIES,
    type ExchangeRateCurrency,
  } from "../utils/exchangeRates";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import { routeLink, routerHref } from "../utils/router";
  import { settingsStore } from "../utils/settings";
  import { appSettings, liveNetworkState } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";
  import type { GraphStatusSnapshot, TopProfileItem, TopProfileRanking } from "../worker/protocol";
  import Avatar from "../ui/Avatar.svelte";
  import UserName from "../ui/UserName.svelte";

  const SECTION_BOX = "rounded-2xl glass-card divide-y divide-slate-800/75 overflow-hidden";
  const RANKING_GROUPS = [
    { key: "followed" as const, label: "Most followed profiles" },
    { key: "muted" as const, label: "Most muted profiles" },
  ];

  interface Props {
    auth: AuthSnapshot;
    status: GraphStatusSnapshot;
    section?: SettingsSection;
    onSelectUser: (pubkey: string) => void;
    onOpenSignIn: (mode?: "sign-in" | "create-profile" | "account") => void;
    onSwitchAccount: (account: GraphAccount) => void;
    onSignOut: (account: GraphAccount) => void;
    onResetToDefault: () => void;
    isHomeRoot: boolean;
  }

  let {
    auth,
    status,
    section = undefined,
    onSelectUser,
    onOpenSignIn,
    onSwitchAccount,
    onSignOut,
    onResetToDefault,
    isHomeRoot,
  }: Props = $props();

  let newRelay = $state("");
  let relayError = $state<string | null>(null);
  let recalcBusy = $state(false);
  let cacheMessage = $state<string | null>(null);
  let secretCopied = $state(false);
  let secretError = $state<string | null>(null);
  let topProfiles = $state<Partial<Record<TopProfileRanking, TopProfileItem[]>>>({});
  let loadingRanking = $state<Partial<Record<TopProfileRanking, boolean>>>({});

  const activeAccount = $derived(auth.activeAccount);
  const writable = $derived(canWriteAccount(activeAccount, auth.extensionPending));
  const otherAccounts = $derived(auth.accounts.filter((a) => a.pubkey !== activeAccount?.pubkey));
  const disabledSet = $derived(new Set($appSettings.disabledRelays));

  const p2pLabel = $derived(
    !$appSettings.enableP2P
      ? "Disabled"
      : !$liveNetworkState.active
        ? "Paused (enable Live to connect)"
        : $liveNetworkState.peerCount > 0
          ? `${$liveNetworkState.peerCount} connected ${$liveNetworkState.peerCount === 1 ? "peer" : "peers"}`
          : "Connecting to peers…"
  );

  const showAccount = $derived(!section || section === "account");
  const showNetwork = $derived(!section || section === "network");
  const showGraph = $derived(!section || section === "graph");

  async function handleCopySecret() {
    if (!activeAccount?.nsec) return;
    const res = await copyToClipboard(activeAccount.nsec);
    if (res === "copied") {
      secretCopied = true;
      secretError = null;
      setTimeout(() => {
        secretCopied = false;
      }, 1800);
    } else {
      secretError = "Copy failed. Try downloading the key file instead.";
    }
  }

  function handleDownloadSecret() {
    if (!activeAccount?.nsec) return;
    const blob = new Blob([`${activeAccount.nsec}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `nostr-key-${activeAccount.npub.slice(0, 16)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handleAddRelay(e?: SubmitEvent) {
    e?.preventDefault();
    const added = settingsStore.addRelay(newRelay);
    if (!added) {
      relayError = "Enter a valid wss:// relay address.";
      return;
    }
    relayError = null;
    newRelay = "";
  }

  async function handleRecalculate() {
    if (recalcBusy || !status.ready) return;
    recalcBusy = true;
    try {
      await graphClient.recalculateDistances();
    } finally {
      recalcBusy = false;
    }
  }

  async function handleClearCache() {
    await graphClient.clearCache();
    cacheMessage = "Browser graph cache cleared";
    setTimeout(() => {
      cacheMessage = null;
    }, 2500);
  }

  async function loadRanking(ranking: TopProfileRanking) {
    if (!status.ready || topProfiles[ranking] || loadingRanking[ranking]) return;
    loadingRanking = { ...loadingRanking, [ranking]: true };
    try {
      const items = await graphClient.getTopProfiles(ranking, 15);
      topProfiles = { ...topProfiles, [ranking]: items };
    } catch {
      // Ignore transient worker errors
    } finally {
      loadingRanking = { ...loadingRanking, [ranking]: false };
    }
  }
</script>

<div data-testid="settings-panel" class="flex flex-col gap-4 select-none">
  {#if showAccount}
    <div class="flex flex-col gap-1.5">
      {#if !section}
        <div class="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Account
        </div>
      {/if}
      <div class={SECTION_BOX}>
        {#if activeAccount}
          <div class="p-3 flex items-center justify-between gap-2.5">
            <button
              type="button"
              onclick={() => onSelectUser(activeAccount.pubkey)}
              onmouseenter={() => setHoveredGraphUser(activeAccount.pubkey)}
              onmouseleave={() => clearHoveredGraphUser(activeAccount.pubkey)}
              class="flex items-center gap-2.5 min-w-0 text-left group cursor-pointer"
              title="Open your profile"
            >
              <Avatar
                width={36}
                pubKey={activeAccount.pubkey}
                name={activeAccount.name}
                showBadge={false}
                showTooltip={false}
              />
              <div class="min-w-0">
                <div class="text-sm truncate group-hover:underline">
                  <UserName
                    pubKey={activeAccount.pubkey}
                    name={activeAccount.name}
                    realClassName="font-semibold text-slate-100"
                    placeholderClassName="italic text-slate-300"
                  />
                </div>
                <div class="flex items-center gap-1.5 text-[11px] text-slate-400">
                  <span>{accountMethodLabel(activeAccount.method)}</span>
                  <span>·</span>
                  <span class={writable ? "text-emerald-300" : "text-slate-400"}>
                    {writable ? "Can follow" : "Read-only"}
                  </span>
                </div>
              </div>
            </button>
            {#if !isHomeRoot}
              <button
                type="button"
                data-testid="settings-reset-view"
                onclick={onResetToDefault}
                class="px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer shrink-0"
              >
                Reset
              </button>
            {/if}
          </div>

          {#if activeAccount.nsec}
            <div class="px-3 py-2.5 flex flex-col gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-slate-200">Secret key</span>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid="settings-secret-copy"
                    onclick={() => void handleCopySecret()}
                    title="Copy secret key (nsec)"
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
                  >
                    {#if secretCopied}
                      <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true">
                        <path fill-rule="evenodd" d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z" clip-rule="evenodd" />
                      </svg>
                    {:else}
                      <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true">
                        <path d="M7 3.5A1.5 1.5 0 018.5 2h6A1.5 1.5 0 0116 3.5v8a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 017 11.5v-8z" />
                        <path d="M4.5 6A1.5 1.5 0 003 7.5v8A1.5 1.5 0 004.5 17h6a1.5 1.5 0 001.5-1.5V14h-1.5v1.5h-6v-8H6V6H4.5z" />
                      </svg>
                    {/if}
                    <span>{secretCopied ? "Copied" : "Copy"}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="settings-secret-download"
                    onclick={handleDownloadSecret}
                    title="Download secret key as .txt"
                    class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true">
                      <path d="M10.75 2.75a.75.75 0 00-1.5 0v8.614L6.295 8.235a.75.75 0 10-1.09 1.03l4.25 4.5a.75.75 0 001.09 0l4.25-4.5a.75.75 0 00-1.09-1.03l-2.955 3.129V2.75z" />
                      <path d="M3.5 12.75a.75.75 0 00-1.5 0v2.5A2.75 2.75 0 004.75 18h10.5A2.75 2.75 0 0018 15.25v-2.5a.75.75 0 00-1.5 0v2.5c0 .69-.56 1.25-1.25 1.25H4.75c-.69 0-1.25-.56-1.25-1.25v-2.5z" />
                    </svg>
                    <span>Download</span>
                  </button>
                </div>
              </div>
              {#if secretError}
                <div class="text-[11px] text-rose-300">{secretError}</div>
              {/if}
            </div>
          {:else if activeAccount.method === "shared" && isSharedLoginEnabled()}
            <div class="px-3 py-2.5 flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-slate-200">Iris Login key</span>
              <a
                href={getSharedLoginBackupUrl(activeAccount.npub, getSharedLoginOrigin())}
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
              >
                Backup
              </a>
            </div>
          {/if}

          {#if otherAccounts.length > 0}
            <div class="px-3 py-2.5 flex flex-col gap-1.5">
              <div class="text-[11px] font-medium text-slate-400">Switch profile</div>
              {#each otherAccounts as account (account.pubkey)}
                <div class="flex items-center justify-between gap-2 rounded-xl px-1.5 py-1 hover:bg-slate-800/50 transition-colors">
                  <button
                    type="button"
                    onclick={() => {
                      authStore.switchAccount(account.pubkey);
                      onSwitchAccount(account);
                      secretCopied = false;
                      secretError = null;
                    }}
                    class="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <Avatar
                      width={24}
                      pubKey={account.pubkey}
                      name={account.name}
                      showBadge={false}
                      showTooltip={false}
                    />
                    <span class="min-w-0 truncate">
                      <UserName
                        pubKey={account.pubkey}
                        name={account.name}
                        className="text-xs truncate block"
                        realClassName="font-medium text-slate-100"
                        placeholderClassName="italic text-slate-300"
                      />
                    </span>
                  </button>
                  {#if account.method !== "shared"}
                    <button
                      type="button"
                      onclick={() => onSignOut(account)}
                      aria-label={`Remove ${account.name || "profile"}`}
                      title="Remove profile"
                      class="inline-flex items-center justify-center w-6 h-6 rounded-full text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer shrink-0"
                    >
                      <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
                        <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                      </svg>
                    </button>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}

          <div class="px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-3">
              <button
                type="button"
                onclick={() => onOpenSignIn("sign-in")}
                class="text-xs font-medium text-slate-300 hover:text-white transition-colors cursor-pointer"
              >
                Add account
              </button>
              <button
                type="button"
                onclick={() => onOpenSignIn("create-profile")}
                class="text-xs font-medium text-slate-400 hover:text-white transition-colors cursor-pointer"
              >
                New profile
              </button>
            </div>
            <button
              type="button"
              data-testid="settings-sign-out"
              onclick={() => onSignOut(activeAccount)}
              class="text-xs font-semibold text-rose-400 hover:text-rose-300 transition-colors cursor-pointer"
            >
              Sign out
            </button>
          </div>
        {:else}
          <div class="p-3 flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="text-xs font-semibold text-slate-100">Not signed in</div>
              <div class="text-[11px] text-slate-400">
                Sign in with Nostr to follow users from the graph.
              </div>
            </div>
            <button
              type="button"
              data-testid="settings-sign-in"
              onclick={() => onOpenSignIn("create-profile")}
              class="px-3.5 py-1.5 rounded-full glass-btn-primary text-xs font-semibold cursor-pointer shrink-0"
            >
              Sign in
            </button>
          </div>
        {/if}
      </div>
    </div>
  {/if}

  {#if showNetwork}
    <div class="flex flex-col gap-1.5">
      {#if !section}
        <div class="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Network &amp; Relays
        </div>
      {/if}
      <div class={SECTION_BOX}>
        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="flex items-center gap-1.5 text-xs font-medium text-slate-100">
              <span
                aria-hidden="true"
                class={`w-2 h-2 rounded-full shrink-0 ${
                  $appSettings.enableP2P && $liveNetworkState.peerCount > 0
                    ? "bg-emerald-400"
                    : $appSettings.enableP2P && $liveNetworkState.active
                      ? "bg-amber-400"
                      : "bg-slate-500"
                }`}
              ></span>
              <span>Peer network (FIPS P2P)</span>
            </span>
            <span class="block mt-0.5 text-[11px] text-slate-400">{p2pLabel}</span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-p2p-toggle"
            checked={$appSettings.enableP2P}
            onchange={(e) =>
              settingsStore.update({ enableP2P: (e.currentTarget as HTMLInputElement).checked })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">Keep profiles up to date</span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              Fetch missing names and avatars from relays.
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-refresh-profiles-toggle"
            checked={$appSettings.refreshProfiles}
            onchange={(e) =>
              settingsStore.update({
                refreshProfiles: (e.currentTarget as HTMLInputElement).checked,
              })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <div class="divide-y divide-slate-800/70">
          {#each $appSettings.relays as url (url)}
            {@const disabled = disabledSet.has(url)}
            {@const liveState =
              $liveNetworkState.relayStates[url] ?? $liveNetworkState.relayStates[`${url}/`]}
            {@const stateLabel = disabled
              ? "Disabled"
              : liveState === "connected"
                ? "Connected"
                : liveState === "connecting"
                  ? "Connecting"
                  : $liveNetworkState.active
                    ? "Disconnected"
                    : "Ready"}
            {@const dotColor = disabled
              ? "bg-slate-600"
              : stateLabel === "Connected"
                ? "bg-emerald-400"
                : stateLabel === "Connecting"
                  ? "bg-amber-400"
                  : "bg-slate-500"}
            <div data-testid="settings-relay-row" data-url={url} class="px-3 py-2 flex items-center gap-2">
              <div class="min-w-0 flex-1">
                <div class="text-xs text-slate-100 truncate" title={url}>
                  {url.replace(/^wss?:\/\//, "")}
                </div>
                <div class="flex items-center gap-1.5 text-[11px] text-slate-400">
                  <span aria-hidden="true" class={`w-1.5 h-1.5 rounded-full ${dotColor}`}></span>
                  <span>{stateLabel}</span>
                </div>
              </div>
              <input
                type="checkbox"
                checked={!disabled}
                aria-label={`Enable relay ${url}`}
                onchange={() => settingsStore.toggleRelay(url)}
                class="h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
              />
              <button
                type="button"
                aria-label={`Remove relay ${url}`}
                title={`Remove ${url}`}
                onclick={() => settingsStore.removeRelay(url)}
                class="inline-flex items-center justify-center w-7 h-7 rounded-full text-slate-400 hover:text-rose-300 hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
              >
                <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
                  <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                </svg>
              </button>
            </div>
          {/each}
        </div>

        <form onsubmit={handleAddRelay} class="p-2.5 flex flex-col gap-1.5">
          <div class="flex items-center gap-1.5">
            <input
              type="text"
              data-testid="settings-relay-input"
              aria-label="New relay address"
              value={newRelay}
              oninput={(e) => {
                newRelay = (e.currentTarget as HTMLInputElement).value;
                relayError = null;
              }}
              placeholder="wss://relay.example"
              class="min-w-0 flex-1 rounded-full glass-input px-3 py-1.5 text-xs placeholder:text-slate-500"
            />
            <button
              type="submit"
              data-testid="settings-relay-add"
              class="px-3 py-1.5 rounded-full glass-btn-primary text-xs font-semibold cursor-pointer shrink-0"
            >
              Add
            </button>
            <button
              type="button"
              onclick={() => {
                settingsStore.resetRelays();
                relayError = null;
              }}
              class="px-2.5 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer shrink-0"
            >
              Reset
            </button>
          </div>
          {#if relayError}
            <div class="text-[11px] text-rose-300 px-1">{relayError}</div>
          {/if}
        </form>
      </div>
    </div>
  {/if}

  {#if showGraph}
    <div class="flex flex-col gap-1.5">
      {#if !section}
        <div class="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Social Graph
        </div>
      {/if}
      <div class={SECTION_BOX}>
        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">
              Update social graph from relays
            </span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              Check relays for fresh follow &amp; mute lists when browsing profiles.
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-graph-updates-toggle"
            checked={$appSettings.relayGraphUpdates}
            onchange={(e) =>
              settingsStore.update({
                relayGraphUpdates: (e.currentTarget as HTMLInputElement).checked,
              })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">Show avatars on graph</span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              Cross-fade stars into profile avatars when zooming in.
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-show-avatars-toggle"
            checked={$appSettings.showAvatars}
            onchange={(e) =>
              settingsStore.update({ showAvatars: (e.currentTarget as HTMLInputElement).checked })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">3D fly mode</span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              First-person WASD flight and FPS mouse look in 3D view (click empty space or lock mouse, Esc to release).
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-3d-fly-mode-toggle"
            checked={$appSettings.graph3DFlyMode}
            onchange={(e) =>
              settingsStore.update({
                graph3DFlyMode: (e.currentTarget as HTMLInputElement).checked,
              })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <label class="px-3 py-2.5 flex items-center justify-between gap-3">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">Display currency</span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              Primary currency for tips and zap amounts (fiat by default).
            </span>
          </span>
          <select
            data-testid="settings-currency-select"
            value={$appSettings.primaryCurrency}
            onchange={(e) =>
              settingsStore.update({
                primaryCurrency: (e.currentTarget as HTMLSelectElement)
                  .value as ExchangeRateCurrency,
              })}
            class="shrink-0 rounded-xl bg-slate-900/80 border border-slate-700/70 px-2.5 py-1.5 text-xs font-medium text-slate-100 focus:outline-none focus:border-violet-400/70 cursor-pointer"
          >
            {#each EXCHANGE_RATE_CURRENCIES as code (code)}
              <option value={code} class="bg-slate-900 text-slate-100">
                {CURRENCY_LABELS[code]}
              </option>
            {/each}
          </select>
        </label>

        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">Show mute lists &amp; muted by</span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              Display mute lists and muted-by counts on profile cards.
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-show-mutes-toggle"
            checked={$appSettings.showMutes}
            onchange={(e) =>
              settingsStore.update({ showMutes: (e.currentTarget as HTMLInputElement).checked })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <label class="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
          <span class="min-w-0">
            <span class="block text-xs font-medium text-slate-100">Show overmuted users</span>
            <span class="block mt-0.5 text-[11px] text-slate-400">
              Include heavily muted accounts in the graph, search, and lists.
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-show-overmuted-toggle"
            checked={$appSettings.showOvermuted}
            onchange={(e) =>
              settingsStore.update({
                showOvermuted: (e.currentTarget as HTMLInputElement).checked,
              })}
            class="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
          />
        </label>

        <div class="px-3 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={!status.ready || recalcBusy}
            onclick={() => void handleRecalculate()}
            class="px-3 py-1.5 rounded-full bg-slate-800/80 hover:bg-slate-700/80 border border-slate-600/60 text-xs font-medium text-slate-200 hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
          >
            {recalcBusy ? "Recalculating…" : "Recalculate follow distances"}
          </button>
          <button
            type="button"
            onclick={() => void handleClearCache()}
            class="px-3 py-1.5 rounded-full bg-slate-800/60 hover:bg-slate-700/80 border border-slate-700/60 text-xs font-medium text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            Clear cache
          </button>
          {#if cacheMessage}
            <span class="w-full text-[11px] text-emerald-300">{cacheMessage}</span>
          {/if}
        </div>

        {#each RANKING_GROUPS as group (group.key)}
          <details
            class="px-3 py-2"
            ontoggle={(e) => {
              if ((e.currentTarget as HTMLDetailsElement).open) void loadRanking(group.key);
            }}
          >
            <summary
              class="text-xs font-medium text-slate-200 hover:text-white cursor-pointer select-none list-none flex items-center justify-between gap-2"
            >
              <span>{group.label}</span>
              <span class="text-slate-400 text-[11px]">▾</span>
            </summary>
            <div class="mt-2.5 flex flex-col gap-1.5">
              {#if loadingRanking[group.key]}
                <div class="delayed-loading text-[11px] text-slate-400 py-1">Loading profiles…</div>
              {:else if (topProfiles[group.key]?.length ?? 0) === 0}
                <div class="text-[11px] text-slate-400 py-1">No profiles yet.</div>
              {:else}
                {#each topProfiles[group.key] ?? [] as entry (entry.pubKey)}
                  {@const entryPath = `/${nip19.npubEncode(entry.pubKey)}`}
                  <a
                    href={routerHref(entryPath)}
                    use:routeLink={entryPath}
                    onmouseenter={() => {
                      setHoveredGraphUser(entry.pubKey);
                      graphClient.prefetchProfileCard(entry.pubKey);
                    }}
                    onpointerdown={() => graphClient.prefetchProfileCard(entry.pubKey)}
                    onmouseleave={() => clearHoveredGraphUser(entry.pubKey)}
                    class="flex items-center justify-between gap-2 rounded-xl px-1.5 py-1 hover:bg-slate-800/70 transition-colors"
                  >
                    <span class="flex items-center gap-2 min-w-0">
                      <Avatar
                        width={26}
                        pubKey={entry.pubKey}
                        name={entry.name}
                        nip05={entry.nip05}
                        picture={entry.picture}
                        distance={entry.distance}
                        showBadge={entry.distance <= 2}
                        showTooltip={false}
                      />
                      <UserName
                        pubKey={entry.pubKey}
                        name={entry.name}
                        nip05={entry.nip05}
                        className="text-xs truncate"
                      />
                    </span>
                    <span class="text-[11px] text-slate-400 tabular-nums shrink-0">
                      {entry.count.toLocaleString()}
                    </span>
                  </a>
                {/each}
              {/if}
            </div>
          </details>
        {/each}
      </div>
    </div>
  {/if}
</div>
