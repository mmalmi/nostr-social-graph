const NON_LOWER_HEX_RE = /[^0-9a-f]/;
const NON_HEX_RE = /[^0-9a-fA-F]/;

export function isValidPubKey(key: string): boolean {
    return typeof key === 'string' && key.length === 64 && !NON_HEX_RE.test(key);
}

/** Validate a 64-char hex pubkey and return its canonical lowercase form, or null if invalid. */
export function canonicalPubKey(key: string): string | null {
    if (typeof key !== 'string' || key.length !== 64) return null;
    if (!NON_LOWER_HEX_RE.test(key)) return key;
    return !NON_HEX_RE.test(key) ? key.toLowerCase() : null;
}

export type NostrEvent = {
    created_at: number;
    content: string;
    tags: string[][];
    kind: number;
    pubkey: string;
    id: string;
    sig: string;
};