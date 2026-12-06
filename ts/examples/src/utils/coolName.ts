import {
  coolName as irisCoolName,
  coolNameAdjectives,
  coolNameNouns,
} from "@iris/svelte-ui/profile";

export { coolNameAdjectives, coolNameNouns };

export function coolName(seed: string): string {
  return irisCoolName(seed.trim().toLowerCase());
}

export function hasRealDisplayName(
  name: string | null | undefined,
  nip05?: string | null
): boolean {
  const cleanName = typeof name === "string" ? name.trim() : "";
  if (cleanName) return true;
  const cleanNip05 = typeof nip05 === "string" ? nip05.trim() : "";
  if (cleanNip05) {
    const handle = cleanNip05.split("@")[0]?.trim();
    if (handle && handle !== "_") return true;
  }
  return false;
}

export function formatDisplayName(
  name: string | null | undefined,
  pubKey: string,
  nip05?: string | null
): string {
  const cleanName = typeof name === "string" ? name.trim() : "";
  if (cleanName) return cleanName;
  const cleanNip05 = typeof nip05 === "string" ? nip05.trim() : "";
  if (cleanNip05) {
    const handle = cleanNip05.split("@")[0]?.trim();
    if (handle && handle !== "_") return handle;
  }
  return coolName(pubKey);
}

export function resolveDisplayName(
  name: string | null | undefined,
  pubKey: string,
  nip05?: string | null
): { text: string; isPlaceholder: boolean } {
  return {
    text: formatDisplayName(name, pubKey, nip05),
    isPlaceholder: !hasRealDisplayName(name, nip05),
  };
}
