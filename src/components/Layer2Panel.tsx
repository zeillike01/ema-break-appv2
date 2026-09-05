/**
 * Layer 2 Panel — EMA Momentum + Order Flow + Order Book strategy.
 * Reads from book="layer2" trades. Cron-driven, always-on.
 */
import { useState, useEffect } from "react";
import { useAction, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Loader2, Square, Activity, Brain, BarChart3, CandlestickChart, Crosshair,
} from "lucide-react";
import { Layer2DataPanel } from "@/components/Layer2DataPanel";
import { Layer2Chart } from "@/components/Layer2Chart";
import { useLayer2HistoryCache } from "@/hooks/useLayer2HistoryCache";
// Tracked-pair universe shared with the backend scanner (marketData.ts) — a
// client-side const, not a query, so this picker never needs a Convex
// round-trip and can never break on a backend that lags behind the client.
import { LAYER1_PAIRS } from "@/lib/tracked-pairs";

const START_BALANCE = 150;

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

const fmtNum = (n: number) =>
  n.toLocaleString(undefined, { maximumFractionDigits: n >= 100 ? 2 : 6 });

// Surface the actionable server-side rejection (cooldown / already open /
// no price) instead of an opaque action error.
const manualErr = (e: any) => {
  const msg = e?.data?.message ?? e?.message ?? "";
  if (/public function|could not find|does not exist/i.test(msg)) {
    return "⚠ The manual-entry action hasn't reached this preview's backend yet — reload the page in a minute and retry.";
  }
  if (/cooldown/i.test(msg)) return `⏳ ${msg}`;
  if (/already open|blocked/i.test(msg)) return `⛔ ${msg}`;
  return `⚠ Manual entry failed${msg ? ` — ${msg}` : ""}. Retry in a few seconds.`;
};

const fmtDuration = (ms: number) => {
  if (ms <= 0) return "—";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m`;
};

export function Layer2Panel() {
  // Live section: open-only query (index-scoped, tiny).
  const openTradesQuery = useQuery((api as any).paperTrading.getOpenLayer2Trades);
  // Full book (open + closed) via ONE reactive subscription — the sub-views
  // (Advanced Data, Chart) receive it as props. Live: entries and closes show
  // up automatically, so there is no manual Refresh.
  const {
    trades: historyTrades,
    loading: historyLoading,
  } = useLayer2HistoryCache();
  const signals = useQuery((api as any).strategyEngine.getRecentSignals, { limit: 20 });
  const config = useQuery((api as any).strategyEngine.getConfig);
  const getOpenPnl = useAction((api as any).paperTrading.getLayer2OpenPnl);
  const closeManual = useAction(api.paperTrading.closeTradeManual);
  const openManual = useAction((api as any).paperTrading.openLayer2Manual);

  const [livePnl, setLivePnl] = useState<any>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [view, setView] = useState<"trades" | "data" | "chart">("trades");
  // Manual entry (paper, layer2 book) — coin picker + LONG/SHORT taps.
  const [manualCoin, setManualCoin] = useState("SOL");
  const [manualBusy, setManualBusy] = useState<null | "LONG" | "SHORT">(null);
  const [manualMsg, setManualMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const openTrades = openTradesQuery ?? [];
  // null = history never finished loading (first fetch still in flight or
  // failed) — do NOT treat it as an empty book, or a slow/failed fetch looks
  // exactly like the closed-history records were deleted.
  const historyLoaded = historyTrades !== null;
  const allTrades = historyTrades ?? [];
  const closedTrades = allTrades.filter((t: any) => t.status === "closed");

  // Poll live PnL every 2 min when there are open positions
  useEffect(() => {
    const hasOpen = openTrades.length > 0;
    if (!hasOpen) { setLivePnl(null); return; }
    let active = true;
    const poll = async () => {
      try {
        const data = await getOpenPnl({});
        if (active) setLivePnl(data);
      } catch {}
    };
    if (!document.hidden) void poll();
    const id = setInterval(() => { if (!document.hidden) void poll(); }, 120_000);
    return () => { active = false; clearInterval(id); };
  }, [openTrades.length, getOpenPnl]);
  const wins = closedTrades.filter((t: any) => (t.pnlUsd ?? 0) > 0).length;
  const totalPnl = closedTrades.reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);
  const winRate = closedTrades.length > 0 ? (wins / closedTrades.length) * 100 : 0;
  const avgPnl = closedTrades.length > 0 ? totalPnl / closedTrades.length : 0;
  const balance = START_BALANCE + totalPnl;
  const ret = ((balance - START_BALANCE) / START_BALANCE) * 100;

  const pnlFor = (id: string) =>
    livePnl?.positions?.find((p: any) => p.id === id);

  return (
    <div className="space-y-4">
      {/* ── View Toggle ── */}
      <div className="flex gap-1 bg-white/20 backdrop-blur-sm rounded-xl p-1 border border-white/30 w-fit">
        <button
          onClick={() => setView("trades")}
          className={cn(
            "rounded-lg px-4 py-1.5 text-xs font-medium transition-all",
            view === "trades" ? "bg-white/60 text-slate-800 shadow-sm" : "text-slate-500 hover:text-slate-700",
          )}
        >
          Trades
        </button>
        <button
          onClick={() => setView("data")}
          className={cn(
            "flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium transition-all",
            view === "data" ? "bg-white/60 text-slate-800 shadow-sm" : "text-slate-500 hover:text-slate-700",
          )}
        >
          <BarChart3 className="size-3" />
          Advanced Data
        </button>
        <button
          onClick={() => setView("chart")}
          className={cn(
            "flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium transition-all",
            view === "chart" ? "bg-white/60 text-slate-800 shadow-sm" : "text-slate-500 hover:text-slate-700",
          )}
        >
          <CandlestickChart className="size-3" />
          Chart
        </button>
      </div>

      {view === "data" && <Layer2DataPanel trades={historyTrades} loading={historyLoading} />}
      {view === "chart" && (
        <Layer2Chart
          trades={historyTrades}
          emaFast={config?.emaFast ?? 7}
          emaSlow={config?.emaSlow ?? 30}
        />
      )}
      {view === "trades" && (
      <>
      {/* ── Header + Status ── */}
      <GlassCard className="p-4">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <Brain className="size-4 text-violet-500" />
            <div>
              <p className="text-xs font-medium text-slate-600">
                Layer 2 — <span className="text-slate-400">(layer2-v1 · EMA Momentum + Order Flow + Book)</span>
              </p>
              <p className="text-[10px] text-slate-400">
                EMA {config?.emaFast ?? 7}/{config?.emaSlow ?? 30} · 15m candles · 400-bar warmup · 1h cooldown · 29 pairs
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[10px] text-slate-500">
              <Activity className="size-3 text-violet-400" />
              Cron: every 15m
            </span>
          </div>
        </div>

        {/* Stats row */}
        <div className="grid grid-cols-5 gap-2 mb-3">
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Balance</p>
            {historyLoaded
              ? <p className={cn("text-sm font-bold", balance >= START_BALANCE ? "text-emerald-600" : "text-red-500")}>
                  ${balance.toFixed(2)}
                </p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Return</p>
            {historyLoaded
              ? <p className={cn("text-sm font-bold", ret >= 0 ? "text-emerald-600" : "text-red-500")}>
                  {ret >= 0 ? "+" : ""}{ret.toFixed(1)}%
                </p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Open</p>
            <p className="text-sm font-bold text-slate-700">{openTrades.length}</p>
          </div>
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Closed</p>
            {historyLoaded
              ? <p className="text-sm font-bold text-slate-700">{closedTrades.length}</p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Win Rate</p>
            {historyLoaded
              ? <p className="text-sm font-bold text-slate-700">{closedTrades.length > 0 ? `${winRate.toFixed(0)}%` : "—"}</p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
        </div>

        {totalPnl !== 0 && (
          <p className="text-[10px] text-slate-400">
            Realized PnL: <span className={cn("font-semibold", totalPnl >= 0 ? "text-emerald-600" : "text-red-500")}>
              {totalPnl >= 0 ? "+" : "−"}${Math.abs(totalPnl).toFixed(2)}
            </span>
            {avgPnl !== 0 && <span className="ml-2">· avg ${avgPnl.toFixed(2)}/trade</span>}
          </p>
        )}
      </GlassCard>

      {/* ── Manual Entry ── */}
      <GlassCard className="p-4">
        <div className="flex items-center gap-2 mb-3">
          <Crosshair className="size-4 text-emerald-500" />
          <div>
            <p className="text-xs font-medium text-slate-600">Manual Entry</p>
            <p className="text-[10px] text-slate-400">
              Paper trade on the layer2 book — same SL/TP pct, sizing &amp; 1h cooldown as the bot.
              No scoring, no filter — your tap is the signal.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={manualCoin}
            onChange={(e) => { setManualCoin(e.target.value); setManualMsg(null); }}
            disabled={manualBusy !== null}
            className="rounded-xl border border-white/40 bg-white/50 px-3 py-1.5 text-sm font-semibold text-slate-700 backdrop-blur-sm outline-none focus:border-emerald-300 disabled:opacity-50"
          >
            {[...new Set([...LAYER1_PAIRS, manualCoin])].map((c: string) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={manualBusy !== null || openTrades.some((t: any) => t.coin === manualCoin && t.status === "open")}
            className="flex-1 bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-40"
            onClick={async () => {
              setManualBusy("LONG");
              setManualMsg(null);
              try {
                const r: any = await openManual({ coin: manualCoin, type: "LONG" });
                setManualMsg({ ok: true, text: `✓ ${r.coin} LONG @ $${fmtNum(r.entryPrice)} · SL $${fmtNum(r.slPrice)} · TP $${fmtNum(r.tpPrice)}` });
              } catch (e: any) {
                setManualMsg({ ok: false, text: manualErr(e) });
              } finally {
                setManualBusy(null);
              }
            }}
          >
            {manualBusy === "LONG" ? <Loader2 className="size-3.5 animate-spin" /> : "LONG"}
          </Button>
          <Button
            size="sm"
            disabled={manualBusy !== null || openTrades.some((t: any) => t.coin === manualCoin && t.status === "open")}
            className="flex-1 bg-rose-500 text-white hover:bg-rose-600 disabled:opacity-40"
            onClick={async () => {
              setManualBusy("SHORT");
              setManualMsg(null);
              try {
                const r: any = await openManual({ coin: manualCoin, type: "SHORT" });
                setManualMsg({ ok: true, text: `✓ ${r.coin} SHORT @ $${fmtNum(r.entryPrice)} · SL $${fmtNum(r.slPrice)} · TP $${fmtNum(r.tpPrice)}` });
              } catch (e: any) {
                setManualMsg({ ok: false, text: manualErr(e) });
              } finally {
                setManualBusy(null);
              }
            }}
          >
            {manualBusy === "SHORT" ? <Loader2 className="size-3.5 animate-spin" /> : "SHORT"}
          </Button>
        </div>
        {openTrades.some((t: any) => t.coin === manualCoin && t.status === "open") && manualBusy === null && (
          <p className="mt-2 text-[11px] text-slate-400">
            {manualCoin} already has an open position — close it first (one position per coin).
          </p>
        )}
        {manualMsg && (
          <p className={cn("mt-2 text-[11px] font-medium", manualMsg.ok ? "text-emerald-600" : "text-rose-600")}>
            {manualMsg.text}
          </p>
        )}
      </GlassCard>

      {/* ── Open Positions ── */}
      <GlassCard className="p-4">
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-medium text-slate-600">Open Positions ({openTrades.length})</p>
          {livePnl?.totalUnrealized != null && openTrades.length > 0 && (
            <span className={cn("text-[11px] font-semibold", livePnl.totalUnrealized >= 0 ? "text-emerald-600" : "text-red-500")}>
              Unrealized: {livePnl.totalUnrealized >= 0 ? "+" : "−"}${Math.abs(livePnl.totalUnrealized).toFixed(2)}
            </span>
          )}
        </div>
        {openTrades.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">
            No open positions — waiting for signals…
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left">
                  <th className="pb-1 pr-2">Coin</th>
                  <th className="pb-1 pr-2">Side</th>
                  <th className="pb-1 pr-2">Entry</th>
                  <th className="pb-1 pr-2">Current</th>
                  <th className="pb-1 pr-2">SL</th>
                  <th className="pb-1 pr-2">TP</th>
                  <th className="pb-1 pr-2">Fired (PHT)</th>
                  <th className="pb-1 pr-2">Delay</th>
                  <th className="pb-1 pr-2">Hold</th>
                  <th className="pb-1"></th>
                </tr>
              </thead>
              <tbody>
                {openTrades.map((t: any) => {
                  const live = pnlFor(t._id);
                  const holdMs = Date.now() - t.entryTime;
                  const winning = live?.winning ?? false;
                  const pnlUsd = live?.pnlUsd ?? 0;
                  return (
                    <tr key={t._id} className="border-t border-white/40">
                      <td className="py-1.5 pr-2 font-semibold text-slate-700">
                        {t.coin}
                        {live && (
                          <span className={cn(
                            "ml-1.5 px-1 py-0.5 rounded text-[9px] font-bold",
                            winning ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600",
                          )}>
                            {winning ? "WINNING" : "LOSING"} {pnlUsd >= 0 ? "+" : "−"}${Math.abs(pnlUsd).toFixed(2)}
                          </span>
                        )}
                      </td>
                      <td className={cn("py-1.5 pr-2 font-medium", t.type === "LONG" ? "text-emerald-600" : "text-red-500")}>
                        {t.type}
                      </td>
                      <td className="py-1.5 pr-2">${t.entryPrice.toLocaleString()}</td>
                      <td className="py-1.5 pr-2 font-medium">
                        {live?.currentPrice ? `$${live.currentPrice.toLocaleString()}` : "—"}
                      </td>
                      <td className="py-1.5 pr-2 text-red-500">${t.slPrice.toLocaleString()}</td>
                      <td className="py-1.5 pr-2 text-emerald-600">${t.tpPrice.toLocaleString()}</td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">
                        {t.signalTime ? phtOf(t.signalTime) : "—"}
                      </td>
                      <td className="py-1.5 pr-2 text-[10px]">
                        {(() => {
                          const d = delayOf(t);
                          if (d === null) return <span className="text-slate-300">—</span>;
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
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{fmtDuration(holdMs)}</td>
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
        )}
      </GlassCard>

      {/* ── Closed Trades ── */}
      <GlassCard className="p-4">
        <p className="text-xs font-medium text-slate-600">
          Closed Trades ({historyLoaded ? closedTrades.length : "…"})
        </p>
        {!historyLoaded ? (
          <p className="inline-flex items-center gap-2 text-[11px] text-slate-400 py-4 w-full justify-center">
            <Loader2 className="size-3 animate-spin" /> Loading closed history…
          </p>
        ) : closedTrades.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">No closed trades yet.</p>
        ) : (
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left sticky top-0 bg-white/70 backdrop-blur">
                  <th className="pb-1 pr-2">Coin</th>
                  <th className="pb-1 pr-2">Side</th>
                  <th className="pb-1 pr-2">Entry</th>
                  <th className="pb-1 pr-2">Exit</th>
                  <th className="pb-1 pr-2">Reason</th>
                  <th className="pb-1 pr-2">R</th>
                  <th className="pb-1 pr-2">PnL</th>
                  <th className="pb-1 pr-2">Fees</th>
                  <th className="pb-1 pr-2">MFE</th>
                  <th className="pb-1 pr-2">Bars</th>
                  <th className="pb-1 pr-2">Score</th>
                  <th className="pb-1">Session</th>
                </tr>
              </thead>
              <tbody>
                {closedTrades.map((t: any) => {
                  const r = t.realizedR ?? 0;
                  const isWin = (t.pnlUsd ?? 0) > 0;
                  return (
                  <tr key={t._id} className="border-t border-white/40">
                    <td className="py-1 pr-2 font-semibold text-slate-700 text-[10px]">{t.coin}</td>
                    <td className={cn("py-1 pr-2 font-medium text-[10px]", t.type === "LONG" ? "text-emerald-600" : "text-red-500")}>
                      {t.type}
                    </td>
                    <td className="py-1 pr-2 text-[10px]">${t.entryPrice.toLocaleString()}</td>
                    <td className="py-1 pr-2 text-[10px]">${t.exitPrice?.toLocaleString() ?? "—"}</td>
                    <td className="py-1 pr-2">
                      <span className={cn(
                        "px-1 rounded text-[9px]",
                        t.reason === "Take Profit" ? "bg-emerald-100 text-emerald-700"
                          : t.reason === "Stop Loss" ? "bg-red-100 text-red-600"
                          : "bg-slate-100 text-slate-600",
                      )}>
                        {t.reason ?? "—"}
                      </span>
                    </td>
                    <td className={cn("py-1 pr-2 font-medium text-[10px]", isWin ? "text-emerald-600" : "text-red-500")}>
                      {r >= 0 ? "+" : ""}{r.toFixed(1)}R
                    </td>
                    <td className={cn("py-1 pr-2 font-medium text-[10px]", isWin ? "text-emerald-600" : "text-red-500")}>
                      {(t.pnlUsd ?? 0) >= 0 ? "+" : "−"}${Math.abs(t.pnlUsd ?? 0).toFixed(2)}
                    </td>
                    <td className="py-1 pr-2 text-[10px] text-slate-500">
                      {t.totalFeesUsd != null ? `$${Number(t.totalFeesUsd).toFixed(2)}` : "—"}
                    </td>
                    <td className="py-1 pr-2 text-[10px]">
                      {t.mfeR != null ? <span className="text-emerald-600">{Number(t.mfeR).toFixed(1)}R</span> : "—"}
                    </td>
                    <td className="py-1 pr-2 text-[10px] text-slate-500">
                      {t.barsHeld != null ? `${t.barsHeld}b` : "—"}
                    </td>
                    <td className="py-1 pr-2 text-[10px] text-slate-400">
                      {t.longScore != null && t.shortScore != null
                        ? `L:${Number(t.longScore).toFixed(0)} S:${Number(t.shortScore).toFixed(0)}`
                        : "—"}
                    </td>
                    <td className="py-1 text-[10px] text-slate-500">{t.session ?? "—"}</td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* ── Recent Signals ── */}
      <GlassCard className="p-4">
        <p className="text-xs font-medium text-slate-600 mb-2">
          Recent Signals ({signals?.length ?? 0})
        </p>
        {!signals || signals.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-3 text-center">
            No signals logged yet — first Layer 2 tick will populate this.
          </p>
        ) : (
          <div className="overflow-x-auto max-h-60 overflow-y-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left sticky top-0 bg-white/70 backdrop-blur">
                  <th className="pb-1 pr-2">Pair</th>
                  <th className="pb-1 pr-2">Side</th>
                  <th className="pb-1 pr-2">Price</th>
                  <th className="pb-1 pr-2">Long</th>
                  <th className="pb-1 pr-2">Short</th>
                  <th className="pb-1 pr-2">Entered</th>
                  <th className="pb-1 pr-2">Time (PHT)</th>
                  <th className="pb-1">Reasons</th>
                </tr>
              </thead>
              <tbody>
                {signals.map((s: any) => (
                  <tr key={s._id} className="border-t border-white/40">
                    <td className="py-1 pr-2 font-semibold text-slate-700">{s.pair}</td>
                    <td className={cn("py-1 pr-2 font-medium", s.side === "LONG" ? "text-emerald-600" : "text-red-500")}>
                      {s.side}
                    </td>
                    <td className="py-1 pr-2">${s.entryPrice?.toLocaleString() ?? "—"}</td>
                    <td className="py-1 pr-2 text-emerald-600">{Number(s.longScore).toFixed(0)}</td>
                    <td className="py-1 pr-2 text-red-500">{Number(s.shortScore).toFixed(0)}</td>
                    <td className="py-1 pr-2">
                      <span className={cn(
                        "px-1 rounded text-[9px] font-bold",
                        s.entered ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-400",
                      )}>
                        {s.entered ? "YES" : "NO"}
                      </span>
                    </td>
                    <td className="py-1 pr-2 text-slate-500 text-[10px]">{phtOf(s.timestamp)}</td>
                    <td className="py-1 text-[10px] text-slate-400 max-w-[200px] truncate">
                      {(s.reasons ?? []).join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
      </>
      )}
    </div>
  );
}
