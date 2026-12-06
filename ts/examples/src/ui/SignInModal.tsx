import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  accountMethodLabel,
  authStore,
  canWriteAccount,
  parseAccountInput,
  useAuth,
  type GraphAccount,
} from "../utils/auth";
import { publishSignedEvent } from "../utils/liveNostr";
import { graphClient } from "../worker/graphClient";
import { Avatar } from "./Avatar";
import { UserName } from "./UserName";

export type SignInModalMode = "sign-in" | "create-profile" | "account";

interface SignInModalProps {
  open: boolean;
  initialMode?: SignInModalMode;
  onClose: () => void;
  onSignedIn?: (account: GraphAccount) => void;
  onSignedOut?: (pubkey: string) => void;
}

const PRIMARY_BTN =
  "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-gradient-to-t from-violet-700 to-violet-500 px-5 text-sm font-semibold text-white shadow-lg shadow-violet-950/50 transition hover:brightness-110 disabled:opacity-55 cursor-pointer";
const NEUTRAL_BTN =
  "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-slate-800/80 hover:bg-slate-700/80 border border-slate-600/60 px-5 text-sm font-semibold text-slate-100 transition disabled:opacity-55 cursor-pointer";
const SMALL_NEUTRAL_BTN =
  "inline-flex min-h-9 items-center justify-center rounded-full bg-slate-800/80 hover:bg-slate-700/80 border border-slate-600/60 px-4 text-xs font-semibold text-slate-100 transition cursor-pointer";
const FIELD_CLASS =
  "w-full rounded-full bg-slate-900/85 border border-slate-600/65 px-4 py-2.5 text-center text-sm text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-violet-400/75 transition-colors";

const AppIcon: React.FC = () => (
  <img
    src={`${import.meta.env.BASE_URL}icon-192.png`}
    alt=""
    width={48}
    height={48}
    className="w-12 h-12 rounded-2xl shadow-lg"
  />
);

export const SignInModal: React.FC<SignInModalProps> = ({
  open,
  initialMode,
  onClose,
  onSignedIn,
  onSignedOut,
}) => {
  const auth = useAuth();
  const [mode, setMode] = useState<SignInModalMode>("create-profile");
  const [keyInput, setKeyInput] = useState("");
  const [bunkerOpen, setBunkerOpen] = useState(false);
  const [bunkerInput, setBunkerInput] = useState("");
  const [profileName, setProfileName] = useState("");
  const [busy, setBusy] = useState<null | "extension" | "bunker" | "key" | "create">(null);
  const [error, setError] = useState<string | null>(null);
  const [showSecretBackup, setShowSecretBackup] = useState(false);
  const [secretRevealed, setSecretRevealed] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const bunkerInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setBusy(null);
      setError(null);
      setKeyInput("");
      setBunkerInput("");
      setBunkerOpen(false);
      setProfileName("");
      setShowSecretBackup(false);
      setSecretRevealed(false);
      setSecretCopied(false);
      return;
    }
    authStore.syncExtensionAvailability();
    const resolved: SignInModalMode =
      initialMode ?? (authStore.getSnapshot().activeAccount ? "account" : "create-profile");
    setMode(resolved);
    setError(null);
  }, [open, initialMode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        setSecretRevealed(false);
        setSecretCopied(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    if (mode === "sign-in" && bunkerOpen) {
      bunkerInputRef.current?.focus();
    } else if (mode === "create-profile") {
      nameInputRef.current?.focus();
    }
  }, [open, mode, bunkerOpen]);

  if (!open || typeof document === "undefined") return null;

  const activeAccount = auth.activeAccount;
  const hasLocalSecret = Boolean(
    activeAccount?.nsec && (activeAccount.method === "generated" || activeAccount.method === "nsec")
  );

  const switchMode = (next: SignInModalMode) => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(null);
    setError(null);
    setBunkerOpen(false);
    setShowSecretBackup(false);
    setSecretRevealed(false);
    setMode(next);
  };

  const handleExtensionLogin = async () => {
    if (busy) return;
    setBusy("extension");
    setError(null);
    try {
      const account = await authStore.signInWithExtension();
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect to your Nostr extension.");
    } finally {
      setBusy(null);
    }
  };

  const handleBunkerConnect = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    const trimmed = bunkerInput.trim();
    if (!trimmed) {
      setError("Paste a bunker:// link or NIP-05 remote signer address.");
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy("bunker");
    setError(null);
    try {
      const account = await authStore.signInWithBunker(trimmed, ctrl.signal);
      if (ctrl.signal.aborted) return;
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setError(err instanceof Error ? err.message : "Could not connect to remote signer.");
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setBusy(null);
    }
  };

  const submitKeyValue = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || busy) return;
    const parsed = parseAccountInput(trimmed);
    if (parsed.kind === "invalid") {
      setError("Enter a valid nsec, npub, hex key, or bunker:// URI.");
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(parsed.kind === "bunker" ? "bunker" : "key");
    setError(null);
    try {
      const account = await authStore.signInWithKeyInput(trimmed, ctrl.signal);
      if (ctrl.signal.aborted) return;
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setError(err instanceof Error ? err.message : "Could not sign in with that key.");
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setBusy(null);
    }
  };

  const handleKeyInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setKeyInput(val);
    setError(null);
    const native = e.nativeEvent as InputEvent | undefined;
    if (native?.inputType === "insertFromPaste") {
      const parsed = parseAccountInput(val);
      if (parsed.kind === "account") {
        void submitKeyValue(val);
      }
    }
  };

  const handleProfileNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setError(null);
    const parsed = parseAccountInput(val);
    if (parsed.kind !== "invalid") {
      setProfileName("");
      void submitKeyValue(val);
      return;
    }
    setProfileName(val);
  };

  const handleCreateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (parseAccountInput(profileName).kind !== "invalid") {
      const keyVal = profileName;
      setProfileName("");
      await submitKeyValue(keyVal);
      return;
    }
    setBusy("create");
    setError(null);
    try {
      const { account, profileEvent } = authStore.createFreshAccount(profileName.slice(0, 80));
      if (account.name) {
        void graphClient.upsertProfile({ pubKey: account.pubkey, name: account.name });
      }
      if (profileEvent) {
        void publishSignedEvent(profileEvent).catch(() => {});
      }
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create profile.");
    } finally {
      setBusy(null);
    }
  };

  const handleSignOutAccount = (account: GraphAccount) => {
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
    if (authStore.getSnapshot().accounts.length === 0) {
      onClose();
    }
  };

  const handleCopySecret = async () => {
    if (!activeAccount?.nsec || !secretRevealed) return;
    try {
      await navigator.clipboard.writeText(activeAccount.nsec);
      setSecretCopied(true);
      setTimeout(() => setSecretCopied(false), 1800);
    } catch {
      setError("Copy failed. Select the key text or download it.");
    }
  };

  const handleDownloadSecret = () => {
    if (!activeAccount?.nsec || !secretRevealed) return;
    const blob = new Blob([`${activeAccount.nsec}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `nostr-key-${activeAccount.npub.slice(0, 16)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={
        mode === "create-profile"
          ? "Join the fun"
          : mode === "account"
            ? "Account"
            : "Sign in"
      }
    >
      <button
        type="button"
        aria-label="Close sign-in dialog"
        onClick={onClose}
        className="absolute inset-0 bg-black/75 backdrop-blur-sm cursor-default"
      />

      <div className="relative z-10 w-full max-w-[24rem] max-h-[90dvh] overflow-y-auto rounded-3xl bg-[#0d1220]/95 border border-slate-600/60 p-6 shadow-2xl backdrop-blur-2xl text-slate-100">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute top-4 right-4 inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
            <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
          </svg>
        </button>

        {mode === "sign-in" && (
          <div className="flex flex-col items-center gap-3.5 pt-1">
            <AppIcon />
            <h2 className="text-xl font-bold tracking-tight">Sign in</h2>

            {auth.extensionAvailable && (
              <button
                type="button"
                data-testid="extension-login"
                disabled={busy !== null}
                onClick={() => void handleExtensionLogin()}
                className={PRIMARY_BTN}
              >
                {busy === "extension" ? "Connecting…" : "Sign in with Nostr extension"}
              </button>
            )}

            {!bunkerOpen ? (
              <button
                type="button"
                data-testid="remote-signer-toggle"
                disabled={busy !== null}
                onClick={() => {
                  setError(null);
                  setBunkerOpen(true);
                }}
                className={auth.extensionAvailable ? NEUTRAL_BTN : PRIMARY_BTN}
              >
                Sign in with remote signer
              </button>
            ) : (
              <form
                onSubmit={(e) => void handleBunkerConnect(e)}
                className="w-full flex flex-col gap-2 rounded-2xl bg-slate-900/70 border border-slate-700/70 p-3"
              >
                <div className="text-xs font-medium text-slate-300 text-center">
                  Remote signer (NIP-46 bunker)
                </div>
                <input
                  ref={bunkerInputRef}
                  type="text"
                  value={bunkerInput}
                  onChange={(e) => {
                    setBunkerInput(e.target.value);
                    setError(null);
                  }}
                  placeholder="bunker://… or name@domain"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className={FIELD_CLASS}
                />
                <div className="flex gap-2">
                  <button
                    type="submit"
                    disabled={busy !== null || !bunkerInput.trim()}
                    className={`${PRIMARY_BTN} min-h-9 text-xs`}
                  >
                    {busy === "bunker" ? "Connecting…" : "Connect"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      abortRef.current?.abort();
                      setBusy(null);
                      setBunkerOpen(false);
                    }}
                    className={`${SMALL_NEUTRAL_BTN} shrink-0`}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            <div className="flex w-full items-center gap-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400 pt-0.5">
              <span className="h-px flex-1 bg-slate-700/80" />
              <span>or use a key</span>
              <span className="h-px flex-1 bg-slate-700/80" />
            </div>

            <form
              className="w-full flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void submitKeyValue(keyInput);
              }}
            >
              <label htmlFor="graph-signin-key" className="sr-only">
                Secret or public key
              </label>
              <input
                id="graph-signin-key"
                ref={keyInputRef}
                data-testid="account-key-input"
                type="password"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={keyInput}
                onChange={handleKeyInputChange}
                placeholder="Paste secret or public key"
                className={FIELD_CLASS}
              />
              {keyInput.trim().length > 0 && (
                <button
                  type="submit"
                  data-testid="account-key-submit"
                  disabled={busy !== null}
                  className={`${PRIMARY_BTN} min-h-10`}
                >
                  {busy === "key" || busy === "bunker" ? "Signing in…" : "Continue"}
                </button>
              )}
              <p className="text-center text-xs text-slate-400">
                A public key gives read-only access.
              </p>
            </form>

            {error && (
              <div
                role="alert"
                className="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
              >
                {error}
              </div>
            )}

            <div className="mt-1 w-full flex flex-col items-center gap-2.5 border-t border-slate-800/90 pt-4">
              <span className="text-xs text-slate-400">Don&apos;t have a profile?</span>
              <button
                type="button"
                data-testid="open-create-profile"
                onClick={() => switchMode("create-profile")}
                className={SMALL_NEUTRAL_BTN}
              >
                Create a profile
              </button>
              {auth.accounts.length > 0 && (
                <button
                  type="button"
                  onClick={() => switchMode("account")}
                  className="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  Back to profiles
                </button>
              )}
            </div>
          </div>
        )}

        {mode === "create-profile" && (
          <div className="flex flex-col items-center gap-4 pt-1">
            <AppIcon />
            <h2 className="text-xl font-bold tracking-tight">Join the fun</h2>
            <form
              onSubmit={(e) => void handleCreateProfile(e)}
              className="w-full flex flex-col gap-3"
            >
              <label htmlFor="graph-create-name" className="sr-only">
                What&apos;s your name?
              </label>
              <input
                id="graph-create-name"
                ref={nameInputRef}
                data-testid="create-profile-name"
                type="text"
                maxLength={1024}
                value={profileName}
                onChange={handleProfileNameChange}
                placeholder="What's your name?"
                className={FIELD_CLASS}
              />
              {error && (
                <div
                  role="alert"
                  className="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
                >
                  {error}
                </div>
              )}
              <button
                type="submit"
                data-testid="create-profile-submit"
                disabled={busy !== null}
                className={PRIMARY_BTN}
              >
                {busy === "create"
                  ? "Starting…"
                  : busy === "key" || busy === "bunker"
                    ? "Signing in…"
                    : "Go"}
              </button>
            </form>
            <div className="mt-1 w-full flex flex-col items-center gap-2.5 border-t border-slate-800/90 pt-4">
              <span className="text-xs text-slate-400">Already have a profile?</span>
              <button
                type="button"
                data-testid="open-sign-in"
                onClick={() => switchMode("sign-in")}
                className={SMALL_NEUTRAL_BTN}
              >
                Sign in
              </button>
              {auth.accounts.length > 0 && (
                <button
                  type="button"
                  onClick={() => switchMode("account")}
                  className="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  Back to profiles
                </button>
              )}
            </div>
          </div>
        )}

        {mode === "account" && (
          <div className="flex flex-col gap-4 pt-1">
            <h2 className="text-lg font-bold tracking-tight">Profiles on this device</h2>

            {auth.accounts.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {auth.accounts.map((account) => {
                  const isActive = account.pubkey === activeAccount?.pubkey;
                  const writable = canWriteAccount(account, auth.extensionPending);
                  return (
                    <div
                      key={account.pubkey}
                      className={`flex items-center gap-2.5 rounded-2xl border px-3 py-2.5 transition-colors ${
                        isActive
                          ? "bg-violet-500/20 border-violet-400/50"
                          : "bg-slate-900/65 border-slate-700/60 hover:border-slate-600"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (!isActive) {
                            authStore.switchAccount(account.pubkey);
                            onSignedIn?.(account);
                          }
                        }}
                        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <Avatar
                          width={36}
                          pubKey={account.pubkey}
                          name={account.name}
                          showBadge={false}
                          showTooltip={false}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm truncate">
                            <UserName
                              pubKey={account.pubkey}
                              name={account.name}
                              realClassName="font-semibold text-slate-100"
                              placeholderClassName="italic text-slate-300"
                            />
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                            <span>{accountMethodLabel(account.method)}</span>
                            <span>·</span>
                            <span className={writable ? "text-emerald-300" : "text-slate-400"}>
                              {writable ? "Write access" : "Read-only"}
                            </span>
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSignOutAccount(account)}
                        title={isActive ? "Sign out" : "Remove profile"}
                        aria-label={isActive ? "Sign out" : "Remove profile"}
                        className="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer shrink-0"
                      >
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                          <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                        </svg>
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-slate-400">No profiles signed in yet.</p>
            )}

            {hasLocalSecret && activeAccount?.nsec && (
              <div className="rounded-2xl bg-slate-900/75 border border-slate-700/70 p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-200">Secret key backup</span>
                  <button
                    type="button"
                    onClick={() => {
                      setShowSecretBackup((v) => !v);
                      setSecretRevealed(false);
                      setSecretCopied(false);
                    }}
                    className="text-xs font-medium text-violet-300 hover:text-violet-200 cursor-pointer"
                  >
                    {showSecretBackup ? "Hide" : "Back up key"}
                  </button>
                </div>
                {showSecretBackup && (
                  <>
                    <p className="text-[11px] leading-relaxed text-slate-400">
                      Keep this key somewhere safe. Anyone with it can sign in as you.
                    </p>
                    {secretRevealed ? (
                      <>
                        <textarea
                          readOnly
                          rows={2}
                          value={activeAccount.nsec}
                          onFocus={(e) => e.currentTarget.select()}
                          className="w-full resize-none rounded-xl bg-slate-950/90 border border-slate-700/80 p-2.5 font-mono text-[11px] text-slate-200 focus:outline-none"
                        />
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopySecret()}
                            className="px-3 py-1.5 rounded-full bg-violet-500/30 hover:bg-violet-500/40 border border-violet-400/50 text-xs font-semibold text-white cursor-pointer"
                          >
                            {secretCopied ? "Copied" : "Copy nsec"}
                          </button>
                          <button
                            type="button"
                            onClick={handleDownloadSecret}
                            className={SMALL_NEUTRAL_BTN}
                          >
                            Download .txt
                          </button>
                        </div>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSecretRevealed(true)}
                        className="self-start px-3 py-1.5 rounded-full bg-violet-500/30 hover:bg-violet-500/40 border border-violet-400/50 text-xs font-semibold text-white cursor-pointer"
                      >
                        Reveal secret key
                      </button>
                    )}
                  </>
                )}
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
              >
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2 pt-1 border-t border-slate-800/90">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => switchMode("sign-in")}
                  className={`${NEUTRAL_BTN} min-h-10 text-xs`}
                >
                  Add account
                </button>
                <button
                  type="button"
                  onClick={() => switchMode("create-profile")}
                  className={`${NEUTRAL_BTN} min-h-10 text-xs`}
                >
                  Create profile
                </button>
              </div>
              {activeAccount && (
                <button
                  type="button"
                  data-testid="modal-sign-out"
                  onClick={() => handleSignOutAccount(activeAccount)}
                  className="inline-flex min-h-10 w-full items-center justify-center rounded-full bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/40 px-4 text-xs font-semibold text-rose-200 transition-colors cursor-pointer"
                >
                  Sign out
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};
