/**
 * A+ BOOK PANEL — the forward record for one entry filter.
 *
 * This book is not a second strategy. It clones the layer2 entries selected by
 * `src/lib/a-plus-filter.ts` (LONGs whose recorded shortScore is at or below a
 * frozen threshold) and exits them under layer2's exact bracket. Everything
 * except the entry filter is shared, so the two books are a controlled A/B and
 * the only number that matters is whether A+ stays ahead of layer2 as the
 * sample grows.
 *
 * Stats are derived from the trades themselves rather than bookStats alone —
 * the bookStats doc carries counts and P&L, but PF, R/t and drawdown only
 * exist on the closed ledger. Both books are computed by the SAME helper so
 * the comparison cannot flatter one side.
 */
import { useEffect, useMemo } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Sparkles, FlaskConical } from "lucide-react";

import { A_PLUS_SHORT_SCORE_MAX } from "@/lib/a-plus-filter";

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

/** Identical maths for both books — the A/B is only fair if it is. */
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
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");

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

export function APlusBookPanel() {
  const aplusTrades = useQuery(api.paperTrading.getBookTrades, { book: "aplus" });
  const layer2Trades = useQuery(api.paperTrading.getBookTrades, { book: "layer2" });
  const account = useQuery(api.paperTrading.getAplusAccount);
  const ensureStats = useMutation(api.paperTrading.ensureBookStats);

  // Seed/refresh the stats doc once on open, mirroring the layer2 surface.
  useEffect(() => {
    ensureStats({ book: "aplus" }).catch(() => {});
  }, [ensureStats]);

  const aplus = useMemo(() => metrics((aplusTrades ?? []) as ClosedRow[]), [aplusTrades]);
  const layer2 = useMemo(() => metrics((layer2Trades ?? []) as ClosedRow[]), [layer2Trades]);

  const recent = useMemo(
    () =>
      ((aplusTrades ?? []) as Array<Record<string, unknown>>)
        .filter((t) => t.status === "closed")
        .slice(0, 20),
    [aplusTrades],
  );

  return (
    <div className="space-y-4">
      {/* What this book is, so the numbers are never read without the rule */}
      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-2">
          <FlaskConical className="size-4 text-sky-600" />
          <span className="text-sm font-semibold text-slate-900">Forward test — not live</span>
          <span className="rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700">
            paper only
          </span>
        </div>
        <p className="mt-2 max-w-3xl text-xs leading-relaxed text-slate-500">
          Takes only the layer2 entries where{" "}
          <span className="font-semibold text-slate-700">
            shortScore ≤ {A_PLUS_SHORT_SCORE_MAX}
          </span>{" "}
          — a LONG entered only when the bot&apos;s own short case is emphatically rejected. The threshold was fitted
          on 12 days of the paper book and is <span className="font-semibold text-slate-700">frozen</span>; it is
          never re-derived from the rows below. Entry price, stop, take-profit, r-lock and the exit tick are all
          layer2&apos;s, so any difference between the two books is the filter and nothing else.
        </p>
      </div>

      {/* THE A/B — same maths, both books, side by side */}
      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-3 flex items-center gap-2">
          <Sparkles className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">A+ vs Layer 2</h3>
          <span className="text-[11px] text-slate-400">identical sizing maths, identical exit bracket</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400">
                <th className="py-2 pr-4 font-semibold">Book</th>
                <th className="py-2 pr-4 font-semibold">Trades</th>
                <th className="py-2 pr-4 font-semibold">Win rate</th>
                <th className="py-2 pr-4 font-semibold">PF</th>
                <th className="py-2 pr-4 font-semibold">Net R</th>
                <th className="py-2 pr-4 font-semibold">R / trade</th>
                <th className="py-2 font-semibold">Max DD</th>
              </tr>
            </thead>
            <tbody>
              {[
                { name: "A+", m: aplus, highlight: true },
                { name: "Layer 2", m: layer2, highlight: false },
              ].map(({ name, m, highlight }) => (
                <tr key={name} className="border-t border-white/60">
                  <td className="py-2.5 pr-4">
                    <span
                      className={
                        "rounded-md px-2 py-0.5 text-[11px] font-semibold " +
                        (highlight ? "bg-sky-100 text-sky-700" : "bg-slate-100 text-slate-600")
                      }
                    >
                      {name}
                    </span>
                  </td>
                  <td className="py-2.5 pr-4 text-slate-700">{m.n}</td>
                  <td className="py-2.5 pr-4 text-slate-700">{f2(m.wr)}%</td>
                  <td className="py-2.5 pr-4 text-slate-700">{f3(m.pf)}</td>
                  <td className={"py-2.5 pr-4 font-semibold " + (m.net >= 0 ? "text-emerald-600" : "text-rose-600")}>
                    {f2(m.net)}R
                  </td>
                  <td className={"py-2.5 pr-4 " + (m.rPerT >= 0 ? "text-emerald-600" : "text-rose-600")}>
                    {f3(m.rPerT)}
                  </td>
                  <td className="py-2.5 text-slate-700">{f2(m.maxDD)}R</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-slate-400">
          Read this as a sample-size race, not a verdict. The lab that produced the rule measured 64 trades and the
          second half held 15 of them — thin. Nothing here should arm the live engine until this book has its own
          depth.
        </p>
      </div>

      {/* Ledger */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Balance" value={`$${f2(account?.balance ?? 0)}`} />
        <Stat label="Closed" value={String(aplus.n)} />
        <Stat label="Win rate" value={`${f2(aplus.wr)}%`} tone={aplus.wr >= 50 ? "good" : "default"} />
        <Stat label="Profit factor" value={f3(aplus.pf)} tone={aplus.pf >= 1 ? "good" : "bad"} />
        <Stat label="Net" value={`${f2(aplus.net)}R`} tone={aplus.net >= 0 ? "good" : "bad"} />
        <Stat label="Max DD" value={`${f2(aplus.maxDD)}R`} tone="bad" />
      </div>

      {/* Recent closes */}
      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <h3 className="mb-3 text-sm font-semibold text-slate-900">Recent A+ closes</h3>
        {recent.length === 0 ? (
          <p className="py-6 text-center text-xs text-slate-400">
            No A+ trades yet. The book only takes entries made after it was created, so this fills from the next
            qualifying layer2 signal onward.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-4 font-semibold">Coin</th>
                  <th className="py-2 pr-4 font-semibold">Side</th>
                  <th className="py-2 pr-4 font-semibold">shortScore</th>
                  <th className="py-2 pr-4 font-semibold">Realized</th>
                  <th className="py-2 pr-4 font-semibold">PnL</th>
                  <th className="py-2 font-semibold">Exit</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((t) => {
                  const r = t.realizedR as number | undefined;
                  return (
                    <tr key={String(t._id)} className="border-t border-white/60">
                      <td className="py-2 pr-4 font-semibold text-slate-800">{String(t.coin)}</td>
                      <td className="py-2 pr-4 text-slate-600">{String(t.type)}</td>
                      <td className="py-2 pr-4 text-slate-600">{f2((t.shortScore as number) ?? NaN)}</td>
                      <td className={"py-2 pr-4 font-semibold " + ((r ?? 0) >= 0 ? "text-emerald-600" : "text-rose-600")}>
                        {f2(r ?? NaN)}R
                      </td>
                      <td className="py-2 pr-4 text-slate-600">${f2((t.pnlUsd as number) ?? NaN)}</td>
                      <td className="py-2 text-slate-500">{String(t.reason ?? "—")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
