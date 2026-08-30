/**
 * DataBookPanel — generic dashboard panel for the data-collection books
 * (book 4: retest-v1, book 5: meanrev-v1).
 * stats row, open positions with live PnL polling, closed trades with
 * WIN/LOSS badges, Refill + Pause/Run controls.
 */
import { useState, useEffect } from "react";
import { useQuery, useMutation, useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { GlassCard } from "@/components/GlassPanel";
import { DollarSign, Play, Square, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

// Shared helpers (same convention as PaperTradingPanel)
function phtOf(ms: number): string {
  return new Date(ms).toLocaleString("en-PH", {
    timeZone: "Asia/Manila",
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}
function delayOf(t: any): string | null {
  if (!t.signalTime || !t.confirmedAt) return null;
  const m = Math.round((t.confirmedAt - t.signalTime) / 60_000);
  return `${m}m`;
}
function fmtDuration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function DataBookPanel({
  title,
  subtitle,
  mechanics,
  accent,
  accountQuery,
  tradesQuery,
  pnlAction,
  setEnabledMutation,
  refillMutation,
  diagramSrc,
  diagramAlt,
}: {
  title: string;
  subtitle: string;
  mechanics: string;
  accent: string;
  accountQuery: any;
  tradesQuery: any;
  pnlAction: any;
  setEnabledMutation: any;
  refillMutation: any;
  diagramSrc?: string;
  diagramAlt?: string;
}) {
  const acc = useQuery(accountQuery);
  const trades = useQuery(tradesQuery);
  const setEnabled = useMutation(setEnabledMutation);
  const refill = useMutation(refillMutation);
  const pnlFn = useAction(pnlAction);
  const [live, setLive] = useState<any>(null);
  const closeManual = useAction(api.paperTrading.closeTradeManual);
  const [closing, setClosing] = useState<string | null>(null);
  const [showDiagram, setShowDiagram] = useState(false);

  useEffect(() => {
    const hasOpen = (trades ?? []).some((t: any) => t.status === "open");
    if (!hasOpen) { setLive(null); return; }
    let active = true;
    const poll = async () => {
      try {
        const data = await pnlFn({});
        if (active) setLive(data);
      } catch {}
    };
    if (!document.hidden) void poll();
    const id = setInterval(() => { if (!document.hidden) void poll(); }, 120_000);
    return () => { active = false; clearInterval(id); };
  }, [trades, pnlFn]);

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
            {title} <span className={cn("ml-1 px-1 py-0.5 rounded text-[9px] font-bold text-white", accent)}>DATA COLLECTOR</span>
          </p>
          <p className="text-[10px] text-slate-400">{mechanics}</p>
        </div>
        <div className="flex gap-1">
          <Button
            size="sm" variant="outline" className="h-7 text-[11px]"
            onClick={() => refill({})}
            title="Reset balance to $150, keep trade history"
          >
            <DollarSign className="w-3 h-3 mr-1" /> Refill
          </Button>
          <Button
            size="sm"
            variant={acc?.enabled ? "destructive" : "default"}
            className="h-7 text-[11px]"
            onClick={() => setEnabled({ enabled: !acc?.enabled })}
          >
            {acc?.enabled ? <Square className="w-3 h-3 mr-1" /> : <Play className="w-3 h-3 mr-1" />}
            {acc?.enabled ? "Pause" : "Run"}
          </Button>
        </div>
      </div>

      {diagramSrc && (
        <>
          <button
            className="mb-2 text-[11px] font-medium text-blue-600 hover:text-blue-700"
            onClick={() => setShowDiagram((s) => !s)}
          >
            {showDiagram ? "▾ Hide entry diagram" : "▸ How it enters (diagram)"}
          </button>
          {showDiagram && (
            <div className="mb-2 mx-auto max-w-xl rounded-lg border border-white/50 bg-white/60 p-2">
              <img src={diagramSrc} alt={diagramAlt ?? "Entry diagram"} className="w-full rounded-md" />
            </div>
          )}
        </>
      )}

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
                  <th className="pb-1 pr-2">SL</th>
                  <th className="pb-1 pr-2">TP</th>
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
                  const lp = live?.positions?.find((p: any) => p.id === t._id);
                  const pnlUsd = lp?.pnlUsd ?? 0;
                  const winning = lp?.winning ?? false;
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
        <p className="text-[11px] text-slate-400 py-2 text-center">No {title.split(" ")[0].toLowerCase()} positions open — collecting data.</p>
      )}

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
                      <td className="py-1.5 pr-2 text-violet-600 text-[10px] font-medium">{t.fibLevel ? `${(t.fibLevel * 100).toFixed(1)}%` : "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{t.signalTime ? phtOf(t.signalTime) : "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500">{delayOf(t) ?? "—"}</td>
                      <td className="py-1.5 pr-2">${t.exitPrice?.toPrecision(6)}</td>
                      <td className="py-1.5 pr-2">
                        <span className={cn(
                          "px-1.5 rounded text-[10px]",
                          (t.reason ?? "").includes("Take Profit") ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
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

/** Book 4 — Pure Scalper (EMA pullback) */
export function ScalperBookPanel() {
  return (
    <DataBookPanel
      title="Scalper Book"
      subtitle="pure-scalper-v2"
      mechanics="15m EMA50 trend → 5m pullback to EMA21 → rejection candle → 1:1 RR TP · scalping strategy"
      accent="bg-violet-500"
      accountQuery={api.book45.getScalperAccount}
      tradesQuery={api.book45.getScalperTrades}
      pnlAction={api.book45.getScalperOpenPnl}
      setEnabledMutation={api.book45.setScalperEnabled}
      refillMutation={api.book45.refillScalperBalance}
      diagramSrc="/pure-scalper-strategy.svg"
      diagramAlt="Pure scalper entry diagram — long and short"
    />
  );
}

/** Book 5 — Volume Spike + Session Filter (London/NY only) */
export function SessionSpikeBookPanel() {
  return (
    <DataBookPanel
      title="Session Spike Book"
      subtitle="vol-spike-session-v1"
      mechanics="2× volume spike + body filter · London/NY sessions only · 2R TP · data collector"
      accent="bg-cyan-500"
      accountQuery={api.book45.getSessionSpikeAccount}
      tradesQuery={api.book45.getSessionSpikeTrades}
      pnlAction={api.book45.getSessionSpikeOpenPnl}
      setEnabledMutation={api.book45.setSessionSpikeEnabled}
      refillMutation={api.book45.refillSessionSpikeBalance}
      diagramSrc="/volume-spike-strategy.svg"
      diagramAlt="Volume spike session-filtered entry diagram — long and short"
    />
  );
}
