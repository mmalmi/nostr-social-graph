const HEX_64 = /^[0-9a-f]{64}$/i;

type HoverListener = (pubKey: string | null) => void;

const listeners = new Set<HoverListener>();
let currentHoveredPubKey: string | null = null;

function emit(): void {
  for (const fn of listeners) fn(currentHoveredPubKey);
}

export function getHoveredGraphUser(): string | null {
  return currentHoveredPubKey;
}

export function setHoveredGraphUser(pubKey: string | null): void {
  const norm = pubKey && HEX_64.test(pubKey.trim()) ? pubKey.trim().toLowerCase() : null;
  if (norm === currentHoveredPubKey) return;
  currentHoveredPubKey = norm;
  emit();
}

export function clearHoveredGraphUser(pubKey?: string): void {
  if (currentHoveredPubKey === null) return;
  if (pubKey !== undefined) {
    const norm = pubKey.trim().toLowerCase();
    if (currentHoveredPubKey !== norm) return;
  }
  currentHoveredPubKey = null;
  emit();
}

export function subscribeHoveredGraphUser(listener: HoverListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
