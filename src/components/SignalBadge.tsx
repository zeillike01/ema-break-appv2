import { cn } from "@/lib/utils";

interface SignalBadgeProps {
  type: "LONG" | "SHORT" | "NEUTRAL";
  size?: "sm" | "md" | "lg";
  pulse?: boolean;
}

export function SignalBadge({ type, size = "md", pulse = false }: SignalBadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 font-semibold rounded-full",
        "border backdrop-blur-sm",
        size === "sm" && "px-2 py-0.5 text-[10px]",
        size === "md" && "px-3 py-1 text-xs",
        size === "lg" && "px-4 py-1.5 text-sm",
        type === "LONG" &&
          "bg-emerald-500/15 border-emerald-400/40 text-emerald-700",
        type === "SHORT" &&
          "bg-rose-500/15 border-rose-400/40 text-rose-700",
        type === "NEUTRAL" &&
          "bg-slate-500/10 border-slate-300/40 text-slate-500",
      )}
    >
      <span
        className={cn(
          "inline-block rounded-full",
          size === "sm" && "size-1.5",
          size === "md" && "size-2",
          size === "lg" && "size-2.5",
          type === "LONG" && "bg-emerald-500",
          type === "SHORT" && "bg-rose-500",
          type === "NEUTRAL" && "bg-slate-400",
          pulse && "animate-pulse",
        )}
      />
      {type}
    </span>
  );
}

interface StatusDotProps {
  active: boolean;
  label: string;
}

export function StatusDot({ active, label }: StatusDotProps) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "size-2 rounded-full",
          active ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]" : "bg-slate-300",
        )}
      />
      <span className="text-xs text-slate-600">{label}</span>
    </div>
  );
}
