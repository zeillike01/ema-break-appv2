import { useState, useEffect, useRef, useCallback } from "react";
import { useAction, useQuery, useMutation } from "convex/react";
import { api } from "../convex/_generated/api";
import { Button } from "@/components/ui/button";
import { GlassPanel, GlassCard } from "@/components/GlassPanel";
import { cn } from "@/lib/utils";
import {
  TrendingUp,
  TrendingDown,
  Loader2,
  Wallet,
  Activity,
  ArrowUpDown,
  AlertTriangle,
  CheckCircle2,
  Bot,
  BotOff,
  Pause,
  Play,
  ArrowLeftRight,
} from "lucide-react";

type Exchange = "okx" | "mexc" | "hyperliquid";

interface BalanceInfo {
  totalEq: string;
  availableEq: string;
  frozenBal: string;
}

interface PositionInfo {
  posId: string;
  posSide: string;
  pos: string;
  avgPx: string;
  upl: string;
  uplRatio: string;
  lever: string;
  liqPx: string;
}

interface TradeInfo {
  fillId: string;
  orderId: string;
  side: string;
  price: string;
  size: string;
  fee: string;
  feeCcy: string;
  ts: string;
}

interface BotResult {
  action: string;
  reason: string;
  newSignal: { type: string; time: number; price: number; reason: string } | null;
  currentPrice?: number;
  order?: { ordId: string; sCode: string; sMsg: string };
}

export function OKXDemoPanel() {
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [balance, setBalance] = useState<BalanceInfo | null>(null);
  const [positions, setPositions] = useState<PositionInfo[]>([]);
  const [trades, setTrades] = useState<TradeInfo[]>([]);
  const [price, setPrice] = useState<{ last: string; bid: string; ask: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [orderSize, setOrderSize] = useState("1");
  const [leverage, setLeverage] = useState("50");
  const [slPct, setSlPct] = useState("0.3");
  const [tpPct, setTpPct] = useState("1.2");
  const [lastAction, setLastAction] = useState<string | null>(null);

  // Exchange selection
  const [exchange, setExchange] = useState<Exchange>("okx");
  const [selectedPairs, setSelectedPairs] = useState<string[]>(["BTC"]);

  // Bot state
  const [botRunning, setBotRunning] = useState(false);
  const [botResult, setBotResult] = useState<BotResult | null>(null);
  const [botCycleCount, setBotCycleCount] = useState(0);
  const botIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // OKX actions
  const okxGetBalance = useAction(api.okx.getBalance);
  const okxGetPrice = useAction(api.okx.getPrice);
  const okxGetPositions = useAction(api.okx.getPositions);
  const okxGetTradeHistory = useAction(api.okx.getTradeHistory);
  const okxPlaceOrder = useAction(api.okx.placeOrder);
  const okxClosePosition = useAction(api.okx.closePosition);
  const okxSetupDemo = useAction(api.okx.setupDemo);
  const okxScanAndTrade = useAction(api.okx.scanAndTrade);

  // MEXC actions
  const mexcGetBalance = useAction(api.mexc.getBalance);
  const mexcGetPrice = useAction(api.mexc.getPrice);
  const mexcGetTradeHistory = useAction(api.mexc.getTradeHistory);
  const mexcPlaceOrder = useAction(api.mexc.placeOrder);
  const mexcScanAndTrade = useAction(api.mexc.scanAndTrade);

  // Hyperliquid actions
  const hlGetBalance = useAction(api.hyperliquid.getBalance);
  const hlGetPrice = useAction(api.hyperliquid.getPrice);
  const hlGetPositions = useAction(api.hyperliquid.getPositions);
  const hlGetTradeHistory = useAction(api.hyperliquid.getTradeHistory);
  const hlPlaceOrder = useAction(api.hyperliquid.placeOrder);
  const hlClosePosition = useAction(api.hyperliquid.closePosition);
  const hlSetupDemo = useAction(api.hyperliquid.setupDemo);
  const hlScanAndTrade = useAction(api.hyperliquid.scanAndTrade);

  // Bot state from Convex
  const botState = useQuery(api.bot.getBotState);
  const upsertBotState = useMutation(api.bot.upsertBotState);

  // Initialize pairs from saved bot state
  useEffect(() => {
    if (botState?.pairs && botState.pairs.length > 0) {
      setSelectedPairs(botState.pairs);
    }
  }, [botState?.pairs]);
  const recordScan = useMutation(api.bot.recordScan);

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      if (exchange === "hyperliquid") {
        const [bal, pos, hist, pr] = await Promise.all([
          hlGetBalance(),
          hlGetPositions(),
          hlGetTradeHistory(),
          hlGetPrice(),
        ]);
        setBalance(bal);
        setPositions(pos);
        setTrades(hist);
        setPrice(pr);
      } else if (exchange === "mexc") {
        const [bal, hist, pr] = await Promise.all([
          mexcGetBalance(),
          mexcGetTradeHistory(),
          mexcGetPrice(),
        ]);
        setBalance(bal);
        setTrades(hist);
        setPrice(pr);
        setPositions([]);
      } else {
        const [bal, pos, hist, pr] = await Promise.all([
          okxGetBalance(),
          okxGetPositions(),
          okxGetTradeHistory(),
          okxGetPrice(),
        ]);
        setBalance(bal);
        setPositions(pos);
        setTrades(hist);
        setPrice(pr);
      }
      setConnected(true);
    } catch (e: any) {
      setError(e.message);
      setConnected(false);
    }
    setLoading(false);
  };

  const handleSetup = async () => {
    setLoading(true);
    setError(null);
    try {
      if (exchange === "okx") {
        await okxSetupDemo({ leverage });
      } else if (exchange === "hyperliquid") {
        await hlSetupDemo({ leverage });
      }
      await refresh();
      setLastAction("Account configured");
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  const handleLong = async () => {
    setLoading(true);
    setError(null);
    try {
      if (exchange === "mexc") {
        await mexcPlaceOrder({ side: "BUY", quantity: orderSize });
      } else      if (exchange === "hyperliquid") {
        const result = await hlPlaceOrder({ side: "buy", size: orderSize, coin: selectedPairs[0] ?? "BTC", leverage, slPct: slPct || undefined, tpPct: tpPct || undefined }) as any;
        setLastAction(`LONG: ${result?.sMsg ?? "order placed"}`);
      } else {
        await okxPlaceOrder({ side: "buy", size: orderSize, leverage });
        setLastAction("LONG order placed");
      }
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  const handleShort = async () => {
    setLoading(true);
    setError(null);
    try {
      if (exchange === "mexc") {
        await mexcPlaceOrder({ side: "SELL", quantity: orderSize });
      } else      if (exchange === "hyperliquid") {
        const result = await hlPlaceOrder({ side: "sell", size: orderSize, coin: selectedPairs[0] ?? "BTC", leverage, slPct: slPct || undefined, tpPct: tpPct || undefined }) as any;
        setLastAction(`SHORT: ${result?.sMsg ?? "order placed"}`);
      } else {
        await okxPlaceOrder({ side: "sell", size: orderSize, leverage });
        setLastAction("SHORT order placed");
      }
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  const handleClose = async () => {
    setLoading(true);
    setError(null);
    try {
      if (exchange === "okx") {
        await okxClosePosition();
      } else if (exchange === "hyperliquid") {
        await hlClosePosition();
      }
      setLastAction("Position closed");
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  // ── Bot cycle ──────────────────────────────────────────────────

  const runBotCycle = useCallback(async () => {
    try {
      let result: any;
      if (exchange === "hyperliquid") {
        result = await hlScanAndTrade({
          lastSignalTime: botState?.lastSignalTime,
          leverage,
          orderSize,
          coin: selectedPairs[0] ?? "BTC",
        });
      } else if (exchange === "mexc") {
        result = await mexcScanAndTrade({
          lastSignalTime: botState?.lastSignalTime,
          orderSize,
        });
      } else {
        result = await okxScanAndTrade({
          lastSignalTime: botState?.lastSignalTime,
          leverage,
          orderSize,
        });
      }

      setBotResult(result as BotResult);
      setBotCycleCount((c) => c + 1);

      // Record scan in Convex — only save signal time on actual trades
      await recordScan({
        lastScanResult: `${result.action}: ${result.reason}`,
        ...(result.action === "trade" && result.newSignal && {
          lastSignalTime: result.newSignal.time,
          lastSignalType: result.newSignal.type,
        }),
      });

      // Refresh balances/positions after a trade
      if (result.action === "trade") {
        setLastAction(
          `${result.newSignal?.type} order executed — ${result.order?.ordId ?? ""}`,
        );
        await refresh();
      }
    } catch (e: any) {
      setBotResult({ action: "error", reason: e.message, newSignal: null });
    }
  }, [exchange, okxScanAndTrade, mexcScanAndTrade, hlScanAndTrade, botState?.lastSignalTime, leverage, orderSize, recordScan]);

  // Auto-scan interval (every 60 seconds — we're on 15m candles)
  useEffect(() => {
    if (botRunning) {
      // Run immediately on start
      runBotCycle();
      botIntervalRef.current = setInterval(runBotCycle, 60_000);
    } else {
      if (botIntervalRef.current) {
        clearInterval(botIntervalRef.current);
        botIntervalRef.current = null;
      }
    }
    return () => {
      if (botIntervalRef.current) {
        clearInterval(botIntervalRef.current);
      }
    };
  }, [botRunning, runBotCycle]);

  const toggleBot = async () => {
    const newState = !botRunning;
    setBotRunning(newState);
    setError(null);
    try {
      await upsertBotState({
        enabled: newState,
        exchange,
        pairs: selectedPairs,
        leverage,
        orderSize,
      });
    } catch (e: any) {
      setError(e.message);
      setBotRunning(!newState);
    }
  };

  // Auto-refresh on mount and when exchange changes
  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 15_000);
    return () => clearInterval(interval);
  }, [exchange]);

  return (
    <GlassPanel className="p-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div
            className={cn(
              "flex size-10 items-center justify-center rounded-xl",
              connected
                ? "bg-emerald-100/60 text-emerald-600"
                : "bg-slate-100/60 text-slate-400",
            )}
          >
            <Activity className="size-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-700">
              {exchange === "hyperliquid" ? "Hyperliquid" : exchange === "mexc" ? "MEXC" : "OKX"} Demo Trading
            </h3>
            <p className="text-xs text-slate-400">
              {connected ? "Connected \u00b7 Simulated" : "Not connected"}
            </p>
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={refresh}
          disabled={loading}
          className="text-xs"
        >
          {loading ? <Loader2 className="size-3 animate-spin" /> : "Refresh"}
        </Button>
      </div>

      {/* Exchange selector */}
      <div className="flex items-center gap-1.5 mb-4 p-1 rounded-lg bg-white/40 border border-white/50">
        {(["okx", "mexc", "hyperliquid"] as const).map((ex) => (
          <button
            key={ex}
            onClick={() => { setExchange(ex); setConnected(false); setError(null); setBotRunning(false); setBalance(null); setPositions([]); setTrades([]); setPrice(null); setLastAction(null); setBotResult(null); }}
            className={cn(
              "flex-1 text-xs font-medium py-1.5 rounded-md transition-all",
              exchange === ex
                ? "bg-white shadow-sm text-slate-700"
                : "text-slate-400 hover:text-slate-500",
            )}
          >
            {ex === "hyperliquid" ? "Hyperliquid" : ex.toUpperCase()}
          </button>
        ))}
      </div>

      {/* Error */}
      {error && (
        <div className="mb-4 rounded-lg bg-red-50/80 border border-red-200/60 p-3 text-xs text-red-600 flex items-start gap-2">
          <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">
              {error.includes("credentials") ? "API Keys Required" : "Error"}
            </p>
            <p className="mt-1 text-red-500/80">{error}</p>
            {error.includes("credentials") && (
              <p className="mt-1 text-red-500/60">
                Go to <strong>Keys/API keys</strong> tab and add:
                {exchange === "hyperliquid"
                  ? " HYPERLIQUID_PRIVATE_KEY, HYPERLIQUID_ACCOUNT_ADDRESS"
                  : exchange === "mexc"
                    ? " MEXC_API_KEY, MEXC_SECRET_KEY"
                    : " OKX_API_KEY, OKX_SECRET_KEY, OKX_PASSPHRASE"}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Last action */}
      {lastAction && (
        <div className="mb-4 rounded-lg bg-emerald-50/80 border border-emerald-200/60 p-2 text-xs text-emerald-600 flex items-center gap-2">
          <CheckCircle2 className="size-3.5" />
          {lastAction}
        </div>
      )}

      {/* ── Auto-Bot Section ──────────────────────────────────── */}
      <GlassCard className="p-4 mb-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            {botRunning ? (
              <Bot className="size-4 text-emerald-500" />
            ) : (
              <BotOff className="size-4 text-slate-400" />
            )}
            <div>
              <p className="text-xs font-semibold text-slate-700">
                Automated Strategy Bot
              </p>
              <p className="text-[10px] text-slate-500">
                EMA Break + Structure Shift · MACD 8/17/9 · BTC:41 ETH:50 HYPE:11
              </p>
            </div>
          </div>
          <Button
            size="sm"
            onClick={toggleBot}
            disabled={!connected}
            className={cn(
              "text-xs h-8 gap-1.5",
              botRunning
                ? "bg-red-500 hover:bg-red-600 text-white"
                : "bg-emerald-500 hover:bg-emerald-600 text-white",
            )}
          >
            {botRunning ? (
              <>
                <Pause className="size-3" /> Stop Bot
              </>
            ) : (
              <>
                <Play className="size-3" /> Start Bot
              </>
            )}
          </Button>
        </div>

        {/* Bot config */}
        <div className={cn("gap-2 mb-3", exchange === "mexc" ? "grid grid-cols-2" : "grid grid-cols-3")}>
          <div>
            <label className="text-[10px] text-slate-400 block mb-1">
              {exchange === "mexc" ? "Quantity (BTC)" : "Size (Auto)"}
            </label>
            <input
              type="number"
              value={orderSize}
              onChange={(e) => setOrderSize(e.target.value)}
              disabled={botRunning}
              className="w-full rounded-lg border border-slate-200/60 bg-white/60 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-300 disabled:opacity-50"
            />
          </div>
          {exchange !== "mexc" && (
            <div>
              <label className="text-[10px] text-slate-600 block mb-1">
                Leverage
              </label>
              <input
                type="number"
                value={leverage}
                onChange={(e) => setLeverage(e.target.value)}
                disabled={botRunning}
                className="w-full rounded-lg border border-slate-200/60 bg-white/60 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-300 disabled:opacity-50"
              />
            </div>
          )}
          <div className="flex items-end">
            <Button
              variant="outline"
              size="sm"
              onClick={handleSetup}
              disabled={loading || botRunning}
              className="w-full text-[10px] h-8"
            >
              Setup
            </Button>
          </div>
        </div>

        {/* Pair selector */}
        <div className="mb-3">
          <label className="text-[10px] text-slate-600 block mb-1.5">Trading Pairs</label>
          <div className="flex gap-1.5">
            {["BTC", "ETH", "HYPE"].map((pair) => (
              <button
                key={pair}
                onClick={() => {
                  if (botRunning) return;
                  setSelectedPairs((prev) =>
                    prev.includes(pair)
                      ? prev.length > 1 ? prev.filter((p) => p !== pair) : prev
                      : [...prev, pair]
                  );
                }}
                disabled={botRunning}
                className={cn(
                  "text-[10px] font-medium px-2.5 py-1 rounded-md transition-all",
                  selectedPairs.includes(pair)
                    ? "bg-blue-500 text-white shadow-sm"
                    : "bg-white/40 text-slate-400 hover:text-slate-500 border border-white/50",
                )}
              >
                {pair}
              </button>
            ))}
          </div>
        </div>

        {/* Bot status */}
        <div className="flex items-center justify-between text-[10px] text-slate-600">              <span>
            {botRunning ? (
              <span className="flex items-center gap-1">
                <span className="inline-block size-1.5 rounded-full bg-emerald-400 animate-pulse" />
                Scanning every 60s
                {botState?.lastScanTime && (
                  ` · Last scan: ${Math.round((Date.now() - botState.lastScanTime) / 1000)}s ago`
                )}
              </span>
            ) : (
              "Bot paused"
            )}
          </span>
          {botRunning && (
            <span className="text-[10px] text-slate-600">
              {(() => {
                const scans = botState?.totalScans ?? 0;
                const trades = botState?.totalTrades ?? 0;
                const uptimeMs = botState?.startTime
                  ? Date.now() - botState.startTime
                  : scans * 60_000;
                const mins = Math.round(uptimeMs / 60000);
                const uptime = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
                return `${uptime} · ${scans} scans · ${trades} trades`;
              })()}
            </span>
          )}
          <span className="text-[10px] text-slate-600 max-w-[200px] truncate">
              Last: {botState?.lastScanResult}
            </span>
        </div>

        {/* Latest scan result */}
        {(() => {
          const action = botResult?.action ?? (botRunning ? "scan" : "");
          if (!action) return null;
          return (
            <div
              className={cn(
                "mt-3 rounded-lg p-2.5 text-xs border",
                action === "trade"
                  ? "bg-blue-50/80 border-blue-200/60 text-blue-700"
                  : action === "error"
                    ? "bg-red-50/80 border-red-200/60 text-red-600"
                    : action === "hold"
                      ? "bg-amber-50/80 border-amber-200/60 text-amber-700"
                      : "bg-slate-50/80 border-slate-200/60 text-slate-500",
              )}
            >
              <div className="flex items-center gap-1.5 mb-1 font-medium">
                {action === "trade" && (
                  <CheckCircle2 className="size-3" />
                )}
                {action === "error" && (
                  <AlertTriangle className="size-3" />
                )}
                {action.toUpperCase()}
              </div>
              <p className="text-[10px] opacity-80">{botResult?.reason ?? botState?.lastScanResult}</p>
              {botResult?.newSignal && (
                <div className="mt-1.5 flex items-center gap-2 text-[10px]">
                  <span
                    className={cn(
                      "font-semibold",
                      botResult.newSignal.type === "LONG"
                        ? "text-emerald-600"
                        : "text-red-500",
                    )}
                  >
                    {botResult.newSignal.type}
                  </span>
                  <span>
                    @ ${botResult.newSignal.price.toLocaleString()}
                  </span>
                  {botResult.order && (
                    <span className="text-blue-500">
                      · {botResult.order.ordId}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })()}
      </GlassCard>

      {/* Price + Balance */}
      <div className="grid grid-cols-2 gap-3 mb-4">
        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">
            BTC Price
          </p>
          <p className="text-lg font-semibold text-slate-700">
            $
            {parseFloat(price?.last ?? "0").toLocaleString("en-US", {
              maximumFractionDigits: 0,
            })}
          </p>
          <div className="flex gap-3 mt-1">
            <span className="text-[10px] text-emerald-500">
              Bid ${parseFloat(price?.bid ?? "0").toLocaleString()}
            </span>
            <span className="text-[10px] text-red-400">
              Ask ${parseFloat(price?.ask ?? "0").toLocaleString()}
            </span>
          </div>
        </GlassCard>

        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">
            Total Equity
          </p>
          <p className="text-lg font-semibold text-slate-700">
            $
            {parseFloat(balance?.totalEq ?? "0").toLocaleString("en-US", {
              maximumFractionDigits: 2,
            })}
          </p>
          <div className="flex gap-3 mt-1">
            <p className="text-[10px] text-slate-400">
              Available: ${parseFloat(balance?.availableEq ?? "0").toLocaleString("en-US", { maximumFractionDigits: 2 })}
            </p>
            <p className="text-[10px] text-slate-400">
              Margin: ${parseFloat(balance?.frozenBal ?? "0").toLocaleString("en-US", { maximumFractionDigits: 2 })}
            </p>
          </div>
        </GlassCard>
      </div>

      {/* Manual Controls */}
      <GlassCard className="p-4 mb-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <ArrowUpDown className="size-3.5 text-slate-400" />
            <p className="text-xs font-medium text-slate-500">Manual Order</p>
          </div>
          {exchange === "hyperliquid" && (
            <div className="flex gap-1">
              {["BTC", "ETH", "HYPE"].map((pair) => (
                <button
                  key={pair}
                  onClick={() => setSelectedPairs([pair])}
                  className={cn(
                    "text-[10px] font-medium px-2 py-0.5 rounded-md transition-all",
                    selectedPairs[0] === pair
                      ? "bg-blue-500 text-white shadow-sm"
                      : "bg-white/40 text-slate-400 hover:text-slate-500 border border-white/50",
                  )}
                >
                  {pair}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* SL/TP inputs */}
        <div className="grid grid-cols-2 gap-2 mb-2">
          <div>
            <label className="text-[10px] text-slate-400 block mb-1">Stop Loss %</label>
            <input
              type="number"
              step="0.1"
              value={slPct}
              onChange={(e) => setSlPct(e.target.value)}
              className="w-full rounded-lg border border-slate-200/60 bg-white/60 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-red-300"
              placeholder="0.3"
            />
          </div>
          <div>
            <label className="text-[10px] text-slate-400 block mb-1">Take Profit %</label>
            <input
              type="number"
              step="0.1"
              value={tpPct}
              onChange={(e) => setTpPct(e.target.value)}
              className="w-full rounded-lg border border-slate-200/60 bg-white/60 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-emerald-300"
              placeholder="1.2"
            />
          </div>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <Button
            onClick={handleLong}
            disabled={loading || !connected}
            className="bg-emerald-500 hover:bg-emerald-600 text-white text-xs h-9"
          >
            <TrendingUp className="size-3.5 mr-1" /> LONG
          </Button>
          <Button
            onClick={handleShort}
            disabled={loading || !connected}
            className="bg-red-500 hover:bg-red-600 text-white text-xs h-9"
          >
            <TrendingDown className="size-3.5 mr-1" /> SHORT
          </Button>
          <Button
            onClick={handleClose}
            disabled={loading || !connected}
            variant="outline"
            className="text-xs h-9 border-slate-200"
          >
            Close All
          </Button>
        </div>
      </GlassCard>

      {/* Open Positions */}
      {positions.length > 0 && (
        <GlassCard className="p-4 mb-4">
          <div className="flex items-center gap-2 mb-3">
            <Wallet className="size-3.5 text-slate-400" />
            <p className="text-xs font-medium text-slate-500">
              Open Positions
            </p>
          </div>
          {positions.map((p) => (
            <div
              key={p.posId}
              className="flex items-center justify-between py-2 border-t border-slate-100/60 first:border-0"
            >
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "text-[10px] font-semibold px-1.5 py-0.5 rounded",
                    p.pos === "0"
                      ? "text-slate-400 bg-slate-50"
                      : parseFloat(p.upl) >= 0
                        ? "text-emerald-600 bg-emerald-50"
                        : "text-red-500 bg-red-50",
                  )}
                >
                  {parseFloat(p.pos) > 0
                    ? "LONG"
                    : parseFloat(p.pos) < 0
                      ? "SHORT"
                      : "FLAT"}
                </span>
                <span className="text-xs text-slate-500">{p.lever}x</span>
              </div>
              <div className="text-right">
                <p
                  className={cn(
                    "text-xs font-medium",
                    parseFloat(p.upl) >= 0
                      ? "text-emerald-600"
                      : "text-red-500",
                  )}
                >
                  ${parseFloat(p.upl).toFixed(2)} (
                  {(parseFloat(p.uplRatio) * 100).toFixed(1)}%)
                </p>
                <p className="text-[10px] text-slate-400">
                  Entry ${parseFloat(p.avgPx).toLocaleString()} · Liq $
                  {parseFloat(p.liqPx).toLocaleString()}
                </p>
              </div>
            </div>
          ))}
        </GlassCard>
      )}

      {/* Recent Trades */}
      {trades.length > 0 && (
        <GlassCard className="p-4">
          <p className="text-xs font-medium text-slate-500 mb-3">
            Recent Trades
          </p>
          {trades.slice(0, 5).map((t) => (
            <div
              key={t.fillId}
              className="flex items-center justify-between py-1.5 border-t border-slate-100/60 first:border-0"
            >
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "text-[10px] font-semibold",
                    t.side === "buy" ? "text-emerald-600" : "text-red-500",
                  )}
                >
                  {t.side.toUpperCase()}
                </span>
                <span className="text-[10px] text-slate-400">
                  {new Date(parseInt(t.ts)).toLocaleString("en-US", {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              <div className="text-right">
                <p className="text-xs text-slate-600">
                  {t.size} @ ${parseFloat(t.price).toLocaleString()}
                </p>
                <p className="text-[10px] text-slate-400">
                  Fee: ${Math.abs(parseFloat(t.fee)).toFixed(4)} {t.feeCcy}
                </p>
              </div>
            </div>
          ))}
        </GlassCard>
      )}
    </GlassPanel>
  );
}
