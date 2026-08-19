import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

interface GlassPanelProps {
  children: ReactNode;
  className?: string;
  hover?: boolean;
}

export function GlassPanel({ children, className, hover = false }: GlassPanelProps) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-white/40 bg-white/30 backdrop-blur-xl",
        "shadow-[0_8px_32px_rgba(31,38,135,0.08)]",
        "transition-all duration-300",
        hover && "hover:bg-white/40 hover:shadow-[0_12px_40px_rgba(31,38,135,0.12)] hover:border-white/50",
        className,
      )}
    >
      {children}
    </div>
  );
}

interface GlassCardProps {
  title?: string;
  subtitle?: string;
  children: ReactNode;
  className?: string;
  action?: ReactNode;
}

export function GlassCard({ title, subtitle, children, className, action }: GlassCardProps) {
  return (
    <GlassPanel className={cn("p-6", className)}>
      {(title || action) && (
        <div className="flex items-start justify-between mb-4">
          <div>
            {title && (
              <h3 className="text-base font-semibold text-slate-800 tracking-tight">{title}</h3>
            )}
            {subtitle && (
              <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>
            )}
          </div>
          {action}
        </div>
      )}
      {children}
    </GlassPanel>
  );
}
