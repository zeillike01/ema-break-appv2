/**
 * ShortEntryPanel — the short-only book's surface ("/dashboard" → Short).
 *
 * WHAT THIS BOOK IS (src/lib/short-entry/): a bearish continuation system that
 * waits for a 4H market structure of higher highs, then a break of the
 * protected low (CHOCH) on a bar with buyer exhaustion in net volume; the 15m
 * book only enters on a pullback that rejects the 15m EMA21 with the trend.
 * Its entry, stop and TP1 are frozen at order time — this panel shows the
 * engine's step logs so a "no trade" is explainable rather than mysterious.
 *
 * I/O: the header is ONE `bookStats` doc (maintained by the shared close path),
 * open positions are an open-only index read, and the engine grid is the
 * `shortEntryState` docs (≤ one per tracked pair). Nothing here subscribes to
 * the trade history.
 *
 * PAPER ONLY: no exchange order is ever sent by this book.
 */
import { useEffect, useRef, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Chip,
  FrostHead,
  Meter,
  SidePill,
  Stat,
  Td,
  Th,
  dur,
  pht,
  signedUsd,
} from "@/components/ui-kit";
import {
  Activity,
  Loader2,
  PlayCircle,
  Square,
  TrendingDown,
} from "lucide-react";
import { toast } from "sonner";

const START_BALANCE = 150;

const price = (value: unknown, digits = 4) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0
    ? `$${n.toLocaleString("en-US", { maximumFractionDigits: digits })}`
    : "—";
};

type LivePosition = {
  id: string;
  coin: string;
  entryPrice: number;
  currentPrice: number;
  pnlUsd: number;
  winning: boolean;
  progressPct: number;
  distToSlPct: number;
  distToTpPct: number;
};

const STATE_TONE: Record<
  string,
  "neutral" | "brand" | "amber" | "down" | "up"
> = {
  IDLE: "neutral",
  WATCH: "amber",
  ARMED: "brand",
  ORDERED: "amber",
  IN_TRADE: "down",
};

export function ShortEntryPanel() {
  const statsQuery = useQuery(api.paperTrading.getShortStats);
  const accountQuery = useQuery(api.paperTrading.getShortAccount);
  const openQuery = useQuery(api.paperTrading.getOpenBookTrades, {
    book: "short",
  });
  const statesQuery = useQuery(api.shortEntry.getEngineStates);
  const ensureStats = useMutation(api.paperTrading.ensureShortStats);
  const getOpenPnl = useAction(api.shortEntry.getShortOpenPnl);
  const runFourHour = useAction(api.shortEntry.runFourHourNow);
  const runFifteenMin = useAction(api.shortEntry.runFifteenMinNow);
  const closeManual = useAction(api.paperTrading.closeTradeManual);

  const [livePnl, setLivePnl] = useState<{
    positions: LivePosition[];
    totalUnrealized: number;
  } | null>(null);
  const [running, setRunning] = useState<"4h" | "15m" | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const ensuredRef = useRef(false);

  const stats = statsQuery ?? null;
  const account: any = accountQuery ?? null;
  const open = openQuery ?? [];
  const states = statesQuery ?? [];

  const closedCount = stats?.closedCount ?? 0;
  const wins = stats?.wins ?? 0;
  const realized = stats?.realizedPnl ?? 0;
  const fees = stats?.totalFeesUsd ?? 0;
  const winRate = closedCount > 0 ? (wins / closedCount) * 100 : 0;
  const deposits = account?.deposits ?? 0;
  const balance =
    account?.balance != null ? account.balance : START_BALANCE + realized;
  const ret = ((balance - START_BALANCE - deposits) / START_BALANCE) * 100;
  const unrealized = livePnl?.totalUnrealized ?? 0;
  const pnlFor = (id: string) => livePnl?.positions.find((p) => p.id === id);

  useEffect(() => {
    if (ensuredRef.current || statsQuery !== null) return;
    ensuredRef.current = true;
    void ensureStats({}).catch(() => {
      ensuredRef.current = false;
    });
  }, [statsQuery, ensureStats]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Aligned with the 15m pass, which is the only thing that can move an open
  // position's mark-to-market bookkeeping.
  useEffect(() => {
    // No reset branch: the stat and per-row lookups are guarded by
    // `open.length`, so a stale snapshot can never paint a closed position.
    if (open.length === 0) return;
    let active = true;
    const poll = async () => {
      try {
        const data = await getOpenPnl({});
        if (active) setLivePnl(data);
      } catch {
        /* display only */
      }
    };
    if (!document.hidden) void poll();
    const id = window.setInterval(() => {
      if (!document.hidden) void poll();
    }, 300_000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [open.length, getOpenPnl]);

  const active = states.filter(
    (d) => d?.state?.state && d.state.state !== "IDLE",
  );
  const idle = states.length - active.length;
  const newestLogDoc = [...states].sort(
    (a, b) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0),
  )[0];
  const logs: any[] = newestLogDoc?.logs ?? [];

  const run = async (which: "4h" | "15m") => {
    setRunning(which);
    try {
      const r: any =
        which === "4h" ? await runFourHour({}) : await runFifteenMin({});
      toast.success(which === "4h" ? "4H pass complete" : "15m pass complete", {
        description: `${r?.results?.length ?? 0} result(s) · ${r?.opened ?? 0} opened · ${r?.closed ?? 0} closed`,
      });
    } catch (e: any) {
      toast.error("Pass failed", { description: e?.message ?? "try again" });
    } finally {
      setRunning(null);
    }
  };

  return (
    <div className="space-y-4">
      <GlassCard
        icon={<TrendingDown className="size-4" />}
        title="Short-only book"
        subtitle="4H structure break + buyer exhaustion, 15m rejection entry · paper, own $150 ledger"
        action={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="h-8 rounded-xl px-3 text-xs font-semibold"
              disabled={running !== null}
              onClick={() => run("4h")}
            >
              {running === "4h" ? (
                <Loader2 className="mr-1 size-3 animate-spin" />
              ) : (
                <PlayCircle className="mr-1 size-3" />
              )}
              4H pass
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 rounded-xl px-3 text-xs font-semibold"
              disabled={running !== null}
              onClick={() => run("15m")}
            >
              {running === "15m" ? (
                <Loader2 className="mr-1 size-3 animate-spin" />
              ) : (
                <PlayCircle className="mr-1 size-3" />
              )}
              15m pass
            </Button>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-2.5 md:grid-cols-5">
          <Stat
            label="Balance"
            value={accountQuery === undefined ? "…" : `$${balance.toFixed(2)}`}
            sub={`start $${START_BALANCE}${deposits > 0 ? ` · +$${deposits.toFixed(2)} added` : ""}`}
            tone="brand"
          />
          <Stat
            label="Open P&L"
            value={open.length === 0 ? "—" : signedUsd(unrealized)}
            sub={`${open.length} open`}
            tone={unrealized >= 0 ? "up" : "down"}
          />
          <Stat
            label="Realized"
            value={statsQuery === undefined ? "…" : signedUsd(realized)}
            sub={fees > 0 ? `fees ${signedUsd(fees)}` : undefined}
            tone={realized >= 0 ? "up" : "down"}
          />
          <Stat
            label="Closed"
            value={statsQuery === undefined ? "…" : closedCount}
            sub={`${wins} win${wins === 1 ? "" : "s"}`}
          />
          <Stat
            label="Win rate"
            value={closedCount > 0 ? `${winRate.toFixed(0)}%` : "—"}
            sub={`return ${ret.toFixed(1)}%`}
            tone={ret >= 0 ? "up" : "down"}
          />
        </div>

        <p className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
          <Chip tone="brand">{states.length || "…"} pairs tracked</Chip>
          <Chip tone={active.length ? "amber" : "neutral"}>
            {active.length} working
          </Chip>
          <Chip tone="neutral">{idle} idle</Chip>
          <span>
            {openQuery === undefined
              ? "loading engine state…"
              : "4H pass arms setups; the 15m pass fills them and owns the bracket."}
          </span>
        </p>
      </GlassCard>

      {/* ── Open positions ── */}
      <GlassCard
        icon={<Activity className="size-4" />}
        title={`Open positions (${open.length})`}
        subtitle={
          open.length
            ? "stop and TP1 are frozen at fill — the 15m pass checks them on every closed bar"
            : undefined
        }
      >
        {openQuery === undefined ? (
          <p className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
            <Loader2 className="size-3.5 animate-spin" /> Loading positions…
          </p>
        ) : open.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-400">
            No open shorts. A position appears only after a 4H CHOCH arms a
            setup and a 15m pullback rejects.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-white/60 bg-white/30 backdrop-blur-xl">
            <table className="w-full border-separate border-spacing-0">
              <FrostHead>
                <Th>Coin</Th>
                <Th>Side</Th>
                <Th right>Entry</Th>
                <Th right>Mark</Th>
                <Th right>Stop</Th>
                <Th right>TP1</Th>
                <Th>Filled</Th>
                <Th>Held</Th>
                <Th right>Unrl. PnL</Th>
                <Th></Th>
              </FrostHead>
              <tbody>
                {open.map((t: any, i: number) => {
                  const live = pnlFor(t._id);
                  const pnlUsd = Number(live?.pnlUsd ?? 0);
                  return (
                    <tr
                      key={t._id}
                      className={cn(
                        i % 2 === 1 && "bg-white/20",
                        "transition-colors hover:bg-white/40",
                      )}
                    >
                      <Td className="font-bold tracking-tight text-slate-900">
                        {t.coin}
                      </Td>
                      <Td>
                        <SidePill side={t.type ?? "SHORT"} />
                      </Td>
                      <Td right className="font-mono font-medium">
                        {price(t.entryPrice)}
                      </Td>
                      <Td right className="font-mono font-medium">
                        {live?.currentPrice ? price(live.currentPrice) : "—"}
                      </Td>
                      <Td
                        right
                        className="font-mono font-semibold text-rose-600"
                      >
                        {price(t.slPrice, 6)}
                      </Td>
                      <Td
                        right
                        className="font-mono font-semibold text-emerald-600"
                      >
                        {price(t.tpPrice, 6)}
                      </Td>
                      <Td className="font-mono text-[11px] text-slate-500">
                        {t.entryTime ? pht(t.entryTime) : "—"}
                      </Td>
                      <Td className="font-mono text-[11px] text-slate-500">
                        {t.entryTime
                          ? dur(Math.max(0, now - t.entryTime))
                          : "—"}
                      </Td>
                      <Td right>
                        {live ? (
                          <div className="flex flex-col items-end gap-1">
                            <span
                              className={cn(
                                "font-mono text-xs font-bold tabular-nums",
                                pnlUsd >= 0
                                  ? "text-emerald-600"
                                  : "text-rose-600",
                              )}
                            >
                              {signedUsd(pnlUsd)}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[9px] font-medium text-slate-400">
                                TP1
                              </span>
                              <Meter
                                pct={Number(live.progressPct ?? 0)}
                                tone={pnlUsd >= 0 ? "up" : "brand"}
                                className="w-16"
                              />
                            </div>
                          </div>
                        ) : (
                          "—"
                        )}
                      </Td>
                      <Td className="text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7.5 rounded-xl border border-rose-300/60 bg-rose-50/70 px-3 text-xs font-semibold text-rose-600 hover:bg-rose-100/90"
                          disabled={closing === t._id}
                          onClick={async () => {
                            setClosing(t._id);
                            try {
                              await closeManual({ tradeId: t._id });
                              toast.success(`${t.coin} close requested`);
                            } catch (e: any) {
                              toast.error("Close failed", {
                                description: e?.message ?? "try again",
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

      {/* ── Engine state + step log ── */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <GlassCard
          icon={<TrendingDown className="size-4" />}
          title={`Engine state (${active.length} working / ${states.length} tracked)`}
          subtitle="IDLE pairs are omitted — the grid only shows coins holding a setup, order or trade"
        >
          {statesQuery === undefined ? (
            <p className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
              <Loader2 className="size-3.5 animate-spin" /> Loading…
            </p>
          ) : active.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-400">
              Every tracked pair is IDLE — no 4H CHOCH has armed a setup. The 4H
              pass runs at :05 past each 4H close.
            </p>
          ) : (
            <div className="max-h-[26rem] overflow-auto rounded-xl border border-white/30">
              <table className="w-full border-separate border-spacing-0">
                <FrostHead>
                  <Th>Coin</Th>
                  <Th>State</Th>
                  <Th>Setup</Th>
                  <Th right>NV</Th>
                  <Th right>Level</Th>
                  <Th>Updated</Th>
                </FrostHead>
                <tbody>
                  {active
                    .sort((a, b) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0))
                    .map((d, i) => {
                      const st = d.state ?? {};
                      const level =
                        st.trade?.fillPrice ??
                        st.order?.entry ??
                        st.setup?.protectedLow;
                      return (
                        <tr
                          key={d._id}
                          className={cn(i % 2 === 1 && "bg-white/15")}
                        >
                          <Td className="font-semibold text-slate-700">
                            {d.symbol}
                          </Td>
                          <Td>
                            <Chip
                              tone={STATE_TONE[String(st.state)] ?? "neutral"}
                            >
                              {String(st.state ?? "—")}
                            </Chip>
                          </Td>
                          <Td className="max-w-[12rem] truncate font-mono text-[11px] text-slate-500">
                            {st.setup?.setupId ?? "—"}
                          </Td>
                          <Td right className="font-mono text-[11px]">
                            {st.setup?.nvScore ?? "null"}
                            {st.setup?.nvQuality ? (
                              <span className="ml-1 text-slate-400">
                                {st.setup.nvQuality}
                              </span>
                            ) : null}
                          </Td>
                          <Td right className="font-mono text-[11px]">
                            {price(level)}
                          </Td>
                          <Td className="font-mono text-[11px] text-slate-500">
                            {d.updatedAt ? pht(d.updatedAt) : "—"}
                          </Td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}
        </GlassCard>

        <GlassCard
          title="Last pass — step log"
          subtitle={
            newestLogDoc
              ? `${newestLogDoc.symbol} · ${pht(newestLogDoc.updatedAt)}`
              : undefined
          }
        >
          {logs.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-400">
              No step log yet. Run a pass, or wait for the next 4H close.
            </p>
          ) : (
            <ul className="max-h-[26rem] space-y-1.5 overflow-auto pr-1">
              {logs.map((l, i) => (
                <li
                  key={i}
                  className="flex items-start gap-2 rounded-xl border border-white/40 bg-white/25 px-2.5 py-1.5"
                >
                  <Chip
                    tone={
                      l.result === "PASS"
                        ? "up"
                        : l.result === "FAIL"
                          ? "down"
                          : "neutral"
                    }
                    className="shrink-0"
                  >
                    {l.step}
                  </Chip>
                  <span className="min-w-0 break-words font-mono text-[11px] leading-relaxed text-slate-600">
                    {l.detail}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </GlassCard>
      </div>
    </div>
  );
}
