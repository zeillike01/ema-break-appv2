/**
 * Layer2TradesView — the "Trades" tab of the Layer 2 panel.
 *
 * I/O model (2026-09): this view never subscribes to the full layer2 book.
 *   - Header stats (Balance / Return / Closed / Win Rate) come from ONE
 *     precomputed `bookStats` doc, maintained server-side on every close.
 *   - The Closed Trades table is keyset-paginated server-side (20/page) via
 *     Convex's opaque cursors over (book, status, entryTime) — the tab only
 *     reads the page it is showing, not all 239+ rows.
 *   - Open positions stay on the small index-scoped open-only query.
 * The full book is only ever fetched by the Advanced Data tab (see
 * Layer2AdvancedView), which mounts on demand.
 */
import { useEffect, useRef, useState } from "react";
import { useAction, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Loader2, Square, Activity, Brain } from "lucide-react";

const START_BALANCE = 150;
const PAGE_SIZE = 20;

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

export function Layer2TradesView() {
  const openTradesQuery = useQuery((api as any).paperTrading.getOpenLayer2Trades);
  const statsQuery = useQuery((api as any).paperTrading.getLayer2Stats);
  const signals = useQuery((api as any).strategyEngine.getRecentSignals, { limit: 20 });
  const config = useQuery((api as any).strategyEngine.getConfig);
  const ensureStats = useAction((api as any).paperTrading.ensureLayer2Stats);
  const getOpenPnl = useAction((api as any).paperTrading.getLayer2OpenPnl);
  const closeManual = useAction(api.paperTrading.closeTradeManual);

  // Closed-trades list: one keyset-paginated subscription for the page the
  // user is on. `cursors[k]` = cursor that fetched page k (page 0 = null).
  const [pageIdx, setPageIdx] = useState(0);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  // Page 0 has no cursor yet. The arg must be OMITTED (not `null`): Convex
  // validates optional string args against v.optional(v.string()), which
  // rejects null — the query would fail with ArgumentValidationError before
  // the handler even runs.
  const pageCursor = cursors[pageIdx] ?? undefined;
  const pageRes = useQuery((api as any).paperTrading.getLayer2ClosedPage, {
    ...(pageCursor ? { cursor: pageCursor } : {}),
    limit: PAGE_SIZE,
  });
  const pageRows: any[] = pageRes?.page ?? [];
  const pageDone = pageRes ? pageRes.isDone : false;
  const pageLoading = pageRes === undefined;

  const [livePnl, setLivePnl] = useState<any>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const ensuredRef = useRef(false);

  const openTrades = openTradesQuery ?? [];
  const stats = statsQuery ?? null;
  // undefined = first fetch in flight; null = doc missing (seeding) — neither
  // must ever be rendered as "0 closed trades / wiped history".
  const statsReady = statsQuery !== undefined;
  const closedCount = stats?.closedCount ?? 0;
  const wins = stats?.wins ?? 0;
  const totalPnl = stats?.realizedPnl ?? 0;
  const totalFees = stats?.totalFeesUsd ?? 0;
  const winRate = closedCount > 0 ? (wins / closedCount) * 100 : 0;
  const avgPnl = closedCount > 0 ? totalPnl / closedCount : 0;
  const balance = START_BALANCE + totalPnl;
  const ret = ((balance - START_BALANCE) / START_BALANCE) * 100;

  // Seed the stats doc once (idempotent, cheap when present). Until a doc
  // exists the header shows "…" — never a fake zero.
  useEffect(() => {
    if (ensuredRef.current) return;
    if (statsQuery === null) {
      ensuredRef.current = true;
      void ensureStats({}).catch(() => {
        ensuredRef.current = false; // allow one retry on the next mount tick
      });
    }
  }, [statsQuery, ensureStats]);

  // Poll live PnL every 5 min when there are open positions (aligned with the
  // bot's exit-tick cadence — positions only close on that 5-min cron).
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
    const id = setInterval(() => { if (!document.hidden) void poll(); }, 300_000);
    return () => { active = false; clearInterval(id); };
  }, [openTrades.length, getOpenPnl]);

  const pnlFor = (id: string) =>
    livePnl?.positions?.find((p: any) => p.id === id);

  const pageCount = statsReady && closedCount > 0 ? Math.max(1, Math.ceil(closedCount / PAGE_SIZE)) : null;
  const canNext = pageCount ? pageIdx < pageCount - 1 : !pageDone && (pageRes ? !pageRes.isDone : false);
  const canPrev = pageIdx > 0;
  const rangeStart = pageIdx * PAGE_SIZE + 1;
  const rangeEnd = pageIdx * PAGE_SIZE + pageRows.length;

  const goNext = () => {
    if (!pageRes || pageRes.isDone || !pageRes.continueCursor) return;
    setCursors((c) => {
      const n = [...c];
      n[pageIdx + 1] = pageRes.continueCursor;
      return n;
    });
    setPageIdx((i) => i + 1);
  };

  return (
    <div className="space-y-4">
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

        {/* Stats row — from the precomputed bookStats doc, not the full book */}
        <div className="grid grid-cols-5 gap-2 mb-3">
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Balance</p>
            {statsReady && stats
              ? <p className={cn("text-sm font-bold", balance >= START_BALANCE ? "text-emerald-600" : "text-red-500")}>
                  ${balance.toFixed(2)}
                </p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Return</p>
            {statsReady && stats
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
            {statsReady && stats
              ? <p className="text-sm font-bold text-slate-700">{closedCount}</p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
          <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
            <p className="text-[9px] text-slate-400 uppercase">Win Rate</p>
            {statsReady && stats
              ? <p className="text-sm font-bold text-slate-700">{closedCount > 0 ? `${winRate.toFixed(0)}%` : "—"}</p>
              : <p className="text-sm font-bold text-slate-300">…</p>}
          </div>
        </div>

        {totalPnl !== 0 && (
          <p className="text-[10px] text-slate-400">
            Realized PnL: <span className={cn("font-semibold", totalPnl >= 0 ? "text-emerald-600" : "text-red-500")}>
              {totalPnl >= 0 ? "+" : "−"}${Math.abs(totalPnl).toFixed(2)}
            </span>
            {totalFees > 0 && <span className="ml-2">· fees ${totalFees.toFixed(2)}</span>}
            {avgPnl !== 0 && <span className="ml-2">· avg ${avgPnl.toFixed(2)}/trade</span>}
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

      {/* ── Closed Trades (server-paginated, 20/page) ── */}
      <GlassCard className="p-4">
        <div className="flex items-center justify-between">
          <p className="text-xs font-medium text-slate-600">
            Closed Trades ({statsReady && stats ? closedCount : "…"})
          </p>
          {(pageCount != null || pageRows.length > 0) && (
            <p className="text-[10px] text-slate-400">
              {pageRows.length > 0 ? `${rangeStart}–${rangeEnd}` : "—"} of {statsReady && stats ? closedCount : "…"}
            </p>
          )}
        </div>
        {statsQuery === undefined || (pageLoading && pageRows.length === 0) ? (
          <p className="inline-flex items-center gap-2 text-[11px] text-slate-400 py-4 w-full justify-center">
            <Loader2 className="size-3 animate-spin" /> Loading closed history…
          </p>
        ) : pageRows.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-4 text-center">No closed trades yet.</p>
        ) : (
          <>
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
                  {pageRows.map((t: any) => {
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
            {(pageCount != null ? pageCount > 1 : pageRows.length >= PAGE_SIZE) && (
              <div className="flex items-center justify-center gap-1.5 mt-2">
                <button
                  onClick={() => setPageIdx(0)}
                  disabled={!canPrev}
                  className="rounded-lg border border-white/40 bg-white/50 px-2 py-0.5 text-[10px] font-medium text-slate-500 backdrop-blur-sm hover:bg-white/70 transition-colors disabled:opacity-40"
                >
                  «
                </button>
                <button
                  onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
                  disabled={!canPrev}
                  className="rounded-lg border border-white/40 bg-white/50 px-2 py-0.5 text-[10px] font-medium text-slate-500 backdrop-blur-sm hover:bg-white/70 transition-colors disabled:opacity-40"
                >
                  ‹ Prev
                </button>
                <span className="text-[10px] text-slate-400 px-1">
                  {pageCount ? `${pageIdx + 1} / ${pageCount}` : `page ${pageIdx + 1}`}
                </span>
                <button
                  onClick={goNext}
                  disabled={!canNext}
                  className="rounded-lg border border-white/40 bg-white/50 px-2 py-0.5 text-[10px] font-medium text-slate-500 backdrop-blur-sm hover:bg-white/70 transition-colors disabled:opacity-40"
                >
                  Next ›
                </button>
                <button
                  onClick={() => pageCount && setPageIdx(Math.max(0, pageCount - 1))}
                  disabled={!pageCount || pageIdx >= pageCount - 1}
                  className="rounded-lg border border-white/40 bg-white/50 px-2 py-0.5 text-[10px] font-medium text-slate-500 backdrop-blur-sm hover:bg-white/70 transition-colors disabled:opacity-40"
                >
                  »
                </button>
              </div>
            )}
          </>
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
    </div>
  );
}
