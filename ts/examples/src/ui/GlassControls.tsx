import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export const GLASS_PILL_BASE =
  "shrink-0 whitespace-nowrap h-9 md:h-11 px-3.5 rounded-full text-xs font-medium border shadow-xl backdrop-blur-xl transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 select-none";

export const GLASS_PILL_IDLE =
  "bg-transparent border-slate-600/55 text-slate-200 hover:bg-slate-800/75 hover:border-slate-500/70 hover:text-white";

export const GLASS_PILL_OPEN =
  "bg-violet-500/20 border-violet-400/60 text-white";

export interface GlassSelectOption<T extends string | number> {
  value: T;
  label: string;
  meta?: string;
}

interface GlassSelectProps<T extends string | number> {
  ariaLabel: string;
  title?: string;
  value: T;
  options: readonly GlassSelectOption<T>[];
  onChange: (value: T) => void;
  minMenuWidth?: number;
}

export function GlassSelect<T extends string | number>({
  ariaLabel,
  title,
  value,
  options,
  onChange,
  minMenuWidth = 124,
}: GlassSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; minWidth: number }>({
    top: 0,
    left: 0,
    minWidth: minMenuWidth,
  });

  const activeOption = options.find((opt) => opt.value === value) ?? options[0];

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.max(minMenuWidth, Math.round(rect.width));
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    setMenuPos({
      top: Math.round(rect.bottom + 8),
      left: Math.max(8, Math.min(Math.round(rect.left), maxLeft)),
      minWidth: width,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        (triggerRef.current && triggerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onResizeOrScroll = () => updatePosition();

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((v) => !v)}
        className={`${GLASS_PILL_BASE} ${open ? GLASS_PILL_OPEN : GLASS_PILL_IDLE}`}
      >
        <span>{activeOption?.label ?? String(value)}</span>
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform duration-150 ${
            open ? "rotate-180 text-violet-200" : ""
          }`}
          aria-hidden="true"
        >
          <path
            fillRule="evenodd"
            d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
            clipRule="evenodd"
          />
        </svg>
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            style={{
              top: menuPos.top,
              left: menuPos.left,
              minWidth: menuPos.minWidth,
            }}
            className="fixed z-50 rounded-2xl bg-[#0e1322]/90 border border-slate-600/60 shadow-2xl backdrop-blur-2xl p-1.5 flex flex-col gap-0.5 text-slate-100"
          >
            {options.map((opt) => {
              const selected = opt.value === value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`flex items-center justify-between gap-3 w-full px-2.5 py-1.5 rounded-xl text-xs text-left transition-colors cursor-pointer ${
                    selected
                      ? "bg-violet-500/25 text-white font-semibold"
                      : "text-slate-200 hover:bg-slate-800/80 hover:text-white font-medium"
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className="inline-flex items-center justify-center w-3.5 h-3.5 shrink-0">
                      {selected && (
                        <svg
                          viewBox="0 0 16 16"
                          fill="currentColor"
                          className="w-3.5 h-3.5 text-violet-300"
                          aria-hidden="true"
                        >
                          <path
                            fillRule="evenodd"
                            d="M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z"
                            clipRule="evenodd"
                          />
                        </svg>
                      )}
                    </span>
                    <span className="truncate">{opt.label}</span>
                  </span>
                  {opt.meta && (
                    <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                      {opt.meta}
                    </span>
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}

interface GlassCheckboxChipProps {
  label: string;
  checked: boolean;
  onToggle: () => void;
  title?: string;
}

export const GlassCheckboxChip: React.FC<GlassCheckboxChipProps> = ({
  label,
  checked,
  onToggle,
  title,
}) => (
  <button
    type="button"
    role="checkbox"
    aria-checked={checked}
    onClick={onToggle}
    title={title}
    className={`${GLASS_PILL_BASE} ${
      checked
        ? "bg-transparent border-slate-500/65 text-slate-100 hover:bg-slate-800/75 hover:border-slate-400/75 hover:text-white"
        : GLASS_PILL_IDLE
    }`}
  >
    <span
      className={`inline-flex items-center justify-center w-3.5 h-3.5 rounded-[4px] border transition-colors shrink-0 ${
        checked
          ? "bg-violet-500 border-violet-400 text-white"
          : "bg-slate-900/60 border-slate-500/70 text-transparent"
      }`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" fill="currentColor" className="w-2.5 h-2.5">
        <path
          fillRule="evenodd"
          d="M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z"
          clipRule="evenodd"
        />
      </svg>
    </span>
    <span>{label}</span>
  </button>
);
