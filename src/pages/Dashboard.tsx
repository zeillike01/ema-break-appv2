import { useState } from "react";
import { WorkspaceHeader } from "@/components/WorkspaceHeader";
import { PaperTradingPanel } from "@/components/PaperTradingPanel";
import { ProxyBookPanel } from "@/components/ProxyBookPanel";
import { ProxySignalMonitor } from "@/components/ProxySignalMonitor";
import { DisplacementBoard } from "@/components/DisplacementBoard";
import { StrategyConfigPanel } from "@/components/StrategyConfigPanel";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";
import { cn } from "@/lib/utils";
import { Waves, Brain, Radar, Target } from "lucide-react";

/**
 * Dashboard — the paper workspace ("/dashboard", protected).
 *
 * TWO INDEPENDENT PAPER BOOKS (2026-09-12), switched by the segmented control:
 *   - "layer2" — the EMA-momentum + order-flow book (layer2-v1): the shipped
 *     signal, tuned by the shared strategyConfig that the live broker also
 *     reads (right rail);
 *   - "proxy"  — the proxy-mechanic book: 15m EMA 7/30 + MACD 12/26/10 histogram
 *     flip on the just-closed bar, measured in the book-comparison lab as the
 *     better entry trigger and given its own account, cooldowns, ledger and
 *     strategyConfig row ("proxy") so its record can't blend into layer2's.
 *
 * Both are simulated orders on real MEXC futures prices — nothing touches
 * real funds. Layout: the selected book's surface on the left, the shared
 * strategy console (layer2/live config + kill switches + run-now) on the right.
 */
const BOOKS = [
  {
    key: "layer2",
    label: "Layer 2",
    hint: "EMA momentum + flow",
    icon: Brain,
  },
  {
    key: "proxy",
    label: "Proxy book",
    hint: "EMA 7/30 + MACD flip",
    icon: Waves,
  },
  {
    key: "signals",
    label: "Signals",
    hint: "Proxy flips & vetoes",
    icon: Radar,
  },
  {
    key: "displacement",
    label: "Structure",
    hint: "Displacement test",
    icon: Target,
  },
] as const;

type BookKey = (typeof BOOKS)[number]["key"];

export default function Dashboard() {
  const [book, setBook] = useState<BookKey>("layer2");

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
          subtitle="Two independent simulated books on real MEXC futures prices — no funds at risk"
        />

        {/* Book switcher — both books run side by side on the backend; this only
            picks which record is on screen. */}
        <div className="mb-4 flex w-fit items-center gap-1.5 rounded-2xl border border-white/70 bg-white/40 p-1 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
          {BOOKS.map(({ key, label, hint, icon: Icon }) => {
            const active = book === key;
            return (
              <button
                key={key}
                onClick={() => setBook(key)}
                className={cn(
                  "flex items-center gap-2 rounded-xl px-4 py-2 text-left transition-all duration-200",
                  active
                    ? "border border-white/80 bg-white/85 shadow-[inset_0_1px_1px_rgba(255,255,255,1),0_2px_8px_-2px_rgba(15,23,42,0.08)]"
                    : "border border-transparent hover:bg-white/30",
                )}
              >
                <Icon className={cn("size-3.5", active ? "text-sky-600" : "text-slate-400")} />
                <span className="flex flex-col">
                  <span className={cn("text-xs font-semibold", active ? "text-slate-900" : "text-slate-500")}>
                    {label}
                  </span>
                  <span className="text-[10px] font-medium text-slate-400">{hint}</span>
                </span>
              </button>
            );
          })}
        </div>

        {book === "signals" || book === "displacement" ? (
          /* Diagnostics surfaces get the full stage — the layer2/live config
             rail would be noise on them, and neither is wired into an engine. */
          <InlineErrorBoundary label={book === "signals" ? "Signal monitor" : "Displacement board"}>
            {book === "signals" ? <ProxySignalMonitor /> : <DisplacementBoard />}
          </InlineErrorBoundary>
        ) : (
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            {/* Trading surface for the selected book */}
            <div className="min-w-0">
              {book === "layer2" ? (
                <InlineErrorBoundary label="Layer 2 book">
                  <PaperTradingPanel />
                </InlineErrorBoundary>
              ) : (
                <InlineErrorBoundary label="Proxy book">
                  <ProxyBookPanel />
                </InlineErrorBoundary>
              )}
            </div>

            {/* Strategy console (right rail) — the shared layer2/live config */}
            <aside className="min-w-0 xl:sticky xl:top-4 xl:self-start">
              <StrategyConfigPanel />
            </aside>
          </div>
        )}
      </div>
    </main>
  );
}
