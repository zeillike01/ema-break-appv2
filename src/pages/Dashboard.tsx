import { useAuth } from "@/hooks/use-auth";
import { Link, useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/GlassPanel";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PaperTradingPanel } from "@/components/PaperTradingPanel";
import { StrategyConfigPanel } from "@/components/StrategyConfigPanel";
import { TrendingUp, LogOut, Layers, Radio } from "lucide-react";

/**
 * Dashboard — the authenticated workspace.
 *
 * The analyzer tabs (overview / backtest / signals), the live MEXC engine
 * and the main (VWAP) book were removed 2026-09. What remains is the
 * paper-trading workspace: the Fibonacci book, the Layer 2 book and the
 * Layer 2 strategy config.
 */
export default function Dashboard() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  const handleSignOut = async () => {
    await signOut();
    navigate("/");
  };

  return (
    <main className="min-h-screen relative">
      {/* Background */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-32 -right-32 size-[400px] rounded-full bg-gradient-to-br from-sky-200/30 to-cyan-100/15 blur-3xl" />
        <div className="absolute top-1/2 -left-20 size-[300px] rounded-full bg-gradient-to-tr from-indigo-200/20 to-blue-100/10 blur-3xl" />
        <div className="absolute bottom-0 right-1/3 size-[250px] rounded-full bg-gradient-to-tl from-emerald-200/15 to-teal-100/8 blur-3xl" />
      </div>

      <div className="relative z-10 mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        {/* Header */}
        <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 shadow-lg shadow-sky-500/25">
              <TrendingUp className="size-5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-slate-800">
                Trading Bots
              </h1>
              <p className="text-[11px] text-slate-400">
                Paper trading on live MEXC data · Fibonacci + Layer 2 books
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Link
              to="/live"
              className="inline-flex items-center gap-1.5 rounded-full border border-rose-200/60 bg-rose-50/70 px-3 py-1 text-[10px] font-semibold text-rose-600 backdrop-blur-sm hover:bg-rose-100/80 transition-colors"
            >
              <Radio className="size-3" />
              Live (real MEXC)
            </Link>
            <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-white/40 bg-white/40 px-3 py-1 text-[10px] font-medium text-slate-500 backdrop-blur-sm">
              <Layers className="size-3 text-blue-500" />
              paper-only workspace
            </span>
            <span className="text-xs text-slate-400">
              {user?.name || "Account"}
            </span>
            <ThemeToggle />
            <Button
              variant="outline"
              size="sm"
              onClick={handleSignOut}
              className="rounded-full border-slate-200/60 bg-white/40 text-slate-600 backdrop-blur-sm text-xs"
            >
              <LogOut className="size-3 mr-1" />
              Sign out
            </Button>
          </div>
        </header>

        {/* Paper-trading workspace */}
        <GlassPanel className="p-4 mb-4 flex items-center gap-2">
          <Layers className="size-4 text-blue-500" />
          <p className="text-xs text-slate-500">
            <span className="font-semibold text-slate-700">Paper Trading</span>{" "}
            — simulated orders on real MEXC futures prices. Nothing here can
            touch real funds. Both books are driven by server-side crons.
          </p>
        </GlassPanel>

        <div className="space-y-4">
          <PaperTradingPanel />
          <StrategyConfigPanel />
        </div>
      </div>
    </main>
  );
}
