export const GLASS_PILL_BASE =
  "shrink-0 whitespace-nowrap h-9 md:h-11 px-3.5 rounded-full text-xs font-medium border transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 select-none";

export const GLASS_PILL_IDLE =
  "glass-control glass-control-interactive text-slate-200 hover:text-white";

export const GLASS_PILL_OPEN = "glass-control-active";

export interface GlassSelectOption<T extends string | number = string | number> {
  value: T;
  label: string;
  meta?: string;
}
