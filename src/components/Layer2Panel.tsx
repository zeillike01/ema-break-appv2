/**
 * Layer 2 Panel — EMA Momentum + Order Flow + Order Book strategy.
 * Reads from book="layer2" trades. Cron-driven, always-on.
 *
 * Tab orchestrator only. I/O contract (2026-09):
 *   - Trades tab → Layer2TradesView: header stats from the ONE precomputed
 *     `bookStats` doc + a keyset-paginated closed-trades list. Never touches
 *     the full book.
 *   - Advanced Data tab → Layer2AdvancedView: the ONLY full-book subscriber,
 *     mounted only while that tab is open.
 * Each tab is wrapped in an error boundary so a failure on one view can never
 * blank the other (or the whole dashboard).
 */
import { useState } from "react";
import { cn } from "@/lib/utils";
import { BarChart3, ListOrdered } from "lucide-react";
import { Layer2TradesView } from "@/components/Layer2TradesView";
import { Layer2AdvancedView } from "@/components/Layer2AdvancedView";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";

export function Layer2Panel() {
  const [view, setView] = useState<"trades" | "data">("trades");

  return (
    <div className="space-y-4">
      {/* ── View Toggle ── */}
      <div className="flex gap-1 bg-white/20 backdrop-blur-sm rounded-xl p-1 border border-white/30 w-fit">
        <button
          onClick={() => setView("trades")}
          className={cn(
            "flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium transition-all",
            view === "trades" ? "bg-white/60 text-slate-800 shadow-sm" : "text-slate-500 hover:text-slate-700",
          )}
        >
          <ListOrdered className="size-3" />
          Trades
        </button>
        <button
          onClick={() => setView("data")}
          className={cn(
            "flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium transition-all",
            view === "data" ? "bg-white/60 text-slate-800 shadow-sm" : "text-slate-500 hover:text-slate-700",
          )}
        >
          <BarChart3 className="size-3" />
          Advanced Data
        </button>
      </div>

      {view === "trades" && (
        <InlineErrorBoundary label="Trades">
          <Layer2TradesView />
        </InlineErrorBoundary>
      )}
      {view === "data" && (
        <InlineErrorBoundary label="Advanced Data">
          <Layer2AdvancedView />
        </InlineErrorBoundary>
      )}
    </div>
  );
}
