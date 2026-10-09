/**
 * WOLFE BOOK PANEL — the forward record for the wolfe-waves strategy.
 *
 * This book trades the luxphase2 `wolfe-waves` StratDef forward on 1H bars
 * (hourly wolfe tick, Layer-1 ex-BTC + 10 Wolfe extras, 1xATR stop / 2R target /
 * SMA20 signal exits). It is not a layer2 derivative and shares no signal
 * path with the other books — the only number that matters is whether the
 * forward record rhymes with the 4Y backtest (+177.5% avg/coin, Sharpe 1.55).
 *
 * Stats are derived from the closed ledger with the same maths as the A+
 * panel so cross-book reads stay comparable.
 */
import { useEffect, useMemo } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { WolfeAnalyticsPanel } from "./WolfeAnalyticsPanel";
import { FlaskConical, Radar, Waves } from "lucide-react";

type ClosedRow = {
  realizedR?: number;
  pnlUsd?: number;
  status: string;
};

type BookMetrics = {
  n: number;
  wr: number;
  pf: number;
  net: number;
  rPerT: number;
  maxDD: number;
};

/** Same maths as the A+ panel — cross-book reads stay comparable. */
function metrics(trades: ClosedRow[]): BookMetrics {
  const rs = trades
    .filter((t) => t.status === "closed" && Number.isFinite(t.realizedR))
    .map((t) => t.realizedR as number);
  if (rs.length === 0) {
    return { n: 0, wr: NaN, pf: NaN, net: 0, rPerT: NaN, maxDD: 0 };
  }
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let gp = 0;
  let gl = 0;
  let wins = 0;
  for (const r of rs) {
    cum += r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
    if (r > 0) {
      wins++;
      gp += r;
    } else if (r < 0) {
      gl -= r;
    }
  }
  return {
    n: rs.length,
    wr: (wins / rs.length) * 100,
    pf: gl > 0 ? gp / gl : NaN,
    net: rs.reduce((a, b) => a + b, 0),
    rPerT: rs.reduce((a, b) => a + b, 0) / rs.length,
    maxDD: dd,
  };
}

const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "—");

function Stat({ label, value, tone = "default" }: { label: string; value: string; tone?: "good" | "bad" | "default" }) {
  return (
    <div className="rounded-2xl border border-white/70 bg-white/45 px-4 py-3 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{label}</div>
      <div
        className={
          "mt-1 text-lg font-semibold tabular-nums " +
          (tone === "good" ? "text-emerald-600" : tone === "bad" ? "text-rose-600" : "text-slate-900")
        }
      >
        {value}
      </div>
    </div>
  );
}

export function WolfeBookPanel() {
  const wolfeTrades = useQuery(api.paperTrading.getBookTrades, { book: "wolfe" });
  const account = useQuery(api.paperTrading.getWolfeAccount);
  const runs = useQuery(api.paperTrading.getWolfeRuns);
  const lastRun = (runs ?? [])[0] as
    | { at: number; universe: number; scanned: number; entered: number; signalClosed: number; skippedCount: number; errorCount: number; detail: string }
    | undefined;
  const ensureStats = useMutation(api.paperTrading.ensureBookStats);
  const ensureAccount = useMutation(api.paperTrading.ensureWolfeAccount);

  useEffect(() => {
    ensureStats({ book: "wolfe" }).catch(() => {});
    ensureAccount({}).catch(() => {});
  }, [ensureStats, ensureAccount]);

  const m = useMemo(() => metrics((wolfeTrades ?? []) as ClosedRow[]), [wolfeTrades]);
  const openCount = useMemo(
    () => ((wolfeTrades ?? []) as Array<Record<string, unknown>>).filter((t) => t.status === "open").length,
    [wolfeTrades],
  );
  const recent = useMemo(
    () =>
      ((wolfeTrades ?? []) as Array<Record<string, unknown>>)
        .filter((t) => t.status === "closed")
        .slice(0, 20),
    [wolfeTrades],
  );

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-2">
          <FlaskConical className="size-4 text-sky-600" />
          <span className="text-sm font-semibold text-slate-900">Forward test — not live</span>
          <span className="rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700">
            paper only
          </span>
        </div>
        <p className="mt-2 max-w-3xl text-xs leading-relaxed text-slate-500">
          Trades the backtested <span className="font-semibold text-slate-700">wolfe-waves</span> pattern
          forward on 1H bars (hourly tick, Layer-1 ex-BTC + 10 Wolfe extras, 1xATR stop / 2R target / SMA20 exits).
          Backtest baseline: <span className="font-semibold text-slate-700">+177.5% avg/coin, Sharpe 1.55</span> over
          2022–2026. The live-book decision is gated on 1–2 weeks of the record below
          (WOLFE_BOOK_JOURNAL.md) — balance:{" "}
          <span className="font-semibold text-slate-700">
            ${typeof account?.balance === "number" ? account.balance.toFixed(2) : "—"}
          </span>
          . Open positions: <span className="font-semibold text-slate-700">{openCount}</span>.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Closed" value={String(m.n)} />
        <Stat label="Win rate" value={`${f2(m.wr)}%`} tone={m.wr >= 50 ? "good" : "default"} />
        <Stat label="Profit factor" value={Number.isFinite(m.pf) ? m.pf.toFixed(2) : "—"} tone={m.pf >= 1 ? "good" : "bad"} />
        <Stat label="Net" value={`${f2(m.net)}R`} tone={m.net >= 0 ? "good" : "bad"} />
        <Stat label="R / trade" value={`${f2(m.rPerT)}R`} tone={m.rPerT >= 0 ? "good" : "bad"} />
        <Stat label="Max DD" value={`${f2(m.maxDD)}R`} />
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-2 flex items-center gap-2">
          <Radar className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Last scan</h3>
        </div>
        {lastRun ? (
          <p className="text-xs tabular-nums text-slate-500">
            {new Date(lastRun.at).toISOString().replace("T", " ").slice(0, 16)} UTC · scanned{" "}
            <span className="font-semibold text-slate-700">{lastRun.scanned}/{lastRun.universe}</span> · entries{" "}
            {lastRun.entered} · signal exits {lastRun.signalClosed} · skipped {lastRun.skippedCount} · errors{" "}
            <span className={lastRun.errorCount > 0 ? "font-semibold text-rose-600" : ""}>{lastRun.errorCount}</span>
            {lastRun.detail ? <span className="block text-[11px] text-slate-400">{lastRun.detail}</span> : null}
          </p>
        ) : (
          <p className="text-xs text-slate-400">No scan recorded yet — the first hourly tick after deploy writes this row.</p>
        )}
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-3 flex items-center gap-2">
          <Waves className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Recent closed trades</h3>
          <span className="text-[11px] text-slate-400">newest first, max 20</span>
        </div>
        {recent.length === 0 ? (
          <p className="text-xs text-slate-400">
            No closed trades yet — the hourly tick books the first signal when a Wolfe pattern confirms on 1H
            (≈0.35 signals/coin/day in the backtest, so the first days may be quiet).
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-4 font-semibold">Coin</th>
                  <th className="py-2 pr-4 font-semibold">Side</th>
                  <th className="py-2 pr-4 font-semibold">Exit</th>
                  <th className="py-2 pr-4 font-semibold">R</th>
                  <th className="py-2 font-semibold">P&L $</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((t, idx) => (
                  <tr key={idx} className="border-t border-slate-100">
                    <td className="py-2 pr-4 font-semibold">{String(t.coin ?? "—")}</td>
                    <td className="py-2 pr-4">{String(t.type ?? "—")}</td>
                    <td className="py-2 pr-4 text-slate-500">{String(t.reason ?? "—")}</td>
                    <td className="py-2 pr-4">{f2(Number(t.realizedR))}R</td>
                    <td className="py-2">${f2(Number(t.pnlUsd))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <WolfeAnalyticsPanel />
    </div>
  );
}
