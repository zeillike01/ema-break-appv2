import { WorkspaceHeader } from "@/components/WorkspaceHeader";
import { PaperTradingPanel } from "@/components/PaperTradingPanel";
import { StrategyConfigPanel } from "@/components/StrategyConfigPanel";
import { BookBPanel } from "@/components/BookBPanel";

/**
 * Dashboard — the paper workspace ("/dashboard", protected).
 *
 * What the backend actually runs here (2026-09+):
 *   - the Layer 2 paper book (layer2-v1): EMA momentum + order flow scoring
 *     on live MEXC 15m data, entered/exited by server-side crons, simulated
 *     orders only — nothing can touch real funds;
 *   - one shared strategyConfig doc that the SAME live engine also reads, so
 *     tuning here tunes both bots.
 * Layout: trades/analytics on the left, the strategy console (config + kill
 * switches + session filter + run-now) on the right, then the Book B research
 * panel full-width underneath.
 *
 * Book B (structure: EMA 50 break + confirmed Higher Low / Lower High, 4H EMA 75
 * gate) is deliberately read-only here — it measured net negative in its own
 * lab, so its panel reports state and the verdict rather than placing orders.
 */
export default function Dashboard() {
  return (
    <main className="min-h-screen relative">
      {/* Luminous backdrop with fluid liquid lighting */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-48 -right-28 size-[580px] rounded-full bg-gradient-to-br from-sky-400/20 via-cyan-300/15 to-indigo-300/10 blur-[100px]" />
        <div className="absolute top-1/4 -left-32 size-[480px] rounded-full bg-gradient-to-tr from-indigo-400/18 via-blue-300/12 to-teal-200/10 blur-[100px]" />
        <div className="absolute bottom-10 right-1/4 size-[400px] rounded-full bg-gradient-to-tl from-emerald-400/15 via-sky-200/10 to-transparent blur-[90px]" />
      </div>

      <div className="relative z-10 mx-auto max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8">
        <WorkspaceHeader
          accent="paper"
          title="Paper Workspace"
          subtitle="Layer 2 bot · simulated orders on real MEXC futures prices — no funds at risk"
        />

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          {/* Trading surface */}
          <div className="min-w-0">
            <PaperTradingPanel />
          </div>

          {/* Strategy console (right rail) */}
          <aside className="min-w-0 xl:sticky xl:top-4 xl:self-start">
            <StrategyConfigPanel />
          </aside>
        </div>

        {/* Book B — structure-book research surface (read-only, no orders) */}
        <div className="mt-4">
          <BookBPanel />
        </div>
      </div>
    </main>
  );
}
