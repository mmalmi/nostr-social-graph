// Shared palettes for follow-distance coloring, community clusters, and directed edge inspection.

export const DISTANCE_PALETTE_RGB: [number, number, number][] = [
  [0.64, 0.36, 0.98], // 0: Root violet (#a35cfa)
  [0.22, 0.78, 0.97], // 1: Direct follow cyan (#38c7f7)
  [0.20, 0.83, 0.60], // 2: Friend-of-friend emerald (#34d399)
  [0.98, 0.72, 0.24], // 3: 3rd degree amber (#fab83d)
  [0.96, 0.44, 0.56], // 4: 4th degree rose (#f5708f)
  [0.58, 0.56, 0.94], // 5+: Outer indigo (#948ff0)
];

export const DISTANCE_PALETTE_CSS = [
  "#a35cfa",
  "#38c7f7",
  "#34d399",
  "#fab83d",
  "#f5708f",
  "#948ff0",
];

// High-contrast dark-mode community cluster palette (top 10 clusters + neutral slate tail).
export const CLUSTER_PALETTE_RGB: [number, number, number][] = [
  [0.22, 0.74, 0.97], // 0: Sky cyan (#38bdf8)
  [0.65, 0.55, 0.98], // 1: Violet (#a78bfa)
  [0.20, 0.83, 0.60], // 2: Emerald (#34d399)
  [0.98, 0.75, 0.14], // 3: Amber (#fbbf24)
  [0.98, 0.44, 0.52], // 4: Rose (#fb7185)
  [0.98, 0.57, 0.24], // 5: Orange (#fb923c)
  [0.38, 0.65, 0.98], // 6: Blue (#60a5fa)
  [0.91, 0.47, 0.98], // 7: Fuchsia (#e879f9)
  [0.64, 0.90, 0.21], // 8: Lime (#a3e635)
  [0.18, 0.83, 0.75], // 9: Teal (#2dd4bf)
];

export const CLUSTER_PALETTE_CSS = [
  "#38bdf8",
  "#a78bfa",
  "#34d399",
  "#fbbf24",
  "#fb7185",
  "#fb923c",
  "#60a5fa",
  "#e879f9",
  "#a3e635",
  "#2dd4bf",
];

export const CLUSTER_OTHER_RGB: [number, number, number] = [0.46, 0.53, 0.65];
export const CLUSTER_OTHER_CSS = "#7587a6";

export const BRIDGE_EDGE_RGB: [number, number, number] = [0.42, 0.49, 0.64];

// Directed edge highlight colors when a node is clicked/spotlighted.
export const EDGE_MUTUAL_RGB: [number, number, number] = [0.20, 0.88, 0.62];
export const EDGE_MUTUAL_CSS = "#34d399";

export const EDGE_OUTGOING_RGB: [number, number, number] = [0.22, 0.78, 0.98];
export const EDGE_OUTGOING_CSS = "#38c7f7";

export const EDGE_INCOMING_RGB: [number, number, number] = [0.99, 0.75, 0.22];
export const EDGE_INCOMING_CSS = "#fbbf24";

const GOLDEN_ANGLE_DEG = 137.50776405003785;
const generatedClusterRgb: ([number, number, number] | undefined)[] = [];
const generatedClusterCss: (string | undefined)[] = [];

function hslToRgbTuple(hDeg: number, s: number, l: number): [number, number, number] {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [hue2rgb(h + 1 / 3), hue2rgb(h), hue2rgb(h - 1 / 3)];
}

function generateProceduralClusterRgb(clusterId: number): [number, number, number] {
  const k = clusterId - CLUSTER_PALETTE_RGB.length;
  const hue = (k * GOLDEN_ANGLE_DEG + 24) % 360;
  // Modulate saturation & lightness in small bands so adjacent golden-angle hues stay distinct
  const tier = k % 3;
  const baseSat = k < 40 ? 0.78 : 0.68;
  const sat = Math.min(0.88, Math.max(0.56, baseSat + (tier === 0 ? 0.04 : tier === 1 ? -0.05 : 0)));
  let light = tier === 0 ? 0.62 : tier === 1 ? 0.68 : 0.57;
  // Perceptual balance on dark background: lift deep blues/indigos and calm bright yellows
  if (hue >= 210 && hue <= 280) {
    light += 0.06;
  } else if (hue >= 45 && hue <= 100) {
    light -= 0.03;
  }
  return hslToRgbTuple(hue, sat, Math.min(0.76, Math.max(0.50, light)));
}

export function colorForClusterRgb(clusterId: number): [number, number, number] {
  if (clusterId < 0) return CLUSTER_OTHER_RGB;
  if (clusterId < CLUSTER_PALETTE_RGB.length) {
    return CLUSTER_PALETTE_RGB[clusterId];
  }
  const idx = clusterId - CLUSTER_PALETTE_RGB.length;
  if (idx < 4096) {
    let cached = generatedClusterRgb[idx];
    if (!cached) {
      cached = generateProceduralClusterRgb(clusterId);
      generatedClusterRgb[idx] = cached;
    }
    return cached;
  }
  return generateProceduralClusterRgb(clusterId);
}

export function colorForClusterCss(clusterId: number): string {
  if (clusterId < 0) return CLUSTER_OTHER_CSS;
  if (clusterId < CLUSTER_PALETTE_CSS.length) {
    return CLUSTER_PALETTE_CSS[clusterId];
  }
  const idx = clusterId - CLUSTER_PALETTE_CSS.length;
  if (idx < 4096) {
    let cached = generatedClusterCss[idx];
    if (!cached) {
      cached = rgbTupleToCss(colorForClusterRgb(clusterId));
      generatedClusterCss[idx] = cached;
    }
    return cached;
  }
  return rgbTupleToCss(colorForClusterRgb(clusterId));
}

export function rgbTupleToCss(rgb: [number, number, number]): string {
  return `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`;
}

/**
 * Per-node brilliance / opacity curve by BFS follow distance from root.
 * Hue-independent so blue and yellow clusters fade equally cleanly with distance.
 */
export function distanceBrilliance(
  distance: number,
  mode: "clusters" | "distance"
): number {
  if (mode === "clusters") {
    if (distance <= 1) return 1.0;
    if (distance === 2) return 0.58;
    if (distance === 3) return 0.30;
    return 0.18;
  }
  if (distance <= 1) return 1.0;
  if (distance === 2) return 0.86;
  if (distance === 3) return 0.70;
  return 0.56;
}

/**
 * Modulate a cluster RGB color by BFS follow distance from root so direct follows (1°)
 * shine as luminous foreground stars while deeper hops (3°–4°+) recede into deep twilight.
 */
export function shadeColorByDistance(
  rgb: [number, number, number],
  distance: number
): [number, number, number] {
  const [r, g, b] = rgb;
  if (distance <= 1) {
    return [
      Math.min(1, r * 0.62 + 0.38),
      Math.min(1, g * 0.62 + 0.38),
      Math.min(1, b * 0.62 + 0.38),
    ];
  }
  if (distance === 2) {
    return [r, g, b];
  }
  if (distance === 3) {
    return [
      r * 0.48 + 0.04,
      g * 0.48 + 0.05,
      b * 0.55 + 0.10,
    ];
  }
  return [
    r * 0.32 + 0.04,
    g * 0.32 + 0.05,
    b * 0.40 + 0.10,
  ];
}

/**
 * Map a user's follower count to a base star diameter (in logical px at 1x overview).
 * Produces an astronomical magnitude hierarchy from delicate ~1.75px pinpoints (0–5 followers)
 * to gleaming ~14–18px major stars (100k+ followers), with gentle upward scaling on small graphs.
 */
export function computeFollowerStarSize(
  followers: number,
  isRoot: boolean,
  maxFollowers: number
): number {
  const safeF = Math.max(0, followers);
  const logF = Math.log10(safeF + 1);
  const maxLogF = Math.log10(Math.max(1, maxFollowers) + 1);
  const norm = maxLogF > 0.5 && maxLogF < 4.5 ? 4.5 / Math.max(1.8, maxLogF) : 1.0;
  const effLog = logF * norm;
  const base = 1.75 + 0.56 * Math.pow(effLog, 1.92);
  const clamped = Math.max(1.75, Math.min(19.5, base));
  return isRoot ? Math.max(clamped, 12.5) : clamped;
}
