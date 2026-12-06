import React, { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import {
  accountMethodLabel,
  authStore,
  canWriteAccount,
  type AuthSnapshot,
  type GraphAccount,
} from "../utils/auth";
import { useLiveNetworkStatus } from "../utils/liveNetworkStatus";
import { settingsStore, useAppSettings } from "../utils/settings";
import {
  CURRENCY_LABELS,
  EXCHANGE_RATE_CURRENCIES,
  type ExchangeRateCurrency,
} from "../utils/exchangeRates";
import { graphClient } from "../worker/graphClient";
import type { GraphStatusSnapshot, TopProfileItem, TopProfileRanking } from "../worker/protocol";
import { Avatar } from "../ui/Avatar";
import { UserName } from "../ui/UserName";
import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";

export type SettingsSection = "account" | "network" | "graph";

interface SettingsPanelProps {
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

const SECTION_BOX =
  "rounded-2xl glass-card divide-y divide-slate-800/75 overflow-hidden";

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  auth,
  status,
  section,
  onSelectUser,
  onOpenSignIn,
  onSwitchAccount,
  onSignOut,
  onResetToDefault,
  isHomeRoot,
}) => {
  const settings = useAppSettings();
  const liveNet = useLiveNetworkStatus();

  const [newRelay, setNewRelay] = useState("");
  const [relayError, setRelayError] = useState<string | null>(null);
  const [recalcBusy, setRecalcBusy] = useState(false);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [topProfiles, setTopProfiles] = useState<
    Partial<Record<TopProfileRanking, TopProfileItem[]>>
  >({});
  const [loadingRanking, setLoadingRanking] = useState<Partial<Record<TopProfileRanking, boolean>>>(
    {}
  );

  const activeAccount = auth.activeAccount;
  const writable = canWriteAccount(activeAccount, auth.extensionPending);
  const otherAccounts = auth.accounts.filter((a) => a.pubkey !== activeAccount?.pubkey);
  const disabledSet = new Set(settings.disabledRelays);

  const handleCopySecret = async () => {
    if (!activeAccount?.nsec) return;
    try {
      await navigator.clipboard.writeText(activeAccount.nsec);
      setSecretCopied(true);
      setSecretError(null);
      setTimeout(() => setSecretCopied(false), 1800);
    } catch {
      setSecretError("Copy failed. Try downloading the key file instead.");
    }
  };

  const handleDownloadSecret = () => {
    if (!activeAccount?.nsec) return;
    const blob = new Blob([`${activeAccount.nsec}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `nostr-key-${activeAccount.npub.slice(0, 16)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleAddRelay = (e?: React.FormEvent) => {
    e?.preventDefault();
    const added = settingsStore.addRelay(newRelay);
    if (!added) {
      setRelayError("Enter a valid wss:// relay address.");
      return;
    }
    setRelayError(null);
    setNewRelay("");
  };

  const handleRecalculate = async () => {
    if (recalcBusy || !status.ready) return;
    setRecalcBusy(true);
    try {
      await graphClient.recalculateDistances();
    } finally {
      setRecalcBusy(false);
    }
  };

  const handleClearCache = async () => {
    await graphClient.clearCache();
    setCacheMessage("Browser graph cache cleared");
    setTimeout(() => setCacheMessage(null), 2500);
  };

  const loadRanking = useCallback(
    async (ranking: TopProfileRanking) => {
      if (!status.ready || topProfiles[ranking] || loadingRanking[ranking]) return;
      setLoadingRanking((prev) => ({ ...prev, [ranking]: true }));
      try {
        const items = await graphClient.getTopProfiles(ranking, 15);
        setTopProfiles((prev) => ({ ...prev, [ranking]: items }));
      } catch {
        // Ignore transient worker errors
      } finally {
        setLoadingRanking((prev) => ({ ...prev, [ranking]: false }));
      }
    },
    [status.ready, topProfiles, loadingRanking]
  );

  const p2pLabel = !settings.enableP2P
    ? "Disabled"
    : !liveNet.active
      ? "Paused (enable Live to connect)"
      : liveNet.peerCount > 0
        ? `${liveNet.peerCount} connected ${liveNet.peerCount === 1 ? "peer" : "peers"}`
        : "Connecting to peers…";

  const showAccount = !section || section === "account";
  const showNetwork = !section || section === "network";
  const showGraph = !section || section === "graph";

  return (
    <div data-testid="settings-panel" className="flex flex-col gap-4 select-none">
      {/* Account */}
      {showAccount && (
      <div className="flex flex-col gap-1.5">
        {!section && (
          <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Account
          </div>
        )}
        <div className={SECTION_BOX}>
          {activeAccount ? (
            <>
              <div className="p-3 flex items-center justify-between gap-2.5">
                <button
                  type="button"
                  onClick={() => onSelectUser(activeAccount.pubkey)}
                  onMouseEnter={() => setHoveredGraphUser(activeAccount.pubkey)}
                  onMouseLeave={() => clearHoveredGraphUser(activeAccount.pubkey)}
                  className="flex items-center gap-2.5 min-w-0 text-left group cursor-pointer"
                  title="Open your profile"
                >
                  <Avatar
                    width={36}
                    pubKey={activeAccount.pubkey}
                    name={activeAccount.name}
                    showBadge={false}
                    showTooltip={false}
                  />
                  <div className="min-w-0">
                    <div className="text-sm truncate group-hover:underline">
                      <UserName
                        pubKey={activeAccount.pubkey}
                        name={activeAccount.name}
                        realClassName="font-semibold text-slate-100"
                        placeholderClassName="italic text-slate-300"
                      />
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                      <span>{accountMethodLabel(activeAccount.method)}</span>
                      <span>·</span>
                      <span className={writable ? "text-emerald-300" : "text-slate-400"}>
                        {writable ? "Can follow" : "Read-only"}
                      </span>
                    </div>
                  </div>
                </button>
                {!isHomeRoot && (
                  <button
                    type="button"
                    data-testid="settings-reset-view"
                    onClick={onResetToDefault}
                    className="px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer shrink-0"
                  >
                    Reset
                  </button>
                )}
              </div>

              {activeAccount.nsec && (
                <div className="px-3 py-2.5 flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-200">Secret key</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid="settings-secret-copy"
                        onClick={() => void handleCopySecret()}
                        title="Copy secret key (nsec)"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
                      >
                        {secretCopied ? (
                          <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true">
                            <path fillRule="evenodd" d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z" clipRule="evenodd" />
                          </svg>
                        ) : (
                          <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true">
                            <path d="M7 3.5A1.5 1.5 0 018.5 2h6A1.5 1.5 0 0116 3.5v8a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 017 11.5v-8z" />
                            <path d="M4.5 6A1.5 1.5 0 003 7.5v8A1.5 1.5 0 004.5 17h6a1.5 1.5 0 001.5-1.5V14h-1.5v1.5h-6v-8H6V6H4.5z" />
                          </svg>
                        )}
                        <span>{secretCopied ? "Copied" : "Copy"}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="settings-secret-download"
                        onClick={handleDownloadSecret}
                        title="Download secret key as .txt"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
                      >
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 opacity-75 shrink-0" aria-hidden="true">
                          <path d="M10.75 2.75a.75.75 0 00-1.5 0v8.614L6.295 8.235a.75.75 0 10-1.09 1.03l4.25 4.5a.75.75 0 001.09 0l4.25-4.5a.75.75 0 00-1.09-1.03l-2.955 3.129V2.75z" />
                          <path d="M3.5 12.75a.75.75 0 00-1.5 0v2.5A2.75 2.75 0 004.75 18h10.5A2.75 2.75 0 0018 15.25v-2.5a.75.75 0 00-1.5 0v2.5c0 .69-.56 1.25-1.25 1.25H4.75c-.69 0-1.25-.56-1.25-1.25v-2.5z" />
                        </svg>
                        <span>Download</span>
                      </button>
                    </div>
                  </div>
                  {secretError && (
                    <div className="text-[11px] text-rose-300">{secretError}</div>
                  )}
                </div>
              )}

              {otherAccounts.length > 0 && (
                <div className="px-3 py-2.5 flex flex-col gap-1.5">
                  <div className="text-[11px] font-medium text-slate-400">Switch profile</div>
                  {otherAccounts.map((account) => (
                    <div
                      key={account.pubkey}
                      className="flex items-center justify-between gap-2 rounded-xl px-1.5 py-1 hover:bg-slate-800/50 transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          authStore.switchAccount(account.pubkey);
                          onSwitchAccount(account);
                          setSecretCopied(false);
                          setSecretError(null);
                        }}
                        className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <Avatar
                          width={24}
                          pubKey={account.pubkey}
                          name={account.name}
                          showBadge={false}
                          showTooltip={false}
                        />
                        <span className="min-w-0 truncate">
                          <UserName
                            pubKey={account.pubkey}
                            name={account.name}
                            className="text-xs truncate block"
                            realClassName="font-medium text-slate-100"
                            placeholderClassName="italic text-slate-300"
                          />
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onSignOut(account)}
                        aria-label={`Remove ${account.name || "profile"}`}
                        title="Remove profile"
                        className="inline-flex items-center justify-center w-6 h-6 rounded-full text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer shrink-0"
                      >
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                          <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                        </svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => onOpenSignIn("sign-in")}
                    className="text-xs font-medium text-slate-300 hover:text-white transition-colors cursor-pointer"
                  >
                    Add account
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenSignIn("create-profile")}
                    className="text-xs font-medium text-slate-400 hover:text-white transition-colors cursor-pointer"
                  >
                    New profile
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="settings-sign-out"
                  onClick={() => onSignOut(activeAccount)}
                  className="text-xs font-semibold text-rose-400 hover:text-rose-300 transition-colors cursor-pointer"
                >
                  Sign out
                </button>
              </div>
            </>
          ) : (
            <div className="p-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-slate-100">Not signed in</div>
                <div className="text-[11px] text-slate-400">
                  Sign in with Nostr to follow users from the graph.
                </div>
              </div>
              <button
                type="button"
                data-testid="settings-sign-in"
                onClick={() => onOpenSignIn("create-profile")}
                className="px-3.5 py-1.5 rounded-full glass-btn-primary text-xs font-semibold cursor-pointer shrink-0"
              >
                Sign in
              </button>
            </div>
          )}
        </div>
      </div>
      )}

      {/* Network & Relays (inspired by iris-social) */}
      {showNetwork && (
      <div className="flex flex-col gap-1.5">
        {!section && (
          <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Network &amp; Relays
          </div>
        )}
        <div className={SECTION_BOX}>
          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                <span
                  aria-hidden="true"
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    settings.enableP2P && liveNet.peerCount > 0
                      ? "bg-emerald-400"
                      : settings.enableP2P && liveNet.active
                        ? "bg-amber-400"
                        : "bg-slate-500"
                  }`}
                />
                <span>Peer network (FIPS P2P)</span>
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">{p2pLabel}</span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-p2p-toggle"
              checked={settings.enableP2P}
              onChange={(e) => settingsStore.update({ enableP2P: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                Keep profiles up to date
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                Fetch missing names and avatars from relays.
              </span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-refresh-profiles-toggle"
              checked={settings.refreshProfiles}
              onChange={(e) => settingsStore.update({ refreshProfiles: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <div className="divide-y divide-slate-800/70">
            {settings.relays.map((url) => {
              const disabled = disabledSet.has(url);
              const liveState = liveNet.relayStates[url] ?? liveNet.relayStates[`${url}/`];
              const stateLabel = disabled
                ? "Disabled"
                : liveState === "connected"
                  ? "Connected"
                  : liveState === "connecting"
                    ? "Connecting"
                    : liveNet.active
                      ? "Disconnected"
                      : "Ready";
              const dotColor = disabled
                ? "bg-slate-600"
                : stateLabel === "Connected"
                  ? "bg-emerald-400"
                  : stateLabel === "Connecting"
                    ? "bg-amber-400"
                    : "bg-slate-500";
              return (
                <div
                  key={url}
                  data-testid="settings-relay-row"
                  data-url={url}
                  className="px-3 py-2 flex items-center gap-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-slate-100 truncate" title={url}>
                      {url.replace(/^wss?:\/\//, "")}
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                      <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                      <span>{stateLabel}</span>
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={!disabled}
                    aria-label={`Enable relay ${url}`}
                    onChange={() => settingsStore.toggleRelay(url)}
                    className="h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
                  />
                  <button
                    type="button"
                    aria-label={`Remove relay ${url}`}
                    title={`Remove ${url}`}
                    onClick={() => settingsStore.removeRelay(url)}
                    className="inline-flex items-center justify-center w-7 h-7 rounded-full text-slate-400 hover:text-rose-300 hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                      <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>

          <form onSubmit={handleAddRelay} className="p-2.5 flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                data-testid="settings-relay-input"
                aria-label="New relay address"
                value={newRelay}
                onChange={(e) => {
                  setNewRelay(e.target.value);
                  setRelayError(null);
                }}
                placeholder="wss://relay.example"
                className="min-w-0 flex-1 rounded-full glass-input px-3 py-1.5 text-xs placeholder:text-slate-500"
              />
              <button
                type="submit"
                data-testid="settings-relay-add"
                className="px-3 py-1.5 rounded-full glass-btn-primary text-xs font-semibold cursor-pointer shrink-0"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => {
                  settingsStore.resetRelays();
                  setRelayError(null);
                }}
                className="px-2.5 py-1.5 rounded-full glass-btn text-xs font-medium cursor-pointer shrink-0"
              >
                Reset
              </button>
            </div>
            {relayError && <div className="text-[11px] text-rose-300 px-1">{relayError}</div>}
          </form>
        </div>
      </div>
      )}

      {/* Social Graph (inspired by iris-social SocialGraphSettingsSection) */}
      {showGraph && (
      <div className="flex flex-col gap-1.5">
        {!section && (
          <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Social Graph
          </div>
        )}
        <div className={SECTION_BOX}>
          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                Update social graph from relays
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                Check relays for fresh follow &amp; mute lists when browsing profiles.
              </span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-graph-updates-toggle"
              checked={settings.relayGraphUpdates}
              onChange={(e) => settingsStore.update({ relayGraphUpdates: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                Show avatars on graph
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                Cross-fade stars into profile avatars when zooming in.
              </span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-show-avatars-toggle"
              checked={settings.showAvatars}
              onChange={(e) => settingsStore.update({ showAvatars: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                3D fly mode
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                First-person WASD flight and FPS mouse look in 3D view (click empty space or lock mouse, Esc to release).
              </span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-3d-fly-mode-toggle"
              checked={settings.graph3DFlyMode}
              onChange={(e) => settingsStore.update({ graph3DFlyMode: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <label className="px-3 py-2.5 flex items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                Display currency
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                Primary currency for tips and zap amounts (fiat by default).
              </span>
            </span>
            <select
              data-testid="settings-currency-select"
              value={settings.primaryCurrency}
              onChange={(e) =>
                settingsStore.update({
                  primaryCurrency: e.target.value as ExchangeRateCurrency,
                })
              }
              className="shrink-0 rounded-xl bg-slate-900/80 border border-slate-700/70 px-2.5 py-1.5 text-xs font-medium text-slate-100 focus:outline-none focus:border-violet-400/70 cursor-pointer"
            >
              {EXCHANGE_RATE_CURRENCIES.map((code) => (
                <option key={code} value={code} className="bg-slate-900 text-slate-100">
                  {CURRENCY_LABELS[code]}
                </option>
              ))}
            </select>
          </label>

          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                Show mute lists &amp; muted by
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                Display mute lists and muted-by counts on profile cards.
              </span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-show-mutes-toggle"
              checked={settings.showMutes}
              onChange={(e) => settingsStore.update({ showMutes: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <label className="px-3 py-2.5 flex items-start justify-between gap-3 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-100">
                Show overmuted users
              </span>
              <span className="block mt-0.5 text-[11px] text-slate-400">
                Include heavily muted accounts in the graph, search, and lists.
              </span>
            </span>
            <input
              type="checkbox"
              data-testid="settings-show-overmuted-toggle"
              checked={settings.showOvermuted}
              onChange={(e) => settingsStore.update({ showOvermuted: e.target.checked })}
              className="mt-0.5 h-4 w-4 accent-violet-500 cursor-pointer shrink-0"
            />
          </label>

          <div className="px-3 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              disabled={!status.ready || recalcBusy}
              onClick={() => void handleRecalculate()}
              className="px-3 py-1.5 rounded-full bg-slate-800/80 hover:bg-slate-700/80 border border-slate-600/60 text-xs font-medium text-slate-200 hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
            >
              {recalcBusy ? "Recalculating…" : "Recalculate follow distances"}
            </button>
            <button
              type="button"
              onClick={() => void handleClearCache()}
              className="px-3 py-1.5 rounded-full bg-slate-800/60 hover:bg-slate-700/80 border border-slate-700/60 text-xs font-medium text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              Clear cache
            </button>
            {cacheMessage && (
              <span className="w-full text-[11px] text-emerald-300">{cacheMessage}</span>
            )}
          </div>

          {(
            [
              { key: "followed", label: "Most followed profiles" },
              { key: "muted", label: "Most muted profiles" },
            ] as const
          ).map((group) => (
            <details
              key={group.key}
              className="px-3 py-2"
              onToggle={(e) => {
                if (e.currentTarget.open) void loadRanking(group.key);
              }}
            >
              <summary className="text-xs font-medium text-slate-200 hover:text-white cursor-pointer select-none list-none flex items-center justify-between gap-2">
                <span>{group.label}</span>
                <span className="text-slate-400 text-[11px]">▾</span>
              </summary>
              <div className="mt-2.5 flex flex-col gap-1.5">
                {loadingRanking[group.key] ? (
                  <div className="text-[11px] text-slate-400 py-1">Loading profiles…</div>
                ) : (topProfiles[group.key]?.length ?? 0) === 0 ? (
                  <div className="text-[11px] text-slate-400 py-1">No profiles yet.</div>
                ) : (
                  topProfiles[group.key]!.map((entry) => (
                    <Link
                      key={entry.pubKey}
                      to={`/${nip19.npubEncode(entry.pubKey)}`}
                      onMouseEnter={() => setHoveredGraphUser(entry.pubKey)}
                      onMouseLeave={() => clearHoveredGraphUser(entry.pubKey)}
                      className="flex items-center justify-between gap-2 rounded-xl px-1.5 py-1 hover:bg-slate-800/70 transition-colors"
                    >
                      <span className="flex items-center gap-2 min-w-0">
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
                      <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                        {entry.count.toLocaleString()}
                      </span>
                    </Link>
                  ))
                )}
              </div>
            </details>
          ))}
        </div>
      </div>
      )}
    </div>
  );
};
