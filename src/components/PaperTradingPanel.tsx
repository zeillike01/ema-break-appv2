/**
 * Paper Trading Panel — simulated trades on LIVE MEXC futures data.
 * No real orders are ever placed. Two active books:
 *   - Fibonacci book (fib-v1): fib retracement pullback + 4H MACD
 *   - Layer 2 book (layer2-v1): EMA momentum + order flow
 *
 * The former main book (VWAP pullback v2), the analyzer tabs and the live
 * MEXC engine were removed 2026-09.
 */
import { useState, useEffect } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Play,
  Square,
  DollarSign,
  Loader2,
  Activity,
} from "lucide-react";
import { Layer2Panel } from "@/components/Layer2Panel";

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
  return (
    <div className="space-y-4">
      <GlassCard className="p-4">
        <div className="flex items-center gap-2">
          <Activity className="size-4 text-blue-500" />
          <div>
            <p className="text-sm font-semibold text-slate-700">
              Paper Trading — MEXC Live Data
            </p>
            <p className="text-[10px] text-slate-500">
              Real market prices · simulated orders · no funds at risk · Fibonacci &amp; Layer 2 books
            </p>
          </div>
        </div>
      </GlassCard>

      <FibonacciBookPanel />
      <Layer2Panel />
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

    </GlassCard>
  );
}
