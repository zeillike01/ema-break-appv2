import { useState, useCallback, useRef, useEffect } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { GlassPanel, GlassCard } from "@/components/GlassPanel";
import { SignalBadge, StatusDot } from "@/components/SignalBadge";
import { cn } from "@/lib/utils";
import { PaperTradingPanel } from "@/components/PaperTradingPanel";
import { MexcLivePanel } from "@/components/MexcLivePanel";
import type { Kline, StrategyState, Signal, BacktestResult } from "@/lib/types";
import { POPULAR_SYMBOLS } from "@/lib/binance";
import { api } from "@/convex/_generated/api";
import { useAction } from "convex/react";
// MEXC blocks browser requests (no CORS) — klines come via a Convex action,
// the same server-side source the paper trader uses.
import { scanForSignals, getCurrentState, calculateEMA, checkEma3mFilter } from "@/lib/strategy";
import { getPairConfig } from "@/lib/pair-config";
import { runBacktest, type BacktestConfig } from "@/lib/backtest";
import {
  TrendingUp,
  TrendingDown,
  LogOut,
  Play,
  Loader2,
  ChevronDown,
  Clock,
  BarChart3,
  Shield,
  Activity,
  Zap,
  AlertTriangle,
  ArrowRight,
  Target,
  Wallet,
} from "lucide-react"

// ─── Helpers ────────────────────────────────────────────────────────────────

function formatPrice(p: number): string {
  if (p >= 10000) return `$${p.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (p >= 100) return `$${p.toLocaleString("en-US", { maximumFractionDigits: 1 })}`;
  return `$${p.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
}

function formatPct(p: number): string {
  const sign = p >= 0 ? "+" : "";
  return `${sign}${p.toFixed(2)}%`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ─── Mini Chart (SVG sparkline) ─────────────────────────────────────────────

function Sparkline({
  klines,
  ema,
  height = 80,
  signals,
}: {
  klines: Kline[];
  ema: number[];
  height?: number;
  signals?: Signal[];
}) {
  if (klines.length < 2) return null;

  const closes = klines.map((k) => k.close);
  const min = Math.min(...closes) * 0.998;
  const max = Math.max(...closes) * 1.002;
  const range = max - min || 1;

  const w = 600;
  const h = height;
  const stepX = w / (closes.length - 1);

  const toY = (v: number) => h - ((v - min) / range) * h;
  const toX = (i: number) => i * stepX;

  // Build price path
  const pricePath = closes
    .map((c, i) => `${i === 0 ? "M" : "L"}${toX(i).toFixed(1)},${toY(c).toFixed(1)}`)
    .join(" ");

  // Build EMA path (skip NaN)
  const emaPoints: [number, number][] = [];
  for (let i = 0; i < ema.length; i++) {
    if (!isNaN(ema[i])) emaPoints.push([toX(i), toY(ema[i])]);
  }
  const emaPath =
    emaPoints.length > 1
      ? emaPoints.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")
      : "";

  // Area fill under price
  const areaPath = `${pricePath} L${toX(closes.length - 1).toFixed(1)},${h} L0,${h} Z`;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full" style={{ height }}>
      <defs>
        <linearGradient id="priceGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="rgb(56,189,248)" stopOpacity="0.3" />
          <stop offset="100%" stopColor="rgb(56,189,248)" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill="url(#priceGrad)" />
      <path d={pricePath} fill="none" stroke="rgb(56,189,248)" strokeWidth="1.5" />
      {emaPath && (
        <path d={emaPath} fill="none" stroke="rgb(168,85,247)" strokeWidth="1" strokeDasharray="4 2" />
      )}
      {signals?.map((sig, i) => (
        <g key={i}>
          <circle
            cx={toX(sig.index)}
            cy={toY(sig.price)}
            r="4"
            fill={sig.type === "LONG" ? "rgb(16,185,129)" : "rgb(239,68,68)"}
            stroke="white"
            strokeWidth="1.5"
          />
        </g>
      ))}
    </svg>
  );
}

// ─── Backtest Equity Curve ──────────────────────────────────────────────────

function EquityCurve({ result }: { result: BacktestResult }) {
  if (result.trades.length === 0) return null;

  // Use the engine's compounded fixed-fractional equity curve (riskPct of current equity per trade)
  const equity = result.equityCurve?.length === result.trades.length + 1
    ? result.equityCurve
    : (() => {
        // Fallback (shouldn't normally trigger)
        const eq = [result.startingCapital];
        for (const t of result.trades) {
          if (t.pnlPercent !== null) {
            eq.push(eq[eq.length - 1] * (1 + t.pnlPercent / 100));
          }
        }
        return eq;
      })();

  const min = Math.min(...equity) * 0.95;
  const max = Math.max(...equity) * 1.05;
  const range = max - min || 1;
  const w = 600;
  const h = 100;
  const stepX = w / (equity.length - 1);

  const toY = (v: number) => h - ((v - min) / range) * h;
  const toX = (i: number) => i * stepX;

  const path = equity
    .map((v, i) => `${i === 0 ? "M" : "L"}${toX(i).toFixed(1)},${toY(v).toFixed(1)}`)
    .join(" ");

  const areaPath = `${path} L${toX(equity.length - 1).toFixed(1)},${h} L0,${h} Z`;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full" style={{ height: 100 }}>
      <defs>
        <linearGradient id="eqGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={result.totalPnl >= 0 ? "rgb(16,185,129)" : "rgb(239,68,68)"} stopOpacity="0.3" />
          <stop offset="100%" stopColor={result.totalPnl >= 0 ? "rgb(16,185,129)" : "rgb(239,68,68)"} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill="url(#eqGrad)" />
      <path
        d={path}
        fill="none"
        stroke={result.totalPnl >= 0 ? "rgb(16,185,129)" : "rgb(239,68,68)"}
        strokeWidth="1.5"
      />
      {/* baseline */}
      <line
        x1="0"
        y1={toY(result.startingCapital).toFixed(1)}
        x2={w}
        y2={toY(result.startingCapital).toFixed(1)}
        stroke="rgb(148,163,184)"
        strokeWidth="0.5"
        strokeDasharray="4 4"
      />
    </svg>
  );
}

// ─── Main Dashboard ─────────────────────────────────────────────────────────

export default function Dashboard() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const getKlines = useAction(api.paperTrading.getKlinesForPair);

  // State
  const [symbol, setSymbol] = useState("BTCUSDT");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMsg, setLoadingMsg] = useState("");
  const [klines15m, setKlines15m] = useState<Kline[]>([]);
  const [klines4h, setKlines4h] = useState<Kline[]>([]);
  const [klines3m, setKlines3m] = useState<Kline[]>([]);

  const [state, setState] = useState<StrategyState | null>(null);
  const [signals, setSignals] = useState<Signal[]>([]);
  const [backtestResult, setBacktestResult] = useState<BacktestResult | null>(null);
  const [activeTab, setActiveTab] = useState<"overview" | "backtest" | "signals" | "paper" | "live">("overview");
  const [lookbackBars, setLookbackBars] = useState(500);
  const [stopLoss, setStopLoss] = useState(0.3);
  const [takeProfit, setTakeProfit] = useState(1.2);
  const [btLeverage, setBtLeverage] = useState(50);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadingMsg("Loading 15m candles...");
    // Use the SAME strategy params as the live bot: per-pair EMA + MACD 4H filter
    const coin = symbol.replace(/USDT$/, "");
    const pairCfg = getPairConfig(coin);
    try {
      // MEXC live futures data — same source as the paper trader,
      // so backtest results match paper-trading conditions exactly
      // MEXC live futures data (server-side proxy) — same source as the
      // paper trader, so backtest results match paper-trading conditions
      const bars15m = await getKlines({ coin, interval: "15m", bars: lookbackBars });
      setKlines15m(bars15m);

      setLoadingMsg("Loading 4H candles...");
      // 4h: need enough bars to cover same time period
      const bars4hCount = Math.ceil((lookbackBars * 15) / (4 * 60)) + 200;
      const bars4h = await getKlines({ coin, interval: "4h", bars: bars4hCount });
      setKlines4h(bars4h);

      setLoadingMsg(`Loading ${pairCfg.confirmTf} candles...`);
      const barsC = pairCfg.confirmTf
        ? await getKlines({ coin, interval: pairCfg.confirmTf, bars: 200 })
        : [];
      setKlines3m(barsC);

      setLoadingMsg("Analyzing strategy...");
      const currentState = getCurrentState(bars15m, bars4h, 5, pairCfg.ema15m, "macd");
      setState(currentState);

      setLoadingMsg("Scanning for signals...");
      const foundSignals = scanForSignals(bars15m, bars4h, 5, "macd", pairCfg.ema15m);
      setSignals(foundSignals);

      // Prefill backtest SL/TP from the pair config the bot actually uses
      setStopLoss(pairCfg.slPct * 100);
      setTakeProfit(pairCfg.tpPct * 100);

      setBacktestResult(null);
      setActiveTab("overview");
    } catch (err) {
      console.error("Failed to load data:", err);
    } finally {
      setLoading(false);
      setLoadingMsg("");
    }
  }, [symbol, lookbackBars]);

  const runBacktestNow = useCallback(() => {
    if (klines15m.length === 0 || klines4h.length === 0) return;
    const result = runBacktest(klines15m, klines4h, {
      stopLossPercent: stopLoss,
      takeProfitPercent: takeProfit,
      // Match the live paper trader: ride to 8R with a stepped trailing lock from 3R
      tpMode: "rlock",
      lockStartR: 3,
      maxTargetR: 8,
      leverage: btLeverage,
      startingCapital: 150,
      riskPct: displayCfg.riskPct,
      klinesConfirm: klines3m.length > 0 ? klines3m : undefined,
      confirmEma: displayCfg.confirmEma,
    });
    setBacktestResult(result);
    setActiveTab("backtest");
  }, [klines15m, klines4h, klines3m, symbol, lookbackBars, stopLoss, takeProfit, btLeverage]);

  const handleSignOut = async () => {
    await signOut();
    navigate("/");
  };

  const displayCoin = symbol.replace(/USDT$/, "");
  const displayCfg = getPairConfig(displayCoin);

  const ema50_15m = klines15m.length > 0
    ? (() => {
        const closes = klines15m.map((k) => k.close);
        const arr = calculateEMA(closes, displayCfg.ema15m);
        return arr[arr.length - 1];
      })()
    : NaN;

  const ema75_4h = klines4h.length > 0
    ? (() => {
        const closes = klines4h.map((k) => k.close);
        const arr = calculateEMA(closes, 75);
        return arr[arr.length - 1];
      })()
    : NaN;

  const lastPrice = klines15m.length > 0 ? klines15m[klines15m.length - 1].close : 0;

  // Structure price for the most recent swing (Higher Low or Lower High)
  const latestHLorLHPrice = state?.higherLowFormed
    ? state.lastSwingLow?.price ?? null
    : state?.lowerHighFormed
      ? state.lastSwingHigh?.price ?? null
      : null;

  // Confirmation EMA filter for the currently loaded symbol
  const confirmTf = displayCfg.confirmTf;
  const confirmEma = displayCfg.confirmEma;
  const emaConfirmResult = klines3m.length > 40 && state
    ? (() => {
        const direction = state.brokeAboveEma && state.higherLowFormed ? "LONG" as const
          : state.brokeBelowEma && state.lowerHighFormed ? "SHORT" as const
          : null;
        if (!direction) return null;
        const check = checkEma3mFilter(klines3m, direction, confirmEma);
        return { direction, ...check };
      })()
    : null;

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
              Trading Bot
            </h1>
            <p className="text-[11px] text-slate-400">
              EMA 50 Break + Market Structure Shift · 15m Entry · 4H Filter
            </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-400">
              {user?.name || "Account"}
            </span>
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

        {/* Controls */}
        <GlassPanel className="p-4 mb-6">
          <div className="flex flex-wrap items-center gap-3">
            {/* Symbol Selector */}
            <div className="relative" ref={dropdownRef}>
              <button
                onClick={() => setDropdownOpen(!dropdownOpen)}
                className="flex items-center gap-2 rounded-xl border border-white/40 bg-white/50 px-3 py-2 text-sm font-medium text-slate-700 backdrop-blur-sm hover:bg-white/70 transition-colors"
              >
                <span className="text-xs text-slate-400">Symbol</span>
                <span className="font-semibold">{symbol}</span>
                <ChevronDown className="size-3 text-slate-400" />
              </button>
              {dropdownOpen && (
                <div className="absolute top-full left-0 z-50 mt-1 w-52 max-h-64 overflow-y-auto rounded-xl border border-white/40 bg-white/80 backdrop-blur-xl shadow-xl">
                  {POPULAR_SYMBOLS.map((s) => (
                    <button
                      key={s.symbol}
                      onClick={() => {
                        setSymbol(s.symbol);
                        setDropdownOpen(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 px-3 py-2 text-sm transition-colors",
                        s.symbol === symbol
                          ? "bg-sky-100/60 text-sky-700 font-medium"
                          : "text-slate-600 hover:bg-white/50",
                      )}
                    >
                      <span className="font-medium">{s.base}</span>
                      <span className="text-[10px] text-slate-400">USDT</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Lookback */}
            <div className="flex items-center gap-2 rounded-xl border border-white/40 bg-white/50 px-3 py-2 backdrop-blur-sm">
              <span className="text-xs text-slate-400">Bars</span>
              <select
                value={lookbackBars}
                onChange={(e) => setLookbackBars(Number(e.target.value))}
                className="bg-transparent text-sm font-medium text-slate-700 outline-none"
              >
                <option value={300}>300</option>
                <option value={500}>500</option>
                <option value={1000}>1,000</option>
                <option value={8640}>90 Days</option>
              </select>
            </div>

            <Button
              onClick={loadData}
              disabled={loading}
              className="rounded-xl bg-gradient-to-r from-sky-500 to-indigo-600 px-5 text-sm font-medium text-white shadow-lg shadow-sky-500/20 hover:from-sky-600 hover:to-indigo-700"
            >
              {loading ? (
                <>
                  <Loader2 className="size-4 mr-2 animate-spin" />
                  {loadingMsg}
                </>
              ) : (
                <>
                  <Play className="size-4 mr-1.5" />
                  Load & Analyze
                </>
              )}
            </Button>

            {klines15m.length > 0 && (
              <Button
                onClick={runBacktestNow}
                variant="outline"
                className="rounded-xl border-emerald-200/60 bg-emerald-50/40 text-emerald-700 backdrop-blur-sm text-sm font-medium hover:bg-emerald-100/60"
              >
                <BarChart3 className="size-4 mr-1.5" />
                Run Backtest
              </Button>
            )}
          </div>
        </GlassPanel>

        {/* No data state */}
        {klines15m.length === 0 && !loading && (
          <GlassPanel className="p-12 text-center">              <div className="flex flex-col items-center">
              <div className="flex size-14 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-100 to-indigo-100 text-sky-500 mb-4">
                <Activity className="size-7" />
              </div>
              <h2 className="text-lg font-semibold text-slate-700">
                No market data loaded
              </h2>
              <p className="mt-1.5 text-sm text-slate-400 max-w-sm">
                Select a pair and click <strong>Load &amp; Analyze</strong> to pull
                historical candles and run the strategy.
              </p>
            </div>
          </GlassPanel>
        )}

        {/* Tab navigation — always visible so Paper Trade / Demo tabs work
            even when market-data loading fails (e.g. exchange API blocked) */}
        <div className="flex gap-1 mb-4 bg-white/20 backdrop-blur-sm rounded-xl p-1 border border-white/30 w-fit">              {(["overview", "backtest", "signals", "paper", "live"] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={cn(
                "rounded-lg px-4 py-1.5 text-xs font-medium capitalize transition-all",
                activeTab === tab
                  ? "bg-white/60 text-slate-800 shadow-sm"
                  : "text-slate-500 hover:text-slate-700",
              )}
            >
              {tab === "paper" ? "Paper Trade (MEXC)" : tab === "live" ? "🔴 LIVE (MEXC)" : tab}
            </button>
          ))}
        </div>

        {/* Market-data tabs need loaded klines */}
        {klines15m.length > 0 && activeTab === "overview" && (
              <div className="space-y-4">
                {/* Key metrics row */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <GlassPanel className="p-4">
                    <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                      Price
                    </p>
                    <p className="text-xl font-bold text-slate-800 mt-1">
                      {formatPrice(lastPrice)}
                    </p>
                    <p className="text-[10px] text-slate-400 mt-0.5">
                      {symbol} · 15m close
                    </p>
                  </GlassPanel>

                  <GlassPanel className="p-4">
                    <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                      15m EMA {displayCfg.ema15m}
                    </p>
                    <p className="text-xl font-bold text-sky-700 mt-1">
                      {isNaN(ema50_15m) ? "—" : formatPrice(ema50_15m)}
                    </p>
                    <p className={cn(
                      "text-[10px] mt-0.5 font-medium",
                      !isNaN(ema50_15m) && lastPrice > ema50_15m ? "text-emerald-600" : !isNaN(ema50_15m) ? "text-rose-600" : "text-slate-400",
                    )}>
                      {!isNaN(ema50_15m)
                        ? lastPrice > ema50_15m
                          ? "Price above EMA"
                          : "Price below EMA"
                        : "—"}
                    </p>
                  </GlassPanel>

                  <GlassPanel className="p-4">
                    <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                      4H Filter (MACD)
                    </p>
                    <p className="text-xl font-bold text-violet-700 mt-1">
                      {state?.macdHistogram4h !== undefined && !isNaN(state.macdHistogram4h)
                        ? state.macdHistogram4h.toFixed(2)
                        : "—"}
                    </p>
                    <p className={cn(
                      "text-[10px] mt-0.5 font-medium",
                      state?.fourHourFilterLong ? "text-emerald-600" : state?.fourHourFilterShort ? "text-rose-600" : "text-slate-400",
                    )}>
                      {state?.fourHourFilterLong
                        ? "Histogram > 0 · Longs allowed"
                        : state?.fourHourFilterShort
                          ? "Histogram < 0 · Shorts allowed"
                          : "—"}
                    </p>
                  </GlassPanel>

                  <GlassPanel className={cn(
                    "p-4",
                    signals.length > 0 && "border-emerald-300/50 bg-emerald-50/30",
                  )}>
                    <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                      Signals Found
                    </p>
                    <p className="text-xl font-bold text-slate-800 mt-1">
                      {signals.length}
                    </p>
                    <p className="text-[10px] text-slate-400 mt-0.5">
                      {signals.filter((s) => s.type === "LONG").length} long · {signals.filter((s) => s.type === "SHORT").length} short
                    </p>
                  </GlassPanel>
                </div>

                {/* Strategy state */}
                {state && (
                  <GlassCard title="Current Strategy State" subtitle="Real-time analysis of the last closed 15m candle">
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          Break Status
                        </p>
                        <div className="space-y-2">
                          <StatusDot active={state.brokeAboveEma} label={`Broke above EMA ${displayCfg.ema15m}`} />
                          <StatusDot active={state.brokeBelowEma} label={`Broke below EMA ${displayCfg.ema15m}`} />
                        </div>
                      </div>
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          Structure
                        </p>
                        <div className="space-y-2">
                          <StatusDot active={state.higherLowFormed} label="Higher Low formed" />
                          <StatusDot active={state.lowerHighFormed} label="Lower High formed" />
                        </div>
                      </div>
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          4H Filter
                        </p>
                        <div className="space-y-2">
                          <StatusDot active={state.fourHourFilterLong} label="Longs allowed (4H)" />
                          <StatusDot active={state.fourHourFilterShort} label="Shorts allowed (4H)" />
                        </div>
                      </div>
                    </div>

                    {/* Signal readiness */}
                    <div className="mt-4 pt-4 border-t border-white/30">
                      <div className="flex items-center gap-3">
                        {state.brokeAboveEma && state.higherLowFormed && state.fourHourFilterLong ? (
                          <div className="flex items-center gap-2 text-emerald-700">
                            <Zap className="size-4" />
                            <span className="text-sm font-semibold">LONG signal ready</span>
                            <SignalBadge type="LONG" size="sm" pulse />
                          </div>
                        ) : state.brokeBelowEma && state.lowerHighFormed && state.fourHourFilterShort ? (
                          <div className="flex items-center gap-2 text-rose-700">
                            <Zap className="size-4" />
                            <span className="text-sm font-semibold">SHORT signal ready</span>
                            <SignalBadge type="SHORT" size="sm" pulse />
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 text-slate-500">
                            <AlertTriangle className="size-4" />
                            <span className="text-sm font-medium">No signal active — waiting for conditions</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </GlassCard>
                )}

                {/* Confirmation EMA Filter */}
                {emaConfirmResult && (
                  <GlassCard title={`${confirmTf.toUpperCase()} EMA ${confirmEma} Filter`} subtitle="Final entry gate — price must break confirmation EMA">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          Direction
                        </p>
                        <div className="flex items-center gap-2">
                          <SignalBadge type={emaConfirmResult.direction} size="sm" />
                          <span className="text-sm font-medium text-slate-700">
                            {emaConfirmResult.direction} signal
                          </span>
                        </div>
                      </div>
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          {`${confirmTf.toUpperCase()} EMA ${confirmEma}`}
                        </p>
                        <p className="text-sm font-bold text-slate-700">
                          {isNaN(emaConfirmResult.emaValue) ? "—" : `$${emaConfirmResult.emaValue.toFixed(2)}`}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          3m Price
                        </p>
                        <p className={cn(
                          "text-sm font-bold",
                          emaConfirmResult.confirmed ? "text-emerald-700" : "text-amber-700",
                        )}>
                          {isNaN(emaConfirmResult.lastClose) ? "—" : `$${emaConfirmResult.lastClose.toFixed(2)}`}
                        </p>
                        <p className={cn(
                          "text-[10px] mt-0.5 font-medium",
                          emaConfirmResult.confirmed ? "text-emerald-600" : "text-amber-600",
                        )}>
                          {emaConfirmResult.confirmed ? "Price broke confirmation EMA" : "Price below confirmation EMA — wait"}
                        </p>
                      </div>
                    </div>
                    <div className="mt-3 pt-3 border-t border-white/30">
                      <div className="flex items-center gap-2">
                        {emaConfirmResult.confirmed ? (
                          <div className="flex items-center gap-2 text-emerald-700">
                            <Zap className="size-4" />
                            <span className="text-sm font-semibold">CONFIRMED — ready to enter {emaConfirmResult.direction}</span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 text-amber-700">
                            <AlertTriangle className="size-4" />
                            <span className="text-sm font-medium">Waiting for price to break confirmation EMA…</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </GlassCard>
                )}

                {/* 15m Chart */}
                <GlassCard
                  title="15m Price Chart"
                  subtitle={`EMA ${displayCfg.ema15m} · ${signals.length} signals detected`}
                >
                  <Sparkline
                    klines={klines15m}
                    ema={calculateEMA(
                      klines15m.map((k) => k.close),
                      displayCfg.ema15m,
                    )}
                    height={120}
                    signals={signals}
                  />
                  <div className="flex items-center gap-4 mt-3">
                    <div className="flex items-center gap-1.5">
                      <div className="w-4 h-0.5 bg-sky-400 rounded" />
                      <span className="text-[10px] text-slate-400">Price</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-4 h-0.5 bg-violet-500 rounded border-dashed" style={{ borderTop: "2px dashed rgb(168,85,247)", height: 0, background: "none" }} />
                      <span className="text-[10px] text-slate-400">EMA {displayCfg.ema15m}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="size-2 rounded-full bg-emerald-500" />
                      <span className="text-[10px] text-slate-400">LONG signal</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="size-2 rounded-full bg-rose-500" />
                      <span className="text-[10px] text-slate-400">SHORT signal</span>
                    </div>
                  </div>
                </GlassCard>

                {/* Swing points */}
                {state && (
                  <GlassCard title="Detected Swing Points" subtitle="Pivot-based swing highs and lows on 15m">
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          Swing Lows
                        </p>
                        {state.lastSwingLow && (
                          <div className="rounded-lg bg-emerald-50/50 border border-emerald-200/30 p-2.5 text-xs">
                            <p className="font-medium text-emerald-700">
                              Current: {formatPrice(state.lastSwingLow.price)}
                            </p>
                            <p className="text-emerald-500/70 mt-0.5">
                              {formatDate(state.lastSwingLow.time)}
                            </p>
                          </div>
                        )}
                        {state.prevSwingLow && (
                          <div className="mt-2 rounded-lg bg-slate-50/50 border border-slate-200/30 p-2.5 text-xs">
                            <p className="font-medium text-slate-600">
                              Previous: {formatPrice(state.prevSwingLow.price)}
                            </p>
                            <p className="text-slate-400 mt-0.5">
                              {formatDate(state.prevSwingLow.time)}
                            </p>
                          </div>
                        )}
                      </div>
                      <div>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider mb-2">
                          Swing Highs
                        </p>
                        {state.lastSwingHigh && (
                          <div className="rounded-lg bg-rose-50/50 border border-rose-200/30 p-2.5 text-xs">
                            <p className="font-medium text-rose-700">
                              Current: {formatPrice(state.lastSwingHigh.price)}
                            </p>
                            <p className="text-rose-500/70 mt-0.5">
                              {formatDate(state.lastSwingHigh.time)}
                            </p>
                          </div>
                        )}
                        {state.prevSwingHigh && (
                          <div className="mt-2 rounded-lg bg-slate-50/50 border border-slate-200/30 p-2.5 text-xs">
                            <p className="font-medium text-slate-600">
                              Previous: {formatPrice(state.prevSwingHigh.price)}
                            </p>
                            <p className="text-slate-400 mt-0.5">
                              {formatDate(state.prevSwingHigh.time)}
                            </p>
                          </div>
                        )}
                      </div>
                    </div>
                  </GlassCard>
                )}
              </div>
            )}

            {/* BACKTEST TAB */}
            {klines15m.length > 0 && activeTab === "backtest" && (
              <div className="space-y-4">
                {/* Config panel */}
                <GlassCard title="Backtest Configuration">
                  <div className="flex flex-wrap items-end gap-4">
                    <div>
                      <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                        Stop Loss %
                      </label>
                      <input
                        type="number"
                        value={stopLoss}
                        onChange={(e) => setStopLoss(Number(e.target.value))}
                        step={0.1}
                        min={0.1}
                        max={10}
                        className="mt-1 block w-24 rounded-lg border border-white/40 bg-white/50 px-3 py-1.5 text-sm text-slate-700 backdrop-blur-sm outline-none focus:border-sky-300"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                        Take Profit %
                      </label>
                      <input
                        type="number"
                        value={takeProfit}
                        onChange={(e) => setTakeProfit(Number(e.target.value))}
                        step={0.1}
                        min={0.1}
                        max={20}
                        className="mt-1 block w-24 rounded-lg border border-white/40 bg-white/50 px-3 py-1.5 text-sm text-slate-700 backdrop-blur-sm outline-none focus:border-sky-300"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                        Leverage
                      </label>
                      <input
                        type="number"
                        value={btLeverage}
                        onChange={(e) => setBtLeverage(Number(e.target.value))}
                        step={1}
                        min={1}
                        max={125}
                        className="mt-1 block w-24 rounded-lg border border-white/40 bg-white/50 px-3 py-1.5 text-sm text-slate-700 backdrop-blur-sm outline-none focus:border-sky-300"
                      />
                    </div>
                    <Button
                      onClick={runBacktestNow}
                      className="rounded-lg bg-gradient-to-r from-sky-500 to-indigo-600 px-4 text-sm font-medium text-white shadow-lg shadow-sky-500/20"
                    >
                      <Play className="size-3.5 mr-1.5" />
                      Run Backtest
                    </Button>
                  </div>
                </GlassCard>

                {backtestResult ? (
                  <>
                    {/* Stats grid */}
                    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                      <GlassPanel className="p-4">
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Total Trades
                        </p>
                        <p className="text-xl font-bold text-slate-800 mt-1">
                          {backtestResult.totalTrades}
                        </p>
                      </GlassPanel>
                      <GlassPanel className={cn("p-4", backtestResult.winRate >= 50 ? "border-emerald-200/40" : "border-rose-200/40")}>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Win Rate
                        </p>
                        <p className={cn(
                          "text-xl font-bold mt-1",
                          backtestResult.winRate >= 50 ? "text-emerald-700" : "text-rose-700",
                        )}>
                          {backtestResult.winRate.toFixed(1)}%
                        </p>
                      </GlassPanel>
                      <GlassPanel className={cn("p-4", backtestResult.totalPnl >= 0 ? "border-emerald-200/40" : "border-rose-200/40")}>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Total PnL
                        </p>
                        <p className={cn(
                          "text-xl font-bold mt-1",
                          backtestResult.totalPnl >= 0 ? "text-emerald-700" : "text-rose-700",
                        )}>
                          {formatPct(backtestResult.totalPnl)}
                        </p>
                      </GlassPanel>
                      <GlassPanel className={cn("p-4", backtestResult.finalEquity >= backtestResult.startingCapital ? "border-emerald-200/40" : "border-rose-200/40")}>
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Final Equity
                        </p>
                        <p className={cn(
                          "text-xl font-bold mt-1",
                          backtestResult.finalEquity >= backtestResult.startingCapital ? "text-emerald-700" : "text-rose-700",
                        )}>
                          ${backtestResult.finalEquity.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                        </p>
                      </GlassPanel>
                      <GlassPanel className="p-4">
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Max Drawdown
                        </p>
                        <p className="text-xl font-bold text-rose-700 mt-1">
                          -{backtestResult.maxDrawdown.toFixed(1)}%
                        </p>
                      </GlassPanel>
                    </div>

                    {/* Additional stats */}
                    <div className="grid grid-cols-3 gap-3">
                      <GlassPanel className="p-3">
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Avg PnL
                        </p>
                        <p className={cn(
                          "text-sm font-bold mt-1",
                          backtestResult.avgPnl >= 0 ? "text-emerald-700" : "text-rose-700",
                        )}>
                          {formatPct(backtestResult.avgPnl)}
                        </p>
                      </GlassPanel>
                      <GlassPanel className="p-3">
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Profit Factor
                        </p>
                        <p className="text-sm font-bold text-slate-700 mt-1">
                          {backtestResult.profitFactor === Infinity
                            ? "∞"
                            : backtestResult.profitFactor.toFixed(2)}
                        </p>
                      </GlassPanel>
                      <GlassPanel className="p-3">
                        <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
                          Sharpe Ratio
                        </p>
                        <p className="text-sm font-bold text-slate-700 mt-1">
                          {backtestResult.sharpeRatio.toFixed(2)}
                        </p>
                      </GlassPanel>
                    </div>

                    {/* Equity curve */}
                    <GlassCard title="Equity Curve" subtitle={`Compounded from $${backtestResult.startingCapital} · ${(displayCfg.riskPct * 100).toFixed(1)}% of current equity risked per trade → final $${backtestResult.finalEquity.toLocaleString("en-US", { maximumFractionDigits: 2 })}`}>
                      <EquityCurve result={backtestResult} />
                    </GlassCard>

                    {/* Trade list */}
                    <GlassCard title="Trade History" subtitle={`${backtestResult.trades.length} trades`}>
                      <div className="max-h-80 overflow-y-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b border-white/30 text-left">
                              <th className="pb-2 font-medium text-slate-400">#</th>
                              <th className="pb-2 font-medium text-slate-400">Type</th>
                              <th className="pb-2 font-medium text-slate-400">Entry</th>
                              <th className="pb-2 font-medium text-slate-400">Exit</th>
                              <th className="pb-2 font-medium text-slate-400">PnL</th>
                              <th className="pb-2 font-medium text-slate-400">Reason</th>
                              <th className="pb-2 font-medium text-slate-400">Date</th>
                            </tr>
                          </thead>
                          <tbody>
                            {backtestResult.trades.map((t, i) => (
                              <tr key={i} className="border-b border-white/20">
                                <td className="py-2 text-slate-400">{i + 1}</td>
                                <td className="py-2">
                                  <SignalBadge type={t.entrySignal.type} size="sm" />
                                </td>
                                <td className="py-2 font-medium text-slate-700">
                                  {formatPrice(t.entryPrice)}
                                </td>
                                <td className="py-2 text-slate-600">
                                  {t.exitPrice ? formatPrice(t.exitPrice) : "—"}
                                </td>
                                <td className={cn(
                                  "py-2 font-medium",
                                  (t.pnlPercent ?? 0) > 0 ? "text-emerald-600" : "text-rose-600",
                                )}>
                                  {t.pnlPercent !== null ? formatPct(t.pnlPercent) : "—"}
                                </td>
                                <td className="py-2 text-slate-500">
                                  {t.reason || (t.status === "open" ? "Open" : "—")}
                                </td>
                                <td className="py-2 text-slate-400">
                                  {formatDate(t.entryTime)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </GlassCard>
                  </>
                ) : (
                  <GlassPanel className="p-12 text-center">
                    <div className="flex flex-col items-center">
                      <div className="flex size-14 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-100 to-teal-100 text-emerald-500 mb-4">
                        <Target className="size-7" />
                      </div>
                      <h2 className="text-lg font-semibold text-slate-700">
                        Run a backtest
                      </h2>
                      <p className="mt-1.5 text-sm text-slate-400 max-w-sm">
                        Configure stop loss and take profit, then click{" "}
                        <strong>Run Backtest</strong> to simulate trades on the
                        loaded data.
                      </p>
                    </div>
                  </GlassPanel>
                )}
              </div>
            )}

            {/* SIGNALS TAB */}
            {/* LIVE TRADING TAB — works without market data, gated by arm + keys */}
            {activeTab === "live" && (
              <div className="space-y-4">
                <MexcLivePanel />
              </div>
            )}

            {klines15m.length > 0 && activeTab === "signals" && (
              <div className="space-y-4">
                <GlassCard
                  title="Detected Signals"
                  subtitle={`${signals.length} entry signals found across ${lookbackBars} 15m bars`}
                >
                  {signals.length === 0 ? (
                    <div className="py-8 text-center">
                      <p className="text-sm text-slate-400">
                        No signals were detected in this dataset. Try loading more candles or selecting a different pair.
                      </p>
                    </div>
                  ) : (
                    <div className="max-h-[500px] overflow-y-auto">
                      <div className="overflow-x-auto">
                      <table className="w-full text-xs min-w-[600px]">
                        <thead className="sticky top-0 bg-white/60 backdrop-blur-sm">
                          <tr className="border-b border-white/30 text-left">
                            <th className="pb-2 font-medium text-slate-400">#</th>
                            <th className="pb-2 font-medium text-slate-400">Type</th>
                            <th className="pb-2 font-medium text-slate-400">Price</th>
                            <th className="pb-2 font-medium text-slate-400">EMA {displayCfg.ema15m}</th>
                            <th className="pb-2 font-medium text-slate-400">4H Filter</th>
                            <th className="pb-2 font-medium text-slate-400">Date</th>
                            <th className="pb-2 font-medium text-slate-400">Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {signals.map((sig, i) => (
                            <tr
                              key={i}
                              className={cn(
                                "border-b border-white/20 transition-colors",
                                sig.type === "LONG"
                                  ? "hover:bg-emerald-50/30"
                                  : "hover:bg-rose-50/30",
                              )}
                            >
                              <td className="py-2.5 text-slate-400">{i + 1}</td>
                              <td className="py-2.5">
                                <SignalBadge type={sig.type} size="sm" />
                              </td>
                              <td className="py-2.5 font-medium text-slate-700">
                                {formatPrice(sig.price)}
                              </td>
                              <td className="py-2.5 text-sky-600">
                                {formatPrice(sig.ema50)}
                              </td>
                              <td className="py-2.5 text-violet-600">
                                {sig.ema75_4h ? formatPrice(sig.ema75_4h) : "—"}
                              </td>
                              <td className="py-2.5 text-slate-400">
                                {formatDate(sig.time)}
                              </td>
                              <td className="py-2.5 text-slate-500 max-w-xs truncate">
                                {sig.reason}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      </div>
                    </div>
                  )}
                </GlassCard>
              </div>
            )}

            {/* PAPER TRADING TAB (MEXC live data) */}
            {activeTab === "paper" && (
              <div className="space-y-4">
                <PaperTradingPanel />
              </div>
            )}      </div>
    </main>
  );
}
