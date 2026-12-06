<script lang="ts" module>
  export type SignInModalMode = "sign-in" | "create-profile" | "account";
</script>

<script lang="ts">
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import {
    accountMethodLabel,
    authStore,
    canWriteAccount,
    parseAccountInput,
    type GraphAccount,
  } from "../utils/auth";
  import {
    getSharedLoginBackupUrl,
    getSharedLoginOrigin,
    isSharedLoginEnabled,
  } from "../utils/sharedLogin";
  import { portal } from "../utils/infiniteScroll";
  import { publishSignedEvent } from "../utils/liveNostr";
  import { authState } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";
  import Avatar from "./Avatar.svelte";
  import UserName from "./UserName.svelte";

  const PRIMARY_BTN =
    "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-gradient-to-t from-violet-700 to-violet-500 px-5 text-sm font-semibold text-white shadow-lg shadow-violet-950/50 transition hover:brightness-110 disabled:opacity-55 cursor-pointer";
  const NEUTRAL_BTN =
    "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full glass-btn px-5 text-sm font-semibold disabled:opacity-55 cursor-pointer";
  const SMALL_NEUTRAL_BTN =
    "inline-flex min-h-9 items-center justify-center rounded-full glass-btn px-4 text-xs font-semibold cursor-pointer";
  const FIELD_CLASS =
    "w-full rounded-full glass-input px-4 py-2.5 text-center text-sm placeholder:text-slate-400";

  interface Props {
    open: boolean;
    initialMode?: SignInModalMode;
    onClose: () => void;
    onSignedIn?: (account: GraphAccount) => void;
    onSignedOut?: (pubkey: string) => void;
  }

  let {
    open,
    initialMode = undefined,
    onClose,
    onSignedIn = undefined,
    onSignedOut = undefined,
  }: Props = $props();

  let mode = $state<SignInModalMode>("create-profile");
  let keyInput = $state("");
  let bunkerOpen = $state(false);
  let bunkerInput = $state("");
  let profileName = $state("");
  let busy = $state<null | "extension" | "bunker" | "key" | "create">(null);
  let error = $state<string | null>(null);
  let secretCopied = $state(false);

  let abortCtrl: AbortController | null = null;
  let bunkerInputEl = $state<HTMLInputElement | null>(null);
  let nameInputEl = $state<HTMLInputElement | null>(null);

  const activeAccount = $derived($authState.activeAccount);
  const hasLocalSecret = $derived(
    Boolean(
      activeAccount?.nsec && (activeAccount.method === "generated" || activeAccount.method === "nsec")
    )
  );
  const iconSrc = `${import.meta.env.BASE_URL}icon-192.png`;

  $effect(() => {
    const isOpen = open;
    const initMode = initialMode;
    if (!isOpen) {
      abortCtrl?.abort();
      abortCtrl = null;
      busy = null;
      error = null;
      keyInput = "";
      bunkerInput = "";
      bunkerOpen = false;
      profileName = "";
      secretCopied = false;
      return;
    }
    authStore.syncExtensionAvailability();
    mode = initMode ?? (authStore.getSnapshot().activeAccount ? "account" : "create-profile");
    error = null;
  });

  $effect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        secretCopied = false;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });

  $effect(() => {
    if (!open) return;
    if (mode === "sign-in" && bunkerOpen) {
      bunkerInputEl?.focus();
    } else if (mode === "create-profile") {
      nameInputEl?.focus();
    }
  });

  function switchMode(next: SignInModalMode) {
    abortCtrl?.abort();
    abortCtrl = null;
    busy = null;
    error = null;
    bunkerOpen = false;
    mode = next;
  }

  async function handleExtensionLogin() {
    if (busy) return;
    busy = "extension";
    error = null;
    try {
      const account = await authStore.signInWithExtension();
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not connect to your Nostr extension.";
    } finally {
      busy = null;
    }
  }

  async function handleBunkerConnect(e?: SubmitEvent) {
    e?.preventDefault();
    if (busy) return;
    const trimmed = bunkerInput.trim();
    if (!trimmed) {
      error = "Paste a bunker:// link or NIP-05 remote signer address.";
      return;
    }
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    busy = "bunker";
    error = null;
    try {
      const account = await authStore.signInWithBunker(trimmed, ctrl.signal);
      if (ctrl.signal.aborted) return;
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      if (!ctrl.signal.aborted) {
        error = err instanceof Error ? err.message : "Could not connect to remote signer.";
      }
    } finally {
      if (abortCtrl === ctrl) abortCtrl = null;
      busy = null;
    }
  }

  async function submitKeyValue(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed || busy) return;
    const parsed = parseAccountInput(trimmed);
    if (parsed.kind === "invalid") {
      error = "Enter a valid nsec, npub, hex key, or bunker:// URI.";
      return;
    }
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    busy = parsed.kind === "bunker" ? "bunker" : "key";
    error = null;
    try {
      const account = await authStore.signInWithKeyInput(trimmed, ctrl.signal);
      if (ctrl.signal.aborted) return;
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      if (!ctrl.signal.aborted) {
        error = err instanceof Error ? err.message : "Could not sign in with that key.";
      }
    } finally {
      if (abortCtrl === ctrl) abortCtrl = null;
      busy = null;
    }
  }

  function handleKeyInput(e: Event) {
    const val = (e.currentTarget as HTMLInputElement).value;
    keyInput = val;
    error = null;
    const inputEv = e as InputEvent;
    if (inputEv.inputType === "insertFromPaste") {
      const parsed = parseAccountInput(val);
      if (parsed.kind === "account") {
        void submitKeyValue(val);
      }
    }
  }

  function handleProfileNameInput(e: Event) {
    const val = (e.currentTarget as HTMLInputElement).value;
    error = null;
    const parsed = parseAccountInput(val);
    if (parsed.kind !== "invalid") {
      profileName = "";
      void submitKeyValue(val);
      return;
    }
    profileName = val;
  }

  async function handleCreateProfile(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    if (parseAccountInput(profileName).kind !== "invalid") {
      const keyVal = profileName;
      profileName = "";
      await submitKeyValue(keyVal);
      return;
    }
    busy = "create";
    error = null;
    try {
      const { account, profileEvent } = await authStore.createAccount(profileName.slice(0, 80));
      if (account.name) {
        void graphClient.upsertProfile({ pubKey: account.pubkey, name: account.name });
      }
      if (profileEvent) {
        void publishSignedEvent(profileEvent).catch(() => {});
      }
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not create profile.";
    } finally {
      busy = null;
    }
  }

  function handleSignOutAccount(account: GraphAccount) {
    const isActive = account.pubkey === activeAccount?.pubkey;
    const basePrompt = isActive
      ? "Sign out of this profile on this device?"
      : "Remove this profile from this device?";
    const msg = account.nsec
      ? `${basePrompt} Make sure you have backed up your secret key (nsec) first.`
      : basePrompt;
    if (!window.confirm(msg)) return;
    authStore.signOut(account.pubkey);
    onSignedOut?.(account.pubkey);
    const snap = authStore.getSnapshot();
    if (snap.accounts.length === 0 || !snap.activeAccount) {
      onClose();
    }
  }

  async function handleCopySecret() {
    if (!activeAccount?.nsec) return;
    const res = await copyToClipboard(activeAccount.nsec);
    if (res === "copied") {
      secretCopied = true;
      setTimeout(() => {
        secretCopied = false;
      }, 1800);
    } else {
      error = "Copy failed. Try downloading the key file instead.";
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
</script>

{#if open}
  <div
    use:portal
    class="fixed inset-0 z-50 flex items-center justify-center p-4 select-none"
    role="dialog"
    aria-modal="true"
    aria-label={mode === "create-profile"
      ? "Join the party"
      : mode === "account"
        ? "Account"
        : "Sign in"}
  >
    <button
      type="button"
      aria-label="Close sign-in dialog"
      onclick={onClose}
      class="absolute inset-0 bg-black/75 backdrop-blur-sm cursor-default"
    ></button>

    <div
      class="relative z-10 w-full max-w-[24rem] max-h-[90dvh] overflow-y-auto rounded-3xl border glass-popover p-6 text-slate-100"
    >
      <button
        type="button"
        onclick={onClose}
        aria-label="Close"
        class="absolute top-4 right-4 inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
        </svg>
      </button>

      {#if mode === "sign-in"}
        <div class="flex flex-col items-center gap-3.5 pt-1">
          <img src={iconSrc} alt="" width={48} height={48} class="w-12 h-12 rounded-2xl shadow-lg" />
          <h2 class="text-xl font-bold tracking-tight">Sign in</h2>

          {#if $authState.extensionAvailable}
            <button
              type="button"
              data-testid="extension-login"
              disabled={busy !== null}
              onclick={() => void handleExtensionLogin()}
              class={PRIMARY_BTN}
            >
              {busy === "extension" ? "Connecting…" : "Sign in with Nostr extension"}
            </button>
          {/if}

          {#if !bunkerOpen}
            <button
              type="button"
              data-testid="remote-signer-toggle"
              disabled={busy !== null}
              onclick={() => {
                error = null;
                bunkerOpen = true;
              }}
              class={$authState.extensionAvailable ? NEUTRAL_BTN : PRIMARY_BTN}
            >
              Sign in with remote signer
            </button>
          {:else}
            <form
              onsubmit={(e) => void handleBunkerConnect(e)}
              class="w-full flex flex-col gap-2 rounded-2xl bg-slate-900/70 border border-slate-700/70 p-3"
            >
              <div class="text-xs font-medium text-slate-300 text-center">
                Remote signer (NIP-46 bunker)
              </div>
              <input
                bind:this={bunkerInputEl}
                type="text"
                value={bunkerInput}
                oninput={(e) => {
                  bunkerInput = (e.currentTarget as HTMLInputElement).value;
                  error = null;
                }}
                placeholder="bunker://… or name@domain"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                class={FIELD_CLASS}
              />
              <div class="flex gap-2">
                <button
                  type="submit"
                  disabled={busy !== null || !bunkerInput.trim()}
                  class={`${PRIMARY_BTN} min-h-9 text-xs`}
                >
                  {busy === "bunker" ? "Connecting…" : "Connect"}
                </button>
                <button
                  type="button"
                  onclick={() => {
                    abortCtrl?.abort();
                    busy = null;
                    bunkerOpen = false;
                  }}
                  class={`${SMALL_NEUTRAL_BTN} shrink-0`}
                >
                  Cancel
                </button>
              </div>
            </form>
          {/if}

          <div
            class="flex w-full items-center gap-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400 pt-0.5"
          >
            <span class="h-px flex-1 bg-slate-700/80"></span>
            <span>or use a key</span>
            <span class="h-px flex-1 bg-slate-700/80"></span>
          </div>

          <form
            class="w-full flex flex-col gap-2"
            onsubmit={(e) => {
              e.preventDefault();
              void submitKeyValue(keyInput);
            }}
          >
            <label for="graph-signin-key" class="sr-only">Secret or public key</label>
            <input
              id="graph-signin-key"
              data-testid="account-key-input"
              type="password"
              autocomplete="off"
              autocapitalize="none"
              spellcheck={false}
              value={keyInput}
              oninput={handleKeyInput}
              placeholder="Paste secret or public key"
              class={FIELD_CLASS}
            />
            {#if keyInput.trim().length > 0}
              <button
                type="submit"
                data-testid="account-key-submit"
                disabled={busy !== null}
                class={`${PRIMARY_BTN} min-h-10`}
              >
                {busy === "key" || busy === "bunker" ? "Signing in…" : "Continue"}
              </button>
            {/if}
            <p class="text-center text-xs text-slate-400">
              A public key gives read-only access.
            </p>
          </form>

          {#if error}
            <div
              role="alert"
              class="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
            >
              {error}
            </div>
          {/if}

          <div class="mt-1 w-full flex flex-col items-center gap-2.5 border-t border-slate-800/90 pt-4">
            <button
              type="button"
              onclick={() => switchMode("create-profile")}
              class="text-xs text-slate-400 hover:text-slate-200 hover:underline transition-colors cursor-pointer"
            >
              Don't have a profile?
            </button>
            <button
              type="button"
              data-testid="open-create-profile"
              onclick={() => switchMode("create-profile")}
              class={SMALL_NEUTRAL_BTN}
            >
              Create a profile
            </button>
            {#if $authState.accounts.length > 0}
              <button
                type="button"
                onclick={() => switchMode("account")}
                class="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
              >
                Back to profiles
              </button>
            {/if}
          </div>
        </div>
      {:else if mode === "create-profile"}
        <div class="flex flex-col items-center gap-4 pt-1">
          <img src={iconSrc} alt="" width={48} height={48} class="w-12 h-12 rounded-2xl shadow-lg" />
          <h2 class="text-xl font-bold tracking-tight">Join the party</h2>
          <form onsubmit={(e) => void handleCreateProfile(e)} class="w-full flex flex-col gap-3">
            <label for="graph-create-name" class="sr-only">What's your name?</label>
            <input
              id="graph-create-name"
              bind:this={nameInputEl}
              data-testid="create-profile-name"
              type="text"
              maxlength={1024}
              value={profileName}
              oninput={handleProfileNameInput}
              placeholder="What's your name?"
              class={FIELD_CLASS}
            />
            {#if error}
              <div
                role="alert"
                class="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
              >
                {error}
              </div>
            {/if}
            <button
              type="submit"
              data-testid="create-profile-submit"
              disabled={busy !== null}
              class={PRIMARY_BTN}
            >
              {busy === "create"
                ? "Starting…"
                : busy === "key" || busy === "bunker"
                  ? "Signing in…"
                  : "Go"}
            </button>
          </form>
          <div class="mt-1 w-full flex flex-col items-center gap-2.5 border-t border-slate-800/90 pt-4">
            <button
              type="button"
              onclick={() => switchMode("sign-in")}
              class="text-xs text-slate-400 hover:text-slate-200 hover:underline transition-colors cursor-pointer"
            >
              Already have a profile?
            </button>
            <button
              type="button"
              data-testid="open-sign-in"
              onclick={() => switchMode("sign-in")}
              class={SMALL_NEUTRAL_BTN}
            >
              Sign in
            </button>
            {#if $authState.accounts.length > 0}
              <button
                type="button"
                onclick={() => switchMode("account")}
                class="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
              >
                Back to profiles
              </button>
            {/if}
          </div>
        </div>
      {:else if mode === "account"}
        <div class="flex flex-col gap-4 pt-1">
          <h2 class="text-lg font-bold tracking-tight">Profiles on this device</h2>

          {#if $authState.accounts.length > 0}
            <div class="flex flex-col gap-1.5">
              {#each $authState.accounts as account (account.pubkey)}
                {@const isActive = account.pubkey === activeAccount?.pubkey}
                {@const writable = canWriteAccount(account, $authState.extensionPending)}
                <div
                  class={`flex items-center gap-2.5 rounded-2xl border px-3 py-2.5 transition-colors ${
                    isActive
                      ? "bg-violet-500/20 border-violet-400/50"
                      : "bg-slate-900/65 border-slate-700/60 hover:border-slate-600"
                  }`}
                >
                  <button
                    type="button"
                    onclick={() => {
                      if (!isActive) {
                        authStore.switchAccount(account.pubkey);
                        onSignedIn?.(account);
                      }
                    }}
                    class="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <Avatar
                      width={36}
                      pubKey={account.pubkey}
                      name={account.name}
                      showBadge={false}
                      showTooltip={false}
                    />
                    <div class="min-w-0 flex-1">
                      <div class="text-sm truncate">
                        <UserName
                          pubKey={account.pubkey}
                          name={account.name}
                          realClassName="font-semibold text-slate-100"
                          placeholderClassName="italic text-slate-300"
                        />
                      </div>
                      <div class="flex items-center gap-1.5 text-[11px] text-slate-400">
                        <span>{accountMethodLabel(account.method)}</span>
                        <span>·</span>
                        <span class={writable ? "text-emerald-300" : "text-slate-400"}>
                          {writable ? "Write access" : "Read-only"}
                        </span>
                      </div>
                    </div>
                  </button>
                  {#if account.method !== "shared" || isActive}
                    <button
                      type="button"
                      onclick={() => handleSignOutAccount(account)}
                      title={isActive ? "Sign out" : "Remove profile"}
                      aria-label={isActive ? "Sign out" : "Remove profile"}
                      class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer shrink-0"
                    >
                      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
                        <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                      </svg>
                    </button>
                  {/if}
                </div>
              {/each}
            </div>
          {:else}
            <p class="text-xs text-slate-400">No profiles signed in yet.</p>
          {/if}

          {#if hasLocalSecret && activeAccount?.nsec}
            <div
              class="rounded-2xl bg-slate-900/75 border border-slate-700/70 p-3 flex items-center justify-between gap-2"
            >
              <span class="text-xs font-semibold text-slate-200">Secret key</span>
              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onclick={() => void handleCopySecret()}
                  class={SMALL_NEUTRAL_BTN}
                >
                  {secretCopied ? "Copied" : "Copy"}
                </button>
                <button type="button" onclick={handleDownloadSecret} class={SMALL_NEUTRAL_BTN}>
                  Download
                </button>
              </div>
            </div>
          {:else if activeAccount?.method === "shared" && isSharedLoginEnabled()}
            <div
              class="rounded-2xl bg-slate-900/75 border border-slate-700/70 p-3 flex items-center justify-between gap-2"
            >
              <span class="text-xs font-semibold text-slate-200">Iris Login key</span>
              <a
                href={getSharedLoginBackupUrl(activeAccount.npub, getSharedLoginOrigin())}
                target="_blank"
                rel="noopener noreferrer"
                class={SMALL_NEUTRAL_BTN}
              >
                Backup
              </a>
            </div>
          {/if}

          {#if error}
            <div
              role="alert"
              class="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
            >
              {error}
            </div>
          {/if}

          <div class="flex flex-col gap-2 pt-1 border-t border-slate-800/90">
            <div class="flex gap-2">
              <button
                type="button"
                onclick={() => switchMode("sign-in")}
                class={`${NEUTRAL_BTN} min-h-10 text-xs`}
              >
                Add account
              </button>
              <button
                type="button"
                onclick={() => switchMode("create-profile")}
                class={`${NEUTRAL_BTN} min-h-10 text-xs`}
              >
                Create profile
              </button>
            </div>
            {#if activeAccount}
              <button
                type="button"
                data-testid="modal-sign-out"
                onclick={() => handleSignOutAccount(activeAccount)}
                class="inline-flex min-h-10 w-full items-center justify-center rounded-full bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/40 px-4 text-xs font-semibold text-rose-200 transition-colors cursor-pointer"
              >
                Sign out
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </div>
{/if}
