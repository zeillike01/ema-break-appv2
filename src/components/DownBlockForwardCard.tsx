/**
 * DOWN-BLOCK gate switch (LIVE ONLY since 2026-11-27).
 *
 * The forward-test record (capture/settle jobs, cohort tables, regime runs)
 * was retired 2026-11-14. The gate itself still runs on the LIVE book — the one
 * control that changes behaviour — while paper never reads it: paper is the
 * sensor every gate is measured on, so it keeps trading through a down tape.
 */
import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { ShieldQuestion } from "lucide-react";

export function DownBlockForwardCard() {
  // LIVE row only: `btcRegimeDownBlockLive` is a per-book switch, so the paper
  // row can neither arm nor disarm it.
  const cfg = useQuery(api.strategyEngine.getConfig, { book: "live" }) as
    | { btcRegimeDownBlockLive?: boolean }
    | null
    | undefined;
  const updateConfig = useMutation(api.strategyEngine.updateConfig);
  const [armed, setArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Absent config reads as ON (default armed); only an explicit false disarms.
  const on = cfg?.btcRegimeDownBlockLive !== false;

  const confirm = async () => {
    setSaving(true);
    setError(null);
    try {
      await updateConfig({ book: "live", btcRegimeDownBlockLive: !on });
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
      title="DOWN-BLOCK gate (live)"
      subtitle="Refuses both sides on the LIVE book while BTC's 4h regime is down. Paper never reads this switch, so paper keeps trading."
    >
      <div className="rounded-2xl border border-white/60 bg-white/45 px-2.5 py-2 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
            Down-block gate · live only
          </span>
          <span
            className={`font-mono text-[10px] font-semibold ${on ? "text-emerald-700" : "text-amber-700"}`}
          >
            {on ? "ON — live refuses both sides in a down regime" : "OFF — live is not refused"}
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
              ? "Live would admit entries while BTC is in a down regime."
              : "Live would refuse both sides while BTC is in a down regime."}{" "}
            This is the live-only switch: paper keeps trading either way.
          </p>
        )}
      </div>
    </GlassCard>
  );
}
