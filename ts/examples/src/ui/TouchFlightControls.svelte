<script lang="ts">
  import { computeStickAxes } from "../utils/touchFlight";

  interface Props {
    onMoveInput: (forward: number, right: number, up: number) => void;
    className?: string;
  }

  let { onMoveInput, className = "" }: Props = $props();

  const MAX_KNOB_RADIUS = 30;

  let padEl = $state<HTMLDivElement | null>(null);
  let stickPointerId: number | null = null;
  let stickForward = 0;
  let stickRight = 0;
  let upPointerId: number | null = null;
  let downPointerId: number | null = null;
  let verticalVal = 0;

  let knobX = $state(0);
  let knobY = $state(0);
  let knobActive = $state(false);
  let vertState = $state<-1 | 0 | 1>(0);

  function emitInput() {
    onMoveInput(stickForward, stickRight, verticalVal);
  }

  function clearAll() {
    stickPointerId = null;
    upPointerId = null;
    downPointerId = null;
    stickForward = 0;
    stickRight = 0;
    verticalVal = 0;
    knobX = 0;
    knobY = 0;
    knobActive = false;
    vertState = 0;
    onMoveInput(0, 0, 0);
  }

  $effect(() => {
    const onBlur = () => clearAll();
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      onMoveInput(0, 0, 0);
    };
  });

  function updateStickFromPointer(clientX: number, clientY: number) {
    if (!padEl) return;
    const rect = padEl.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const axes = computeStickAxes(clientX - cx, clientY - cy, MAX_KNOB_RADIUS);
    stickForward = axes.forward;
    stickRight = axes.right;
    knobX = axes.knobX;
    knobY = axes.knobY;
    knobActive = true;
    emitInput();
  }

  function handleStickDown(e: PointerEvent) {
    if (stickPointerId !== null) return;
    e.preventDefault();
    e.stopPropagation();
    stickPointerId = e.pointerId;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    updateStickFromPointer(e.clientX, e.clientY);
  }

  function handleStickMove(e: PointerEvent) {
    if (stickPointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    updateStickFromPointer(e.clientX, e.clientY);
  }

  function handleStickEnd(e: PointerEvent) {
    if (stickPointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    stickPointerId = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    stickForward = 0;
    stickRight = 0;
    knobX = 0;
    knobY = 0;
    knobActive = false;
    emitInput();
  }

  function syncVertical() {
    const next: -1 | 0 | 1 =
      upPointerId !== null && downPointerId === null
        ? 1
        : downPointerId !== null && upPointerId === null
          ? -1
          : 0;
    verticalVal = next;
    vertState = next;
    emitInput();
  }

  function handleVertDown(dir: 1 | -1, e: PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (dir === 1) upPointerId = e.pointerId;
    else downPointerId = e.pointerId;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    syncVertical();
  }

  function handleVertEnd(dir: 1 | -1, e: PointerEvent) {
    if (dir === 1 && upPointerId !== e.pointerId) return;
    if (dir === -1 && downPointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    if (dir === 1) upPointerId = null;
    else downPointerId = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    syncVertical();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  data-testid="touch-3d-flight-controls"
  onpointerdown={(e) => e.stopPropagation()}
  oncontextmenu={(e) => e.preventDefault()}
  class={`pointer-events-auto flex items-center gap-2 select-none touch-none ${className}`.trim()}
>
  <div
    bind:this={padEl}
    role="group"
    aria-label="3D flight stick"
    data-testid="touch-3d-joystick"
    onpointerdown={handleStickDown}
    onpointermove={handleStickMove}
    onpointerup={handleStickEnd}
    onpointercancel={handleStickEnd}
    class="relative w-24 h-24 rounded-full border glass-control flex items-center justify-center touch-none cursor-grab active:cursor-grabbing"
  >
    <svg
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      class="pointer-events-none absolute top-1.5 left-1/2 -translate-x-1/2 w-2.5 h-2.5 text-slate-400/75"
    >
      <path d="M6 2.5L10 8.5H2L6 2.5Z" />
    </svg>
    <svg
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      class="pointer-events-none absolute bottom-1.5 left-1/2 -translate-x-1/2 w-2.5 h-2.5 text-slate-400/75"
    >
      <path d="M6 9.5L2 3.5H10L6 9.5Z" />
    </svg>
    <svg
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      class="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 w-2.5 h-2.5 text-slate-400/75"
    >
      <path d="M2.5 6L8.5 2V10L2.5 6Z" />
    </svg>
    <svg
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      class="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 w-2.5 h-2.5 text-slate-400/75"
    >
      <path d="M9.5 6L3.5 10V2L9.5 6Z" />
    </svg>

    <div
      data-testid="touch-3d-joystick-knob"
      style={`transform:translate3d(${knobX.toFixed(1)}px, ${knobY.toFixed(1)}px, 0)`}
      class={`pointer-events-none w-9 h-9 rounded-full border shadow-lg backdrop-blur-md ${
        knobActive
          ? "bg-violet-500/55 border-violet-300/80 transition-none"
          : "bg-slate-200/20 border-slate-300/45 transition-transform duration-150 ease-out"
      }`}
    ></div>
  </div>

  <div
    data-testid="touch-3d-altitude"
    class="flex flex-col rounded-2xl border glass-control overflow-hidden touch-none"
  >
    <button
      type="button"
      data-testid="touch-3d-ascend"
      aria-label="Fly up"
      title="Fly up"
      onpointerdown={(e) => handleVertDown(1, e)}
      onpointerup={(e) => handleVertEnd(1, e)}
      onpointercancel={(e) => handleVertEnd(1, e)}
      class={`w-9 h-10 flex items-center justify-center transition-colors touch-none cursor-pointer ${
        vertState === 1
          ? "bg-violet-500/40 text-white"
          : "text-slate-200 hover:text-white hover:bg-slate-700/60"
      }`}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
        <path
          fill-rule="evenodd"
          d="M9.47 6.47a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 1 1-1.06 1.06L10 8.06l-3.72 3.72a.75.75 0 0 1-1.06-1.06l4.25-4.25Z"
          clip-rule="evenodd"
        />
      </svg>
    </button>
    <div class="h-px bg-slate-600/45"></div>
    <button
      type="button"
      data-testid="touch-3d-descend"
      aria-label="Fly down"
      title="Fly down"
      onpointerdown={(e) => handleVertDown(-1, e)}
      onpointerup={(e) => handleVertEnd(-1, e)}
      onpointercancel={(e) => handleVertEnd(-1, e)}
      class={`w-9 h-10 flex items-center justify-center transition-colors touch-none cursor-pointer ${
        vertState === -1
          ? "bg-violet-500/40 text-white"
          : "text-slate-200 hover:text-white hover:bg-slate-700/60"
      }`}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
        <path
          fill-rule="evenodd"
          d="M5.22 8.22a.75.75 0 0 1 1.06 0L10 11.94l3.72-3.72a.75.75 0 1 1 1.06 1.06l-4.25 4.25a.75.75 0 0 1-1.06 0l-4.25-4.25a.75.75 0 0 1 0-1.06Z"
          clip-rule="evenodd"
        />
      </svg>
    </button>
  </div>
</div>
