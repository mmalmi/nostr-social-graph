import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import QRCode from "qrcode";
import type { NostrEvent } from "nostr-pubsub";
import { useAuth } from "../utils/auth";
import {
  CURRENCY_LABELS,
  FIAT_CURRENCIES,
  convertFiatToSats,
  convertSats,
  formatSatsAmount,
  isFiatCurrency,
  useExchangeRates,
  type FiatExchangeRateCurrency,
} from "../utils/exchangeRates";
import {
  fetchUserLightningInfo,
  getCachedLightningInfo,
  type LightningProfileInfo,
} from "../utils/liveNostr";
import { formatCompactStat } from "../utils/noteParser";
import { settingsStore, useAppSettings } from "../utils/settings";
import {
  createTipInvoice,
  DEFAULT_ZAP_SATS,
  getFiatPresetsForCurrency,
  getZapEndpointUrl,
  lightningPaymentUrl,
  MAX_ZAP_COMMENT_LENGTH,
  MAX_ZAP_SATS,
  tryPayWithWebLn,
  ZAP_SATS_PRESETS,
} from "../utils/zaps";
import { Avatar } from "./Avatar";
import { UserName } from "./UserName";

export interface ZapModalTarget {
  recipientPubKey: string;
  recipientName?: string;
  recipientNip05?: string;
  recipientPicture?: string;
  recipientDistance?: number;
  recipientMutualCount?: number;
  targetEvent?: Pick<NostrEvent, "id" | "kind" | "pubkey"> | null;
}

export interface ZapModalProps {
  open: boolean;
  target: ZapModalTarget | null;
  onClose: () => void;
  onPaid?: (amountSats: number, target: ZapModalTarget) => void;
}

interface ActiveInvoiceState {
  invoice: string;
  amountSats: number;
  fallbackReason?: string;
}

function formatFiatChip(value: number, currency: FiatExchangeRateCurrency): string {
  try {
    const isJpy = currency === "JPY";
    const frac = isJpy ? 0 : Number.isInteger(value) ? 0 : 2;
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: frac,
      maximumFractionDigits: isJpy ? 0 : 2,
    }).format(value);
  } catch {
    return `${value} ${currency}`;
  }
}

type ZapCurrencyOption = FiatExchangeRateCurrency | "SAT";
const ZAP_CURRENCY_OPTIONS: readonly ZapCurrencyOption[] = [...FIAT_CURRENCIES, "SAT"];

export const ZapModal: React.FC<ZapModalProps> = ({ open, target, onClose, onPaid }) => {
  const titleId = useId();
  const settings = useAppSettings();
  const auth = useAuth();
  const currency = settings.primaryCurrency;
  // Fetch BTC exchange rates whenever modal is open so any fiat option in the dropdown is live
  const exchangeRates = useExchangeRates(open ? (isFiatCurrency(currency) ? currency : "USD") : currency);
  const canUseFiat = isFiatCurrency(currency) && Boolean(exchangeRates?.rates[currency]);

  const [inputUnit, setInputUnit] = useState<"fiat" | "sats">(() =>
    canUseFiat ? "fiat" : "sats"
  );
  const [currencyMenuOpen, setCurrencyMenuOpen] = useState(false);
  const [currencyMenuPos, setCurrencyMenuPos] = useState<{ top: number; left: number }>({
    top: 0,
    left: 0,
  });
  const [lastFiatCurrency, setLastFiatCurrency] = useState<FiatExchangeRateCurrency>(() =>
    isFiatCurrency(currency) ? currency : "USD"
  );
  const [amountInput, setAmountInput] = useState<string>(() => {
    if (settings.defaultZapSats > 0) return String(settings.defaultZapSats);
    return canUseFiat ? (currency === "JPY" ? "100" : "1") : String(DEFAULT_ZAP_SATS);
  });
  const [comment, setComment] = useState<string>(() => settings.defaultZapComment);
  const [saveDefault, setSaveDefault] = useState(false);
  const [lightningInfo, setLightningInfo] = useState<LightningProfileInfo | null>(null);
  const [loadingAddress, setLoadingAddress] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeInvoice, setActiveInvoice] = useState<ActiveInvoiceState | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [qrRetrySeq, setQrRetrySeq] = useState(0);
  const [invoiceCopied, setInvoiceCopied] = useState(false);

  const userEditedRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const currencyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const currencyMenuRef = useRef<HTMLDivElement | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isFiatCurrency(currency)) {
      setLastFiatCurrency(currency);
    }
  }, [currency]);

  const recipientPubKey = target?.recipientPubKey?.toLowerCase() ?? "";

  // Reset form state whenever the modal opens or target changes
  useEffect(() => {
    if (!open || !recipientPubKey) {
      setActiveInvoice(null);
      setQrDataUrl(null);
      setQrError(null);
      setError(null);
      setPending(false);
      setInvoiceCopied(false);
      setSaveDefault(false);
      setCurrencyMenuOpen(false);
      return;
    }

    userEditedRef.current = false;
    setActiveInvoice(null);
    setQrDataUrl(null);
    setQrError(null);
    setError(null);
    setPending(false);
    setInvoiceCopied(false);
    setSaveDefault(false);
    setCurrencyMenuOpen(false);

    const curSettings = settingsStore.getState();
    setComment(curSettings.defaultZapComment);

    const fiatAvailable =
      isFiatCurrency(curSettings.primaryCurrency) &&
      Boolean(exchangeRates?.rates[curSettings.primaryCurrency]);

    if (fiatAvailable) {
      setInputUnit("fiat");
      if (curSettings.defaultZapSats > 0) {
        const converted = convertSats(
          curSettings.defaultZapSats,
          curSettings.primaryCurrency,
          exchangeRates
        );
        if (converted !== null && converted > 0) {
          const decimals = curSettings.primaryCurrency === "JPY" ? 0 : 2;
          setAmountInput(converted.toFixed(decimals).replace(/\.00$/, ""));
        } else {
          setAmountInput(curSettings.primaryCurrency === "JPY" ? "100" : "1");
        }
      } else {
        setAmountInput(curSettings.primaryCurrency === "JPY" ? "100" : "1");
      }
    } else {
      setInputUnit("sats");
      setAmountInput(String(curSettings.defaultZapSats || DEFAULT_ZAP_SATS));
    }

    const cached = getCachedLightningInfo(recipientPubKey);
    if (cached) {
      setLightningInfo(cached);
      setLoadingAddress(false);
      return;
    }

    setLightningInfo(null);
    setLoadingAddress(true);
    let cancelled = false;
    const req = fetchUserLightningInfo(recipientPubKey, { timeoutMs: 4_000 });
    void req.promise.then((info) => {
      if (cancelled) return;
      setLightningInfo(info);
      setLoadingAddress(false);
    });
    return () => {
      cancelled = true;
      req.cancel();
    };
    // Intentionally reset only on open / recipient / targetEvent identity change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, recipientPubKey, target?.targetEvent?.id]);

  // If fiat rates arrive shortly after opening and user hasn't typed yet, adopt fiat default smoothly
  useEffect(() => {
    if (!open || userEditedRef.current || activeInvoice) return;
    if (canUseFiat && inputUnit === "sats" && isFiatCurrency(currency)) {
      const curSettings = settingsStore.getState();
      setInputUnit("fiat");
      if (curSettings.defaultZapSats > 0) {
        const converted = convertSats(curSettings.defaultZapSats, currency, exchangeRates);
        if (converted !== null && converted > 0) {
          const decimals = currency === "JPY" ? 0 : 2;
          setAmountInput(converted.toFixed(decimals).replace(/\.00$/, ""));
          return;
        }
      }
      setAmountInput(currency === "JPY" ? "100" : "1");
    } else if (!canUseFiat && inputUnit === "fiat") {
      setInputUnit("sats");
      setAmountInput(String(settingsStore.getState().defaultZapSats || DEFAULT_ZAP_SATS));
    }
  }, [open, canUseFiat, currency, exchangeRates, inputUnit, activeInvoice]);

  // Focus & Escape handling
  useEffect(() => {
    if (!open) return;
    const prevFocused =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const raf = requestAnimationFrame(() => {
      dialogRef.current?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (currencyMenuOpen) {
          setCurrencyMenuOpen(false);
          currencyTriggerRef.current?.focus();
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown, true);
      if (prevFocused?.isConnected) {
        prevFocused.focus({ preventScroll: true });
      }
    };
  }, [open, onClose, currencyMenuOpen]);

  // Position & dismiss the floating currency dropdown portal
  useLayoutEffect(() => {
    if (!currencyMenuOpen) return;
    const updatePos = () => {
      const trigger = currencyTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuW = 152;
      const menuH = 276;
      const left = Math.max(8, Math.min(Math.round(rect.right - menuW), window.innerWidth - menuW - 8));
      const below = Math.round(rect.bottom + 6);
      const top =
        below + menuH < window.innerHeight
          ? below
          : Math.max(8, Math.round(rect.top - menuH - 6));
      setCurrencyMenuPos({ top, left });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
    };
  }, [currencyMenuOpen]);

  useEffect(() => {
    if (!currencyMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const node = e.target as Node | null;
      if (
        (currencyTriggerRef.current && currencyTriggerRef.current.contains(node)) ||
        (currencyMenuRef.current && currencyMenuRef.current.contains(node))
      ) {
        return;
      }
      setCurrencyMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [currencyMenuOpen]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Generate QR code whenever an invoice is shown (with L-level & SVG fallbacks + visible error state)
  useEffect(() => {
    const rawInvoice = activeInvoice?.invoice?.trim();
    if (!rawInvoice) {
      setQrDataUrl(null);
      setQrError(null);
      return;
    }
    let cancelled = false;
    setQrDataUrl(null);
    setQrError(null);

    const payload = rawInvoice.toUpperCase();
    const renderQr = async (): Promise<string> => {
      const qrApi = (QRCode as unknown as {
        toDataURL?: typeof QRCode.toDataURL;
        toString?: typeof QRCode.toString;
        default?: { toDataURL?: typeof QRCode.toDataURL; toString?: typeof QRCode.toString };
      });
      const toDataURL = qrApi.toDataURL ?? qrApi.default?.toDataURL;
      const toString = qrApi.toString ?? qrApi.default?.toString;

      let lastErr: unknown = null;
      if (typeof toDataURL === "function") {
        for (const level of ["M", "L"] as const) {
          try {
            const url = await toDataURL(payload, {
              width: 240,
              margin: 2,
              errorCorrectionLevel: level,
              color: { dark: "#0f172a", light: "#ffffff" },
            });
            if (url) return url;
          } catch (err) {
            lastErr = err;
          }
        }
      }
      if (typeof toString === "function") {
        try {
          const svg = await toString(payload, {
            type: "svg",
            margin: 2,
            errorCorrectionLevel: "L",
            color: { dark: "#0f172a", light: "#ffffff" },
          });
          if (svg) {
            return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error(typeof lastErr === "string" && lastErr ? lastErr : "Failed to generate QR code.");
    };

    void renderQr()
      .then((url) => {
        if (!cancelled) {
          setQrDataUrl(url);
          setQrError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setQrDataUrl(null);
          setQrError(err instanceof Error ? err.message : "Could not render QR code.");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeInvoice?.invoice, qrRetrySeq]);

  const parsedInputNumber = useMemo(() => {
    const clean = amountInput.trim().replace(",", ".");
    if (!clean) return null;
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [amountInput]);

  const resolvedSats = useMemo(() => {
    if (parsedInputNumber === null) return null;
    if (inputUnit === "fiat" && isFiatCurrency(currency) && exchangeRates) {
      const sats = convertFiatToSats(parsedInputNumber, currency, exchangeRates);
      return sats !== null && sats <= MAX_ZAP_SATS ? sats : null;
    }
    const sats = Math.round(parsedInputNumber);
    return Number.isSafeInteger(sats) && sats > 0 && sats <= MAX_ZAP_SATS ? sats : null;
  }, [parsedInputNumber, inputUnit, currency, exchangeRates]);

  const secondaryConversionHint = useMemo(() => {
    if (!resolvedSats) return "";
    if (inputUnit === "fiat") {
      return `≈ ${resolvedSats.toLocaleString()} sats`;
    }
    const hintFiat = isFiatCurrency(currency) ? currency : lastFiatCurrency;
    if (exchangeRates?.rates[hintFiat]) {
      const formatted = formatSatsAmount(resolvedSats, hintFiat, exchangeRates);
      return formatted !== "—" ? `≈ ${formatted}` : "";
    }
    return "";
  }, [resolvedSats, inputUnit, currency, lastFiatCurrency, exchangeRates]);

  const endpointUrl = useMemo(() => getZapEndpointUrl(lightningInfo), [lightningInfo]);
  const hasAddress = Boolean(endpointUrl);

  const activeCurrencyOption: ZapCurrencyOption =
    inputUnit === "fiat" && isFiatCurrency(currency) ? currency : "SAT";

  const handleSelectCurrency = useCallback(
    (next: ZapCurrencyOption) => {
      setCurrencyMenuOpen(false);
      setError(null);
      if (next === activeCurrencyOption) return;
      userEditedRef.current = true;
      const currentSats = resolvedSats ?? DEFAULT_ZAP_SATS;
      settingsStore.update({ primaryCurrency: next });

      if (next === "SAT") {
        setInputUnit("sats");
        setAmountInput(String(currentSats));
        return;
      }

      if (exchangeRates?.rates[next]) {
        setInputUnit("fiat");
        const converted = convertSats(currentSats, next, exchangeRates);
        if (converted !== null && converted > 0) {
          const decimals = next === "JPY" ? 0 : 2;
          setAmountInput(converted.toFixed(decimals).replace(/\.00$/, ""));
        } else {
          setAmountInput(next === "JPY" ? "100" : "1");
        }
      } else {
        setInputUnit("sats");
        setAmountInput(String(currentSats));
      }
    },
    [activeCurrencyOption, resolvedSats, exchangeRates]
  );

  const handleCopyInvoice = useCallback(async () => {
    if (!activeInvoice?.invoice) return;
    try {
      await navigator.clipboard.writeText(activeInvoice.invoice);
      setInvoiceCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setInvoiceCopied(false), 1800);
    } catch {
      // ignore clipboard denial
    }
  }, [activeInvoice?.invoice]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target || pending || !resolvedSats || !hasAddress) return;
    const trimmedComment = comment.trim().slice(0, MAX_ZAP_COMMENT_LENGTH);
    if (saveDefault) {
      settingsStore.update({
        defaultZapSats: resolvedSats,
        defaultZapComment: trimmedComment,
      });
    }
    setPending(true);
    setError(null);
    try {
      const result = await createTipInvoice({
        recipientPubKey: target.recipientPubKey,
        targetEvent: target.targetEvent,
        lightningInfo,
        amountSats: resolvedSats,
        comment: trimmedComment,
        account: auth.activeAccount,
      });
      const weblnOutcome = await tryPayWithWebLn(result.invoice, result.amountSats);
      if (weblnOutcome.paid) {
        onPaid?.(result.amountSats, target);
        onClose();
      } else {
        setActiveInvoice({
          invoice: result.invoice,
          amountSats: result.amountSats,
          fallbackReason: weblnOutcome.fallbackReason,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create Lightning invoice.");
    } finally {
      setPending(false);
    }
  };

  if (!open || !target || typeof document === "undefined") return null;

  const fiatPresets =
    inputUnit === "fiat" && isFiatCurrency(currency)
      ? getFiatPresetsForCurrency(currency)
      : null;

  const invoiceFiatLabel =
    activeInvoice && isFiatCurrency(currency) && exchangeRates
      ? formatSatsAmount(activeInvoice.amountSats, currency, exchangeRates)
      : null;

  const submitLabel = (() => {
    if (pending) return "Creating invoice…";
    if (!resolvedSats) return "Send tip";
    if (inputUnit === "fiat" && isFiatCurrency(currency) && parsedInputNumber !== null) {
      return `Tip ${formatFiatChip(parsedInputNumber, currency)}`;
    }
    return `Tip ${resolvedSats.toLocaleString()} sats`;
  })();

  return createPortal(
    <div
      data-testid="zap-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-5 bg-black/70 backdrop-blur-sm select-none"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="zap-modal"
        className="w-full max-w-[25rem] max-h-[calc(100dvh-1.5rem)] overflow-y-auto rounded-3xl border glass-popover p-5 text-slate-100 shadow-2xl outline-none flex flex-col gap-4"
      >
        {/* Header */}
        <header className="flex items-center gap-3">
          <Avatar
            width={40}
            pubKey={recipientPubKey}
            name={target.recipientName}
            nip05={target.recipientNip05}
            picture={target.recipientPicture}
            distance={target.recipientDistance}
            followedByFriendsCount={target.recipientMutualCount}
            lookupIfMissing={false}
          />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="truncate text-base font-semibold text-white">
              Tip{" "}
              <UserName
                pubKey={recipientPubKey}
                name={target.recipientName}
                nip05={target.recipientNip05}
                realClassName="text-white"
                placeholderClassName="text-slate-300"
                lookupIfMissing={false}
              />
            </h2>
            <div
              data-testid="zap-modal-address"
              className="truncate text-[11px] text-slate-400 select-text"
            >
              {loadingAddress
                ? "Looking up Lightning address…"
                : lightningInfo?.lud16
                  ? lightningInfo.lud16
                  : lightningInfo?.lud06
                    ? "Lightning LNURL"
                    : "No Lightning address found"}
            </div>
          </div>
          <button
            type="button"
            data-testid="zap-modal-close"
            aria-label="Close tip modal"
            onClick={onClose}
            className="inline-flex items-center justify-center w-9 h-9 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </header>

        {activeInvoice ? (
          <div data-testid="zap-modal-invoice" className="flex flex-col items-center gap-3">
            <p className="text-center text-xs text-slate-300">
              Scan or copy to pay{" "}
              <strong className="text-white tabular-nums">
                {invoiceFiatLabel && invoiceFiatLabel !== "—"
                  ? `${invoiceFiatLabel} (${activeInvoice.amountSats.toLocaleString()} sats)`
                  : `${activeInvoice.amountSats.toLocaleString()} sats`}
              </strong>
            </p>
            {activeInvoice.fallbackReason && (
              <p className="w-full rounded-xl bg-amber-500/15 border border-amber-400/35 px-3 py-1.5 text-[11px] text-amber-200 text-center">
                {activeInvoice.fallbackReason}
              </p>
            )}
            <div
              className={`w-[228px] h-[228px] rounded-2xl p-2.5 flex items-center justify-center shadow-lg ${
                qrError ? "bg-slate-900/90 border border-rose-400/40" : "bg-white"
              }`}
            >
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="Lightning invoice QR code"
                  data-testid="zap-modal-qr"
                  width={208}
                  height={208}
                  className="w-full h-full object-contain block"
                />
              ) : qrError ? (
                <div
                  role="alert"
                  data-testid="zap-modal-qr-error"
                  className="flex flex-col items-center justify-center gap-2 text-center px-3"
                >
                  <div className="text-xs font-semibold text-rose-200">QR unavailable</div>
                  <div className="text-[11px] text-rose-300/90 break-words leading-snug">
                    {qrError}
                  </div>
                  <button
                    type="button"
                    onClick={() => setQrRetrySeq((n) => n + 1)}
                    className="px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <div className="w-full h-full rounded-xl bg-slate-200 animate-pulse" />
              )}
            </div>

            <div className="w-full flex items-center gap-1.5 rounded-xl bg-slate-900/75 border border-slate-700/60 px-3 py-2">
              <code
                data-testid="zap-modal-bolt11"
                className="min-w-0 flex-1 truncate text-[11px] text-slate-300 font-mono select-all"
              >
                {activeInvoice.invoice}
              </code>
              <button
                type="button"
                data-testid="zap-modal-copy-invoice"
                onClick={() => void handleCopyInvoice()}
                className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors cursor-pointer ${
                  invoiceCopied
                    ? "bg-emerald-500/25 text-emerald-200 border border-emerald-400/40"
                    : "glass-btn text-slate-200"
                }`}
              >
                {invoiceCopied ? "Copied" : "Copy"}
              </button>
            </div>

            <a
              data-testid="zap-modal-open-wallet"
              href={lightningPaymentUrl(activeInvoice.invoice)}
              className="w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-full bg-amber-400 hover:bg-amber-300 text-amber-950 font-semibold text-sm transition-colors no-underline shadow-lg shadow-amber-950/30"
            >
              <svg viewBox="0 0 16 17" fill="currentColor" className="w-4 h-4 shrink-0" aria-hidden="true">
                <path
                  fillRule="evenodd"
                  clipRule="evenodd"
                  d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
                />
              </svg>
              Open in wallet
            </a>

            <button
              type="button"
              onClick={() => {
                setActiveInvoice(null);
                setError(null);
              }}
              className="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
            >
              Change amount
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
            {/* Preset buttons */}
            <div className="grid grid-cols-3 gap-2" role="group" aria-label="Tip amount presets">
              {fiatPresets && isFiatCurrency(currency)
                ? fiatPresets.map((preset) => {
                    const selected =
                      parsedInputNumber !== null && Math.abs(parsedInputNumber - preset) < 1e-6;
                    return (
                      <button
                        key={preset}
                        type="button"
                        data-testid={`zap-preset-${preset}`}
                        aria-pressed={selected}
                        onClick={() => {
                          userEditedRef.current = true;
                          setAmountInput(String(preset));
                          setError(null);
                        }}
                        className={`min-h-10 rounded-2xl text-sm font-semibold tabular-nums transition-colors cursor-pointer ${
                          selected
                            ? "bg-amber-400 text-amber-950 shadow-sm"
                            : "bg-slate-800/75 hover:bg-slate-700/80 text-slate-100 border border-slate-700/60"
                        }`}
                      >
                        {formatFiatChip(preset, currency)}
                      </button>
                    );
                  })
                : ZAP_SATS_PRESETS.map((preset) => {
                    const selected = resolvedSats === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        data-testid={`zap-preset-${preset}`}
                        aria-pressed={selected}
                        onClick={() => {
                          userEditedRef.current = true;
                          setAmountInput(String(preset));
                          setError(null);
                        }}
                        className={`min-h-10 rounded-2xl text-sm font-semibold tabular-nums transition-colors cursor-pointer ${
                          selected
                            ? "bg-amber-400 text-amber-950 shadow-sm"
                            : "bg-slate-800/75 hover:bg-slate-700/80 text-slate-100 border border-slate-700/60"
                        }`}
                      >
                        {formatCompactStat(preset)}
                      </button>
                    );
                  })}
            </div>

            {/* Amount input + live conversion + unit toggle */}
            <div className="relative flex items-center">
              <label htmlFor="zap-amount-input" className="sr-only">
                Tip amount
              </label>
              <input
                id="zap-amount-input"
                data-testid="zap-modal-amount"
                type="number"
                inputMode={inputUnit === "fiat" ? "decimal" : "numeric"}
                min={inputUnit === "fiat" ? "0.01" : "1"}
                max={inputUnit === "fiat" ? undefined : MAX_ZAP_SATS}
                step={inputUnit === "fiat" ? "any" : "1"}
                value={amountInput}
                onChange={(e) => {
                  userEditedRef.current = true;
                  setAmountInput(e.target.value);
                  setError(null);
                }}
                placeholder={inputUnit === "fiat" ? "1.00" : "21"}
                className="w-full rounded-2xl glass-input pl-4 pr-36 py-2.5 text-sm font-medium tabular-nums text-white placeholder:text-slate-400"
              />
              <div className="absolute right-2.5 inset-y-0 flex items-center gap-2">
                {secondaryConversionHint && (
                  <span
                    data-testid="zap-modal-conversion"
                    className="text-[11px] text-slate-400 tabular-nums pointer-events-none"
                  >
                    {secondaryConversionHint}
                  </span>
                )}
                <button
                  ref={currencyTriggerRef}
                  type="button"
                  data-testid="zap-modal-currency-trigger"
                  aria-haspopup="listbox"
                  aria-expanded={currencyMenuOpen}
                  aria-label="Select tip currency"
                  onClick={() => setCurrencyMenuOpen((v) => !v)}
                  className="inline-flex items-center gap-1 pl-2.5 pr-1.5 py-1 rounded-full bg-slate-800/90 hover:bg-slate-700 border border-slate-600/70 text-[11px] font-semibold text-slate-100 transition-colors cursor-pointer"
                >
                  <span>{activeCurrencyOption === "SAT" ? "sats" : activeCurrencyOption}</span>
                  <svg
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    className={`w-3 h-3 text-slate-400 transition-transform ${
                      currencyMenuOpen ? "rotate-180" : ""
                    }`}
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>
              </div>
            </div>

            {/* Comment */}
            <div>
              <label htmlFor="zap-comment-input" className="sr-only">
                Optional comment
              </label>
              <input
                id="zap-comment-input"
                data-testid="zap-modal-comment"
                type="text"
                maxLength={MAX_ZAP_COMMENT_LENGTH}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Add a note (optional)"
                className="w-full rounded-2xl glass-input px-4 py-2.5 text-sm text-white placeholder:text-slate-400"
              />
            </div>

            {/* Save default */}
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none px-1">
              <input
                type="checkbox"
                data-testid="zap-modal-save-default"
                checked={saveDefault}
                onChange={(e) => setSaveDefault(e.target.checked)}
                className="checkbox checkbox-xs checkbox-warning rounded"
              />
              <span>Save as default tip</span>
            </label>

            {!loadingAddress && !hasAddress && (
              <div
                role="status"
                data-testid="zap-modal-no-address"
                className="rounded-xl bg-slate-800/75 border border-slate-700/70 px-3 py-2 text-xs text-slate-300"
              >
                This profile doesn&apos;t have a Lightning address set yet.
              </div>
            )}

            {error && (
              <div
                role="alert"
                data-testid="zap-modal-error"
                className="rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-xs text-rose-200"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              data-testid="zap-modal-submit"
              disabled={pending || loadingAddress || !hasAddress || !resolvedSats}
              className="w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-full bg-amber-400 hover:bg-amber-300 text-amber-950 font-semibold text-sm transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed shadow-lg shadow-amber-950/30"
            >
              <svg viewBox="0 0 16 17" fill="currentColor" className="w-4 h-4 shrink-0" aria-hidden="true">
                <path
                  fillRule="evenodd"
                  clipRule="evenodd"
                  d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
                />
              </svg>
              <span>{submitLabel}</span>
            </button>
          </form>
        )}
      </div>

      {currencyMenuOpen &&
        createPortal(
          <div
            ref={currencyMenuRef}
            role="listbox"
            aria-label="Tip currency"
            data-testid="zap-modal-currency-menu"
            style={{ top: currencyMenuPos.top, left: currencyMenuPos.left, width: 152 }}
            className="fixed z-[60] rounded-2xl border glass-popover p-1.5 flex flex-col gap-0.5 text-slate-100 select-none"
          >
            {ZAP_CURRENCY_OPTIONS.map((code) => {
              const selected = code === activeCurrencyOption;
              const disabled = code !== "SAT" && !exchangeRates?.rates[code];
              return (
                <button
                  key={code}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={disabled}
                  data-testid={`zap-modal-currency-${code}`}
                  onClick={() => handleSelectCurrency(code)}
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-xs font-medium text-left transition-colors ${
                    selected
                      ? "bg-violet-500/25 text-white"
                      : disabled
                        ? "text-slate-500 cursor-not-allowed"
                        : "text-slate-200 hover:bg-slate-800/80 hover:text-white cursor-pointer"
                  }`}
                >
                  <span>{code === "SAT" ? "sats (SAT)" : CURRENCY_LABELS[code]}</span>
                  {selected && (
                    <svg
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      className="w-3.5 h-3.5 text-violet-300 shrink-0"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z"
                        clipRule="evenodd"
                      />
                    </svg>
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>,
    document.body
  );
};
