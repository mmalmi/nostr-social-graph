// Shared follow-distance color palette used across 3D/2D WebGL graph and Explore card.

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
