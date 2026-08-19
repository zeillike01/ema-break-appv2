import { motion } from "framer-motion";
import { useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/GlassPanel";
import {
  TrendingUp,
  Shield,
  BarChart3,
  Zap,
  ArrowRight,
  Activity,
  Target,
  Layers,
} from "lucide-react";

const features = [
  {
    icon: <Activity className="size-5" />,
    title: "EMA 50 Break + Market Structure Shift",
    description:
      "Entries are triggered when price breaks the 15-minute EMA 50 and confirms a subsequent swing structure shift — no retest required.",
  },
  {
    icon: <Shield className="size-5" />,
    title: "Higher-Timeframe Trend Filter",
    description:
      "Every signal is validated against the 4-hour EMA 75. Trades only execute in the direction the higher timeframe is already leaning.",
  },
  {
    icon: <Target className="size-5" />,
    title: "Institutional-Grade Swing Detection",
    description:
      "Pivot-based swing high and swing low identification maps market structure with precision, removing subjectivity from every entry.",
  },
  {
    icon: <BarChart3 className="size-5" />,
    title: "Full Historical Backtesting",
    description:
      "Load months of data, simulate every trade, and review win rate, profit factor, drawdown, and equity curve before committing real capital.",
  },
  {
    icon: <Zap className="size-5" />,
    title: "Live Strategy State",
    description:
      "At a glance, see current EMA values, break status, structural formation, and whether the higher-timeframe filter is allowing entries.",
  },
  {
    icon: <Layers className="size-5" />,
    title: "Multi-Asset Coverage",
    description:
      "Built for USDT perpetual futures across BTC, ETH, SOL, and ten additional liquid pairs — all sourced directly from Binance.",
  },
];

const fadeUp = {
  initial: { opacity: 0, y: 24 },
  animate: { opacity: 1, y: 0 },
};

export default function Landing() {
  const navigate = useNavigate();

  return (
    <div className="relative min-h-screen overflow-hidden">
      {/* Background gradient orbs */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute -top-40 -right-40 size-[500px] rounded-full bg-gradient-to-br from-sky-200/40 to-cyan-100/20 blur-3xl" />
        <div className="absolute top-1/3 -left-20 size-[400px] rounded-full bg-gradient-to-tr from-indigo-200/30 to-blue-100/15 blur-3xl" />
        <div className="absolute bottom-0 right-1/4 size-[350px] rounded-full bg-gradient-to-tl from-emerald-200/20 to-teal-100/10 blur-3xl" />
      </div>

      {/* Content */}
      <div className="relative z-10">
        {/* Nav */}
        <nav className="flex items-center justify-between px-6 py-4 md:px-10">
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 shadow-lg shadow-sky-500/25">
              <TrendingUp className="size-5 text-white" />
            </div>
            <span className="text-lg font-bold tracking-tight text-slate-800">
              Trading Bot
            </span>
          </div>
          <Button
            onClick={() => navigate("/auth")}
            className="rounded-full bg-slate-900/90 px-5 text-sm font-medium text-white backdrop-blur-sm hover:bg-slate-800 shadow-lg shadow-slate-900/20"
          >
            Open Dashboard
            <ArrowRight className="ml-1.5 size-3.5" />
          </Button>
        </nav>

        {/* Hero */}
        <section className="px-6 pt-16 pb-20 md:pt-28 md:pb-32">
          <div className="mx-auto max-w-3xl text-center">
            <motion.div {...fadeUp} transition={{ delay: 0.1 }}>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-50 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-emerald-700 backdrop-blur-sm">
                <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Backtesting Engine Online
              </span>
            </motion.div>

            <motion.h1
              {...fadeUp}
              transition={{ delay: 0.2 }}
              className="mt-6 text-4xl font-extrabold tracking-tight text-slate-900 sm:text-5xl md:text-6xl leading-[1.1]"
            >
              Systematic Strategy,
              <br />
              <span className="bg-gradient-to-r from-sky-600 to-indigo-600 bg-clip-text text-transparent">
                Verified with Data
              </span>
            </motion.h1>

            <motion.p
              {...fadeUp}
              transition={{ delay: 0.3 }}
              className="mx-auto mt-5 max-w-xl text-base text-slate-500 leading-relaxed md:text-lg"
            >
              A rules-based crypto trading strategy built on 15-minute EMA 50
              breakouts confirmed by market structure shifts — filtered through
              the 4-hour trend. Load the data. Run the backtest. Let the numbers
              speak.
            </motion.p>

            <motion.div
              {...fadeUp}
              transition={{ delay: 0.4 }}
              className="mt-8 flex flex-col items-center gap-3 sm:flex-row sm:justify-center"
            >
              <Button
                onClick={() => navigate("/auth")}
                size="lg"
                className="rounded-full bg-gradient-to-r from-sky-500 to-indigo-600 px-8 text-sm font-semibold text-white shadow-xl shadow-sky-500/25 hover:from-sky-600 hover:to-indigo-700"
              >
                Start Backtesting
                <ArrowRight className="ml-2 size-4" />
              </Button>
              <Button
                onClick={() => navigate("/auth")}
                variant="outline"
                size="lg"
                className="rounded-full border-slate-200 bg-white/50 px-8 text-sm font-medium text-slate-700 backdrop-blur-sm hover:bg-white/70"
              >
                Review Strategy Rules
              </Button>
            </motion.div>
          </div>

          {/* Hero glass card preview */}
          <motion.div
            initial={{ opacity: 0, y: 40 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.5, duration: 0.7 }}
            className="mx-auto mt-14 max-w-4xl"
          >
            <GlassPanel className="p-1" hover>
              <div className="rounded-xl bg-gradient-to-br from-slate-50/80 to-white/60 p-5 backdrop-blur-sm">
                <div className="flex items-center gap-2 mb-4">
                  <span className="size-2 rounded-full bg-rose-400" />
                  <span className="size-2 rounded-full bg-amber-400" />
                  <span className="size-2 rounded-full bg-emerald-400" />
                  <span className="ml-2 text-[11px] font-medium text-slate-400">
                    BTCUSDT · 15m · Strategy Dashboard
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="rounded-lg bg-white/60 border border-white/50 p-3">
                    <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                      15m EMA 50
                    </p>
                    <p className="text-lg font-bold text-slate-800 mt-1">
                      $67,842
                    </p>
                    <span className="text-[10px] text-emerald-600 font-medium">
                      ↑ Price above
                    </span>
                  </div>
                  <div className="rounded-lg bg-white/60 border border-white/50 p-3">
                    <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                      4H EMA 75
                    </p>
                    <p className="text-lg font-bold text-slate-800 mt-1">
                      $65,120
                    </p>
                    <span className="text-[10px] text-emerald-600 font-medium">
                      ↑ Filter active
                    </span>
                  </div>
                  <div className="rounded-lg bg-emerald-50/80 border border-emerald-200/50 p-3">
                    <p className="text-[10px] font-medium text-emerald-500 uppercase tracking-wider">
                      Signal
                    </p>
                    <p className="text-lg font-bold text-emerald-700 mt-1">
                      LONG
                    </p>
                    <span className="text-[10px] text-emerald-600 font-medium">
                      Higher Low confirmed
                    </span>
                  </div>
                </div>

                {/* Fake chart area */}
                <div className="mt-4 h-24 rounded-lg bg-gradient-to-r from-sky-100/50 via-blue-50/30 to-indigo-100/50 border border-white/30 flex items-end px-3 pb-2 gap-[3px]">
                  {[40, 55, 45, 60, 50, 65, 55, 70, 60, 75, 65, 80, 70, 85, 75, 60, 70, 80, 85, 90, 80, 85, 88, 92].map(
                    (h, i) => (
                      <div
                        key={i}
                        className="flex-1 rounded-sm bg-gradient-to-t from-sky-400/60 to-indigo-400/40"
                        style={{ height: `${h}%` }}
                      />
                    ),
                  )}
                </div>
              </div>
            </GlassPanel>
          </motion.div>
        </section>

        {/* Features */}
        <section className="px-6 pb-20">
          <div className="mx-auto max-w-5xl">
            <div className="text-center mb-12">
              <h2 className="text-2xl font-bold text-slate-800 sm:text-3xl">
                Every rule is coded. No discretion.
              </h2>
              <p className="mt-2 text-sm text-slate-500 max-w-lg mx-auto">
                The strategy runs exactly as written — entry logic, structure
                detection, and trend filters are all deterministic. You review
                the output.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {features.map((f, i) => (
                <motion.div
                  key={f.title}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.1 + i * 0.08 }}
                >
                  <GlassPanel className="p-5 h-full" hover>
                    <div className="flex size-9 items-center justify-center rounded-lg bg-gradient-to-br from-sky-100 to-indigo-100 text-sky-600 mb-3">
                      {f.icon}
                    </div>
                    <h3 className="text-sm font-semibold text-slate-800">
                      {f.title}
                    </h3>
                    <p className="mt-1.5 text-xs text-slate-500 leading-relaxed">
                      {f.description}
                    </p>
                  </GlassPanel>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* CTA */}
        <section className="px-6 pb-20">
          <GlassPanel className="mx-auto max-w-3xl p-8 text-center md:p-12">
            <h2 className="text-2xl font-bold text-slate-800 sm:text-3xl">
              Ready to validate the edge?
            </h2>
            <p className="mt-2 text-sm text-slate-500 max-w-md mx-auto">
              Pull historical candle data, run the backtest, and inspect every
              signal the strategy would have produced. Version 1 is built
              exclusively for historical signal analysis.
            </p>
            <Button
              onClick={() => navigate("/auth")}
              size="lg"
              className="mt-6 rounded-full bg-gradient-to-r from-sky-500 to-indigo-600 px-8 text-sm font-semibold text-white shadow-xl shadow-sky-500/25 hover:from-sky-600 hover:to-indigo-700"
            >
              Launch Trading Bot
              <ArrowRight className="ml-2 size-4" />
            </Button>
          </GlassPanel>
        </section>

        {/* Footer */}
        <footer className="border-t border-white/20 bg-white/20 backdrop-blur-sm px-6 py-6">
          <div className="mx-auto max-w-5xl flex flex-col items-center gap-2 text-center">
            <div className="flex items-center gap-2">
              <div className="flex size-6 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-indigo-600">
                <TrendingUp className="size-3 text-white" />
              </div>
              <span className="text-sm font-semibold text-slate-700">
                Trading Bot
              </span>
            </div>
            <p className="text-[11px] text-slate-400">
              Crypto strategy backtesting tool. Not financial advice.
            </p>
          </div>
        </footer>
      </div>
    </div>
  );
}
