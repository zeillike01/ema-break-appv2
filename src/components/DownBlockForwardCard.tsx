/**
 * DOWN-BLOCK gate switch.
 *
 * The forward-test record (capture/settle jobs, cohort tables, regime runs)
 * was retired 2026-11-14. The gate itself still runs in both books, so this
 * card keeps its on/off switch — the one control that changes behaviour.
 */
import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { ShieldQuestion } from "lucide-react";

export function DownBlockForwardCard() {
  // The shared `btcRegimeDownBlock` value both engines read.
  const cfg = useQuery(api.strategyEngine.getConfig, {}) as
    | { btcRegimeDownBlock?: boolean }
    | null
    | undefined;
  const updateConfig = useMutation(api.strategyEngine.updateConfig);
  const [armed, setArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Absent config reads as OFF: the gate is opt-in.
  const on = cfg?.btcRegimeDownBlock === true;

  const confirm = async () => {
    setSaving(true);
    setError(null);
    try {
      await updateConfig({ book: "paper", btcRegimeDownBlock: !on });
      setArmed(false);
    } catch (e) {
      setError(`save failed: ${e instanceof Error ? e.message : "try again"}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <GlassCard
      icon={<ShieldQuestion className="size-4" />}
      title="DOWN-BLOCK gate"
      subtitle="Refuses both sides while BTC's 4h regime is down. The forward-test record is retired; this switch still controls the gate."
    >
      <div className="rounded-2xl border border-white/60 bg-white/45 px-2.5 py-2 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
            Down-block gate
          </span>
          <span
            className={`font-mono text-[10px] font-semibold ${on ? "text-emerald-700" : "text-amber-700"}`}
          >
            {on ? "ON — refuses both sides in a down regime" : "OFF — nothing is refused"}
          </span>
          {armed ? (
            <span className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={saving}
                onClick={confirm}
                className="rounded-full border border-rose-300/70 bg-rose-50 px-2 py-0.5 text-[10px] font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
              >
                {saving ? "saving…" : `Confirm ${on ? "OFF" : "ON"}`}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => setArmed(false)}
                className="rounded-full border border-slate-300/70 bg-white/60 px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-white disabled:opacity-50"
              >
                cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setArmed(true);
              }}
              className="rounded-full border border-slate-300/70 bg-white/60 px-2 py-0.5 text-[10px] font-bold text-slate-700 hover:bg-white"
            >
              Turn {on ? "OFF" : "ON"}
            </button>
          )}
          {error && <span className="text-[10px] font-semibold text-rose-700">{error}</span>}
        </div>
        {armed && (
          <p className="mt-1 text-[10px] leading-relaxed text-rose-700">
            {on
              ? "Both books would admit entries while BTC is in a down regime."
              : "Both books would refuse both sides while BTC is in a down regime."}{" "}
            This is the shared gate config: it changes live as well as paper.
          </p>
        )}
      </div>
    </GlassCard>
  );
}
