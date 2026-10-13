import { useEffect, useMemo, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";
import { Button } from "@/components/ui/button";
import { LAYER1_PAIRS } from "@/lib/tracked-pairs";
import { cn } from "@/lib/utils";
import {
  BarChart3,
  ListOrdered,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { toast } from "sonner";

const PAGE_SIZE = 20;
type Tab = "trades" | "data";

export function ShortMeanReversionPanel() {
  const [tab, setTab] = useState<Tab>("trades");
  const accountQuery = useQuery(
    (api as any).paperTrading.getShortMeanReversionAccount,
    {},
  );
  const ensureAccount = useMutation(
    (api as any).paperTrading.ensureShortMeanReversionAccount,
  );
  const open = useQuery(
    (api as any).paperTrading.getShortMeanReversionOpenTrades,
    {},
  );
  const stats = useQuery(
    (api as any).paperTrading.getShortMeanReversionStats,
    {},
  );
  const setEnabled = useMutation(
    (api as any).paperTrading.setShortMeanReversionEnabled,
  );
  const closeManual = useAction(
    (api as any).shortMeanReversion.manualCloseShortMeanReversion,
  );
  const runScan = useAction(
    (api as any).shortMeanReversion.shortMeanReversionTick,
  );
  const resolveExits = useAction(
    (api as any).shortMeanReversion.resolveShortMeanReversionExits,
  );
  const ensureStats = useMutation(
    (api as any).paperTrading.ensureShortMeanReversionStats,
  );
  const [pending, setPending] = useState<string | null>(null);
  const [pageIdx, setPageIdx] = useState(0);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const pageRes = useQuery(
    (api as any).paperTrading.getShortMeanReversionClosedPage,
    { cursor: cursors[pageIdx] ?? null, limit: PAGE_SIZE },
  );
  const rows = pageRes?.page ?? [];
  const trades = useQuery(
    (api as any).paperTrading.getShortMeanReversionTrades,
    tab === "data" ? {} : "skip",
  );
  const initialized = Boolean(accountQuery);
  const enabled = Boolean(accountQuery?.enabled);
  const openRows = (open ?? []) as any[];
  const closedCount = Number(stats?.closedCount ?? 0);
  const balance = Number(accountQuery?.balance ?? 150);
  const startBalance = Number(accountQuery?.startBalance ?? 150);
  const returnPct = startBalance
    ? ((balance - startBalance) / startBalance) * 100
    : 0;
  const lastScan = accountQuery?.lastScanTime
    ? new Date(accountQuery.lastScanTime).toLocaleString()
    : "Not run yet";
  const coinCount = LAYER1_PAIRS.length;

  useEffect(() => {
    if (accountQuery === null) {
      void ensureAccount({}).catch(() => {});
      void ensureStats({}).catch(() => {});
    }
  }, [accountQuery, ensureAccount, ensureStats]);

  const invoke = async (label: string, task: () => Promise<any>) => {
    setPending(label);
    try {
      const result = await task();
      if (result?.status === "paused")
        toast.info("Book is paused; resume it before scanning.");
      else
        toast.success(
          `${label} complete${result?.entries != null ? ` · ${result.entries} entries` : ""}`,
        );
    } catch (error: any) {
      toast.error(error?.message ?? `${label} failed`);
    } finally {
      setPending(null);
    }
  };

  const toggle = async () => {
    setPending("toggle");
    try {
      await setEnabled({ enabled: !enabled });
      toast.success(enabled ? "Paper book paused" : "Paper book resumed");
    } catch (error: any) {
      toast.error(error?.message ?? "Could not change book state");
    } finally {
      setPending(null);
    }
  };

  const close = async (tradeId: string, coin: string) => {
    setPending(tradeId);
    try {
      await closeManual({ tradeId });
      toast.success(`${coin} paper position closed`);
    } catch (error: any) {
      toast.error(error?.message ?? "Close failed");
    } finally {
      setPending(null);
    }
  };

  const nextPage = () => {
    if (!pageRes?.continueCursor || pageRes.isDone) return;
    setCursors((current) => {
      const next = [...current];
      next[pageIdx + 1] = pageRes.continueCursor;
      return next;
    });
    setPageIdx((current) => current + 1);
  };

  return (
    <div className="space-y-4">
      <GlassCard className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-extrabold text-slate-900">
                MEXC Short Mean Reversion
              </h2>
              <span
                className={cn(
                  "rounded-full px-2 py-1 text-[10px] font-bold",
                  enabled
                    ? "bg-emerald-100 text-emerald-700"
                    : "bg-amber-100 text-amber-700",
                )}
              >
                {enabled ? "RUNNING · PAPER" : "PAUSED · PAPER"}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Closed 15m pump-reversal signals · short entries only · no
              exchange orders
            </p>
            <p className="mt-1 text-[10px] text-slate-400">
              Universe: {coinCount} Layer 2 tracked contracts · scan status:{" "}
              {accountQuery === undefined
                ? "loading…"
                : (accountQuery?.lastScanResult ?? "not scanned")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!initialized || !!pending}
              onClick={() => void toggle()}
            >
              {pending === "toggle" ? (
                <Loader2 className="mr-1 size-3 animate-spin" />
              ) : enabled ? (
                <Pause className="mr-1 size-3" />
              ) : (
                <Play className="mr-1 size-3" />
              )}
              {enabled ? "Pause" : "Start paper book"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!enabled || !!pending}
              onClick={() => void invoke("Scan", () => runScan({}))}
            >
              {pending === "Scan" ? (
                <Loader2 className="mr-1 size-3 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 size-3" />
              )}{" "}
              Run scan
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!!pending}
              onClick={() => void invoke("Exit check", () => resolveExits({}))}
            >
              Check exits
            </Button>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          <MiniStat label="Balance" value={`$${balance.toFixed(2)}`} />
          <MiniStat
            label="Return"
            value={`${returnPct >= 0 ? "+" : ""}${returnPct.toFixed(2)}%`}
          />
          <MiniStat label="Open" value={`${openRows.length} / 3`} />
          <MiniStat label="Closed" value={String(closedCount)} />
          <MiniStat
            label="Win rate"
            value={`${closedCount ? ((Number(stats?.wins ?? 0) / closedCount) * 100).toFixed(1) : "0.0"}%`}
          />
          <MiniStat
            label="Realized PnL"
            value={`${Number(stats?.realizedPnl ?? 0) >= 0 ? "+" : "−"}$${Math.abs(Number(stats?.realizedPnl ?? 0)).toFixed(2)}`}
          />
          <MiniStat label="Last scan" value={lastScan} />
        </div>
      </GlassCard>

      <div className="flex w-fit gap-1 rounded-2xl border border-white/70 bg-white/40 p-1">
        {(
          [
            { key: "trades", label: "Trades", icon: ListOrdered },
            { key: "data", label: "Advanced Data", icon: BarChart3 },
          ] as const
        ).map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={cn(
              "flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold",
              tab === key
                ? "bg-white text-slate-900 shadow-sm"
                : "text-slate-500 hover:bg-white/50",
            )}
          >
            <Icon className="size-3.5" />
            {label}
          </button>
        ))}
      </div>

      {tab === "trades" ? (
        <div className="space-y-4">
          <GlassCard className="p-4">
            <div className="mb-3 flex items-center gap-2">
              <ShieldAlert className="size-4 text-amber-600" />
              <h3 className="text-sm font-bold text-slate-800">
                Paper risk policy
              </h3>
            </div>
            <p className="text-xs leading-5 text-slate-600">
              Risk 0.5% equity per trade · maximum 3× notional leverage ·
              maximum 3 positions and 3× combined book notional · entries pause
              at −2.5% of start equity (realized + open marked loss) · fees
              modeled at 0.08% taker entry / 0.06–0.08% exit, with adverse
              slippage and sampled funding.
            </p>
            <p className="mt-1 text-[10px] text-slate-400">
              BTC/ETH: RSI(7) ≥82, RSI(14) ≥68. Alts: ≥86 / ≥72. Entry requires
              overbought BB/pump setup, elevated volume, downside confirmation,
              positive funding, liquid spread/turnover, and no extreme BTC bull
              regime.
            </p>
          </GlassCard>

          <GlassCard className="p-4">
            <h3 className="mb-3 text-sm font-bold text-slate-800">
              Open short positions
            </h3>
            {openRows.length === 0 ? (
              <p className="text-xs text-slate-400">No open positions.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b text-left text-slate-400">
                      <th className="p-2">Coin</th>
                      <th className="p-2">Entry</th>
                      <th className="p-2">Stop</th>
                      <th className="p-2">Mean target</th>
                      <th className="p-2">Size</th>
                      <th className="p-2">Entered</th>
                      <th className="p-2"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {openRows.map((trade) => (
                      <tr key={trade._id} className="border-b border-slate-100">
                        <td className="p-2 font-bold">{trade.coin} · SHORT</td>
                        <td className="p-2">{formatPrice(trade.entryPrice)}</td>
                        <td className="p-2 text-rose-600">
                          {formatPrice(trade.slPrice)}
                        </td>
                        <td className="p-2 text-emerald-700">
                          {formatPrice(trade.tpPrice)}
                        </td>
                        <td className="p-2">
                          {Number(trade.sizeCoin).toPrecision(5)}
                        </td>
                        <td className="p-2">
                          {new Date(trade.entryTime).toLocaleString()}
                        </td>
                        <td className="p-2">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!!pending}
                            onClick={() => void close(trade._id, trade.coin)}
                          >
                            {pending === trade._id ? "Closing…" : "Close"}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </GlassCard>

          <GlassCard className="p-4">
            <h3 className="mb-3 text-sm font-bold text-slate-800">
              Closed trades
            </h3>
            {pageRes === undefined ? (
              <p className="text-xs text-slate-400">Loading ledger…</p>
            ) : rows.length === 0 ? (
              <p className="text-xs text-slate-400">
                No closed trades yet. Start the paper book to collect a forward
                record.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b text-left text-slate-400">
                      <th className="p-2">Coin</th>
                      <th className="p-2">Entry</th>
                      <th className="p-2">Exit</th>
                      <th className="p-2">Reason</th>
                      <th className="p-2">Net PnL</th>
                      <th className="p-2">RSI 7 / 14</th>
                      <th className="p-2">Fees / Funding</th>
                      <th className="p-2">Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((trade: any) => (
                      <tr key={trade._id} className="border-b border-slate-100">
                        <td className="p-2 font-bold">{trade.coin} · SHORT</td>
                        <td className="p-2">{formatPrice(trade.entryPrice)}</td>
                        <td className="p-2">{formatPrice(trade.exitPrice)}</td>
                        <td className="p-2">{trade.reason}</td>
                        <td
                          className={cn(
                            "p-2 font-semibold",
                            Number(trade.pnlUsd) >= 0
                              ? "text-emerald-700"
                              : "text-rose-600",
                          )}
                        >
                          {Number(trade.pnlUsd) >= 0 ? "+" : "−"}$
                          {Math.abs(Number(trade.pnlUsd ?? 0)).toFixed(3)}
                        </td>
                        <td className="p-2">
                          {trade.shortMrRsi7?.toFixed(1) ?? "—"} /{" "}
                          {trade.shortMrRsi14?.toFixed(1) ?? "—"}
                        </td>
                        <td className="p-2">
                          ${Number(trade.totalFeesUsd ?? 0).toFixed(3)} / $
                          {Number(trade.fundingCostUsd ?? 0).toFixed(3)}
                        </td>
                        <td className="p-2">
                          {new Date(trade.entryTime).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="mt-3 flex items-center justify-between text-xs">
              <Button
                variant="outline"
                size="sm"
                disabled={pageIdx === 0 || !!pending}
                onClick={() => setPageIdx((page) => Math.max(0, page - 1))}
              >
                Previous
              </Button>
              <span>Page {pageIdx + 1}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={!pageRes || pageRes.isDone}
                onClick={nextPage}
              >
                Next
              </Button>
            </div>
          </GlassCard>
        </div>
      ) : (
        <InlineErrorBoundary label="Short mean-reversion Advanced Data">
          {trades === undefined ? (
            <GlassCard className="p-6 text-center text-xs text-slate-400">
              Loading short-book analytics…
            </GlassCard>
          ) : (
            <AdvancedShortStats
              trades={trades as any[]}
              startBalance={startBalance}
            />
          )}
        </InlineErrorBoundary>
      )}
    </div>
  );
}

function AdvancedShortStats({
  trades,
  startBalance,
}: {
  trades: any[];
  startBalance: number;
}) {
  const {
    closed,
    open,
    pf,
    winRate,
    netPnl,
    fees,
    funding,
    avgHold,
    maxDrawdown,
    byCoin,
    byExit,
  } = useMemo(() => {
    const closed = trades
      .filter(
        (trade) =>
          trade.status === "closed" && Number.isFinite(Number(trade.pnlUsd)),
      )
      .sort((a, b) => Number(a.exitTime) - Number(b.exitTime));
    const open = trades.filter((trade) => trade.status === "open");
    const wins = closed.filter((trade) => Number(trade.pnlUsd) > 0);
    const losses = closed.filter((trade) => Number(trade.pnlUsd) <= 0);
    const grossWin = wins.reduce((sum, trade) => sum + Number(trade.pnlUsd), 0);
    const grossLoss = Math.abs(
      losses.reduce((sum, trade) => sum + Number(trade.pnlUsd), 0),
    );
    const byCoin = new Map<
      string,
      {
        count: number;
        wins: number;
        pnl: number;
        fees: number;
        funding: number;
        holdMs: number;
        rsi7: number;
        rsi14: number;
        volumeRatio: number;
        spread: number;
        oi: number;
      }
    >();
    const byExit = new Map<
      string,
      { count: number; wins: number; pnl: number }
    >();
    let equity = startBalance;
    let peak = equity;
    let maxDrawdown = 0;
    for (const trade of closed) {
      const pnl = Number(trade.pnlUsd ?? 0);
      equity += pnl;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(
        maxDrawdown,
        peak > 0 ? ((peak - equity) / peak) * 100 : 0,
      );
      const coin = String(trade.coin);
      const pair = byCoin.get(coin) ?? {
        count: 0,
        wins: 0,
        pnl: 0,
        fees: 0,
        funding: 0,
        holdMs: 0,
        rsi7: 0,
        rsi14: 0,
        volumeRatio: 0,
        spread: 0,
        oi: 0,
      };
      pair.count++;
      pair.wins += pnl > 0 ? 1 : 0;
      pair.pnl += pnl;
      pair.fees += Number(trade.totalFeesUsd ?? 0);
      pair.funding += Number(trade.fundingCostUsd ?? 0);
      pair.holdMs += Math.max(
        0,
        Number(trade.exitTime ?? trade.entryTime) - Number(trade.entryTime),
      );
      pair.rsi7 += Number(trade.shortMrRsi7 ?? 0);
      pair.rsi14 += Number(trade.shortMrRsi14 ?? 0);
      pair.volumeRatio += Number(trade.shortMrVolumeRatio ?? 0);
      pair.spread += Number(trade.spreadPct ?? 0);
      pair.oi += Number(trade.oiAtEntry ?? 0);
      byCoin.set(coin, pair);
      const reason = String(trade.reason ?? "Unknown");
      const exit = byExit.get(reason) ?? { count: 0, wins: 0, pnl: 0 };
      exit.count++;
      exit.wins += pnl > 0 ? 1 : 0;
      exit.pnl += pnl;
      byExit.set(reason, exit);
    }
    return {
      closed,
      open,
      pf: grossLoss ? grossWin / grossLoss : grossWin ? Infinity : 0,
      winRate: closed.length ? (wins.length / closed.length) * 100 : 0,
      netPnl: closed.reduce((sum, trade) => sum + Number(trade.pnlUsd ?? 0), 0),
      fees: closed.reduce(
        (sum, trade) => sum + Number(trade.totalFeesUsd ?? 0),
        0,
      ),
      funding: closed.reduce(
        (sum, trade) => sum + Number(trade.fundingCostUsd ?? 0),
        0,
      ),
      avgHold: closed.length
        ? closed.reduce(
            (sum, trade) =>
              sum +
              Math.max(
                0,
                Number(trade.exitTime ?? trade.entryTime) -
                  Number(trade.entryTime),
              ),
            0,
          ) / closed.length
        : 0,
      maxDrawdown,
      byCoin: [...byCoin.entries()].sort((a, b) => b[1].pnl - a[1].pnl),
      byExit: [...byExit.entries()],
    };
  }, [trades, startBalance]);
  const metricRows = [
    ["Closed / Open", `${closed.length} / ${open.length}`],
    ["Win rate", `${winRate.toFixed(1)}%`],
    ["Net profit factor", pf === Infinity ? "∞" : pf.toFixed(2)],
    [
      "Net realized PnL",
      `${netPnl >= 0 ? "+" : "−"}$${Math.abs(netPnl).toFixed(3)}`,
    ],
    ["Fees", `$${fees.toFixed(3)}`],
    [
      "Funding cashflow",
      `${funding <= 0 ? "+" : "−"}$${Math.abs(funding).toFixed(3)}`,
    ],
    ["Mean hold", closed.length ? `${(avgHold / 3_600_000).toFixed(1)}h` : "—"],
    ["Closed-trade max drawdown", `${maxDrawdown.toFixed(2)}%`],
  ];
  return (
    <div className="space-y-4">
      <GlassCard className="p-4">
        <h3 className="mb-3 text-sm font-bold text-slate-800">
          Short-book performance & risk
        </h3>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {metricRows.map(([label, value]) => (
            <MiniStat key={label} label={label} value={value} />
          ))}
        </div>
        <p className="mt-3 text-[10px] text-slate-400">
          All figures are the forward paper record; PF uses realized net PnL.
          Funding is an estimate from the sampled entry rate applied across
          crossed 8-hour settlement boundaries. It is not historical
          settlement-rate replay.
        </p>
      </GlassCard>
      <GlassCard className="p-4">
        <h3 className="mb-3 text-sm font-bold text-slate-800">
          Per-coin short results
        </h3>
        {byCoin.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b text-left text-slate-400">
                  <th className="p-2">Coin</th>
                  <th className="p-2">Trades</th>
                  <th className="p-2">Win rate</th>
                  <th className="p-2">Net PnL</th>
                  <th className="p-2">Avg hold</th>
                  <th className="p-2">Fees</th>
                  <th className="p-2">Net funding</th>
                  <th className="p-2">Avg RSI 7/14</th>
                  <th className="p-2">Vol ratio</th>
                  <th className="p-2">Spread</th>
                  <th className="p-2">OI (contracts)</th>
                </tr>
              </thead>
              <tbody>
                {byCoin.map(([coin, row]) => (
                  <tr key={coin} className="border-b border-slate-100">
                    <td className="p-2 font-bold">{coin}</td>
                    <td className="p-2">{row.count}</td>
                    <td className="p-2">
                      {((row.wins / row.count) * 100).toFixed(1)}%
                    </td>
                    <td
                      className={cn(
                        "p-2 font-semibold",
                        row.pnl >= 0 ? "text-emerald-700" : "text-rose-600",
                      )}
                    >
                      {row.pnl >= 0 ? "+" : "−"}${Math.abs(row.pnl).toFixed(3)}
                    </td>
                    <td className="p-2">
                      {(row.holdMs / row.count / 3_600_000).toFixed(1)}h
                    </td>
                    <td className="p-2">${row.fees.toFixed(3)}</td>
                    <td className="p-2">
                      {row.funding <= 0 ? "+" : "−"}$
                      {Math.abs(row.funding).toFixed(3)}
                    </td>
                    <td className="p-2">
                      {(row.rsi7 / row.count).toFixed(1)} /{" "}
                      {(row.rsi14 / row.count).toFixed(1)}
                    </td>
                    <td className="p-2">
                      {(row.volumeRatio / row.count).toFixed(2)}×
                    </td>
                    <td className="p-2">
                      {(row.spread / row.count).toFixed(3)}%
                    </td>
                    <td className="p-2">
                      {(row.oi / row.count).toLocaleString("en-US", {
                        maximumFractionDigits: 1,
                      })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-slate-400">No closed trades yet.</p>
        )}
      </GlassCard>
      <GlassCard className="p-4">
        <h3 className="mb-3 text-sm font-bold text-slate-800">
          Exit-reason breakdown
        </h3>
        <div className="grid gap-2 sm:grid-cols-2">
          {byExit.map(([reason, row]) => (
            <div
              key={reason}
              className="rounded-xl border border-white/60 bg-white/50 px-3 py-2"
            >
              <p className="text-xs font-bold text-slate-800">{reason}</p>
              <p className="text-[10px] text-slate-500">
                {row.count} trades · {((row.wins / row.count) * 100).toFixed(1)}
                % wins · {row.pnl >= 0 ? "+" : "−"}$
                {Math.abs(row.pnl).toFixed(3)}
              </p>
            </div>
          ))}
        </div>
      </GlassCard>
    </div>
  );
}

function MiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-white/60 bg-white/50 px-3 py-2">
      <p className="text-[9px] font-semibold uppercase tracking-wide text-slate-400">
        {label}
      </p>
      <p className="truncate text-sm font-bold text-slate-800">{value}</p>
    </div>
  );
}
function formatPrice(price: number) {
  return Number(price).toLocaleString("en-US", {
    maximumFractionDigits: Number(price) < 1 ? 6 : 3,
  });
}
