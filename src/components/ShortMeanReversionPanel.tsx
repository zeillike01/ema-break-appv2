import { useEffect, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Layer2DataPanel } from "@/components/Layer2DataPanel";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";
import { Button } from "@/components/ui/button";
import { LAYER1_PAIRS } from "@/lib/tracked-pairs";
import {
  SHORT_MR_MAX_OPEN_LIMIT,
  shortMrMaxOpenPositions,
} from "@/lib/short-mean-reversion";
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
  const setMaxOpen = useMutation(
    (api as any).paperTrading.setShortMeanReversionMaxOpen,
  );
  const [maxOpenDraft, setMaxOpenDraft] = useState<string | null>(null);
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
  const maxOpen = shortMrMaxOpenPositions(
    accountQuery?.shortMrMaxOpenPositions,
  );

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

  const saveMaxOpen = async () => {
    const parsed = Number(maxOpenDraft ?? maxOpen);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > SHORT_MR_MAX_OPEN_LIMIT
    ) {
      toast.error(`Enter a whole number from 1 to ${SHORT_MR_MAX_OPEN_LIMIT}`);
      return;
    }
    setPending("max-open");
    try {
      await setMaxOpen({ maxOpenPositions: parsed });
      setMaxOpenDraft(null);
      toast.success(`Max open positions set to ${parsed}`);
    } catch (error: any) {
      toast.error(error?.message ?? "Could not save the position cap");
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
          <MiniStat label="Open" value={`${openRows.length} / ${maxOpen}`} />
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
              maximum {maxOpen} positions and 3× combined book notional ·
              entries pause at −2.5% of start equity (realized + open marked
              loss) · fees modeled at 0.08% taker entry / 0.06–0.08% exit, with
              adverse slippage and sampled funding.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
              <label
                className="font-semibold text-slate-700"
                htmlFor="short-mr-max-open"
              >
                Max open positions
              </label>
              <input
                id="short-mr-max-open"
                type="number"
                min={1}
                max={SHORT_MR_MAX_OPEN_LIMIT}
                step={1}
                className="w-20 rounded-lg border border-slate-200 bg-white px-2 py-1"
                value={maxOpenDraft ?? String(maxOpen)}
                disabled={!initialized || !!pending}
                onChange={(event) => setMaxOpenDraft(event.target.value)}
              />
              <span className="text-slate-400">
                1–{SHORT_MR_MAX_OPEN_LIMIT}. Lowering it never closes existing
                positions; it only blocks new entries.
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={!initialized || !!pending || maxOpenDraft === null}
                onClick={() => void saveMaxOpen()}
              >
                {pending === "max-open" ? (
                  <Loader2 className="mr-1 size-3 animate-spin" />
                ) : null}
                Save cap
              </Button>
            </div>
            <p className="mt-1 text-[10px] text-slate-400">
              BTC/ETH: RSI(7) ≥82, RSI(14) ≥68. Alts: ≥86 / ≥72. Entry requires
              overbought BB/pump setup, elevated volume, downside confirmation,
              positive funding, a tight spread, and no extreme BTC bull regime.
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
          <Layer2DataPanel
            trades={trades === undefined ? null : (trades as any[])}
            loading={trades === undefined}
            bookLabel="Short mean-reversion"
          />
        </InlineErrorBoundary>
      )}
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
