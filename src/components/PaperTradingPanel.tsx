/**
 * Paper Trading Panel — simulated trades on LIVE MEXC futures data.
 * No real orders are ever placed. Starting balance: $300.
 */
import { useState, useEffect, useRef, useCallback } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Play, Square, RotateCcw, Loader2, TrendingUp, TrendingDown, Wallet, Activity } from "lucide-react";

const PAIRS = ["BTC", "HYPE", "SOL", "NEAR", "ONDO"]; // ETH & DOGE out; NEAR + ONDO in from 90d scanner

export function PaperTradingPanel() {
  const account = useQuery(api.paperTrading.getAccount);
  const trades = useQuery(api.paperTrading.getTrades);
  const ensureAccount = useMutation(api.paperTrading.ensureAccount);
  const setEnabled = useMutation(api.paperTrading.setEnabled);
  const resetAccount = useMutation(api.paperTrading.resetAccount);
  const paperScan = useAction(api.paperTrading.paperScan);

  const [scanning, setScanning] = useState(false);
  const [lastScanMsg, setLastScanMsg] = useState("");
  const [selectedPairs, setSelectedPairs] = useState<string[]>(PAIRS);
  const [livePnl, setLivePnl] = useState<any>(null);
  const scanRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const getOpenPnl = useAction(api.paperTrading.getOpenPnl);

  // Re-render every 30s so the uptime timer ticks
  const [, setClock] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClock((c) => c + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  // Poll live prices every 15s so open trades show winning/losing in real time
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const res = await getOpenPnl({});
        if (!cancelled) setLivePnl(res);
      } catch {
        /* keep last known values on transient errors */
      }
    };
    void refresh();
    const id = setInterval(refresh, 15_000);
    return () => { cancelled = true; clearInterval(id); };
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
  // (adaptive: ~5 min regular, every minute while a signal awaits confirmation).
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

  const fmtDuration = (ms: number) => {
    if (ms <= 0) return "—";
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86_400);
    const h = Math.floor((s % 86_400) / 3_600);
    const m = Math.floor((s % 3_600) / 60);
    return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  };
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
            {PAIRS.map((pair) => (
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
              onClick={() => resetAccount({})}
              className="text-xs"
            >
              <RotateCcw className="size-3 mr-1" /> Reset $150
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
                  Live 24/7 (server cron) · ~5 min cadence, every minute while a signal awaits confirmation · {account.totalScans ?? 0} scans done
                </span>
              )}
            </span>
            {lastScanMsg && <span className="truncate max-w-md">{lastScanMsg}</span>}
          </div>
        )}
      </GlassCard>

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
                  <th className="pb-1 pr-3">Now</th>
                  <th className="pb-1 pr-3">Live PnL</th>
                  <th className="pb-1 pr-3">SL</th>
                  <th className="pb-1 pr-3">TP</th>
                  <th className="pb-1">Progress</th>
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
                    <td className="py-1.5 pr-3 text-red-500">${t.slPrice.toLocaleString()}</td>
                    <td className="py-1.5 pr-3 text-emerald-600">${t.tpPrice.toLocaleString()}</td>
                    <td className="py-1.5">
                      {(() => {
                        const p = pnlFor(t._id);
                        if (!p || !p.currentPrice) return <span className="text-slate-300 text-[10px]">…</span>;
                        return <span className="text-[10px] text-slate-500 font-medium">{p.progressPct.toFixed(0)}% to TP</span>;
                      })()}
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
    </div>
  );
}
