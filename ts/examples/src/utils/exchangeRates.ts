import { useEffect, useState } from "react";

export const EXCHANGE_RATE_CACHE_KEY = "iris.graph.btc-exchange-rates.v1";
export const EXCHANGE_RATE_FRESH_TTL_MS = 5 * 60 * 1_000;
export const EXCHANGE_RATE_FETCH_TIMEOUT_MS = 8_000;
export const COINBASE_BTC_RATES_URL = "https://api.coinbase.com/v2/exchange-rates?currency=BTC";
export const KRAKEN_BTC_TICKERS_URL =
  "https://api.kraken.com/0/public/Ticker?pair=XBTUSD,XBTEUR,XBTGBP,XBTCAD,XBTAUD,XBTJPY,XBTCHF";

export const EXCHANGE_RATE_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "CAD",
  "AUD",
  "JPY",
  "CHF",
  "SAT",
  "BTC",
] as const;

export const FIAT_CURRENCIES = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "CHF"] as const;
const SATS_PER_BTC = 100_000_000;
const MAX_PROVIDER_SPREAD = 0.1;
const MAX_CACHE_CLOCK_SKEW_MS = 60_000;
const ENSURE_RETRY_INTERVAL_MS = 60_000;

export type ExchangeRateCurrency = (typeof EXCHANGE_RATE_CURRENCIES)[number];
export type FiatExchangeRateCurrency = (typeof FIAT_CURRENCIES)[number];
export type ExchangeRateTable = Record<ExchangeRateCurrency, number>;
export type NetworkExchangeRateSource = "coinbase" | "kraken" | "coinbase+kraken";
export type ExchangeRateSource = NetworkExchangeRateSource | "cache";

export interface ExchangeRateSnapshot {
  rates: ExchangeRateTable;
  updatedAt: number;
  ageMs: number;
  stale: boolean;
  source: ExchangeRateSource;
}

export const CURRENCY_LABELS: Record<ExchangeRateCurrency, string> = {
  USD: "USD ($)",
  EUR: "EUR (€)",
  GBP: "GBP (£)",
  CAD: "CAD (CA$)",
  AUD: "AUD (A$)",
  JPY: "JPY (¥)",
  CHF: "CHF",
  SAT: "SAT (sats)",
  BTC: "BTC (₿)",
};

export function isFiatCurrency(currency: ExchangeRateCurrency): currency is FiatExchangeRateCurrency {
  return currency !== "SAT" && currency !== "BTC";
}

export function isValidCurrency(value: unknown): value is ExchangeRateCurrency {
  return (
    typeof value === "string" &&
    (EXCHANGE_RATE_CURRENCIES as readonly string[]).includes(value)
  );
}

const RATE_BOUNDS: Record<FiatExchangeRateCurrency, readonly [number, number]> = {
  USD: [100, 10_000_000],
  EUR: [100, 10_000_000],
  GBP: [100, 10_000_000],
  CAD: [100, 20_000_000],
  AUD: [100, 20_000_000],
  JPY: [10_000, 2_000_000_000],
  CHF: [100, 10_000_000],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFiatRate(currency: FiatExchangeRateCurrency, value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parsed = Number(value);
  const [min, max] = RATE_BOUNDS[currency];
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

type Provider = "coinbase" | "kraken";
type FiatRates = Partial<Record<FiatExchangeRateCurrency, number>>;

function parseCoinbaseRates(value: unknown): FiatRates {
  if (!isObject(value) || !isObject(value.data) || !isObject(value.data.rates)) return {};
  if (value.data.currency !== undefined && value.data.currency !== "BTC") return {};
  const rates: FiatRates = {};
  for (const currency of FIAT_CURRENCIES) {
    const rate = parseFiatRate(currency, value.data.rates[currency]);
    if (rate !== null) rates[currency] = rate;
  }
  return rates;
}

function parseKrakenRates(value: unknown): FiatRates {
  if (!isObject(value) || !Array.isArray(value.error) || value.error.length > 0 || !isObject(value.result)) {
    return {};
  }
  const rates: FiatRates = {};
  for (const [pair, rawTicker] of Object.entries(value.result)) {
    const upper = pair.toUpperCase();
    if (!upper.includes("XBT")) continue;
    const currency = FIAT_CURRENCIES.find((c) => upper.endsWith(c));
    if (!currency || !isObject(rawTicker) || !Array.isArray(rawTicker.c)) continue;
    const rate = parseFiatRate(currency, rawTicker.c[0]);
    if (rate !== null) rates[currency] = rate;
  }
  return rates;
}

function combineProviderRates(
  coinbase: FiatRates,
  kraken: FiatRates
): { rates: ExchangeRateTable; source: NetworkExchangeRateSource } | null {
  const selected: FiatRates = {};
  const providers = new Set<Provider>();
  for (const currency of FIAT_CURRENCIES) {
    const cb = coinbase[currency];
    const kr = kraken[currency];
    if (cb !== undefined && kr !== undefined) {
      const spread = Math.abs(cb - kr) / ((cb + kr) / 2);
      if (spread > MAX_PROVIDER_SPREAD) return null;
      selected[currency] = (cb + kr) / 2;
      providers.add("coinbase");
      providers.add("kraken");
    } else if (cb !== undefined) {
      selected[currency] = cb;
      providers.add("coinbase");
    } else if (kr !== undefined) {
      selected[currency] = kr;
      providers.add("kraken");
    } else {
      return null;
    }
  }
  const source: NetworkExchangeRateSource =
    providers.size === 2 ? "coinbase+kraken" : providers.has("coinbase") ? "coinbase" : "kraken";
  return {
    rates: {
      SAT: SATS_PER_BTC,
      BTC: 1,
      USD: selected.USD!,
      EUR: selected.EUR!,
      GBP: selected.GBP!,
      CAD: selected.CAD!,
      AUD: selected.AUD!,
      JPY: selected.JPY!,
      CHF: selected.CHF!,
    },
    source,
  };
}

function validateRateTable(value: unknown): ExchangeRateTable | null {
  if (!isObject(value) || value.SAT !== SATS_PER_BTC || value.BTC !== 1) return null;
  const rates = { SAT: SATS_PER_BTC, BTC: 1 } as ExchangeRateTable;
  for (const currency of FIAT_CURRENCIES) {
    const rate = parseFiatRate(currency, value[currency]);
    if (rate === null) return null;
    rates[currency] = rate;
  }
  return rates;
}

export function readCachedExchangeRates(now = Date.now()): ExchangeRateSnapshot | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(EXCHANGE_RATE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isObject(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.updatedAt !== "number" ||
      !Number.isSafeInteger(parsed.updatedAt) ||
      parsed.updatedAt < 0 ||
      parsed.updatedAt > now + MAX_CACHE_CLOCK_SKEW_MS
    ) {
      return null;
    }
    const rates = validateRateTable(parsed.rates);
    if (!rates) return null;
    const ageMs = Math.max(0, now - parsed.updatedAt);
    return {
      rates,
      updatedAt: parsed.updatedAt,
      ageMs,
      stale: ageMs >= EXCHANGE_RATE_FRESH_TTL_MS,
      source: "cache",
    };
  } catch {
    return null;
  }
}

async function fetchProvider(
  provider: Provider,
  signal: AbortSignal,
  fetcher: typeof fetch
): Promise<FiatRates> {
  const url = provider === "coinbase" ? COINBASE_BTC_RATES_URL : KRAKEN_BTC_TICKERS_URL;
  try {
    const res = await fetcher(url, {
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return {};
    const payload = (await res.json()) as unknown;
    return provider === "coinbase" ? parseCoinbaseRates(payload) : parseKrakenRates(payload);
  } catch {
    return {};
  }
}

type RateListener = (snapshot: ExchangeRateSnapshot | null) => void;
const listeners = new Set<RateListener>();
let currentSnapshot: ExchangeRateSnapshot | null = readCachedExchangeRates();
let inFlight: Promise<ExchangeRateSnapshot | null> | null = null;
let lastEnsureAt = 0;

function notifyListeners(snapshot: ExchangeRateSnapshot | null): void {
  currentSnapshot = snapshot;
  for (const listener of listeners) listener(snapshot);
}

export function getExchangeRatesSnapshot(): ExchangeRateSnapshot | null {
  return currentSnapshot;
}

export function subscribeExchangeRates(listener: RateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function refreshExchangeRates(
  forceRefresh = false,
  fetcher: typeof fetch | null = typeof fetch === "function" ? fetch.bind(globalThis) : null
): Promise<ExchangeRateSnapshot | null> {
  if (inFlight) return inFlight;
  const cached = currentSnapshot ?? readCachedExchangeRates();
  if (!forceRefresh && cached && Date.now() - cached.updatedAt < EXCHANGE_RATE_FRESH_TTL_MS) {
    if (cached !== currentSnapshot) notifyListeners(cached);
    return cached;
  }
  if (!fetcher) return cached;

  const request = (async (): Promise<ExchangeRateSnapshot | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXCHANGE_RATE_FETCH_TIMEOUT_MS);
    try {
      const [cb, kr] = await Promise.all([
        fetchProvider("coinbase", controller.signal, fetcher),
        fetchProvider("kraken", controller.signal, fetcher),
      ]);
      const combined = combineProviderRates(cb, kr);
      if (!combined) return cached;
      const updatedAt = Date.now();
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(
            EXCHANGE_RATE_CACHE_KEY,
            JSON.stringify({
              version: 1,
              rates: combined.rates,
              source: combined.source,
              updatedAt,
            })
          );
        }
      } catch {
        // ignore quota errors
      }
      const snapshot: ExchangeRateSnapshot = {
        rates: combined.rates,
        updatedAt,
        ageMs: 0,
        stale: false,
        source: combined.source,
      };
      notifyListeners(snapshot);
      return snapshot;
    } finally {
      clearTimeout(timer);
    }
  })();

  inFlight = request;
  const clear = () => {
    if (inFlight === request) inFlight = null;
  };
  void request.then(clear, clear);
  return request;
}

export function ensureExchangeRates(currency: ExchangeRateCurrency): void {
  if (!isFiatCurrency(currency)) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const now = Date.now();
  if (currentSnapshot && now - currentSnapshot.updatedAt < EXCHANGE_RATE_FRESH_TTL_MS) return;
  if (now - lastEnsureAt < ENSURE_RETRY_INTERVAL_MS) return;
  lastEnsureAt = now;
  void refreshExchangeRates(false).catch(() => undefined);
}

export function useExchangeRates(currency: ExchangeRateCurrency): ExchangeRateSnapshot | null {
  const [snapshot, setSnapshot] = useState<ExchangeRateSnapshot | null>(() => currentSnapshot);
  useEffect(() => {
    setSnapshot(currentSnapshot);
    const unsub = subscribeExchangeRates(setSnapshot);
    ensureExchangeRates(currency);
    return unsub;
  }, [currency]);
  return snapshot;
}

function unwrapRates(
  value: ExchangeRateTable | Pick<ExchangeRateSnapshot, "rates"> | null | undefined
): ExchangeRateTable | null {
  if (!value) return null;
  return "rates" in value ? value.rates : value;
}

export function convertSats(
  amountSats: number,
  currency: ExchangeRateCurrency,
  rates: ExchangeRateTable | Pick<ExchangeRateSnapshot, "rates"> | null | undefined
): number | null {
  if (!Number.isFinite(amountSats) || amountSats < 0) return null;
  if (currency === "SAT") return Math.round(amountSats);
  if (currency === "BTC") return amountSats / SATS_PER_BTC;
  const rate = unwrapRates(rates)?.[currency];
  if (!rate || !Number.isFinite(rate)) return null;
  const converted = (amountSats / SATS_PER_BTC) * rate;
  return Number.isFinite(converted) ? converted : null;
}

export function convertFiatToSats(
  amountFiat: number,
  currency: FiatExchangeRateCurrency,
  rates: ExchangeRateTable | Pick<ExchangeRateSnapshot, "rates"> | null | undefined
): number | null {
  if (!Number.isFinite(amountFiat) || amountFiat <= 0) return null;
  const rate = unwrapRates(rates)?.[currency];
  if (!rate || !Number.isFinite(rate) || rate <= 0) return null;
  const sats = Math.round((amountFiat / rate) * SATS_PER_BTC);
  return Number.isSafeInteger(sats) && sats > 0 ? sats : null;
}

const numberFormatters = new Map<string, Intl.NumberFormat>();

function getFormatter(
  locale: string | string[] | undefined,
  currency: FiatExchangeRateCurrency | null,
  compact: boolean
): Intl.NumberFormat {
  const key = JSON.stringify([locale ?? null, currency, compact]);
  let formatter = numberFormatters.get(key);
  if (!formatter) {
    const options: Intl.NumberFormatOptions = currency
      ? { style: "currency", currency, currencyDisplay: "narrowSymbol" }
      : { maximumSignificantDigits: 4 };
    if (compact) {
      if (currency) {
        const { minimumFractionDigits, maximumFractionDigits } = getFormatter(
          locale,
          currency,
          false
        ).resolvedOptions();
        Object.assign(options, { minimumFractionDigits, maximumFractionDigits });
      }
      options.notation = "compact";
    }
    formatter = new Intl.NumberFormat(locale, options);
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatSatsAmount(
  amountSats: number,
  currency: ExchangeRateCurrency,
  rates: ExchangeRateTable | Pick<ExchangeRateSnapshot, "rates"> | null | undefined,
  options: { locale?: string | string[] } = {}
): string {
  const value = convertSats(amountSats, currency, rates);
  if (value === null) return "—";
  const normalized = Object.is(value, -0) ? 0 : value;
  const compact = Math.abs(normalized) >= 1_000;
  const fiat = isFiatCurrency(currency) ? currency : null;
  const formatted = getFormatter(options.locale, fiat, compact).format(normalized);
  return fiat ? formatted : `${formatted} ${currency}`;
}

/**
 * Format a paid zap/tip amount in the user's primary currency (fiat by default, like iris-social).
 * Falls back cleanly to sats when rates aren't loaded yet or a tiny tip rounds to $0.00.
 */
export function formatZapAmount(
  sats: number,
  currency: ExchangeRateCurrency,
  rates: ExchangeRateTable | Pick<ExchangeRateSnapshot, "rates"> | null | undefined,
  options: { locale?: string | string[]; stripSatSuffix?: boolean } = {}
): string {
  if (!(sats > 0)) return "";
  const formatted = formatSatsAmount(sats, currency, rates, options);
  if (!isFiatCurrency(currency)) {
    return options.stripSatSuffix && currency === "SAT"
      ? formatted.replace(/ SAT$/, "")
      : formatted;
  }
  if (formatted === "—" || formatted === formatSatsAmount(0, currency, rates, options)) {
    const satFallback = formatSatsAmount(sats, "SAT", null, options);
    return options.stripSatSuffix ? satFallback.replace(/ SAT$/, "") : satFallback;
  }
  return formatted;
}
