/**
 * DOWN-BLOCK gate control.
 *
 * The forward test is retired (2026-11-14): capture and resolution were removed
 * from the backend, and the gate itself no longer runs in either book. This
 * card keeps the switch visible so the gate's state stays legible, but it is
 * pinned OFF — there is deliberately no arm path.
 */
import { GlassCard } from "@/components/GlassPanel";
import { ShieldQuestion } from "lucide-react";

export function DownBlockForwardCard() {
  return (
    <GlassCard
      icon={<ShieldQuestion className="size-4" />}
      title="DOWN-BLOCK gate"
      subtitle="Retired. The gate no longer refuses entries and nothing is recorded."
    >
      <div className="rounded-2xl border border-white/60 bg-white/45 px-2.5 py-2 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
            Down-block gate
          </span>
          <span className="font-mono text-[10px] font-semibold text-amber-700">
            OFF — not recording, not refusing
          </span>
          <button
            type="button"
            disabled
            aria-disabled="true"
            title="Permanently off — this gate cannot be armed"
            className="cursor-not-allowed rounded-full border border-slate-300/70 bg-white/60 px-2 py-0.5 text-[10px] font-bold text-slate-400 opacity-60"
          >
            OFF
          </button>
        </div>
      </div>
    </GlassCard>
  );
}
