import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

/**
 * Glass surface primitives — one coherent light-glass look for the whole app.
 *
 * Panels sit on the luminous page backdrop as frosted layers: translucent
 * white fill, 1px light edge, an inner top highlight (the "edge light"), and
 * a soft cool drop shadow. Colors are kept inside the palette the dark-mode
 * remap layer understands (bg-white/30-70, border-white/40-50, slate text,
 * emerald/rose/sky/violet accents) so the same classes read correctly in
 * both themes.
 */
interface GlassPanelProps {
  children: ReactNode;
  className?: string;
  hover?: boolean;
}

export function GlassPanel({ children, className, hover = false }: GlassPanelProps) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-white/50 bg-white/35 backdrop-blur-xl",
        "shadow-[inset_0_1px_0_rgba(255,255,255,0.65),0_10px_34px_-14px_rgba(15,23,42,0.16)]",
        "transition-all duration-300",
        hover &&
          "hover:border-white/60 hover:bg-white/45 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.7),0_16px_40px_-14px_rgba(15,23,42,0.22)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

interface GlassCardProps {
  /** Optional accent icon tile shown left of the title row. */
  icon?: ReactNode;
  title?: string;
  subtitle?: ReactNode;
  children: ReactNode;
  className?: string;
  action?: ReactNode;
}

export function GlassCard({ icon, title, subtitle, children, className, action }: GlassCardProps) {
  return (
    <GlassPanel className={cn("p-4 sm:p-5", className)}>
      {(title || action) && (
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-center gap-2.5 min-w-0">
            {icon && (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-white/60 bg-gradient-to-br from-sky-500/10 to-indigo-500/10 text-sky-600 shadow-[inset_0_1px_0_rgba(255,255,255,0.7)]">
                {icon}
              </span>
            )}
            <div className="min-w-0">
              {title && (
                <h3 className="truncate text-[15px] font-semibold tracking-tight text-slate-800">
                  {title}
                </h3>
              )}
              {subtitle && (
                <p className="mt-0.5 text-xs text-slate-500 leading-snug">{subtitle}</p>
              )}
            </div>
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>
      )}
      {children}
    </GlassPanel>
  );
}
