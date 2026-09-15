/**
 * ProxyBookPanel — the PROXY BOOK surface of /dashboard (book="proxy").
 *
 * The second, INDEPENDENT paper book. Where the Layer 2 book trades the shipped
 * `computeLayer2Signal` state (EMA + order-flow scoring, configurable), this one
 * trades the proxy mechanic the book-comparison lab measured as the better
 * entry trigger: a 15m EMA(7/30) trend gate wrapping a MACD(12,26,10) histogram
 * zero-cross — an EVENT on the just-closed bar, not a state.
 *
 * The mechanic is deliberately NOT configurable (EMA 7/30 + MACD 12/26/10 IS the
 * proxy rule), so this panel has no detector knobs. What it does expose:
 *   - the book's OWN stats/account (its own balance, cooldowns and ledger — an
 *     independent book is only meaningful if its record can't blend into the
 *     other book's);
 *   - a live mechanic probe, so a quiet period is distinguishable from a broken
 *     signal path (EMA7/EMA30 + the histogram around the newest closed bar);
 *   - run-now for both ticks and the enable switch that gates the crons.
 * Detector + advisor settings live on the book's own strategyConfig row
 * ("proxy") and are read by convex/proxyEngine.ts.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { LAYER1_PAIRS } from "@/lib/tracked-pairs";
import { toast } from "sonner";
import {
  Chip,
  FrostHead,
  Meter,
  SidePill,
  Stat,
  Th,
  Td,
  dur,
  pht,
  signedUsd,
} from "@/components/ui-kit";
import {
  Activity,
  FlaskConical,
  Gauge,
  ListOrdered,
  Loader2,
  Play,
  Square,
  Waves,
} from "lucide-react";

const START_BALANCE = 150;
const PROXY_BOOK = "proxy";

const price = (value: unknown, digits = 4) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0
    ? `$${n.toLocaleString("en-US", { maximumFractionDigits: digits })}`
    : "—";
};

export function ProxyBookPanel() {
  const statsQuery = useQuery((api as any).proxyEngine.getProxyStats);
  const accountQuery = useQuery((api as any).proxyEngine.getProxyAccount);
  const openTradesQuery = useQuery((api as any).proxyEngine.getProxyOpenTrades);
  const closedQuery = useQuery((api as any).proxyEngine.getProxyClosedTrades, { limit: 40 });
  const configQuery = useQuery((api as any).proxyEngine.getProxyConfig);
  const getOpenPnl = useAction((api as any).proxyPnl.getProxyOpenPnl);

  // ensureBookStats is a MUTATION (it seeds the doc) — calling it through
  // useAction fails server-side whenever the doc is missing.
  const ensureStats = useMutation((api as any).paperTrading.ensureBookStats);
  const setEnabled = useMutation((api as any).proxyEngine.setProxyEnabled);
  const tick = useAction((api as any).proxyEngine.proxyTick);
  const exitTick = useAction((api as any).proxyEngine.proxyExitTick);
  const probe = useAction((api as any).proxyEngine.getProxySignalProbe);
  const closeManual = useAction(api.paperTrading.closeTradeManual);

  const [busy, setBusy] = useState<string | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [probePair, setProbePair] = useState("BTC");
  const [probeResult, setProbeResult] = useState<any>(null);
  const [probeAt, setProbeAt] = useState<number | null>(null);
  const [livePnl, setLivePnl] = useState<any>(null);
  const ensuredRef = useRef(false);

  const stats = statsQuery ?? null;
  const statsReady = statsQuery !== undefined;
  const account = accountQuery ?? null;
  const openTrades: any[] = openTradesQuery ?? [];
  const closedTrades: any[] = closedQuery ?? [];
  const config: any = configQuery ?? null;
  const enabled = account ? account.enabled !== false : true;

  const closedCount = stats?.closedCount ?? 0;
  const wins = stats?.wins ?? 0;
  const totalPnl = stats?.realizedPnl ?? 0;
  const winRate = closedCount > 0 ? (wins / closedCount) * 100 : 0;
  const balance = account?.balance != null ? account.balance : START_BALANCE + totalPnl;
  const ret = ((balance - START_BALANCE) / START_BALANCE) * 100;

  // Seed this book's stats doc once (idempotent). Until it exists the header
  // shows "…" rather than a fake zero.
  useEffect(() => {
    if (ensuredRef.current) return;
    if (statsQuery === null) {
      ensuredRef.current = true;
      void ensureStats({ book: PROXY_BOOK }).catch(() => {
        ensuredRef.current = false;
      });
    }
  }, [statsQuery, ensureStats]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Poll live unrealized PnL for the open table (60s — view only; the book's
  // real exits still fire on the 5m exit cron against closed-bar first-touch).
  // Mirrors Layer2TradesView's poll pattern incl. the hidden-tab guard.
  useEffect(() => {
    const hasOpen = openTrades.length > 0;
    if (!hasOpen) {
      setLivePnl(null);
      return;
    }
    let active = true;
    const poll = async () => {
      try {
        const data = await getOpenPnl({});
        if (active) setLivePnl(data);
      } catch {}
    };
    if (!document.hidden) void poll();
    const id = window.setInterval(() => {
      if (!document.hidden) void poll();
    }, 60_000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [openTrades.length, getOpenPnl]);

  const pnlFor = (id: string) => livePnl?.positions?.find((p: any) => p.id === id);
  const totalOpenR = livePnl?.totalUnrealizedR ?? 0;

  const runProbe = async (pair: string) => {
    setBusy(`probe:${pair}`);
    try {
      const r = await probe({ pair });
      setProbeResult(r);
      setProbeAt(Date.now());
    } catch (e: any) {
      toast.error("Probe failed", { description: e?.message ?? "MEXC klines unavailable." });
    } finally {
      setBusy(null);
    }
  };

  // Auto-probe BTC on first mount so the card is never empty on load.
  const autoProbedRef = useRef(false);
  useEffect(() => {
    if (autoProbedRef.current) return;
    autoProbedRef.current = true;
    void runProbe("BTC");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runTick = async () => {
    if (busy) return;
    setBusy("entry");
    try {
      const r = await tick({});
      toast.success("Entry scan complete", {
        description: `${r?.scanned ?? 0} pairs scanned · ${r?.entries ?? 0} entr${r?.entries === 1 ? "y" : "ies"}`,
      });
    } catch (e: any) {
      toast.error("Entry scan failed", { description: e?.message ?? "Try again." });
    } finally {
      setBusy(null);
    }
  };

  const runExit = async () => {
    if (busy) return;
    setBusy("exit");
    try {
      const r = await exitTick({});
      toast.success("Exit check complete", {
        description: `${r?.checked ?? 0} checked · ${r?.closed ?? 0} closed`,
      });
    } catch (e: any) {
      toast.error("Exit check failed", { description: e?.message ?? "Try again." });
    } finally {
      setBusy(null);
    }
  };

  const toggleEnabled = async () => {
    if (busy) return;
    setBusy("toggle");
    try {
      await setEnabled({ enabled: !enabled });
      toast.success(!enabled ? "Proxy book armed" : "Proxy book paused", {
        description: !enabled
          ? "Its 15m entry cron and 5m exit cron will run on the next tick."
          : "Crons skip while paused — open positions are left untouched.",
      });
    } catch (e: any) {
      toast.error("Could not change state", { description: e?.message ?? "Try again." });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* ── Engine overview ── */}
      <GlassCard>
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex size-10 items-center justify-center rounded-2xl border border-emerald-400/30 bg-gradient-to-br from-emerald-400/20 via-teal-400/10 to-sky-500/20 text-emerald-600 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_16px_-4px_rgba(16,185,129,0.2)]">
              <Waves className="size-5" />
            </span>
            <div>
              <p className="text-base font-extrabold tracking-tight text-slate-900">
                Proxy Book — EMA 7/30 + MACD flip
              </p>
              <p className="text-xs font-medium text-slate-400">
                Closed 15m candles · {(config?.stopLossPct ?? 1.5)}% SL / {(config?.takeProfitPct ?? 3)}% TP ·{" "}
                150-bar time stop · 1h pair cooldown · independent book
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone={enabled ? "up" : "neutral"}>
              <span className={cn("size-1.5 rounded-full", enabled ? "bg-emerald-500 animate-pulse" : "bg-slate-300")} />
              {enabled ? "armed" : "paused"}
            </Chip>
            <Chip tone="brand">
              <Activity className="size-3" /> 15m entries · 5m exits
            </Chip>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat
            label="Balance"
            value={statsReady ? `$${balance.toFixed(2)}` : "…"}
            tone={balance >= START_BALANCE ? "up" : "down"}
            sub={`from $${START_BALANCE} seed`}
          />
          <Stat
            label="Return"
            value={statsReady ? `${ret >= 0 ? "+" : ""}${ret.toFixed(1)}%` : "…"}
            tone={ret >= 0 ? "up" : "down"}
          />
          <Stat label="Open" value={openTrades.length} />
          <Stat label="Closed" value={statsReady ? closedCount : "…"} />
          <Stat
            label="Win rate"
            value={statsReady && closedCount > 0 ? `${winRate.toFixed(0)}%` : "—"}
            tone={winRate >= 50 ? "up" : winRate > 0 ? "down" : "flat"}
            sub={`${wins} wins`}
          />
          <Stat
            label="Realized PnL"
            value={statsReady ? signedUsd(totalPnl) : "…"}
            tone={totalPnl >= 0 ? "up" : "down"}
          />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/50 pt-3.5">
          <Button
            size="sm"
            variant="outline"
            className="h-8 rounded-xl border border-white/70 bg-white/60 px-3 text-xs font-semibold text-slate-700 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-md transition-all hover:bg-white/85"
            onClick={runTick}
            disabled={busy !== null}
          >
            {busy === "entry" ? <Loader2 className="mr-1.5 size-3 animate-spin" /> : <Play className="mr-1.5 size-3" />}
            Run entry scan
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-8 rounded-xl border border-white/70 bg-white/60 px-3 text-xs font-semibold text-slate-700 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-md transition-all hover:bg-white/85"
            onClick={runExit}
            disabled={busy !== null}
          >
            {busy === "exit" ? <Loader2 className="mr-1.5 size-3 animate-spin" /> : <Gauge className="mr-1.5 size-3" />}
            Check exits
          </Button>
          <Button
            size="sm"
            variant="outline"
            className={cn(
              "h-8 rounded-xl px-3 text-xs font-semibold backdrop-blur-md transition-all shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)]",
              enabled
                ? "border border-rose-300/60 bg-rose-50/70 text-rose-600 hover:bg-rose-100/90"
                : "border border-emerald-300/60 bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100/90",
            )}
            onClick={toggleEnabled}
            disabled={busy !== null}
          >
            {busy === "toggle" ? (
              <Loader2 className="mr-1.5 size-3 animate-spin" />
            ) : enabled ? (
              <Square className="mr-1.5 size-3" />
            ) : (
              <Play className="mr-1.5 size-3" />
            )}
            {enabled ? "Pause book" : "Arm book"}
          </Button>
          {account?.lastScanResult && (
            <span className="ml-auto text-[11px] font-medium text-slate-400">
              last scan {account.lastScanTime ? pht(account.lastScanTime) : "—"} · {account.lastScanResult}
            </span>
          )}
        </div>
      </GlassCard>

      {/* ── Mechanic probe ── */}
      <GlassCard
        icon={<FlaskConical className="size-4" />}
        title="Mechanic probe"
        subtitle="Newest closed 15m bar per pair — proves the flip engine is producing signals, not just quiet"
        action={
          probeResult?.flip ? (
            <Chip tone={probeResult.flip === "LONG" ? "up" : "down"}>flip · {probeResult.flip}</Chip>
          ) : (
            <Chip tone="neutral">no flip on last bar</Chip>
          )
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={probePair}
            onChange={(e) => {
              setProbePair(e.target.value);
              void runProbe(e.target.value);
            }}
            className="h-8 rounded-xl border border-white/70 bg-white/60 px-2.5 text-xs font-semibold text-slate-700 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-md outline-none focus:border-sky-300"
          >
            {LAYER1_PAIRS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="outline"
            className="h-8 rounded-xl border border-white/70 bg-white/60 px-3 text-xs font-semibold text-slate-700 backdrop-blur-md transition-all hover:bg-white/85"
            onClick={() => runProbe(probePair)}
            disabled={busy === `probe:${probePair}`}
          >
            {busy === `probe:${probePair}` ? (
              <Loader2 className="mr-1.5 size-3 animate-spin" />
            ) : (
              <Activity className="mr-1.5 size-3" />
            )}
            Refresh
          </Button>
          {probeAt && <span className="text-[10px] text-slate-400">read {pht(probeAt)}</span>}
        </div>

        {!probeResult ? (
          <p className="py-6 text-center text-xs text-slate-400">Reading MEXC klines…</p>
        ) : !probeResult.ready ? (
          <p className="py-6 text-center text-xs text-slate-400">
            Only {probeResult.bars} bars cached — needs {200} to warm up the 30-EMA.
          </p>
        ) : (
          <>
            <div className="mt-3.5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <ProbeValue
                label="EMA 7"
                value={price(probeResult.emaFast, 6)}
                tone={probeResult.trend === "up" ? "up" : "down"}
              />
              <ProbeValue
                label="EMA 30"
                value={price(probeResult.emaSlow, 6)}
                tone={probeResult.trend === "up" ? "down" : "up"}
              />
              <ProbeValue
                label="Histogram prev → last"
                value={`${Number(probeResult.histPrev).toFixed(5)} → ${Number(probeResult.histCur).toFixed(5)}`}
                tone={probeResult.flip ? "brand" : "flat"}
              />
              <ProbeValue
                label="Last closed bar (PHT)"
                value={pht(probeResult.barCloseTime)}
                tone="flat"
              />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Chip tone={probeResult.trend === "up" ? "up" : "down"}>
                trend gate · EMA7 {probeResult.trend === "up" ? "above" : "below"} EMA30
              </Chip>
              <Chip tone="neutral">{probeResult.bars} bars evaluated</Chip>
              {probeResult.flip && (
                <Chip tone={probeResult.flip === "LONG" ? "up" : "down"}>
                  qualifying {probeResult.flip} flip on the last bar
                </Chip>
              )}
            </div>
          </>
        )}
      </GlassCard>

      {/* ── Open positions ── */}
      <GlassCard
        icon={<Activity className="size-4" />}
        title={`Open positions (${openTrades.length})`}
        subtitle="SL / TP first-touch · SL wins if one bar spans both · 150-bar time stop"
        action={
          livePnl && openTrades.length > 0 ? (
            <Chip tone={totalOpenR >= 0 ? "up" : "down"}>
              open {totalOpenR >= 0 ? "+" : ""}{totalOpenR.toFixed(2)}R
            </Chip>
          ) : undefined
        }
      >
        {openTradesQuery === undefined ? (
          <p className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
            <Loader2 className="size-3.5 animate-spin" /> Loading open positions…
          </p>
        ) : openTrades.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-400">
            Flat — the book scans {LAYER1_PAIRS.length} pairs on every closed 15m bar.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-white/60 bg-white/30 backdrop-blur-xl">
            <table className="w-full border-separate border-spacing-0">
              <FrostHead>
                <Th>Coin</Th>
                <Th>Side</Th>
                <Th right>Entry</Th>
                <Th right>Mark</Th>
                <Th right>SL</Th>
                <Th right>TP</Th>
                <Th right>Live PnL</Th>
                <Th>Entry (PHT)</Th>
                <Th>Hold</Th>
                <Th right>Risk</Th>
                <Th></Th>
              </FrostHead>
              <tbody>
                {openTrades.map((t: any, i: number) => {
                  const holdMs = Math.max(0, now - t.entryTime);
                  const barsHeld = Math.floor(holdMs / 900_000);
                  const progress = (barsHeld / 150) * 100;
                  // Risk in USD straight off the position: size × the stop
                  // distance is what the book actually loses at SL (paperTrades
                  // stores no riskUsd field — deriving it avoids a schema change).
                  const riskUsd =
                    Number(t.sizeCoin ?? 0) * Math.abs(Number(t.entryPrice ?? 0) - Number(t.slPrice ?? 0));
                  const live = pnlFor(t._id);
                  const liveWinning = live?.winning ?? false;
                  const liveR = Number(live?.pnlR ?? 0);
                  const liveUsd = Number(live?.pnlUsd ?? 0);
                  return (
                    <tr key={t._id} className={cn(i % 2 === 1 && "bg-white/20", "transition-colors hover:bg-white/40")}>
                      <Td className="font-bold tracking-tight text-slate-900">{t.coin ?? "Unknown"}</Td>
                      <Td>
                        <SidePill side={t.type ?? "SHORT"} />
                      </Td>
                      <Td right className="font-mono font-medium">{price(t.entryPrice)}</Td>
                      <Td right className="font-mono font-semibold text-slate-700">{live?.currentPrice ? price(live.currentPrice) : "—"}</Td>
                      <Td right className="font-mono font-semibold text-rose-600">{price(t.slPrice, 6)}</Td>
                      <Td right className="font-mono font-semibold text-emerald-600">{price(t.tpPrice, 6)}</Td>
                      <Td right>
                        {live && live.currentPrice > 0 ? (
                          <div className="flex flex-col items-end gap-0.5">
                            <span className={cn("font-mono text-[11px] font-bold tabular-nums", liveWinning ? "text-emerald-600" : "text-rose-500")}>
                              {liveR >= 0 ? "+" : ""}{liveR.toFixed(2)}R
                            </span>
                            <span className={cn("font-mono text-[10px] tabular-nums", liveWinning ? "text-emerald-500/80" : "text-rose-400/80")}>
                              {signedUsd(liveUsd)}
                            </span>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
                      </Td>
                      <Td className="font-mono text-[11px] text-slate-500">{t.entryTime ? pht(t.entryTime) : "—"}</Td>
                      <Td className="font-mono text-[11px] text-slate-500">{dur(holdMs)}</Td>
                      <Td right>
                        <div className="flex flex-col items-end gap-1">
                          <span className="font-mono text-[11px] font-bold tabular-nums text-slate-600">
                            ${riskUsd.toFixed(2)}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[9px] font-medium text-slate-400">{barsHeld}/150b</span>
                            <Meter pct={progress} tone="brand" className="w-14" />
                          </div>
                        </div>
                      </Td>
                      <Td className="text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7.5 rounded-xl border border-rose-300/60 bg-rose-50/70 px-3 text-xs font-semibold text-rose-600 shadow-[inset_0_1px_1px_rgba(255,255,255,0.8)] backdrop-blur-md transition-all hover:bg-rose-100/90"
                          disabled={closing === t._id}
                          onClick={async () => {
                            setClosing(t._id);
                            try {
                              await closeManual({ tradeId: t._id });
                              toast.success(`${t.coin} close requested`);
                            } catch (e: any) {
                              toast.error("Paper close failed", {
                                description: e?.message ?? "Unable to close this position.",
                              });
                            } finally {
                              setClosing(null);
                            }
                          }}
                        >
                          {closing === t._id ? (
                            <Loader2 className="mr-1 size-3 animate-spin" />
                          ) : (
                            <Square className="mr-1 size-3" />
                          )}
                          Close
                        </Button>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* ── Closed ledger ── */}
      <GlassCard
        icon={<ListOrdered className="size-4" />}
        title={`Closed trades (${statsReady ? closedCount : "…"})`}
        subtitle={totalPnl !== 0 ? `realized ${signedUsd(totalPnl)}` : "newest 40 in this book"}
      >
        {closedQuery === undefined ? (
          <p className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
            <Loader2 className="size-3.5 animate-spin" /> Loading closed history…
          </p>
        ) : closedTrades.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-400">
            No closed trades yet — the book opened with a $150 seed.
          </p>
        ) : (
          <div className="max-h-[26rem] overflow-x-auto overflow-y-auto rounded-2xl border border-white/60 bg-white/30 backdrop-blur-xl">
            <table className="w-full border-separate border-spacing-0">
              <FrostHead>
                <Th>Coin</Th>
                <Th>Side</Th>
                <Th right>Entry</Th>
                <Th right>Exit</Th>
                <Th>Reason</Th>
                <Th right>R</Th>
                <Th right>PnL</Th>
                <Th right>MFE</Th>
                <Th right>Bars</Th>
                <Th>Closed (PHT)</Th>
              </FrostHead>
              <tbody>
                {closedTrades.map((t: any, i: number) => {
                  const r = Number(t.realizedR ?? 0);
                  const pnlUsd = Number(t.pnlUsd ?? 0);
                  const isWin = pnlUsd > 0;
                  return (
                    <tr key={t._id} className={cn(i % 2 === 1 && "bg-white/15", "transition-colors hover:bg-white/30")}>
                      <Td className="font-semibold text-slate-700">{t.coin}</Td>
                      <Td>
                        <SidePill side={t.type} />
                      </Td>
                      <Td right>{price(t.entryPrice)}</Td>
                      <Td right>{price(t.exitPrice)}</Td>
                      <Td>
                        <Chip
                          tone={
                            (t.reason ?? "").includes("Take Profit")
                              ? "up"
                              : (t.reason ?? "").includes("Stop Loss")
                                ? "down"
                                : "neutral"
                          }
                        >
                          {t.reason ?? "—"}
                        </Chip>
                      </Td>
                      <Td right className={cn("font-semibold", isWin ? "text-emerald-600" : "text-rose-500")}>
                        {r >= 0 ? "+" : ""}
                        {r.toFixed(2)}R
                      </Td>
                      <Td right className={cn("font-semibold", isWin ? "text-emerald-600" : "text-rose-500")}>
                        {signedUsd(pnlUsd)}
                      </Td>
                      <Td right>{t.mfeR != null ? <span className="text-emerald-600">{Number(t.mfeR).toFixed(1)}R</span> : "—"}</Td>
                      <Td right className="text-[11px] text-slate-500">{t.barsHeld != null ? `${t.barsHeld}b` : "—"}</Td>
                      <Td className="text-[11px] text-slate-500">{t.exitTime ? pht(t.exitTime) : "—"}</Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
    </div>
  );
}

function ProbeValue({
  label,
  value,
  tone = "flat",
}: {
  label: string;
  value: ReactNode;
  tone?: "up" | "down" | "flat" | "brand";
}) {
  return (
    <div className="min-w-0 rounded-xl border border-white/50 bg-white/35 px-3 py-2.5">
      <p className="text-[9px] font-semibold uppercase tracking-wider text-slate-400">{label}</p>
      <p
        className={cn(
          "mt-0.5 truncate font-mono text-xs font-bold tabular-nums",
          tone === "up"
            ? "text-emerald-600"
            : tone === "down"
              ? "text-rose-600"
              : tone === "brand"
                ? "text-sky-600"
                : "text-slate-700",
        )}
        title={typeof value === "string" ? value : undefined}
      >
        {value}
      </p>
    </div>
  );
}
