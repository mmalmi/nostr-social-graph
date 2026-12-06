<script lang="ts" module>
  import type { NostrEvent } from "nostr-pubsub";

  export interface ZapModalTarget {
    recipientPubKey: string;
    recipientName?: string;
    recipientNip05?: string;
    recipientPicture?: string;
    recipientDistance?: number;
    recipientMutualCount?: number;
    targetEvent?: Pick<NostrEvent, "id" | "kind" | "pubkey"> | null;
  }
</script>

<script lang="ts">
  import QRCode from "qrcode";
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import {
    CURRENCY_LABELS,
    FIAT_CURRENCIES,
    convertFiatToSats,
    convertSats,
    ensureExchangeRates,
    formatSatsAmount,
    isFiatCurrency,
    type FiatExchangeRateCurrency,
  } from "../utils/exchangeRates";
  import { portal } from "../utils/infiniteScroll";
  import {
    fetchUserLightningInfo,
    getCachedLightningInfo,
    type LightningProfileInfo,
  } from "../utils/liveNostr";
  import { formatCompactStat } from "../utils/noteParser";
  import { settingsStore } from "../utils/settings";
  import { appSettings, authState, exchangeRateState } from "../utils/stores";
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
  import Avatar from "./Avatar.svelte";
  import UserName from "./UserName.svelte";

  interface ActiveInvoiceState {
    invoice: string;
    amountSats: number;
    fallbackReason?: string;
  }

  type ZapCurrencyOption = FiatExchangeRateCurrency | "SAT";
  const ZAP_CURRENCY_OPTIONS: readonly ZapCurrencyOption[] = [...FIAT_CURRENCIES, "SAT"];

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

  interface Props {
    open: boolean;
    target: ZapModalTarget | null;
    onClose: () => void;
    onPaid?: (amountSats: number, target: ZapModalTarget) => void;
  }

  let { open, target, onClose, onPaid = undefined }: Props = $props();

  const titleId = `zap-modal-title-${Math.random().toString(36).slice(2, 8)}`;

  const currency = $derived($appSettings.primaryCurrency);
  const rates = $derived($exchangeRateState);
  const canUseFiat = $derived(isFiatCurrency(currency) && Boolean(rates?.rates[currency]));
  const recipientPubKey = $derived(target?.recipientPubKey?.toLowerCase() ?? "");

  let inputUnit = $state<"fiat" | "sats">("sats");
  let currencyMenuOpen = $state(false);
  let currencyMenuTop = $state(0);
  let currencyMenuLeft = $state(0);
  let lastFiatCurrency = $state<FiatExchangeRateCurrency>("USD");
  let amountInput = $state(String(DEFAULT_ZAP_SATS));
  let comment = $state("");
  let saveDefault = $state(false);
  let lightningInfo = $state<LightningProfileInfo | null>(null);
  let loadingAddress = $state(false);
  let pending = $state(false);
  let error = $state<string | null>(null);
  let activeInvoice = $state<ActiveInvoiceState | null>(null);
  let qrDataUrl = $state<string | null>(null);
  let qrError = $state<string | null>(null);
  let qrRetrySeq = $state(0);
  let invoiceCopied = $state(false);

  let userEdited = false;
  let dialogEl = $state<HTMLDivElement | null>(null);
  let currencyTriggerEl = $state<HTMLButtonElement | null>(null);
  let currencyMenuEl = $state<HTMLDivElement | null>(null);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    ensureExchangeRates(open ? (isFiatCurrency(currency) ? currency : "USD") : currency);
  });

  $effect(() => {
    if (isFiatCurrency(currency)) {
      lastFiatCurrency = currency;
    }
  });

  // Reset form state whenever modal opens or recipient / target event changes
  $effect(() => {
    const isOpen = open;
    const pk = recipientPubKey;
    const _evId = target?.targetEvent?.id;
    void _evId;

    if (!isOpen || !pk) {
      activeInvoice = null;
      qrDataUrl = null;
      qrError = null;
      error = null;
      pending = false;
      invoiceCopied = false;
      saveDefault = false;
      currencyMenuOpen = false;
      return;
    }

    userEdited = false;
    activeInvoice = null;
    qrDataUrl = null;
    qrError = null;
    error = null;
    pending = false;
    invoiceCopied = false;
    saveDefault = false;
    currencyMenuOpen = false;

    const curSettings = settingsStore.getState();
    comment = curSettings.defaultZapComment;

    const currentRates = $exchangeRateState;
    const fiatAvailable =
      isFiatCurrency(curSettings.primaryCurrency) &&
      Boolean(currentRates?.rates[curSettings.primaryCurrency]);

    if (fiatAvailable) {
      inputUnit = "fiat";
      if (curSettings.defaultZapSats > 0) {
        const converted = convertSats(
          curSettings.defaultZapSats,
          curSettings.primaryCurrency,
          currentRates
        );
        if (converted !== null && converted > 0) {
          const decimals = curSettings.primaryCurrency === "JPY" ? 0 : 2;
          amountInput = converted.toFixed(decimals).replace(/\.00$/, "");
        } else {
          amountInput = curSettings.primaryCurrency === "JPY" ? "100" : "1";
        }
      } else {
        amountInput = curSettings.primaryCurrency === "JPY" ? "100" : "1";
      }
    } else {
      inputUnit = "sats";
      amountInput = String(curSettings.defaultZapSats || DEFAULT_ZAP_SATS);
    }

    const cached = getCachedLightningInfo(pk);
    if (cached) {
      lightningInfo = cached;
      loadingAddress = false;
      return;
    }

    lightningInfo = null;
    loadingAddress = true;
    let cancelled = false;
    const req = fetchUserLightningInfo(pk, { timeoutMs: 4_000 });
    void req.promise.then((info) => {
      if (cancelled) return;
      lightningInfo = info;
      loadingAddress = false;
    });
    return () => {
      cancelled = true;
      req.cancel();
    };
  });

  // Adopt fiat default smoothly if rates arrive right after opening before user edits
  $effect(() => {
    if (!open || userEdited || activeInvoice) return;
    if (canUseFiat && inputUnit === "sats" && isFiatCurrency(currency)) {
      const curSettings = settingsStore.getState();
      inputUnit = "fiat";
      if (curSettings.defaultZapSats > 0) {
        const converted = convertSats(curSettings.defaultZapSats, currency, rates);
        if (converted !== null && converted > 0) {
          const decimals = currency === "JPY" ? 0 : 2;
          amountInput = converted.toFixed(decimals).replace(/\.00$/, "");
          return;
        }
      }
      amountInput = currency === "JPY" ? "100" : "1";
    } else if (!canUseFiat && inputUnit === "fiat") {
      inputUnit = "sats";
      amountInput = String(settingsStore.getState().defaultZapSats || DEFAULT_ZAP_SATS);
    }
  });

  // Focus & capture-phase Escape handling
  $effect(() => {
    if (!open) return;
    const prevFocused =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const raf = requestAnimationFrame(() => {
      dialogEl?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (currencyMenuOpen) {
          currencyMenuOpen = false;
          currencyTriggerEl?.focus();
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
  });

  // Currency dropdown portal position & outside-click dismiss
  $effect(() => {
    if (!currencyMenuOpen) return;
    const updatePos = () => {
      if (!currencyTriggerEl) return;
      const rect = currencyTriggerEl.getBoundingClientRect();
      const menuW = 152;
      const menuH = 276;
      currencyMenuLeft = Math.max(
        8,
        Math.min(Math.round(rect.right - menuW), window.innerWidth - menuW - 8)
      );
      const below = Math.round(rect.bottom + 6);
      currencyMenuTop =
        below + menuH < window.innerHeight ? below : Math.max(8, Math.round(rect.top - menuH - 6));
    };
    updatePos();
    const onPointerDown = (e: PointerEvent) => {
      const node = e.target as Node | null;
      if (
        (currencyTriggerEl && currencyTriggerEl.contains(node)) ||
        (currencyMenuEl && currencyMenuEl.contains(node))
      ) {
        return;
      }
      currencyMenuOpen = false;
    };
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  });

  $effect(() => {
    return () => {
      if (copiedTimer) clearTimeout(copiedTimer);
    };
  });

  // Generate QR code whenever an invoice is shown (with L-level & SVG fallbacks + visible error state)
  $effect(() => {
    const rawInvoice = activeInvoice?.invoice?.trim();
    const _retry = qrRetrySeq;
    void _retry;
    if (!rawInvoice) {
      qrDataUrl = null;
      qrError = null;
      return;
    }
    let cancelled = false;
    qrDataUrl = null;
    qrError = null;

    const payload = rawInvoice.toUpperCase();
    const renderQr = async (): Promise<string> => {
      const qrApi = QRCode as unknown as {
        toDataURL?: typeof QRCode.toDataURL;
        toString?: typeof QRCode.toString;
        default?: { toDataURL?: typeof QRCode.toDataURL; toString?: typeof QRCode.toString };
      };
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
          qrDataUrl = url;
          qrError = null;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          qrDataUrl = null;
          qrError = err instanceof Error ? err.message : "Could not render QR code.";
        }
      });

    return () => {
      cancelled = true;
    };
  });

  const parsedInputNumber = $derived.by(() => {
    const clean = String(amountInput ?? "").trim().replace(",", ".");
    if (!clean) return null;
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? n : null;
  });

  const resolvedSats = $derived.by(() => {
    if (parsedInputNumber === null) return null;
    if (inputUnit === "fiat" && isFiatCurrency(currency) && rates) {
      const sats = convertFiatToSats(parsedInputNumber, currency, rates);
      return sats !== null && sats <= MAX_ZAP_SATS ? sats : null;
    }
    const sats = Math.round(parsedInputNumber);
    return Number.isSafeInteger(sats) && sats > 0 && sats <= MAX_ZAP_SATS ? sats : null;
  });

  const secondaryConversionHint = $derived.by(() => {
    if (!resolvedSats) return "";
    if (inputUnit === "fiat") {
      return `≈ ${resolvedSats.toLocaleString()} sats`;
    }
    const hintFiat = isFiatCurrency(currency) ? currency : lastFiatCurrency;
    if (rates?.rates[hintFiat]) {
      const formatted = formatSatsAmount(resolvedSats, hintFiat, rates);
      return formatted !== "—" ? `≈ ${formatted}` : "";
    }
    return "";
  });

  const endpointUrl = $derived(getZapEndpointUrl(lightningInfo));
  const hasAddress = $derived(Boolean(endpointUrl));
  const activeCurrencyOption = $derived<ZapCurrencyOption>(
    inputUnit === "fiat" && isFiatCurrency(currency) ? currency : "SAT"
  );
  const fiatPresets = $derived(
    inputUnit === "fiat" && isFiatCurrency(currency) ? getFiatPresetsForCurrency(currency) : null
  );
  const invoiceFiatLabel = $derived(
    activeInvoice && isFiatCurrency(currency) && rates
      ? formatSatsAmount(activeInvoice.amountSats, currency, rates)
      : null
  );
  const submitLabel = $derived.by(() => {
    if (pending) return "Creating invoice…";
    if (!resolvedSats) return "Send tip";
    if (inputUnit === "fiat" && isFiatCurrency(currency) && parsedInputNumber !== null) {
      return `Tip ${formatFiatChip(parsedInputNumber, currency)}`;
    }
    return `Tip ${resolvedSats.toLocaleString()} sats`;
  });

  function handleSelectCurrency(next: ZapCurrencyOption) {
    currencyMenuOpen = false;
    error = null;
    if (next === activeCurrencyOption) return;
    userEdited = true;
    const currentSats = resolvedSats ?? DEFAULT_ZAP_SATS;
    settingsStore.update({ primaryCurrency: next });

    if (next === "SAT") {
      inputUnit = "sats";
      amountInput = String(currentSats);
      return;
    }

    if (rates?.rates[next]) {
      inputUnit = "fiat";
      const converted = convertSats(currentSats, next, rates);
      if (converted !== null && converted > 0) {
        const decimals = next === "JPY" ? 0 : 2;
        amountInput = converted.toFixed(decimals).replace(/\.00$/, "");
      } else {
        amountInput = next === "JPY" ? "100" : "1";
      }
    } else {
      inputUnit = "sats";
      amountInput = String(currentSats);
    }
  }

  async function handleCopyInvoice() {
    if (!activeInvoice?.invoice) return;
    const res = await copyToClipboard(activeInvoice.invoice);
    if (res === "copied") {
      invoiceCopied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        invoiceCopied = false;
      }, 1800);
    }
  }

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!target || pending || !resolvedSats || !hasAddress) return;
    const trimmedComment = comment.trim().slice(0, MAX_ZAP_COMMENT_LENGTH);
    if (saveDefault) {
      settingsStore.update({
        defaultZapSats: resolvedSats,
        defaultZapComment: trimmedComment,
      });
    }
    pending = true;
    error = null;
    try {
      const result = await createTipInvoice({
        recipientPubKey: target.recipientPubKey,
        targetEvent: target.targetEvent,
        lightningInfo,
        amountSats: resolvedSats,
        comment: trimmedComment,
        account: $authState.activeAccount,
      });
      const weblnOutcome = await tryPayWithWebLn(result.invoice, result.amountSats);
      if (weblnOutcome.paid) {
        onPaid?.(result.amountSats, target);
        onClose();
      } else {
        activeInvoice = {
          invoice: result.invoice,
          amountSats: result.amountSats,
          fallbackReason: weblnOutcome.fallbackReason,
        };
      }
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not create Lightning invoice.";
    } finally {
      pending = false;
    }
  }
</script>

{#if open && target}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    use:portal
    data-testid="zap-modal-backdrop"
    onclick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}
    class="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-5 bg-black/70 backdrop-blur-sm select-none"
  >
    <div
      bind:this={dialogEl}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabindex="-1"
      data-testid="zap-modal"
      class="w-full max-w-[25rem] max-h-[calc(100dvh-1.5rem)] overflow-y-auto rounded-3xl border glass-popover p-5 text-slate-100 shadow-2xl outline-none flex flex-col gap-4"
    >
      <header class="flex items-center gap-3">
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
        <div class="min-w-0 flex-1">
          <h2 id={titleId} class="truncate text-base font-semibold text-white">
            Tip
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
            class="truncate text-[11px] text-slate-400 select-text"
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
          onclick={onClose}
          class="inline-flex items-center justify-center w-9 h-9 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/80 transition-colors cursor-pointer shrink-0"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
          </svg>
        </button>
      </header>

      {#if activeInvoice}
        <div data-testid="zap-modal-invoice" class="flex flex-col items-center gap-3">
          <p class="text-center text-xs text-slate-300">
            Scan or copy to pay
            <strong class="text-white tabular-nums">
              {invoiceFiatLabel && invoiceFiatLabel !== "—"
                ? `${invoiceFiatLabel} (${activeInvoice.amountSats.toLocaleString()} sats)`
                : `${activeInvoice.amountSats.toLocaleString()} sats`}
            </strong>
          </p>
          {#if activeInvoice.fallbackReason}
            <p class="w-full rounded-xl bg-amber-500/15 border border-amber-400/35 px-3 py-1.5 text-[11px] text-amber-200 text-center">
              {activeInvoice.fallbackReason}
            </p>
          {/if}
          <div
            class={`w-[228px] h-[228px] rounded-2xl p-2.5 flex items-center justify-center shadow-lg ${
              qrError ? "bg-slate-900/90 border border-rose-400/40" : "bg-white"
            }`}
          >
            {#if qrDataUrl}
              <img
                src={qrDataUrl}
                alt="Lightning invoice QR code"
                data-testid="zap-modal-qr"
                width={208}
                height={208}
                class="w-full h-full object-contain block"
              />
            {:else if qrError}
              <div
                role="alert"
                data-testid="zap-modal-qr-error"
                class="flex flex-col items-center justify-center gap-2 text-center px-3"
              >
                <div class="text-xs font-semibold text-rose-200">QR unavailable</div>
                <div class="text-[11px] text-rose-300/90 break-words leading-snug">{qrError}</div>
                <button
                  type="button"
                  onclick={() => {
                    qrRetrySeq += 1;
                  }}
                  class="px-2.5 py-1 rounded-full glass-btn text-[11px] font-medium cursor-pointer"
                >
                  Retry
                </button>
              </div>
            {:else}
              <div class="w-full h-full rounded-xl bg-slate-200 animate-pulse"></div>
            {/if}
          </div>

          <div class="w-full flex items-center gap-1.5 rounded-xl bg-slate-900/75 border border-slate-700/60 px-3 py-2">
            <code
              data-testid="zap-modal-bolt11"
              class="min-w-0 flex-1 truncate text-[11px] text-slate-300 font-mono select-all"
            >
              {activeInvoice.invoice}
            </code>
            <button
              type="button"
              data-testid="zap-modal-copy-invoice"
              onclick={() => void handleCopyInvoice()}
              class={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors cursor-pointer ${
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
            class="w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-full bg-amber-400 hover:bg-amber-300 text-amber-950 font-semibold text-sm transition-colors no-underline shadow-lg shadow-amber-950/30"
          >
            <svg viewBox="0 0 16 17" fill="currentColor" class="w-4 h-4 shrink-0" aria-hidden="true">
              <path
                fill-rule="evenodd"
                clip-rule="evenodd"
                d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
              />
            </svg>
            Open in wallet
          </a>

          <button
            type="button"
            onclick={() => {
              activeInvoice = null;
              error = null;
            }}
            class="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
          >
            Change amount
          </button>
        </div>
      {:else}
        <form onsubmit={(e) => void handleSubmit(e)} class="flex flex-col gap-3">
          <div class="grid grid-cols-3 gap-2" role="group" aria-label="Tip amount presets">
            {#if fiatPresets && isFiatCurrency(currency)}
              {#each fiatPresets as preset (preset)}
                {@const selected =
                  parsedInputNumber !== null && Math.abs(parsedInputNumber - preset) < 1e-6}
                <button
                  type="button"
                  data-testid={`zap-preset-${preset}`}
                  aria-pressed={selected}
                  onclick={() => {
                    userEdited = true;
                    amountInput = String(preset);
                    error = null;
                  }}
                  class={`min-h-10 rounded-2xl text-sm font-semibold tabular-nums transition-colors cursor-pointer ${
                    selected
                      ? "bg-amber-400 text-amber-950 shadow-sm"
                      : "bg-slate-800/75 hover:bg-slate-700/80 text-slate-100 border border-slate-700/60"
                  }`}
                >
                  {formatFiatChip(preset, currency)}
                </button>
              {/each}
            {:else}
              {#each ZAP_SATS_PRESETS as preset (preset)}
                {@const selected = resolvedSats === preset}
                <button
                  type="button"
                  data-testid={`zap-preset-${preset}`}
                  aria-pressed={selected}
                  onclick={() => {
                    userEdited = true;
                    amountInput = String(preset);
                    error = null;
                  }}
                  class={`min-h-10 rounded-2xl text-sm font-semibold tabular-nums transition-colors cursor-pointer ${
                    selected
                      ? "bg-amber-400 text-amber-950 shadow-sm"
                      : "bg-slate-800/75 hover:bg-slate-700/80 text-slate-100 border border-slate-700/60"
                  }`}
                >
                  {formatCompactStat(preset)}
                </button>
              {/each}
            {/if}
          </div>

          <div class="relative flex items-center">
            <label for="zap-amount-input" class="sr-only">Tip amount</label>
            <input
              id="zap-amount-input"
              data-testid="zap-modal-amount"
              type="number"
              inputmode={inputUnit === "fiat" ? "decimal" : "numeric"}
              min={inputUnit === "fiat" ? "0.01" : "1"}
              max={inputUnit === "fiat" ? undefined : MAX_ZAP_SATS}
              step={inputUnit === "fiat" ? "any" : "1"}
              value={amountInput}
              oninput={(e) => {
                userEdited = true;
                amountInput = (e.currentTarget as HTMLInputElement).value;
                error = null;
              }}
              placeholder={inputUnit === "fiat" ? "1.00" : "21"}
              class="w-full rounded-2xl glass-input pl-4 pr-36 py-2.5 text-sm font-medium tabular-nums text-white placeholder:text-slate-400"
            />
            <div class="absolute right-2.5 inset-y-0 flex items-center gap-2">
              {#if secondaryConversionHint}
                <span
                  data-testid="zap-modal-conversion"
                  class="text-[11px] text-slate-400 tabular-nums pointer-events-none"
                >
                  {secondaryConversionHint}
                </span>
              {/if}
              <button
                bind:this={currencyTriggerEl}
                type="button"
                data-testid="zap-modal-currency-trigger"
                aria-haspopup="listbox"
                aria-expanded={currencyMenuOpen}
                aria-label="Select tip currency"
                onclick={() => {
                  currencyMenuOpen = !currencyMenuOpen;
                }}
                class="inline-flex items-center gap-1 pl-2.5 pr-1.5 py-1 rounded-full bg-slate-800/90 hover:bg-slate-700 border border-slate-600/70 text-[11px] font-semibold text-slate-100 transition-colors cursor-pointer"
              >
                <span>{activeCurrencyOption === "SAT" ? "sats" : activeCurrencyOption}</span>
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  class={`w-3 h-3 text-slate-400 transition-transform ${
                    currencyMenuOpen ? "rotate-180" : ""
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
            </div>
          </div>

          <div>
            <label for="zap-comment-input" class="sr-only">Optional comment</label>
            <input
              id="zap-comment-input"
              data-testid="zap-modal-comment"
              type="text"
              maxlength={MAX_ZAP_COMMENT_LENGTH}
              bind:value={comment}
              placeholder="Message (optional)"
              class="w-full rounded-2xl glass-input px-4 py-2.5 text-sm text-white placeholder:text-slate-400"
            />
          </div>

          <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none px-1">
            <input
              type="checkbox"
              data-testid="zap-modal-save-default"
              bind:checked={saveDefault}
              class="w-3.5 h-3.5 rounded accent-amber-400 cursor-pointer"
            />
            <span>Save as default tip</span>
          </label>

          {#if !loadingAddress && !hasAddress}
            <div
              role="status"
              data-testid="zap-modal-no-address"
              class="rounded-xl bg-slate-800/75 border border-slate-700/70 px-3 py-2 text-xs text-slate-300"
            >
              This profile doesn't have a Lightning address set yet.
            </div>
          {/if}

          {#if error}
            <div
              role="alert"
              data-testid="zap-modal-error"
              class="rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-xs text-rose-200"
            >
              {error}
            </div>
          {/if}

          <button
            type="submit"
            data-testid="zap-modal-submit"
            disabled={pending || loadingAddress || !hasAddress || !resolvedSats}
            class="w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-full bg-amber-400 hover:bg-amber-300 text-amber-950 font-semibold text-sm transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed shadow-lg shadow-amber-950/30"
          >
            <svg viewBox="0 0 16 17" fill="currentColor" class="w-4 h-4 shrink-0" aria-hidden="true">
              <path
                fill-rule="evenodd"
                clip-rule="evenodd"
                d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
              />
            </svg>
            <span>{submitLabel}</span>
          </button>
        </form>
      {/if}
    </div>

    {#if currencyMenuOpen}
      <div
        use:portal
        bind:this={currencyMenuEl}
        role="listbox"
        aria-label="Tip currency"
        data-testid="zap-modal-currency-menu"
        style={`top:${currencyMenuTop}px;left:${currencyMenuLeft}px;width:152px`}
        class="fixed z-[60] rounded-2xl border glass-popover p-1.5 flex flex-col gap-0.5 text-slate-100 select-none"
      >
        {#each ZAP_CURRENCY_OPTIONS as code (code)}
          {@const selected = code === activeCurrencyOption}
          {@const disabled = code !== "SAT" && !rates?.rates[code]}
          <button
            type="button"
            role="option"
            aria-selected={selected}
            {disabled}
            data-testid={`zap-modal-currency-${code}`}
            onclick={() => handleSelectCurrency(code)}
            class={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-xs font-medium text-left transition-colors ${
              selected
                ? "bg-violet-500/25 text-white"
                : disabled
                  ? "text-slate-500 cursor-not-allowed"
                  : "text-slate-200 hover:bg-slate-800/80 hover:text-white cursor-pointer"
            }`}
          >
            <span>{code === "SAT" ? "sats (SAT)" : CURRENCY_LABELS[code]}</span>
            {#if selected}
              <svg
                viewBox="0 0 20 20"
                fill="currentColor"
                class="w-3.5 h-3.5 text-violet-300 shrink-0"
                aria-hidden="true"
              >
                <path
                  fill-rule="evenodd"
                  d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z"
                  clip-rule="evenodd"
                />
              </svg>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/if}
