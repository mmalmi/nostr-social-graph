import React, { useCallback, useEffect, useRef, useState } from "react";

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

interface TouchFlightControlsProps {
  onMoveInput: (forward: number, right: number, up: number) => void;
  className?: string;
}

const MAX_KNOB_RADIUS = 30;

export const TouchFlightControls: React.FC<TouchFlightControlsProps> = ({
  onMoveInput,
  className = "",
}) => {
  const padRef = useRef<HTMLDivElement | null>(null);
  const stickPointerIdRef = useRef<number | null>(null);
  const stickAxesRef = useRef<{ forward: number; right: number }>({ forward: 0, right: 0 });
  const upPointerIdRef = useRef<number | null>(null);
  const downPointerIdRef = useRef<number | null>(null);
  const verticalRef = useRef(0);

  const [knob, setKnob] = useState<{ x: number; y: number; active: boolean }>({
    x: 0,
    y: 0,
    active: false,
  });
  const [vertState, setVertState] = useState<-1 | 0 | 1>(0);

  const emitInput = useCallback(() => {
    onMoveInput(stickAxesRef.current.forward, stickAxesRef.current.right, verticalRef.current);
  }, [onMoveInput]);

  const clearAll = useCallback(() => {
    stickPointerIdRef.current = null;
    upPointerIdRef.current = null;
    downPointerIdRef.current = null;
    stickAxesRef.current = { forward: 0, right: 0 };
    verticalRef.current = 0;
    setKnob({ x: 0, y: 0, active: false });
    setVertState(0);
    onMoveInput(0, 0, 0);
  }, [onMoveInput]);

  useEffect(() => {
    const onBlur = () => clearAll();
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      onMoveInput(0, 0, 0);
    };
  }, [clearAll, onMoveInput]);

  const updateStickFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const el = padRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const axes = computeStickAxes(clientX - cx, clientY - cy, MAX_KNOB_RADIUS);
      stickAxesRef.current = { forward: axes.forward, right: axes.right };
      setKnob({ x: axes.knobX, y: axes.knobY, active: true });
      emitInput();
    },
    [emitInput]
  );

  const handleStickDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (stickPointerIdRef.current !== null) return;
      e.preventDefault();
      e.stopPropagation();
      stickPointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic events
      }
      updateStickFromPointer(e.clientX, e.clientY);
    },
    [updateStickFromPointer]
  );

  const handleStickMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (stickPointerIdRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      updateStickFromPointer(e.clientX, e.clientY);
    },
    [updateStickFromPointer]
  );

  const handleStickEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (stickPointerIdRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      stickPointerIdRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      stickAxesRef.current = { forward: 0, right: 0 };
      setKnob({ x: 0, y: 0, active: false });
      emitInput();
    },
    [emitInput]
  );

  const syncVertical = useCallback(() => {
    const next: -1 | 0 | 1 =
      upPointerIdRef.current !== null && downPointerIdRef.current === null
        ? 1
        : downPointerIdRef.current !== null && upPointerIdRef.current === null
          ? -1
          : 0;
    verticalRef.current = next;
    setVertState(next);
    emitInput();
  }, [emitInput]);

  const handleVertDown = useCallback(
    (dir: 1 | -1) => (e: React.PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      if (dir === 1) upPointerIdRef.current = e.pointerId;
      else downPointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      syncVertical();
    },
    [syncVertical]
  );

  const handleVertEnd = useCallback(
    (dir: 1 | -1) => (e: React.PointerEvent<HTMLButtonElement>) => {
      if (dir === 1 && upPointerIdRef.current !== e.pointerId) return;
      if (dir === -1 && downPointerIdRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      if (dir === 1) upPointerIdRef.current = null;
      else downPointerIdRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      syncVertical();
    },
    [syncVertical]
  );

  return (
    <div
      data-testid="touch-3d-flight-controls"
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className={`pointer-events-auto flex items-center gap-2 select-none touch-none ${className}`}
    >
      {/* Virtual 3D analog flight thumbstick (forward/back + strafe) */}
      <div
        ref={padRef}
        role="group"
        aria-label="3D flight stick"
        data-testid="touch-3d-joystick"
        onPointerDown={handleStickDown}
        onPointerMove={handleStickMove}
        onPointerUp={handleStickEnd}
        onPointerCancel={handleStickEnd}
        className="relative w-24 h-24 rounded-full border glass-control flex items-center justify-center touch-none cursor-grab active:cursor-grabbing"
      >
        {/* Subtle cardinal direction indicators */}
        <svg
          viewBox="0 0 12 12"
          fill="currentColor"
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 left-1/2 -translate-x-1/2 w-2.5 h-2.5 text-slate-400/75"
        >
          <path d="M6 2.5L10 8.5H2L6 2.5Z" />
        </svg>
        <svg
          viewBox="0 0 12 12"
          fill="currentColor"
          aria-hidden="true"
          className="pointer-events-none absolute bottom-1.5 left-1/2 -translate-x-1/2 w-2.5 h-2.5 text-slate-400/75"
        >
          <path d="M6 9.5L2 3.5H10L6 9.5Z" />
        </svg>
        <svg
          viewBox="0 0 12 12"
          fill="currentColor"
          aria-hidden="true"
          className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 w-2.5 h-2.5 text-slate-400/75"
        >
          <path d="M2.5 6L8.5 2V10L2.5 6Z" />
        </svg>
        <svg
          viewBox="0 0 12 12"
          fill="currentColor"
          aria-hidden="true"
          className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 w-2.5 h-2.5 text-slate-400/75"
        >
          <path d="M9.5 6L3.5 10V2L9.5 6Z" />
        </svg>

        {/* Thumb puck */}
        <div
          data-testid="touch-3d-joystick-knob"
          style={{
            transform: `translate3d(${knob.x.toFixed(1)}px, ${knob.y.toFixed(1)}px, 0)`,
          }}
          className={`pointer-events-none w-9 h-9 rounded-full border shadow-lg backdrop-blur-md ${
            knob.active
              ? "bg-violet-500/55 border-violet-300/80 transition-none"
              : "bg-slate-200/20 border-slate-300/45 transition-transform duration-150 ease-out"
          }`}
        />
      </div>

      {/* Vertical ascend / descend hold buttons (Q / E equivalent) */}
      <div
        data-testid="touch-3d-altitude"
        className="flex flex-col rounded-2xl border glass-control overflow-hidden touch-none"
      >
        <button
          type="button"
          data-testid="touch-3d-ascend"
          aria-label="Fly up"
          title="Fly up"
          onPointerDown={handleVertDown(1)}
          onPointerUp={handleVertEnd(1)}
          onPointerCancel={handleVertEnd(1)}
          className={`w-9 h-10 flex items-center justify-center transition-colors touch-none cursor-pointer ${
            vertState === 1
              ? "bg-violet-500/40 text-white"
              : "text-slate-200 hover:text-white hover:bg-slate-700/60"
          }`}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
            <path
              fillRule="evenodd"
              d="M9.47 6.47a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 1 1-1.06 1.06L10 8.06l-3.72 3.72a.75.75 0 0 1-1.06-1.06l4.25-4.25Z"
              clipRule="evenodd"
            />
          </svg>
        </button>
        <div className="h-px bg-slate-600/45" />
        <button
          type="button"
          data-testid="touch-3d-descend"
          aria-label="Fly down"
          title="Fly down"
          onPointerDown={handleVertDown(-1)}
          onPointerUp={handleVertEnd(-1)}
          onPointerCancel={handleVertEnd(-1)}
          className={`w-9 h-10 flex items-center justify-center transition-colors touch-none cursor-pointer ${
            vertState === -1
              ? "bg-violet-500/40 text-white"
              : "text-slate-200 hover:text-white hover:bg-slate-700/60"
          }`}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
            <path
              fillRule="evenodd"
              d="M5.22 8.22a.75.75 0 0 1 1.06 0L10 11.94l3.72-3.72a.75.75 0 1 1 1.06 1.06l-4.25 4.25a.75.75 0 0 1-1.06 0L5.22 9.28a.75.75 0 0 1 0-1.06Z"
              clipRule="evenodd"
            />
          </svg>
        </button>
      </div>
    </div>
  );
};

export default TouchFlightControls;
