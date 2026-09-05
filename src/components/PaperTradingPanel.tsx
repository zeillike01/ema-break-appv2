/**
 * Paper Trading Panel — simulated trades on LIVE MEXC futures data.
 * No real orders are ever placed. One active book:
 *   - Layer 2 book (layer2-v1): EMA momentum + order flow
 *
 * The former main book (VWAP pullback v2) and the Fibonacci book (fib-v1)
 * were removed 2026-09.
 */
import { Activity } from "lucide-react";
import { GlassCard } from "@/components/GlassPanel";
import { Layer2Panel } from "@/components/Layer2Panel";

export function PaperTradingPanel() {
  return (
    <div className="space-y-4">
      <GlassCard className="p-4">
        <div className="flex items-center gap-2">
          <Activity className="size-4 text-blue-500" />
          <div>
            <p className="text-sm font-semibold text-slate-700">
              Paper Trading — MEXC Live Data
            </p>
            <p className="text-[10px] text-slate-500">
              Real market prices · simulated orders · no funds at risk · Layer 2 book
            </p>
          </div>
        </div>
      </GlassCard>

      <Layer2Panel />
    </div>
  );
}
