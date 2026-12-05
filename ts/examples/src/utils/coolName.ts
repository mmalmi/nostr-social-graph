// Deterministic readable fallback names matching @iris/svelte-ui (iris-kit)
// so unnamed pubkeys display clean names instead of raw hex prefixes.

export const coolNameAdjectives = [
  "Amber",
  "Analog",
  "Arcane",
  "Astral",
  "Aurora",
  "Azure",
  "Blissful",
  "Blooming",
  "Bold",
  "Bright",
  "Brilliant",
  "Calm",
  "Celestial",
  "Charming",
  "Clear",
  "Clever",
  "Cosmic",
  "Crimson",
  "Crystal",
  "Curious",
  "Daring",
  "Deep",
  "Dreamy",
  "Electric",
  "Emerald",
  "Ethereal",
  "Fabled",
  "Feral",
  "Festival",
  "Floating",
  "Fluent",
  "Free",
  "Friendly",
  "Gentle",
  "Glowing",
  "Golden",
  "Graceful",
  "Harmonic",
  "Hidden",
  "Honey",
  "Infinite",
  "Kind",
  "Laughing",
  "Liminal",
  "Lucid",
  "Lunar",
  "Lush",
  "Magnetic",
  "Mellow",
  "Mercury",
  "Midnight",
  "Mirrored",
  "Mystic",
  "Neon",
  "Nimble",
  "Noble",
  "Northern",
  "Nova",
  "Opal",
  "Open",
  "Pacific",
  "Patient",
  "Pearl",
  "Playful",
  "Polished",
  "Prismatic",
  "Quiet",
  "Radiant",
  "Restless",
  "River",
  "Ruby",
  "Saffron",
  "Secret",
  "Serene",
  "Signal",
  "Silver",
  "Solar",
  "Sparkling",
  "Spiral",
  "Stellar",
  "Still",
  "Stormy",
  "Sunny",
  "Swift",
  "Tender",
  "Verdant",
  "Velvet",
  "Vivid",
  "Warm",
  "Wandering",
  "Wild",
  "Wise",
  "Witty",
  "Wonder",
  "Zephyr",
] as const;

export const coolNameNouns = [
  "Anchor",
  "Archive",
  "Atlas",
  "Aurora",
  "Beacon",
  "Bloom",
  "Bridge",
  "Canvas",
  "Cascade",
  "Cipher",
  "Circuit",
  "Cloud",
  "Comet",
  "Compass",
  "Constellation",
  "Cove",
  "Daydream",
  "Drift",
  "Echo",
  "Ember",
  "Field",
  "Festival",
  "Flame",
  "Flux",
  "Forest",
  "Forge",
  "Fountain",
  "Garden",
  "Glacier",
  "Halo",
  "Harbor",
  "Harmony",
  "Hearth",
  "Horizon",
  "Lantern",
  "Library",
  "Lighthouse",
  "Lagoon",
  "Labyrinth",
  "Meadow",
  "Melody",
  "Mirage",
  "Mosaic",
  "Nebula",
  "Nimbus",
  "Nova",
  "Oasis",
  "Opal",
  "Orbit",
  "Orchard",
  "Paradox",
  "Pearl",
  "Planet",
  "Portal",
  "Prism",
  "Pulse",
  "Quartz",
  "Quest",
  "Radiance",
  "Rain",
  "Reef",
  "Riddle",
  "Ripple",
  "River",
  "Sanctuary",
  "Satellite",
  "Serenade",
  "Signal",
  "Solstice",
  "Spark",
  "Spectrum",
  "Spiral",
  "Starlight",
  "Station",
  "Studio",
  "Summit",
  "Sunrise",
  "Tempo",
  "Thread",
  "Tide",
  "Trail",
  "Valley",
  "Velvet",
  "Voyager",
  "Vortex",
  "Wave",
  "Wonder",
  "Zenith",
] as const;

function coolNameHash(seed: string): [number, number] {
  let first = 0x811c9dc5;
  let second = 0x85ebca6b;

  for (let index = 0; index < seed.length; index += 1) {
    const code = seed.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 2246822519);
  }

  return [first >>> 0, second >>> 0];
}

export function coolName(seed: string | null | undefined): string {
  const normalized = typeof seed === "string" ? seed.trim().toLowerCase() : "";
  const [first, second] = coolNameHash(normalized || "iris");
  const adjective = coolNameAdjectives[first % coolNameAdjectives.length];
  const noun = coolNameNouns[second % coolNameNouns.length];
  return `${adjective} ${noun}`;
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
