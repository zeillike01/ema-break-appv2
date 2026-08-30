/**
 * Paper Trading Panel — simulated trades on LIVE MEXC futures data.
 * No real orders are ever placed. Starting balance: $300.
 */
import { useState, useEffect, useRef, useCallback } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { PAIR_CONFIGS } from "@/lib/pair-config";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Play, Square, RotateCcw, Loader2, TrendingUp, TrendingDown, Wallet, Activity, DollarSign } from "lucide-react";
import { ScalperBookPanel, SessionSpikeBookPanel } from "@/components/DataBookPanel";

// Live book — derived straight from PAIR_CONFIGS so it can never drift from
// what the backend actually scans (removed pairs like HYPE/AAVE/PENGU vanish).
const BOOK = Object.keys(PAIR_CONFIGS);
const PENDING_TTL_MS = 4 * 60 * 60 * 1000; // must match PENDING_TTL_MS in paperTrading.ts (4h)
// VWAP v2: fixed 2R TP, no trailing/locking

// All wall-clock timestamps render in Philippine Standard Time (UTC+8).
const phtOf = (ms: number) =>
  new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));

const delayOf = (t: any) => {
  if (t.signalTime == null) return null;
  const ms = (t.confirmedAt ?? t.entryTime) - t.signalTime;
  if (ms <= 60_000) return "0m";
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
};

const fmtDuration = (ms: number) => {
  if (ms <= 0) return "—";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m`;
};

export function PaperTradingPanel() {
  const account = useQuery(api.paperTrading.getAccount);
  const [showMainDiagram, setShowMainDiagram] = useState(false);
  const trades = useQuery(api.paperTrading.getTrades);
  const ensureAccount = useMutation(api.paperTrading.ensureAccount);
  const setEnabled = useMutation(api.paperTrading.setEnabled);
  const resetAccount = useMutation(api.paperTrading.resetAccount);
  const refillBalance = useMutation(api.paperTrading.refillBalance);
  const paperScan = useAction(api.paperTrading.paperScan);
  const closeManual = useAction(api.paperTrading.closeTradeManual);
  const [closing, setClosing] = useState<string | null>(null);

  const [scanning, setScanning] = useState(false);
  const [lastScanMsg, setLastScanMsg] = useState("");
  const [selectedPairs, setSelectedPairs] = useState<string[]>(BOOK);
  const pairsSynced = useRef(false);

  // One-time sync of the toggles with the stored book on the account record,
  // filtered against the live config (stale DB entries like HYPE are dropped).
  useEffect(() => {
    if (!pairsSynced.current && account?.pairs) {
      const valid = (account.pairs as string[]).filter((p) => BOOK.includes(p));
      if (valid.length > 0) setSelectedPairs(valid);
      pairsSynced.current = true;
    }
  }, [account]);
  const [livePnl, setLivePnl] = useState<any>(null);
  const scanRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const getOpenPnl = useAction(api.paperTrading.getOpenPnl);

  // Fetch live prices once on mount — no polling (reduces function calls,
  // avoids annoying constant re-renders). Manual refresh via Scan button.
  useEffect(() => {
    void getOpenPnl({}).then(setLivePnl).catch(() => {});
  }, [getOpenPnl]);

  useEffect(() => {
    void ensureAccount({});
  }, [ensureAccount]);

  const runScan = useCallback(async () => {
    setScanning(true);
    try {
      const res = (await paperScan({})) as any;
      if (res?.results?.length) {
        setLastScanMsg(res.results.map((r: any) => `${r.pair}:${r.action}`).join(" · "));
      }
    } catch (e: any) {
      setLastScanMsg(`Error: ${e.message}`);
    }
    setScanning(false);
  }, [paperScan]);

  // NOTE: scheduled scanning is handled by the server-side Convex cron
  // (1-min cron, gated by bar close + stale fallback).
  // The browser never needs to stay open — runScan is manual-only now.
  useEffect(() => {
    return () => {
      if (scanRef.current) { clearInterval(scanRef.current); scanRef.current = null; }
    };
  }, []);

  if (!account) return null;

  const openTrades = (trades ?? []).filter((t: any) => t.status === "open");
  // Stats only count real strategy outcomes — exclude race-bug cleanup rows ($0 dups)
  const isRealTrade = (t: any) => !(t.reason ?? "").includes("duplicate removed");
  const closedTrades = (trades ?? []).filter((t: any) => t.status === "closed" && isRealTrade(t));
  const wins = closedTrades.filter((t: any) => (t.pnlUsd ?? 0) > 0).length;
  const winRate = closedTrades.length > 0 ? (wins / closedTrades.length) * 100 : 0;
  const totalPnl = closedTrades.reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);

  const pnlFor = (id: string) =>
    livePnl?.positions?.find((p: any) => p.id === id);

  // Signal→entry delay: how long the signal waited before entry.
  // "0m" = entered on the first scan after the break bar closed (fresh).
  const sessionMs = account?.enabled && account?.enabledSince ? Date.now() - account.enabledSince : 0;
  const totalRunMs = (account?.totalEnabledMs ?? 0) + sessionMs;

  // Explicit start/stop — never a blind toggle. Clicking Start while already
  // running (e.g. stale browser view) is a safe no-op: the server keeps the
  // original session stamps and no duplicate scan fires.
  const setRunning = async (next: boolean) => {
    const wasEnabled = account.enabled;
    await setEnabled({ enabled: next, pairs: selectedPairs });
    // Immediate scan only on a genuine off→on transition; the scan lock makes
    // this safe even if a cron tick is mid-scan.
    if (next && !wasEnabled) await runScan();
  };

  return (
    <div className="space-y-4">
      {/* Header + controls */}
      <GlassCard className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Activity className="size-4 text-blue-500" />
            <div>
              <p className="text-sm font-semibold text-slate-700">Paper Trading — MEXC Live Data</p>
              <p className="text-[10px] text-slate-500">
                Real market prices · simulated orders · no funds at risk
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {BOOK.map((pair) => (
              <button
                key={pair}
                disabled={account.enabled}
                onClick={() =>
                  setSelectedPairs((prev) =>
                    prev.includes(pair)
                      ? prev.length > 1
                        ? prev.filter((p) => p !== pair)
                        : prev
                      : [...prev, pair],
                  )
                }
                className={cn(
                  "text-[10px] font-medium px-2 py-1 rounded-md transition-all",
                  selectedPairs.includes(pair)
                    ? "bg-blue-500 text-white shadow-sm"
                    : "bg-white/40 text-slate-400 hover:text-slate-500 border border-white/50",
                  account.enabled && "opacity-60 cursor-not-allowed",
                )}
              >
                {pair}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            {account.enabled ? (
              <Button
                size="sm"
                onClick={() => setRunning(false)}
                disabled={scanning}
                className="text-xs bg-red-500 hover:bg-red-600 text-white"
              >
                <Square className="size-3 mr-1" /> Stop
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => setRunning(true)}
                disabled={scanning}
                className="text-xs bg-emerald-500 hover:bg-emerald-600 text-white"
              >
                <Play className="size-3 mr-1" /> Start Paper Trading
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => refillBalance({})}
              className="text-xs"
              title="Reset balance to $150, keep trade history"
            >
              <DollarSign className="size-3 mr-1" /> Refill
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => resetAccount({})}
              className="text-xs text-red-500 border-red-200"
              title="Delete ALL main book trades and reset"
            >
              <RotateCcw className="size-3 mr-1" /> Reset
            </Button>
          </div>
        </div>
        {(account.enabled || scanning) && (
          <div className="mt-3 flex items-center justify-between text-[10px] text-slate-500">
            <span>
              {scanning ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="size-3 animate-spin" /> Scanning live MEXC data…
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block size-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  Live 24/7 (server cron) · scan on each 15m bar close · {account.totalScans ?? 0} scans done · {account.scansToday ?? 0} today
                </span>
              )}
            </span>
            {lastScanMsg && <span className="truncate max-w-md">{lastScanMsg}</span>}
          </div>
        )}
      </GlassCard>

      {/* Pending signals — tracked for audit, VWAP v2 enters immediately on signal */}
      <PendingSignals pending={account.pendingSignals} directions={(account as any).pendingDirections} />

      {/* Entry diagram */}
      <button
        className="text-[11px] font-medium text-blue-600 hover:text-blue-700"
        onClick={() => setShowMainDiagram((s) => !s)}
      >
        {showMainDiagram ? "▾ Hide entry diagram" : "▸ How the main book enters (VWAP Pullback v2)"}
      </button>
      {showMainDiagram && (
        <div className="mt-2 mx-auto max-w-xl rounded-lg border border-white/50 bg-white/60 p-4">
          <div className="text-[11px] text-slate-600 space-y-1">
            <p className="font-semibold text-slate-700">VWAP Pullback Trend Continuation v2</p>
            <p><span className="text-blue-600">1H Filter:</span> Price {'>'} 1H EMA 200 (long) / {'<'} (short)</p>
            <p><span className="text-blue-600">15m Trend:</span> EMA 9 {'>'} 20 {'>'} 50 + Price {'>'} VWAP</p>
            <p><span className="text-blue-600">Pullback:</span> Price dips to EMA20/VWAP zone, volume dries up</p>
            <p><span className="text-blue-600">Entry:</span> Rejection candle + volume increase + EMA9 holds</p>
            <p><span className="text-emerald-600">SL:</span> Below pullback swing + 0.2% buffer</p>
            <p><span className="text-emerald-600">TP:</span> Fixed 2R</p>
          </div>
        </div>
      )}

      {/* Stats row */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <GlassCard className="p-4">
          <div className="flex items-center gap-1.5 text-slate-400 mb-1">
            <Wallet className="size-3" />
            <p className="text-[10px] uppercase tracking-wider">Balance</p>
          </div>
          <p className={cn("text-xl font-bold", account.balance >= account.startBalance ? "text-emerald-600" : "text-red-500")}>
            ${account.balance.toFixed(2)}
          </p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Start</p>
          <p className="text-xl font-bold text-slate-600">${account.startBalance.toFixed(2)}</p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Total PnL</p>
          <p className={cn("text-xl font-bold", totalPnl >= 0 ? "text-emerald-600" : "text-red-500")}>
            {totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(2)}
          </p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Win Rate</p>
          <p className="text-xl font-bold text-slate-700">{closedTrades.length > 0 ? `${winRate.toFixed(1)}%` : "—"}</p>
          <p className="text-[10px] text-slate-400">{wins}W / {closedTrades.length - wins}L</p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Open Trades</p>
          <p className="text-xl font-bold text-slate-700">{openTrades.length}</p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Bot Uptime</p>
          <p className="text-xl font-bold text-slate-700">
            {account.enabled ? fmtDuration(sessionMs) : "Stopped"}
          </p>
          <p className="text-[10px] text-slate-400">
            Total running: {fmtDuration(totalRunMs)}
          </p>
        </GlassCard>
      </div>

      {/* Open trades */}
      <GlassCard className="p-4">
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-medium text-slate-600">Open Paper Trades</p>
          {livePnl?.positions?.length > 0 && (
            <span className={cn(
              "text-[11px] font-semibold",
              livePnl.totalUnrealized >= 0 ? "text-emerald-600" : "text-red-500",
            )}>
              Unrealized: {livePnl.totalUnrealized >= 0 ? "+" : "−"}${Math.abs(livePnl.totalUnrealized).toFixed(2)}
            </span>
          )}
        </div>
        {openTrades.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">No open trades — waiting for signals…</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left">
                  <th className="pb-1 pr-3">Coin</th>
                  <th className="pb-1 pr-3">Side</th>
                  <th className="pb-1 pr-3">Entry</th>
                  <th className="pb-1 pr-3">Fib</th>
                  <th className="pb-1 pr-3">Fired (PHT)</th>
                  <th className="pb-1 pr-3">Delay</th>
                  <th className="pb-1 pr-3">Now</th>
                  <th className="pb-1 pr-3">Live PnL</th>
                  <th className="pb-1 pr-3">SL</th>
                  <th className="pb-1 pr-3">TP (2R)</th>
                  <th className="pb-1 pr-3">R</th>
                  <th className="pb-1"></th>
                </tr>
              </thead>
              <tbody>
                {openTrades.map((t: any) => (
                  <tr key={t._id} className="border-t border-white/40">
                    <td className="py-1.5 pr-3 font-semibold text-slate-700">{t.coin}</td>
                    <td className="py-1.5 pr-3">
                      <span className={cn(
                        "inline-flex items-center gap-0.5 font-medium px-1.5 rounded",
                        t.type === "LONG" ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                      )}>
                        {t.type === "LONG" ? <TrendingUp className="size-2.5" /> : <TrendingDown className="size-2.5" />}
                        {t.type}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3">${t.entryPrice.toLocaleString()}</td>
                    <td className="py-1.5 pr-3 text-violet-600 text-[10px] font-medium">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                    <td className="py-1.5 pr-3 text-slate-500 text-[10px]">
                      {t.signalTime != null ? phtOf(t.signalTime) : "—"}
                    </td>
                    <td className="py-1.5 pr-3">
                      {(() => {
                        const d = delayOf(t);
                        if (d === null) return <span className="text-slate-300 text-[10px]">—</span>;
                        return (
                          <span className={cn(
                            "px-1.5 rounded font-medium",
                            d === "0m" ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700",
                          )}>
                            {d}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-1.5 pr-3 font-medium">
                      {pnlFor(t._id)?.currentPrice
                        ? `$${pnlFor(t._id).currentPrice.toLocaleString()}`
                        : <span className="text-slate-300">…</span>}
                    </td>
                    <td className="py-1.5 pr-3">
                      {(() => {
                        const p = pnlFor(t._id);
                        if (!p) return <span className="text-slate-300">…</span>;
                        return (
                          <span className={cn(
                            "inline-flex items-center gap-1 font-semibold px-1.5 rounded",
                            p.winning ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                          )}>
                            {p.winning ? <TrendingUp className="size-2.5" /> : <TrendingDown className="size-2.5" />}
                            {p.winning ? "WINNING" : "LOSING"} {p.pnlUsd >= 0 ? "+" : "−"}${Math.abs(p.pnlUsd).toFixed(2)}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-1.5 pr-3">
                      <span className="text-red-500" title="Pullback swing + 0.2% buffer">${t.slPrice.toLocaleString()}</span>
                    </td>
                    <td className="py-1.5 pr-3 text-emerald-600" title="Fixed 2R take-profit">${t.tpPrice.toLocaleString()}</td>
                    <td className="py-1.5">
                      {(() => {
                        const p = pnlFor(t._id);
                        if (!p || !p.currentPrice) return <span className="text-slate-300 text-[10px]">…</span>;
                        const risk = Math.abs(t.entryPrice - t.slPrice);
                        const r = ((p.currentPrice - t.entryPrice) * (t.type === "LONG" ? 1 : -1)) / risk;
                        return (
                          <span className={cn(
                            "text-[10px] font-semibold px-1.5 rounded",
                            r >= 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                          )}>
                            {r >= 0 ? "+" : "−"}{Math.abs(r).toFixed(1)}R
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-1.5">
                      <Button
                        size="sm"
                        variant="destructive"
                        className="h-6 px-2 text-[10px]"
                        disabled={closing === t._id}
                        onClick={async () => {
                          setClosing(t._id);
                          try { await closeManual({ tradeId: t._id }); } catch {}
                          setClosing(null);
                        }}
                      >
                        {closing === t._id ? <Loader2 className="size-2.5 animate-spin" /> : <Square className="size-2.5" />}
                        Close
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* Closed trades */}
      <GlassCard className="p-4">
        {/* ── DEEP STATS ── */}
        {closedTrades.length > 0 && <DeepStats trades={closedTrades} runMs={totalRunMs} balance={account.balance} startBalance={account.startBalance} />}

        <p className="text-xs font-medium text-slate-600 mb-2">Closed Paper Trades ({closedTrades.length})</p>
        {closedTrades.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">No closed trades yet.</p>
        ) : (
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left sticky top-0 bg-white/70 backdrop-blur">
                  <th className="pb-1 pr-3">Coin</th>
                  <th className="pb-1 pr-3">Side</th>
                  <th className="pb-1 pr-3">Entry</th>
                  <th className="pb-1 pr-3">Fib</th>
                  <th className="pb-1 pr-3">Fired (PHT)</th>
                  <th className="pb-1 pr-3">Delay</th>
                  <th className="pb-1 pr-3">Exit</th>
                  <th className="pb-1 pr-3">Reason</th>
                  <th className="pb-1 pr-3">PnL %</th>
                  <th className="pb-1">PnL $</th>
                </tr>
              </thead>
              <tbody>
                {closedTrades.map((t: any) => (
                  <tr key={t._id} className="border-t border-white/40">
                    <td className="py-1.5 pr-3 font-semibold text-slate-700">{t.coin}</td>
                    <td className="py-1.5 pr-3 text-slate-500">{t.type}</td>
                    <td className="py-1.5 pr-3">${t.entryPrice.toLocaleString()}</td>
                    <td className="py-1.5 pr-3 text-violet-600 text-[10px] font-medium">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                    <td className="py-1.5 pr-3 text-slate-500 text-[10px]">
                      {t.signalTime != null ? phtOf(t.signalTime) : "—"}
                    </td>
                    <td className="py-1.5 pr-3 text-slate-500">{delayOf(t) ?? "—"}</td>
                    <td className="py-1.5 pr-3">${t.exitPrice?.toLocaleString()}</td>
                    <td className="py-1.5 pr-3">
                      <span className={cn(
                        "px-1.5 rounded",
                        t.reason === "Take Profit" ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                      )}>
                        {t.reason}
                      </span>
                    </td>
                    <td className={cn("py-1.5 pr-3 font-medium", (t.pnlPercent ?? 0) >= 0 ? "text-emerald-600" : "text-red-500")}>
                      {(t.pnlPercent ?? 0) >= 0 ? "+" : ""}{(t.pnlPercent ?? 0).toFixed(1)}%
                    </td>
                    <td className={cn("py-1.5 font-medium", (t.pnlUsd ?? 0) >= 0 ? "text-emerald-600" : "text-red-500")}>
                      {(t.pnlUsd ?? 0) >= 0 ? "+" : ""}${(t.pnlUsd ?? 0).toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      <FibonacciBookPanel />
      <VolumeSpikePanel />
      <ScalperBookPanel />
      <SessionSpikeBookPanel />
    </div>
  );
}

/* ─── Fibonacci Book: Fibonacci Retracement Pullback (fib-v1) ─── */

function FibonacciBookPanel() {
  const acc = useQuery(api.fibQueries.getFibAccount);
  const trades = useQuery(api.fibQueries.getFibTrades);
  const setFibEnabled = useMutation(api.fibQueries.setFibEnabled);
  const refillFibBalance = useMutation(api.fibQueries.refillFibBalance);
  const fibPnl = useAction(api.fibQueries.getFibOpenPnl);
  const closeManual = useAction(api.paperTrading.closeTradeManual);
  const [fibLive, setFibLive] = useState<any>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [showDiagram, setShowDiagram] = useState(false);

  // Poll fib live PnL every 2 min when there are open positions
  useEffect(() => {
    const hasOpen = (trades ?? []).some((t: any) => t.status === "open");
    if (!hasOpen) { setFibLive(null); return; }
    let active = true;
    const poll = async () => {
      try {
        const data = await fibPnl({});
        if (active) setFibLive(data);
      } catch {}
    };
    if (!document.hidden) void poll();
    const id = setInterval(() => { if (!document.hidden) void poll(); }, 120_000);
    return () => { active = false; clearInterval(id); };
  }, [trades, fibPnl]);

  const open = (trades ?? []).filter((t: any) => t.status === "open");
  const closed = (trades ?? []).filter((t: any) => t.status === "closed");
  const wins = closed.filter((t: any) => (t.pnlUsd ?? 0) > 0).length;
  const totalPnl = closed.reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);
  const ret = acc ? ((acc.balance - acc.startBalance) / acc.startBalance) * 100 : 0;

  return (
    <GlassCard className="p-4">
      <div className="flex items-center justify-between mb-2">
        <div>
          <p className="text-xs font-medium text-slate-600">
            Fibonacci Book — <span className="text-slate-400">(fib-v1 · fib pullback + 4H MACD)</span>
          </p>
          <p className="text-[10px] text-slate-400">
            Entry at fib 38.2%/50%/61.8% · rejection candle · TP ratchet 2R→8R · SL below swing + 0.2%
          </p>
        </div>
        <div className="flex gap-1">
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-[11px]"
            onClick={() => refillFibBalance({})}
            title="Reset fib balance to $150, keep trade history"
          >
            <DollarSign className="w-3 h-3 mr-1" /> Refill
          </Button>
          <Button
            size="sm"
            variant={acc?.enabled ? "destructive" : "default"}
            className="h-7 text-[11px]"
            onClick={() => setFibEnabled({ enabled: !acc?.enabled })}
          >
            {acc?.enabled ? <Square className="w-3 h-3 mr-1" /> : <Play className="w-3 h-3 mr-1" />}
            {acc?.enabled ? "Pause" : "Run"}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-2 mb-3">
        <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
          <p className="text-[9px] text-slate-400 uppercase">Balance</p>
          <p className={cn("text-sm font-bold", (acc?.balance ?? 0) >= (acc?.startBalance ?? 1) ? "text-emerald-600" : "text-red-500")}>
            ${acc?.balance?.toFixed(2) ?? "—"}
          </p>
        </div>
        <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
          <p className="text-[9px] text-slate-400 uppercase">Return</p>
          <p className={cn("text-sm font-bold", ret >= 0 ? "text-emerald-600" : "text-red-500")}>
            {ret >= 0 ? "+" : ""}{ret.toFixed(1)}%
          </p>
        </div>
        <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
          <p className="text-[9px] text-slate-400 uppercase">Open</p>
          <p className="text-sm font-bold text-slate-700">{open.length}</p>
        </div>
        <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
          <p className="text-[9px] text-slate-400 uppercase">W / L</p>
          <p className="text-sm font-bold text-slate-700">{wins} / {closed.length - wins}</p>
        </div>
      </div>

      {closed.length > 0 && (
        <p className="text-[10px] text-slate-400 mb-2">
          Realized PnL: <span className={cn("font-semibold", totalPnl >= 0 ? "text-emerald-600" : "text-red-500")}>
            {totalPnl >= 0 ? "+" : "−"}${Math.abs(totalPnl).toFixed(2)}
          </span>
          {acc?.lastScanResult ? <span className="ml-2">· last scan: {acc.lastScanResult}</span> : null}
        </p>
      )}

      {/* ── Open Positions ── */}
      {open.length > 0 && (
        <>
          <p className="text-xs font-medium text-slate-600 mb-1">Open Positions ({open.length})</p>
          <div className="overflow-x-auto mb-3">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left">
                  <th className="pb-1 pr-2">Coin</th>
                  <th className="pb-1 pr-2">Side</th>
                  <th className="pb-1 pr-2">Entry</th>
                  <th className="pb-1 pr-2">Current</th>
                  <th className="pb-1 pr-2">SL</th>
                  <th className="pb-1 pr-2">TP (8R)</th>
                  <th className="pb-1 pr-2">Fib</th>
                  <th className="pb-1 pr-2">Fired (PHT)</th>
                  <th className="pb-1 pr-2">Delay</th>
                  <th className="pb-1 pr-2">Hold</th>
                  <th className="pb-1 pr-2">Status</th>
                  <th className="pb-1"></th>
                </tr>
              </thead>
              <tbody>
                {open.map((t: any) => {
                  const holdMs = Date.now() - t.entryTime;
                  const live = fibLive?.positions?.find((p: any) => p.id === t._id);
                  const pnlUsd = live?.pnlUsd ?? 0;
                  const winning = live?.winning ?? false;
                  return (
                    <tr key={t._id} className="border-t border-white/40">
                      <td className="py-1.5 pr-2 font-semibold text-slate-700">{t.coin}
                        <span className={cn(
                          "ml-1.5 px-1 py-0.5 rounded text-[9px] font-bold",
                          winning ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                        )}>
                          {winning ? "WINNING" : "LOSING"} {pnlUsd >= 0 ? "+" : "−"}${Math.abs(pnlUsd).toFixed(2)}
                        </span>
                      </td>
                      <td className={cn("py-1.5 pr-2 font-medium", t.type === "LONG" ? "text-emerald-600" : "text-red-500")}>{t.type}</td>
                      <td className="py-1.5 pr-2">${t.entryPrice.toPrecision(6)}</td>
                      <td className="py-1.5 pr-2 font-medium">{live?.currentPrice ? `$${live.currentPrice.toPrecision(6)}` : "—"}</td>
                      <td className="py-1.5 pr-2 text-red-500">${t.slPrice.toPrecision(6)}</td>
                      <td className="py-1.5 pr-2 text-emerald-600">${t.tpPrice.toPrecision(6)}</td>
                      <td className="py-1.5 pr-2 text-violet-600 text-[10px] font-medium">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{t.signalTime ? phtOf(t.signalTime) : "—"}</td>
                      <td className="py-1.5 pr-2 text-[10px]">{delayOf(t) ?? "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{fmtDuration(holdMs)}</td>
                      <td className="py-1.5 text-[10px]">
                        <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 animate-pulse">OPEN</span>
                      </td>
                      <td className="py-1.5">
                        <Button
                          size="sm"
                          variant="destructive"
                          className="h-6 px-2 text-[10px]"
                          disabled={closing === t._id}
                          onClick={async () => {
                            setClosing(t._id);
                            try { await closeManual({ tradeId: t._id }); } catch {}
                            setClosing(null);
                          }}
                        >
                          {closing === t._id ? <Loader2 className="size-2.5 animate-spin" /> : <Square className="size-2.5" />}
                          Close
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {open.length === 0 && (
        <p className="text-[11px] text-slate-400 py-2 text-center">No fibonacci positions open — scanning for fib pullbacks.</p>
      )}

      {/* ── Closed Trades ── */}
      {closed.length > 0 && (
        <>
          <p className="text-xs font-medium text-slate-600 mb-1">Closed Trades ({closed.length})</p>
          <div className="overflow-x-auto max-h-60 overflow-y-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left sticky top-0 bg-white/70 backdrop-blur">
                  <th className="pb-1 pr-2">Coin</th>
                  <th className="pb-1 pr-2">Side</th>
                  <th className="pb-1 pr-2">Entry</th>
                  <th className="pb-1 pr-2">Fib</th>
                  <th className="pb-1 pr-2">Fired (PHT)</th>
                  <th className="pb-1 pr-2">Delay</th>
                  <th className="pb-1 pr-2">Exit</th>
                  <th className="pb-1 pr-2">Reason</th>
                  <th className="pb-1 pr-2">Hold</th>
                  <th className="pb-1">PnL</th>
                </tr>
              </thead>
              <tbody>
                {closed.map((t: any) => {
                  const holdMs = (t.exitTime ?? Date.now()) - t.entryTime;
                  return (
                    <tr key={t._id} className={cn("border-t border-white/40", (t.pnlUsd ?? 0) >= 0 ? "bg-emerald-50/30" : "bg-red-50/30")}>
                      <td className="py-1.5 pr-2">
                        <span className="font-semibold text-slate-700">{t.coin}</span>
                        <span className={cn(
                          "ml-1.5 px-1 py-0.5 rounded text-[9px] font-bold",
                          (t.pnlUsd ?? 0) >= 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                        )}>
                          {(t.pnlUsd ?? 0) >= 0 ? "WIN" : "LOSS"}
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 text-slate-500">{t.type}</td>
                      <td className="py-1.5 pr-2">${t.entryPrice?.toPrecision(6)}</td>
                      <td className="py-1.5 pr-2 text-violet-600 text-[10px]">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{t.signalTime ? phtOf(t.signalTime) : "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500">{delayOf(t) ?? "—"}</td>
                      <td className="py-1.5 pr-2">${t.exitPrice?.toPrecision(6)}</td>
                      <td className="py-1.5 pr-2">
                        <span className={cn(
                          "px-1.5 rounded text-[10px]",
                          (t.reason ?? "").includes("Take Profit") || (t.reason ?? "").includes("Ratchet")
                            ? "bg-emerald-100 text-emerald-700"
                            : "bg-red-100 text-red-600",
                        )}>
                          {t.reason}
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{fmtDuration(holdMs)}</td>
                      <td className={cn("py-1.5 font-medium", (t.pnlUsd ?? 0) >= 0 ? "text-emerald-600" : "text-red-500")}>
                        {(t.pnlUsd ?? 0) >= 0 ? "+" : "−"}${Math.abs(t.pnlUsd ?? 0).toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      <button
        className="mt-3 text-[11px] font-medium text-blue-600 hover:text-blue-700"
        onClick={() => setShowDiagram((s) => !s)}
      >
        {showDiagram ? "▾ Hide entry diagram" : "▸ How it enters (diagram)"}
      </button>
      {showDiagram && (
        <div className="mt-2 mx-auto max-w-xl rounded-lg border border-white/50 bg-white/60 p-2">
          <img
            src="/fibonacci-strategy.svg"
            alt="Fibonacci Retracement Pullback entry diagram — long and short"
            className="w-full rounded-md"
          />
        </div>
      )}
    </GlassCard>
  );
}

/* ─── Volume Spike Book: volume spike + direction (vol-spike-v1) ─── */

function VolumeSpikePanel() {
  const [showDiagram, setShowDiagram] = useState(false);
  const acc = useQuery(api.paperTrading.getVolumeSpikeAccount);
  const trades = useQuery(api.paperTrading.getVolumeSpikeTrades);
  const setEnabled = useMutation(api.paperTrading.setVolumeSpikeEnabled);
  const updatePairs = useMutation(api.paperTrading.updateVolumeSpikePairs);
  const refillBalance = useMutation(api.paperTrading.refillVolumeSpikeBalance);
  const vsPnl = useAction(api.paperTrading.getVolumeSpikeOpenPnl);
  const [livePnl, setLivePnl] = useState<any>(null);
  const [selectedPairs, setSelectedPairs] = useState<string[]>(BOOK);
  const pairsSynced = useRef(false);

  // Sync pairs from DB on first load
  useEffect(() => {
    if (!pairsSynced.current && acc?.pairs) {
      const valid = (acc.pairs as string[]).filter((p) => BOOK.includes(p));
      if (valid.length > 0) setSelectedPairs(valid);
      pairsSynced.current = true;
    }
  }, [acc?.pairs]);

  const handleTogglePair = async (pair: string) => {
    const next = selectedPairs.includes(pair)
      ? selectedPairs.length > 1
        ? selectedPairs.filter((p) => p !== pair)
        : selectedPairs
      : [...selectedPairs, pair];
    setSelectedPairs(next);
    await updatePairs({ pairs: next });
  };

  const open = (trades ?? []).filter((t: any) => t.status === "open" && t.book === "volume-spike");
  const closed = (trades ?? []).filter((t: any) => t.status === "closed" && t.book === "volume-spike");
  const wins = closed.filter((t: any) => (t.pnlUsd ?? 0) > 0).length;
  const winRate = closed.length > 0 ? (wins / closed.length) * 100 : 0;
  const totalPnl = closed.reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);
  const ret = acc ? ((acc.balance - acc.startBalance) / acc.startBalance) * 100 : 0;
  const sessionMs = acc?.enabled && acc?.enabledSince ? Date.now() - acc.enabledSince : 0;
  const totalRunMs = (acc?.totalEnabledMs ?? 0) + sessionMs;

  const pnlFor = (id: string) => livePnl?.positions?.find((p: any) => p.id === id);

  // Poll live PnL every 10s
  useEffect(() => {
    const hasOpen = open.length > 0;
    if (!hasOpen) { setLivePnl(null); return; }
    let active = true;
    const poll = async () => { try { const d = await vsPnl({}); if (active) setLivePnl(d); } catch {} };
    if (!document.hidden) void poll();
    const id = setInterval(() => { if (!document.hidden) void poll(); }, 120_000);
    return () => { active = false; clearInterval(id); };
  }, [open.length, vsPnl]);

  return (
    <GlassCard className="p-4">
      {/* Header */}
      <div className="flex items-center justify-between mb-2">
        <div>
          <p className="text-xs font-medium text-slate-600">
            Volume Spike Book — <span className="text-slate-400">(vol-spike-v1 · 2× volume + direction)</span>
          </p>
          <p className="text-[10px] text-slate-400">
            Volume ≥ 2× 20-SMA · bullish/bearish close · TP 1.5R · SL 0.1% beyond bar
          </p>
        </div>
        <div className="flex gap-1">
          <Button size="sm" variant="outline" className="h-7 text-[11px]"
            onClick={() => refillBalance({})} title="Reset balance to $150, keep history">
            <DollarSign className="w-3 h-3 mr-1" /> Refill
          </Button>
          <Button size="sm" variant={acc?.enabled ? "destructive" : "default"} className="h-7 text-[11px]"
            onClick={() => setEnabled({ enabled: !acc?.enabled })}>
            {acc?.enabled ? <Square className="w-3 h-3 mr-1" /> : <Play className="w-3 h-3 mr-1" />}
            {acc?.enabled ? "Pause" : "Run"}
          </Button>
        </div>
      </div>

      {/* Entry diagram */}
      <button
        className="mb-2 text-[11px] font-medium text-blue-600 hover:text-blue-700"
        onClick={() => setShowDiagram((s) => !s)}
      >
        {showDiagram ? "▾ Hide entry diagram" : "▸ How it enters (diagram)"}
      </button>
      {showDiagram && (
        <div className="mb-2 mx-auto max-w-xl rounded-lg border border-white/50 bg-white/60 p-2">
          <img src="/volume-spike-strategy.svg" alt="Volume spike entry diagram" className="w-full rounded-md" />
        </div>
      )}
      {/* Stats row — matches main book */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-3">
        <GlassCard className="p-3">
          <div className="flex items-center gap-1.5 text-slate-400 mb-1">
            <Wallet className="size-3" />
            <p className="text-[10px] uppercase tracking-wider">Balance</p>
          </div>
          <p className={cn("text-xl font-bold", (acc?.balance ?? 0) >= (acc?.startBalance ?? 1) ? "text-emerald-600" : "text-red-500")}>
            ${acc?.balance?.toFixed(2) ?? "—"}
          </p>
        </GlassCard>
        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Start</p>
          <p className="text-xl font-bold text-slate-600">${acc?.startBalance?.toFixed(2) ?? "—"}</p>
        </GlassCard>
        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Total PnL</p>
          <p className={cn("text-xl font-bold", totalPnl >= 0 ? "text-emerald-600" : "text-red-500")}>
            {totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(2)}
          </p>
        </GlassCard>
        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Win Rate</p>
          <p className="text-xl font-bold text-slate-700">{closed.length > 0 ? `${winRate.toFixed(1)}%` : "—"}</p>
          <p className="text-[10px] text-slate-400">{wins}W / {closed.length - wins}L</p>
        </GlassCard>
        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Bot Uptime</p>
          <p className="text-xl font-bold text-slate-700">{acc?.enabled ? fmtDuration(sessionMs) : "Stopped"}</p>
          <p className="text-[10px] text-slate-400">Total: {fmtDuration(totalRunMs)}</p>
        </GlassCard>
      </div>

      {/* Scanning pairs — toggle buttons */}
      <GlassCard className="p-3 mb-3">
        <div className="flex items-center justify-between mb-2">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider">Scanning ({selectedPairs.length} pairs)</p>
          {acc?.lastScanResult && (
            <p className="text-[10px] text-slate-400">Last: {acc.lastScanResult} · {acc.lastScanTime ? phtOf(acc.lastScanTime) : "—"}</p>
          )}
        </div>
        <div className="flex flex-wrap gap-1">
          {BOOK.map((pair) => (
            <button
              key={pair}
              disabled={acc?.enabled}
              onClick={() => handleTogglePair(pair)}
              className={cn(
                "text-[10px] font-medium px-2 py-1 rounded-md transition-all",
                selectedPairs.includes(pair)
                  ? "bg-blue-500 text-white shadow-sm"
                  : "bg-white/40 text-slate-400 hover:text-slate-500 border border-white/50",
                acc?.enabled && "opacity-60 cursor-not-allowed",
              )}
            >
              {pair}
            </button>
          ))}
        </div>
      </GlassCard>

      {/* Open trades — full detail like main book */}
      <GlassCard className="p-4 mb-3">
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-medium text-slate-600">Open Paper Trades</p>
          {livePnl?.positions?.length > 0 && (
            <span className={cn("text-[11px] font-semibold", livePnl.totalUnrealized >= 0 ? "text-emerald-600" : "text-red-500")}>
              Unrealized: {livePnl.totalUnrealized >= 0 ? "+" : "−"}${Math.abs(livePnl.totalUnrealized).toFixed(2)}
            </span>
          )}
        </div>
        {open.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">No open trades — scanning for volume spikes…</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left">
                  <th className="pb-1 pr-3">Coin</th>
                  <th className="pb-1 pr-3">Side</th>
                  <th className="pb-1 pr-3">Entry</th>
                  <th className="pb-1 pr-3">Fired (PHT)</th>
                  <th className="pb-1 pr-3">Delay</th>
                  <th className="pb-1 pr-3">Now</th>
                  <th className="pb-1 pr-3">Live PnL</th>
                  <th className="pb-1 pr-3">SL</th>
                  <th className="pb-1 pr-3">TP (1.5R)</th>
                  <th className="pb-1 pr-3">Fib</th>
                  <th className="pb-1">R</th>
                </tr>
              </thead>
              <tbody>
                {open.map((t: any) => {
                  const p = pnlFor(t._id);
                  const risk = Math.abs(t.entryPrice - t.slPrice);
                  const r = p?.currentPrice ? ((p.currentPrice - t.entryPrice) * (t.type === "LONG" ? 1 : -1)) / risk : 0;
                  return (
                    <tr key={t._id} className="border-t border-white/40">
                      <td className="py-1.5 pr-3 font-semibold text-slate-700">{t.coin}</td>
                      <td className="py-1.5 pr-3">
                        <span className={cn("inline-flex items-center gap-0.5 font-medium px-1.5 rounded",
                          t.type === "LONG" ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600")}>
                          {t.type === "LONG" ? <TrendingUp className="size-2.5" /> : <TrendingDown className="size-2.5" />}
                          {t.type}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3">${t.entryPrice.toLocaleString()}</td>
                      <td className="py-1.5 pr-3 text-slate-500 text-[10px]">{t.signalTime ? phtOf(t.signalTime) : "—"}</td>
                      <td className="py-1.5 pr-3">
                        {(() => {
                          const d = delayOf(t);
                          if (d === null) return <span className="text-slate-300 text-[10px]">—</span>;
                          return (<span className={cn("px-1.5 rounded font-medium", d === "0m" ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700")}>{d}</span>);
                        })()}
                      </td>
                      <td className="py-1.5 pr-3 font-medium">
                        {p?.currentPrice ? `$${p.currentPrice.toLocaleString()}` : <span className="text-slate-300">…</span>}
                      </td>
                      <td className="py-1.5 pr-3">
                        {p ? (
                          <span className={cn("inline-flex items-center gap-1 font-semibold px-1.5 rounded",
                            p.winning ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600")}>
                            {p.winning ? <TrendingUp className="size-2.5" /> : <TrendingDown className="size-2.5" />}
                            {p.winning ? "WINNING" : "LOSING"} {p.pnlUsd >= 0 ? "+" : "−"}${Math.abs(p.pnlUsd).toFixed(2)}
                          </span>
                        ) : <span className="text-slate-300">…</span>}
                      </td>
                      <td className="py-1.5 pr-3"><span className="text-red-500">${t.slPrice.toLocaleString()}</span></td>
                      <td className="py-1.5 pr-3 text-emerald-600">${t.tpPrice.toLocaleString()}</td>
                      <td className="py-1.5 pr-3 text-violet-600 text-[10px] font-medium">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                      <td className="py-1.5">
                        <span className={cn("text-[10px] font-semibold px-1.5 rounded", r >= 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600")}>
                          {r >= 0 ? "+" : "−"}{Math.abs(r).toFixed(1)}R
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* Closed trades — full detail like main book */}
      <GlassCard className="p-4">
        {closed.length > 0 && <DeepStats trades={closed} runMs={totalRunMs} balance={acc?.balance ?? 150} startBalance={acc?.startBalance ?? 150} />}
        <p className="text-xs font-medium text-slate-600 mb-2">Closed Paper Trades ({closed.length})</p>
        {closed.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">No closed trades yet.</p>
        ) : (
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left sticky top-0 bg-white/70 backdrop-blur">
                  <th className="pb-1 pr-3">Coin</th>
                  <th className="pb-1 pr-3">Side</th>
                  <th className="pb-1 pr-3">Entry</th>
                  <th className="pb-1 pr-3">Fib</th>
                  <th className="pb-1 pr-3">Fired (PHT)</th>
                  <th className="pb-1 pr-3">Delay</th>
                  <th className="pb-1 pr-3">Exit</th>
                  <th className="pb-1 pr-3">Reason</th>
                  <th className="pb-1 pr-3">Hold</th>
                  <th className="pb-1 pr-3">PnL %</th>
                  <th className="pb-1">PnL $</th>
                </tr>
              </thead>
              <tbody>
                {closed.map((t: any) => {
                  const holdMs = (t.exitTime ?? Date.now()) - t.entryTime;
                  return (
                    <tr key={t._id} className="border-t border-white/40">
                      <td className="py-1.5 pr-3 font-semibold text-slate-700">{t.coin}</td>
                      <td className="py-1.5 pr-3 text-slate-500">{t.type}</td>
                      <td className="py-1.5 pr-3">${t.entryPrice?.toLocaleString()}</td>
                      <td className="py-1.5 pr-3 text-violet-600 text-[10px] font-medium">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                      <td className="py-1.5 pr-3 text-slate-500 text-[10px]">{t.signalTime ? phtOf(t.signalTime) : "—"}</td>
                      <td className="py-1.5 pr-3 text-slate-500">{delayOf(t) ?? "—"}</td>
                      <td className="py-1.5 pr-3">${t.exitPrice?.toLocaleString()}</td>
                      <td className="py-1.5 pr-3">
                        <span className={cn("px-1.5 rounded",
                          (t.reason ?? "").includes("Take Profit") ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600")}>
                          {t.reason}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3 text-slate-500">{fmtDuration(holdMs)}</td>
                      <td className={cn("py-1.5 pr-3 font-medium", (t.pnlPercent ?? 0) >= 0 ? "text-emerald-600" : "text-red-500")}>
                        {(t.pnlPercent ?? 0) >= 0 ? "+" : ""}{(t.pnlPercent ?? 0).toFixed(1)}%
                      </td>
                      <td className={cn("py-1.5 font-medium", (t.pnlUsd ?? 0) >= 0 ? "text-emerald-600" : "text-red-500")}>
                        {(t.pnlUsd ?? 0) >= 0 ? "+" : ""}${(t.pnlUsd ?? 0).toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
    </GlassCard>
  );
}

/* ─── Pending Signals: tracked for audit, expires after 4h ─── */

function PendingSignals({ pending, directions }: { pending?: Record<string, number>; directions?: Record<string, string> }) {
  const [, setClock] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClock((c) => c + 1), 15_000);
    return () => clearInterval(id);
  }, []);

  const entries = Object.entries(pending ?? {});
  const fmtAge = (ms: number) => {
    if (ms <= 0) return "0m";
    const m = Math.round(ms / 60_000);
    return m < 60 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
  };

  return (
    <GlassCard className="p-4">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-medium text-slate-600">Pending Signals</p>
        <span className="text-[10px] text-slate-400">tracked for audit · expires after 4h</span>
      </div>
      {entries.length === 0 ? (
        <p className="text-[11px] text-slate-400 py-3 text-center">No signals waiting — the scanner is watching all book pairs.</p>
      ) : (
        <div className="space-y-2">
          {entries.map(([pair, signalTime]) => {
            const ageMs = Math.max(0, Date.now() - signalTime);
            const pctLeft = Math.max(0, Math.min(100, ((PENDING_TTL_MS - ageMs) / PENDING_TTL_MS) * 100));
            const stale = ageMs >= PENDING_TTL_MS * 0.75;
            return (
              <div key={pair} className="rounded-lg border border-white/50 bg-white/40 px-3 py-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-slate-700">{pair}</span>
                  <span className={cn("text-[10px] font-bold px-1.5 py-0.5 rounded", directions?.[pair]==="LONG" ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700")}>
                    {directions?.[pair] ?? "?"}
                  </span>
                  <span className={cn("font-medium", stale ? "text-red-500" : "text-amber-600")}>
                    waiting {fmtAge(ageMs)}{stale ? " · near expiry" : ""}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span>signal fired {phtOf(signalTime)} PHT</span>
                  <span>{fmtAge(Math.max(0, PENDING_TTL_MS - ageMs))} left in TTL</span>
                </div>
                <div className="mt-1.5 h-1 w-full rounded-full bg-white/60 overflow-hidden">
                  <div
                    className={cn("h-full rounded-full transition-all", stale ? "bg-red-400" : "bg-amber-400")}
                    style={{ width: `${pctLeft}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </GlassCard>
  );
}

/* ─── Deep Stats: full performance analytics from realized trades ─── */

function DeepStats({
  trades,
  runMs,
  balance,
  startBalance,
}: {
  trades: any[];
  runMs: number;
  balance: number;
  startBalance: number;
}) {
  const sorted = [...trades].sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0));

  const wins = sorted.filter((t) => (t.pnlUsd ?? 0) > 0);
  const losses = sorted.filter((t) => (t.pnlUsd ?? 0) <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;
  const expectancy = sorted.length ? sorted.reduce((s, t) => s + t.pnlUsd, 0) / sorted.length : 0;
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? -grossLoss / losses.length : 0;

  // R multiples: price move ÷ SL distance (exact per stored slPrice)
  const rOf = (t: any) => {
    const risk = Math.abs(t.entryPrice - t.slPrice);
    if (!risk || t.exitPrice == null) return 0;
    return ((t.exitPrice - t.entryPrice) * (t.type === "LONG" ? 1 : -1)) / risk;
  };
  const rs = sorted.map(rOf);
  const totalR = rs.reduce((s, r) => s + r, 0);
  const avgR = sorted.length ? totalR / sorted.length : 0;

  // Streaks (chronological)
  let maxWStreak = 0, maxLStreak = 0, w = 0, l = 0;
  for (const t of sorted) {
    if ((t.pnlUsd ?? 0) > 0) { w++; l = 0; maxWStreak = Math.max(maxWStreak, w); }
    else { l++; w = 0; maxLStreak = Math.max(maxLStreak, l); }
  }

  // Max drawdown from the realized equity curve
  let eq = startBalance, peak = startBalance, maxDDPct = 0;
  for (const t of sorted) {
    eq += t.pnlUsd ?? 0;
    peak = Math.max(peak, eq);
    if (peak > 0) maxDDPct = Math.max(maxDDPct, ((peak - eq) / peak) * 100);
  }

  // Sides
  const longs = sorted.filter((t) => t.type === "LONG");
  const shorts = sorted.filter((t) => t.type === "SHORT");
  const sideStat = (arr: any[]) => ({
    n: arr.length,
    wr: arr.length ? (arr.filter((t) => (t.pnlUsd ?? 0) > 0).length / arr.length) * 100 : 0,
    pnl: arr.reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
  });
  const L = sideStat(longs), S = sideStat(shorts);

  // Per-pair
  const pairsMap = new Map<string, any[]>();
  for (const t of sorted) pairsMap.set(t.coin, [...(pairsMap.get(t.coin) ?? []), t]);

  // Activity & hold time
  const days = runMs > 0 ? runMs / 86_400_000 : 0;
  const tradesPerDay = days >= 1 ? sorted.length / days : sorted.length; // before day 1 show raw count
  const avgHoldMin = sorted.length
    ? sorted.reduce((s, t) => s + Math.max(0, (t.exitTime ?? 0) - t.entryTime), 0) / sorted.length / 60_000
    : 0;
  const fmtHold = (min: number) => (min >= 60 ? `${(min / 60).toFixed(1)}h` : `${min.toFixed(0)}m`);

  const cell = "py-1 pr-4";
  const val = "font-semibold text-slate-700";

  return (
    <div className="mt-3 pt-3 border-t border-white/40">
      <p className="text-xs font-medium text-slate-600 mb-2">Performance Deep Stats</p>
      <div className="grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-2 text-[11px]">
        <div><span className="text-slate-400">Profit factor:</span> <span className={val}>{pf === Infinity ? "∞" : pf.toFixed(2)}</span></div>
        <div><span className="text-slate-400">Expectancy:</span> <span className={cn(val, expectancy >= 0 ? "text-emerald-600" : "text-red-500")}>${expectancy >= 0 ? "+" : "−"}{Math.abs(expectancy).toFixed(2)}/trade</span></div>
        <div><span className="text-slate-400">Total R:</span> <span className={cn(val, totalR >= 0 ? "text-emerald-600" : "text-red-500")}>{totalR >= 0 ? "+" : "−"}{Math.abs(totalR).toFixed(1)}R</span></div>
        <div><span className="text-slate-400">Avg R/trade:</span> <span className={val}>{avgR >= 0 ? "+" : "−"}{Math.abs(avgR).toFixed(2)}R</span></div>
        <div><span className="text-slate-400">Avg win:</span> <span className={cn(val, "text-emerald-600")}>+${avgWin.toFixed(2)}</span></div>
        <div><span className="text-slate-400">Avg loss:</span> <span className={cn(val, "text-red-500")}>−${Math.abs(avgLoss).toFixed(2)}</span></div>
        <div><span className="text-slate-400">Max win streak:</span> <span className={val}>{maxWStreak}</span></div>
        <div><span className="text-slate-400">Max loss streak:</span> <span className={val}>{maxLStreak}</span></div>
        <div><span className="text-slate-400">Max drawdown:</span> <span className={cn(val, "text-red-500")}>−{maxDDPct.toFixed(1)}%</span></div>
        <div><span className="text-slate-400">Avg hold:</span> <span className={val}>{fmtHold(avgHoldMin)}</span></div>
        <div><span className="text-slate-400">Trades/day:</span> <span className={val}>{days >= 1 ? tradesPerDay.toFixed(1) : `${sorted.length} in ${days > 0 ? days.toFixed(1) : "<0.1"}d`}</span></div>
        <div><span className="text-slate-400">Return:</span> <span className={cn(val, balance >= startBalance ? "text-emerald-600" : "text-red-500")}>{(((balance - startBalance) / startBalance) * 100).toFixed(1)}%</span></div>
        <div><span className="text-slate-400">LONG:</span> <span className={val}>{L.n} · {L.wr.toFixed(0)}% · {L.pnl >= 0 ? "+" : "−"}${Math.abs(L.pnl).toFixed(2)}</span></div>
        <div><span className="text-slate-400">SHORT:</span> <span className={val}>{S.n} · {S.wr.toFixed(0)}% · {S.pnl >= 0 ? "+" : "−"}${Math.abs(S.pnl).toFixed(2)}</span></div>
      </div>

      {pairsMap.size > 1 && (
        <div className="overflow-x-auto mt-3">
          <table className="w-full text-[11px]">
            <thead>
              <tr className="text-slate-400 text-left">
                <th className="pb-1 pr-3">Coin</th>
                <th className="pb-1 pr-3">Trades</th>
                <th className="pb-1 pr-3">Win %</th>
                <th className="pb-1 pr-3">Avg R</th>
                <th className="pb-1">PnL $</th>
              </tr>
            </thead>
            <tbody>
              {[...pairsMap.entries()].map(([coin, ts]) => {
                const w = ts.filter((t) => (t.pnlUsd ?? 0) > 0).length;
                const pnl = ts.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
                const ar = ts.reduce((s, t) => s + rOf(t), 0) / ts.length;
                return (
                  <tr key={coin} className="border-t border-white/40">
                    <td className="py-1 pr-3 font-semibold text-slate-700">{coin}</td>
                    <td className="py-1 pr-3">{ts.length}</td>
                    <td className="py-1 pr-3">{((w / ts.length) * 100).toFixed(0)}%</td>
                    <td className={cn("py-1 pr-3 font-medium", ar >= 0 ? "text-emerald-600" : "text-red-500")}>{ar >= 0 ? "+" : "−"}{Math.abs(ar).toFixed(2)}R</td>
                    <td className={cn("py-1 font-semibold", pnl >= 0 ? "text-emerald-600" : "text-red-500")}>{pnl >= 0 ? "+" : "−"}${Math.abs(pnl).toFixed(2)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
