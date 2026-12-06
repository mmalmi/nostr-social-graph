export interface StickAxes {
  forward: number;
  right: number;
  knobX: number;
  knobY: number;
}

/**
 * Map pointer offset `(dx, dy)` from stick center into normalized flight axes
 * (`forward` positive up, `right` positive right) and clamped puck offset `(knobX, knobY)`.
 */
export function computeStickAxes(
  dx: number,
  dy: number,
  maxRadius = 30,
  deadzone = 0.12
): StickAxes {
  const safeRadius = Math.max(1, maxRadius);
  const dist = Math.hypot(dx, dy);
  const clampedDist = Math.min(dist, safeRadius);
  const ux = dist > 0 ? dx / dist : 0;
  const uy = dist > 0 ? dy / dist : 0;
  const knobX = ux * clampedDist;
  const knobY = uy * clampedDist;
  const rawMag = clampedDist / safeRadius;
  if (rawMag <= deadzone) {
    return { forward: 0, right: 0, knobX, knobY };
  }
  const scaled = Math.min(1, (rawMag - deadzone) / Math.max(0.001, 1 - deadzone));
  // Smooth quadratic-blended response curve: gentle precision near center, full speed at rim
  const curved = scaled * (0.45 + 0.55 * scaled);
  return {
    forward: -uy * curved,
    right: ux * curved,
    knobX,
    knobY,
  };
}
