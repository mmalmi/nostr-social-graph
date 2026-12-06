import type { NostrEvent } from "nostr-pubsub";
import {
  finalizeEvent,
  generateSecretKey,
  type EventTemplate,
  type VerifiedEvent,
} from "nostr-tools/pure";
import { canWriteAccount, signAccountEvent, type GraphAccount } from "./auth";
import type { ExchangeRateCurrency } from "./exchangeRates";
import type { LightningProfileInfo } from "./liveNostr";
import { settingsStore } from "./settings";

export const DEFAULT_ZAP_SATS = 21;
export const MAX_ZAP_SATS = 10_000_000;
export const MAX_ZAP_COMMENT_LENGTH = 280;
export const ZAP_SATS_PRESETS = [21, 100, 500, 1_000, 5_000, 10_000] as const;
export const ZAP_FIAT_PRESETS_STANDARD = [0.1, 0.5, 1, 5, 10, 21] as const;
export const ZAP_FIAT_PRESETS_JPY = [20, 100, 200, 500, 1_000, 2_000] as const;

const LNURL_FETCH_TIMEOUT_MS = 10_000;
const MAX_LNURL_JSON_BYTES = 64 * 1024;
const MAX_INVOICE_LENGTH = 20_000;
const HEX_64 = /^[0-9a-f]{64}$/i;
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

interface LnurlPayMetadata {
  tag?: unknown;
  callback?: unknown;
  minSendable?: unknown;
  maxSendable?: unknown;
  allowsNostr?: unknown;
  nostrPubkey?: unknown;
  commentAllowed?: unknown;
  status?: unknown;
  reason?: unknown;
}

interface LnurlInvoiceResponse {
  pr?: unknown;
  status?: unknown;
  reason?: unknown;
}

interface WebLnProvider {
  enable?: () => Promise<void>;
  sendPayment: (invoice: string) => Promise<unknown>;
}

type WebLnWindow = Window & {
  webln?: WebLnProvider;
};

export interface TipInvoiceResult {
  invoice: string;
  amountSats: number;
  amountMillisats: number;
  endpointUrl: string;
  callbackUrl: string;
  allowsNostr: boolean;
  zapRequest: VerifiedEvent | null;
}

export function getFiatPresetsForCurrency(currency: ExchangeRateCurrency): readonly number[] {
  return currency === "JPY" ? ZAP_FIAT_PRESETS_JPY : ZAP_FIAT_PRESETS_STANDARD;
}

function stripLightningScheme(value: string): string {
  return value.trim().replace(/^lightning:/i, "").trim();
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function bech32HrpExpand(prefix: string): number[] {
  const values: number[] = [];
  for (const ch of prefix) values.push(ch.charCodeAt(0) >> 5);
  values.push(0);
  for (const ch of prefix) values.push(ch.charCodeAt(0) & 31);
  return values;
}

function bech32Polymod(values: number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ff_ffff) << 5) ^ value;
    for (let i = 0; i < BECH32_GENERATORS.length; i++) {
      if ((top >>> i) & 1) {
        checksum ^= BECH32_GENERATORS[i] ?? 0;
      }
    }
  }
  return checksum >>> 0;
}

function decodeBech32(value: string): { prefix: string; words: number[] } | null {
  const trimmed = stripLightningScheme(value);
  if (!trimmed || (trimmed !== trimmed.toLowerCase() && trimmed !== trimmed.toUpperCase())) {
    return null;
  }
  const normalized = trimmed.toLowerCase();
  const sep = normalized.lastIndexOf("1");
  if (sep <= 0 || sep + 7 > normalized.length) return null;

  const prefix = normalized.slice(0, sep);
  const payload = normalized.slice(sep + 1);
  const words: number[] = [];
  for (const ch of payload) {
    const w = BECH32_CHARSET.indexOf(ch);
    if (w < 0) return null;
    words.push(w);
  }

  if (bech32Polymod([...bech32HrpExpand(prefix), ...words]) !== 1) return null;
  return { prefix, words: words.slice(0, -6) };
}

function convertBits(
  data: number[],
  fromBits: number,
  toBits: number,
  pad: boolean
): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxVal = (1 << toBits) - 1;
  const maxAcc = (1 << (fromBits + toBits - 1)) - 1;

  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) return null;
    acc = ((acc << fromBits) | value) & maxAcc;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >> bits) & maxVal);
    }
  }

  if (pad) {
    if (bits > 0) out.push((acc << (toBits - bits)) & maxVal);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxVal) !== 0) {
    return null;
  }

  return out;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function normalizeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const allowedProtocol =
      url.protocol === "https:" || (isLoopbackHostname(url.hostname) && url.protocol === "http:");
    return allowedProtocol && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

export function decodeLnurlPayUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const decoded = decodeBech32(value);
  if (!decoded || decoded.prefix !== "lnurl") return null;
  const bytes = convertBits(decoded.words, 5, 8, false);
  if (!bytes) return null;
  return normalizeHttpUrl(new TextDecoder().decode(new Uint8Array(bytes)));
}

export function getLud16Endpoint(value: string | null | undefined): string | null {
  if (!value) return null;
  const address = stripLightningScheme(value);
  const sep = address.lastIndexOf("@");
  if (sep <= 0 || sep === address.length - 1) return null;

  const name = address.slice(0, sep).trim();
  const domain = address.slice(sep + 1).trim().toLowerCase();
  if (!name || !domain || /[\s/?#\\]/.test(name) || /[\s/?#\\]/.test(domain)) {
    return null;
  }
  return normalizeHttpUrl(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(name)}`);
}

export function getZapEndpointUrl(info: LightningProfileInfo | null | undefined): string | null {
  return getLud16Endpoint(info?.lud16) ?? decodeLnurlPayUrl(info?.lud06);
}

export function parseBolt11Millisats(invoice: string): number | null {
  const trimmed = invoice.trim();
  const normalized = trimmed.toLowerCase();
  if (
    normalized.length < 50 ||
    !/^ln(?:bc|tb|bcrt|sb)/.test(normalized) ||
    !decodeBech32(trimmed)
  ) {
    return null;
  }
  const sep = normalized.lastIndexOf("1");
  const match = normalized.slice(0, sep).match(/^ln(?:bc|tb|bcrt|sb)(\d+)([munp]?)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  let millisats: number;
  switch (match[2]) {
    case "m":
      millisats = amount * 100_000_000;
      break;
    case "u":
      millisats = amount * 100_000;
      break;
    case "n":
      millisats = amount * 100;
      break;
    case "p":
      millisats = amount % 10 === 0 ? amount / 10 : 0;
      break;
    default:
      millisats = amount * 100_000_000_000;
      break;
  }
  return Number.isSafeInteger(millisats) && millisats > 0 ? millisats : null;
}

export function lightningPaymentUrl(invoice: string): string {
  return `lightning:${stripLightningScheme(invoice)}`;
}

export function buildZapCallbackUrl(
  callbackUrl: string,
  endpointUrl: string,
  amountMillisats: number,
  options?: {
    zapRequest?: VerifiedEvent | null;
    comment?: string;
    commentAllowed?: number;
  }
): string {
  const endpoint = new URL(endpointUrl);
  const callback = new URL(callbackUrl, endpoint);
  const endpointIsLoopback = isLoopbackHostname(endpoint.hostname);
  const callbackIsLoopback = isLoopbackHostname(callback.hostname);
  const secure = callback.protocol === "https:";
  const localDev = callback.protocol === "http:" && callbackIsLoopback && endpointIsLoopback;
  if (
    (!secure && !localDev) ||
    (callbackIsLoopback && !endpointIsLoopback) ||
    callback.username ||
    callback.password
  ) {
    throw new Error("Lightning address returned an unsafe callback URL.");
  }
  callback.searchParams.set("amount", `${amountMillisats}`);
  if (options?.zapRequest) {
    callback.searchParams.set("nostr", JSON.stringify(options.zapRequest));
  } else if (options?.comment && options.commentAllowed && options.commentAllowed > 0) {
    callback.searchParams.set("comment", options.comment.slice(0, options.commentAllowed));
  }
  return callback.toString();
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The request timed out.", "AbortError");
  }
}

async function readLnurlJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const declared = response.headers.get("content-length")?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_LNURL_JSON_BYTES) {
    throw new Error("LNURL service response is too large.");
  }

  const reader = response.body?.getReader();
  if (!reader) {
    try {
      return (await response.json()) as unknown;
    } catch {
      return null;
    }
  }

  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      throwIfAborted(signal);
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_LNURL_JSON_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error("LNURL service response is too large.");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return null;
  }
}

async function fetchLnurlJson<T>(url: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LNURL_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { accept: "application/json" },
    });
    const payload = await readLnurlJson(response, controller.signal);
    const status =
      payload && typeof payload === "object" ? (payload as { status?: unknown }).status : null;
    if (status === "ERROR") {
      const reason = (payload as { reason?: unknown }).reason;
      throw new Error(
        typeof reason === "string" && reason.trim()
          ? reason
          : "Lightning service rejected the request."
      );
    }
    if (!response.ok) {
      throw new Error(`Lightning service returned HTTP ${response.status}.`);
    }
    if (!payload || typeof payload !== "object") {
      throw new Error("Lightning service returned invalid JSON.");
    }
    return payload as T;
  } finally {
    clearTimeout(timeout);
  }
}

export async function createZapRequestEvent(options: {
  recipientPubKey: string;
  targetEvent?: Pick<NostrEvent, "id" | "kind" | "pubkey"> | null;
  amountMillisats: number;
  relays: readonly string[];
  lnurl?: string;
  comment?: string;
  account?: GraphAccount | null;
}): Promise<VerifiedEvent> {
  const recipient = options.recipientPubKey.trim().toLowerCase();
  if (!HEX_64.test(recipient)) {
    throw new Error("Invalid recipient public key.");
  }
  const relays = options.relays.filter((r) => typeof r === "string" && r.startsWith("ws"));
  const tags: string[][] = [
    ["relays", ...(relays.length > 0 ? relays : settingsStore.getActiveRelays())],
    ["amount", `${options.amountMillisats}`],
    ["p", recipient],
  ];
  if (options.lnurl) {
    tags.push(["lnurl", options.lnurl]);
  }
  if (options.targetEvent?.id && HEX_64.test(options.targetEvent.id)) {
    tags.push(["e", options.targetEvent.id.toLowerCase()]);
    if (typeof options.targetEvent.kind === "number") {
      tags.push(["k", `${options.targetEvent.kind}`]);
    }
  }
  const content = (options.comment ?? "").trim().slice(0, MAX_ZAP_COMMENT_LENGTH);
  const draft: EventTemplate = {
    kind: 9734,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content,
  };

  if (options.account && canWriteAccount(options.account)) {
    return await signAccountEvent(options.account, draft);
  }
  // Signed-out or read-only visitors can still send an anonymous NIP-57 zap.
  return finalizeEvent(draft, generateSecretKey());
}

export async function createTipInvoice(options: {
  recipientPubKey: string;
  targetEvent?: Pick<NostrEvent, "id" | "kind" | "pubkey"> | null;
  lightningInfo: LightningProfileInfo | null | undefined;
  amountSats: number;
  comment?: string;
  relays?: readonly string[];
  account?: GraphAccount | null;
  fetchImpl?: typeof fetch;
}): Promise<TipInvoiceResult> {
  const endpointUrl = getZapEndpointUrl(options.lightningInfo);
  if (!endpointUrl) {
    throw new Error("This user does not have a Lightning address configured.");
  }

  const amountSats = Math.floor(options.amountSats);
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0 || amountSats > MAX_ZAP_SATS) {
    throw new Error("Enter a valid tip amount.");
  }
  const amountMillisats = amountSats * 1000;
  const fetchImpl = options.fetchImpl ?? fetch;

  const metadata = await fetchLnurlJson<LnurlPayMetadata>(endpointUrl, fetchImpl);
  if (metadata.tag && metadata.tag !== "payRequest") {
    throw new Error("Lightning address is not a pay endpoint.");
  }
  if (typeof metadata.callback !== "string" || !metadata.callback.trim()) {
    throw new Error("Lightning address is missing a callback URL.");
  }

  const minSendable = readNumber(metadata.minSendable);
  const maxSendable = readNumber(metadata.maxSendable);
  if (minSendable !== null && amountMillisats < minSendable) {
    throw new Error(`Minimum tip is ${Math.ceil(minSendable / 1000).toLocaleString()} sats.`);
  }
  if (maxSendable !== null && amountMillisats > maxSendable) {
    throw new Error(`Maximum tip is ${Math.floor(maxSendable / 1000).toLocaleString()} sats.`);
  }

  const allowsNostr =
    metadata.allowsNostr === true &&
    typeof metadata.nostrPubkey === "string" &&
    HEX_64.test(metadata.nostrPubkey);

  const trimmedComment = (options.comment ?? "").trim().slice(0, MAX_ZAP_COMMENT_LENGTH);
  const lnurlTag = stripLightningScheme(
    options.lightningInfo?.lud06 || options.lightningInfo?.lud16 || endpointUrl
  );

  const zapRequest = allowsNostr
    ? await createZapRequestEvent({
        recipientPubKey: options.recipientPubKey,
        targetEvent: options.targetEvent,
        amountMillisats,
        relays: options.relays ?? settingsStore.getActiveRelays(),
        lnurl: lnurlTag,
        comment: trimmedComment,
        account: options.account,
      })
    : null;

  const commentAllowed = readNumber(metadata.commentAllowed) ?? 0;
  const callbackUrl = buildZapCallbackUrl(metadata.callback, endpointUrl, amountMillisats, {
    zapRequest,
    comment: trimmedComment,
    commentAllowed,
  });

  const invoiceResponse = await fetchLnurlJson<LnurlInvoiceResponse>(callbackUrl, fetchImpl);
  const invoice = typeof invoiceResponse.pr === "string" ? invoiceResponse.pr.trim() : "";
  if (!invoice || invoice.length > MAX_INVOICE_LENGTH) {
    throw new Error("Lightning service did not return a valid invoice.");
  }

  const decodedMillisats = parseBolt11Millisats(invoice);
  if (decodedMillisats !== amountMillisats) {
    throw new Error("Lightning invoice amount did not match the requested tip.");
  }

  return {
    invoice,
    amountSats,
    amountMillisats,
    endpointUrl,
    callbackUrl,
    allowsNostr,
    zapRequest,
  };
}

export function hasWebLnProvider(): boolean {
  if (typeof window === "undefined") return false;
  const webln = (window as WebLnWindow).webln;
  return Boolean(webln && typeof webln.sendPayment === "function");
}

export async function tryPayWithWebLn(
  invoice: string,
  expectedSats: number
): Promise<{ paid: boolean; fallbackReason?: string }> {
  if (typeof window === "undefined") return { paid: false };
  const webln = (window as WebLnWindow).webln;
  if (!webln || typeof webln.sendPayment !== "function") {
    return { paid: false };
  }
  const decodedMillisats = parseBolt11Millisats(invoice);
  if (decodedMillisats !== expectedSats * 1000) {
    return { paid: false, fallbackReason: "Invoice amount mismatch." };
  }
  try {
    if (typeof webln.enable === "function") {
      await webln.enable();
    }
    await webln.sendPayment(invoice);
    return { paid: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message.trim() : "";
    return {
      paid: false,
      fallbackReason: msg || "Browser wallet did not complete payment — scan or copy below.",
    };
  }
}
