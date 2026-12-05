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

export function colorForClusterRgb(clusterId: number): [number, number, number] {
  if (clusterId >= 0 && clusterId < CLUSTER_PALETTE_RGB.length) {
    return CLUSTER_PALETTE_RGB[clusterId];
  }
  return CLUSTER_OTHER_RGB;
}

export function colorForClusterCss(clusterId: number): string {
  if (clusterId >= 0 && clusterId < CLUSTER_PALETTE_CSS.length) {
    return CLUSTER_PALETTE_CSS[clusterId];
  }
  return CLUSTER_OTHER_CSS;
}
