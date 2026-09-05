import { WorkspaceHeader } from "@/components/WorkspaceHeader";
import { PaperTradingPanel } from "@/components/PaperTradingPanel";
import { StrategyConfigPanel } from "@/components/StrategyConfigPanel";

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
 * switches + session filter + run-now) on the right.
 */
export default function Dashboard() {
  return (
    <main className="min-h-screen relative">
      {/* Luminous backdrop */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-40 -right-24 size-[520px] rounded-full bg-gradient-to-br from-sky-200/40 to-cyan-100/20 blur-3xl" />
        <div className="absolute top-1/3 -left-28 size-[420px] rounded-full bg-gradient-to-tr from-indigo-200/30 to-blue-100/15 blur-3xl" />
        <div className="absolute bottom-0 right-1/4 size-[320px] rounded-full bg-gradient-to-tl from-emerald-200/20 to-teal-100/10 blur-3xl" />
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
      </div>
    </main>
  );
}
