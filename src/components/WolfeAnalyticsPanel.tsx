/**
 * Read-only Wolfe logging + tuning analytics. Reads precomputed `reports` and
 * paginated signal/trade lists — never collect()s an unbounded table, and holds
 * no trading logic. Charts are plain SVG (no extra dependency).
 */
import { useMemo, useState } from "react";
import { usePaginatedQuery, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";

type Metrics = {
  n: number;
  winRate?: number;
  avgWinR?: number;
  avgLossR?: number;
  expectancyR?: number;
  profitFactor?: number;
  maxDrawdownR: number;
  longestLosingStreak: number;
  sampleStatus: "insufficient" | "thin" | "ok";
};

type ReportPayload = {
  version: { codeVersion: string; configHash: string; gitCommit: string; startedAt: number; riskPerTrade: number };
  generatedAt?: number;
  overall: Metrics;
  tuningSet: Metrics;
  holdout: Metrics;
  byDim: Record<string, Record<string, Metrics>>;
  maeOfWinners: Record<string, number | undefined>;
  mfeVsEpa: { n: number; medianPctToEpa?: number; shareReachingHalfEpa?: number; targetBeforeEtaRate?: number };
  exitReasons: Record<string, number>;
  takenVsSkipped: Record<"taken" | "skipped", { n: number; avgMfeR?: number; avgMaeR?: number }>;
  versionComparison?: {
    previousVersion: string;
    recommend: boolean;
    sampleSize: number;
    reasons: string[];
  };
  equityCurveR: { entryTs: number; cumR: number }[];
  maeWinnersR: number[];
  warnings: string[];
};

const fmt = (x: number | undefined, d = 2) => (x == undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));
const pct = (x: number | undefined) => (x == undefined ? "—" : `${(x * 100).toFixed(0)}%`);

function Badge({ status }: { status: Metrics["sampleStatus"] }) {
  const cls =
    status === "insufficient"
      ? "bg-rose-100 text-rose-700"
      : status === "thin"
        ? "bg-amber-100 text-amber-700"
        : "bg-emerald-100 text-emerald-700";
  const label = status === "insufficient" ? "insufficient data" : status === "thin" ? "thin (<50)" : "ok";
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${cls}`}>{label}</span>;
}

function EquityCurve({ points }: { points: { entryTs: number; cumR: number }[] }) {
  if (points.length < 2) return <p className="text-xs text-slate-500">Not enough closed trades for a curve yet.</p>;
  const w = 600, h = 140, pad = 8;
  const ys = points.map((p) => p.cumR);
  const lo = Math.min(0, ...ys), hi = Math.max(0, ...ys);
  const span = hi - lo || 1;
  const X = (k: number) => pad + (k / (points.length - 1)) * (w - 2 * pad);
  const Y = (y: number) => pad + (1 - (y - lo) / span) * (h - 2 * pad);
  const d = points.map((p, k) => `${k ? "L" : "M"}${X(k).toFixed(1)},${Y(p.cumR).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-36 w-full rounded-xl bg-white/50" role="img" aria-label="Equity curve in R">
      <line x1={pad} x2={w - pad} y1={Y(0)} y2={Y(0)} stroke="#94a3b8" strokeDasharray="4 4" />
      <path d={d} fill="none" stroke="#0f766e" strokeWidth={2} />
    </svg>
  );
}

function Histogram({ values, bins = 8 }: { values: number[]; bins?: number }) {
  if (!values.length) return <p className="text-xs text-slate-500">No winning trades yet.</p>;
  const max = Math.max(...values, 1e-9);
  const counts = Array(bins).fill(0) as number[];
  for (const v of values) counts[Math.min(bins - 1, Math.floor((v / max) * bins))]++;
  const top = Math.max(...counts, 1);
  return (
    <div className="flex h-28 items-end gap-1" aria-label="MAE of winning trades, in R">
      {counts.map((c, k) => (
        <div key={k} className="flex flex-1 flex-col items-center">
          <div className="w-full rounded-t bg-sky-500" style={{ height: `${(c / top) * 100}%` }} title={`${c} trades`} />
          <span className="mt-1 text-[10px] text-slate-500">{((k + 1) * max / bins).toFixed(1)}R</span>
        </div>
      ))}
    </div>
  );
}

function SegmentTable({ dim, segs }: { dim: string; segs: Record<string, Metrics> }) {
  return (
    <div className="mb-3">
      <p className="mb-1 text-xs font-semibold uppercase text-slate-500">{dim}</p>
      <table className="w-full text-xs">
        <tbody>
          {Object.entries(segs).map(([k, m]) => (
            <tr key={k} className="border-t border-slate-100">
              <td className="py-1 pr-2">{k}</td>
              <td className="py-1 pr-2">n={m.n}</td>
              <td className="py-1 pr-2">exp {fmt(m.expectancyR)}R</td>
              <td className="py-1 pr-2">win {pct(m.winRate)}</td>
              <td className="py-1"><Badge status={m.sampleStatus} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function WolfeAnalyticsPanel() {
  const versions = useQuery(api.wolfeLog.listConfigVersions);
  const [picked, setPicked] = useState<string | null>(null);
  const versionId = picked ?? versions?.[0]?._id ?? null;
  const [taken, setTaken] = useState<"all" | "taken" | "skipped">("all");
  const [direction, setDirection] = useState("");
  const [confirmation, setConfirmation] = useState("");

  const report = useQuery(
    api.wolfeLog.latestReport,
    versionId ? { configVersionId: versionId as never } : "skip",
  );
  const payload: ReportPayload | null = useMemo(
    () => (report ? (JSON.parse(report.payload) as ReportPayload) : null),
    [report],
  );

  const signalArgs = versionId
    ? {
        configVersionId: versionId as never,
        ...(taken === "all" ? {} : { entered: taken === "taken" }),
        ...(direction ? { direction } : {}),
        ...(confirmation ? { confirmation } : {}),
      }
    : "skip";
  const signals = usePaginatedQuery(api.wolfeLog.listSignals, signalArgs, { initialNumItems: 25 });
  const trades = usePaginatedQuery(
    api.wolfeLog.listTrades,
    versionId ? { configVersionId: versionId as never } : "skip",
    { initialNumItems: 25 },
  );

  return (
    <section className="rounded-2xl border border-white/70 bg-white/40 p-4 text-sm shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-slate-900">Wolfe analytics</h3>
        <span className="text-[11px] text-slate-400">tuning layer — read-only</span>
        <select
          aria-label="Config version"
          className="rounded-lg border border-white/70 bg-white/60 px-2 py-1 text-xs"
          value={versionId ?? ""}
          onChange={(e) => setPicked(e.target.value)}
        >
          {(versions ?? []).map((v) => (
            <option key={v._id} value={v._id}>
              {v.codeVersion} · {v.configHash} · {new Date(v.startedAt).toISOString().slice(0, 10)}
            </option>
          ))}
        </select>
        {payload && <span className="text-xs text-slate-500">report {payload.generatedAt ? new Date(payload.generatedAt).toISOString() : "—"}</span>}
      </header>

      {versions && versions.length === 0 && (
        <p className="text-xs text-slate-500">No config versions logged yet. They appear after the next hourly Wolfe tick.</p>
      )}

      {payload && (
        <>
          <ul className="space-y-1">
            {payload.warnings.map((w, k) => (
              <li
                key={k}
                className={`rounded px-2 py-1 text-xs ${w.startsWith("REVIEW") || w.startsWith("INSUFFICIENT") ? "bg-rose-50 text-rose-700" : "bg-white/50 text-slate-600"}`}
              >
                {w}
              </li>
            ))}
          </ul>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {(
              [
                ["Trades", payload.overall.n],
                ["Win rate", pct(payload.overall.winRate)],
                ["Expectancy", `${fmt(payload.overall.expectancyR)}R`],
                ["Profit factor", fmt(payload.overall.profitFactor)],
                ["Avg win", `${fmt(payload.overall.avgWinR)}R`],
                ["Avg loss", `${fmt(payload.overall.avgLossR)}R`],
                ["Max drawdown", `${fmt(payload.overall.maxDrawdownR)}R`],
                ["Longest losing streak", payload.overall.longestLosingStreak],
              ] as [string, string | number][]
            ).map(([label, value]) => (
              <div key={label} className="rounded border border-slate-100 p-2">
                <p className="text-[10px] uppercase text-slate-500">{label}</p>
                <p className="font-semibold">{value}</p>
              </div>
            ))}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <p className="mb-1 text-xs font-semibold uppercase text-slate-500">Equity curve (R)</p>
              <EquityCurve points={payload.equityCurveR} />
            </div>
            <div>
              <p className="mb-1 text-xs font-semibold uppercase text-slate-500">MAE of winners (R)</p>
              <Histogram values={payload.maeWinnersR} />
              <p className="mt-2 text-xs text-slate-600">
                Median {fmt(payload.maeOfWinners.p50)}R · p90 {fmt(payload.maeOfWinners.p90)}R. Long tail beyond the stop
                suggests a wider stop may help.
              </p>
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <p className="mb-1 text-xs font-semibold uppercase text-slate-500">Tuning set (first 80%) vs holdout (last 20%)</p>
              <table className="w-full text-xs">
                <tbody>
                  <tr className="border-t border-slate-100"><td className="py-1">Tuning set</td><td>n={payload.tuningSet.n}</td><td>exp {fmt(payload.tuningSet.expectancyR)}R</td></tr>
                  <tr className="border-t border-slate-100"><td className="py-1">Holdout (never tuned on)</td><td>n={payload.holdout.n}</td><td>exp {fmt(payload.holdout.expectancyR)}R</td></tr>
                </tbody>
              </table>
            </div>
            <div>
              <p className="mb-1 text-xs font-semibold uppercase text-slate-500">MFE vs EPA progress</p>
              <p className="text-xs">
                Median progress to EPA {fmt(payload.mfeVsEpa.medianPctToEpa, 0)}% · reached half of EPA{" "}
                {pct(payload.mfeVsEpa.shareReachingHalfEpa)} · target hit before projected ETA {pct(payload.mfeVsEpa.targetBeforeEtaRate)}
              </p>
              <p className="mt-2 text-xs">
                Taken signals: avg MFE {fmt(payload.takenVsSkipped.taken.avgMfeR)}R / MAE {fmt(payload.takenVsSkipped.taken.avgMaeR)}R (n={payload.takenVsSkipped.taken.n}).
                Skipped: avg MFE {fmt(payload.takenVsSkipped.skipped.avgMfeR)}R / MAE {fmt(payload.takenVsSkipped.skipped.avgMaeR)}R (n={payload.takenVsSkipped.skipped.n}).
              </p>
            </div>
          </div>

          {payload.versionComparison && (
            <div className="rounded border border-slate-200 p-2 text-xs">
              <p className="font-semibold">
                Versus {payload.versionComparison.previousVersion}:{" "}
                {payload.versionComparison.recommend ? "change supported by the gates" : "no change recommended"}
              </p>
              {payload.versionComparison.reasons.map((r, k) => (
                <p key={k} className="text-slate-600">• {r}</p>
              ))}
            </div>
          )}

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              {Object.entries(payload.byDim).map(([dim, segs]) => (
                <SegmentTable key={dim} dim={dim} segs={segs} />
              ))}
            </div>
            <div className="text-xs">
              <p className="mb-1 font-semibold uppercase text-slate-500">Exit reasons</p>
              <ul>
                {Object.entries(payload.exitReasons).map(([k, n]) => (
                  <li key={k}>{k}: {n}</li>
                ))}
              </ul>
            </div>
          </div>
        </>
      )}

      {versionId && !payload && report !== undefined && (
        <p className="text-xs text-slate-500">No report yet. It is written by the hourly report job.</p>
      )}

      <div>
        <div className="mb-2 flex flex-wrap gap-2 text-xs">
          <select aria-label="Taken filter" className="rounded-lg border border-white/70 bg-white/60 px-2 py-1" value={taken} onChange={(e) => setTaken(e.target.value as typeof taken)}>
            <option value="all">All signals</option>
            <option value="taken">Entered</option>
            <option value="skipped">Blocked</option>
          </select>
          <select aria-label="Direction filter" className="rounded-lg border border-white/70 bg-white/60 px-2 py-1" value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option value="">Any side</option>
            <option value="long">Long</option>
            <option value="short">Short</option>
          </select>
          <select aria-label="Confirmation filter" className="rounded-lg border border-white/70 bg-white/60 px-2 py-1" value={confirmation} onChange={(e) => setConfirmation(e.target.value)}>
            <option value="">Any confirmation</option>
            <option value="hammer">Hammer</option>
            <option value="engulfing">Engulfing</option>
            <option value="pin">Pin</option>
            <option value="none">None</option>
          </select>
        </div>
        <p className="mb-1 text-xs font-semibold uppercase text-slate-500">Signal journal</p>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-slate-500">
              <th className="py-1 pr-2">Time (UTC)</th><th className="py-1 pr-2">Coin</th><th className="py-1 pr-2">Side</th>
              <th className="py-1 pr-2">Confirm</th><th className="py-1 pr-2">Overshoot</th><th className="py-1 pr-2">Taken</th>
              <th className="py-1 pr-2">Skip reason</th><th className="py-1">48h MFE / MAE</th>
            </tr>
          </thead>
          <tbody>
            {signals.results.map((s) => (
              <tr key={s._id} className="border-t border-slate-100">
                <td className="py-1 pr-2">{new Date(s.signalTime).toISOString().replace("T", " ").slice(0, 16)}</td>
                <td className="py-1 pr-2">{s.coin}</td>
                <td className="py-1 pr-2">{s.type}</td>
                <td className="py-1 pr-2">{s.confirmation ?? "—"}</td>
                <td className="py-1 pr-2">{fmt(s.overshootAtr)}</td>
                <td className="py-1 pr-2">{s.entered ? "yes" : "no"}</td>
                <td className="py-1 pr-2 text-slate-500">{s.blockReason ?? "—"}</td>
                <td className="py-1">{s.outcome48 ? `${fmt(s.outcome48.mfeR)} / ${fmt(s.outcome48.maeR)}R` : "pending"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {signals.status === "CanLoadMore" && (
          <button type="button" className="mt-2 text-xs text-sky-700 underline" onClick={() => signals.loadMore(25)}>
            Load more signals
          </button>
        )}
      </div>

      <div>
        <p className="mb-1 text-xs font-semibold uppercase text-slate-500">Trades</p>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-slate-500">
              <th className="py-1 pr-2">Entry (UTC)</th><th className="py-1 pr-2">Coin</th><th className="py-1 pr-2">Side</th>
              <th className="py-1 pr-2">Exit reason</th><th className="py-1 pr-2">R</th><th className="py-1 pr-2">MAE / MFE</th>
              <th className="py-1 pr-2">Bars</th><th className="py-1">Status</th>
            </tr>
          </thead>
          <tbody>
            {trades.results.map((t) => (
              <tr key={t._id} className="border-t border-slate-100">
                <td className="py-1 pr-2">{new Date(t.entryTs).toISOString().replace("T", " ").slice(0, 16)}</td>
                <td className="py-1 pr-2">{t.symbol}</td>
                <td className="py-1 pr-2">{t.direction}</td>
                <td className="py-1 pr-2">{t.exitReason ?? "—"}</td>
                <td className="py-1 pr-2">{fmt(t.rMultiple)}</td>
                <td className="py-1 pr-2">{fmt(t.maeR)} / {fmt(t.mfeR)}</td>
                <td className="py-1 pr-2">{t.barsHeld ?? "—"}</td>
                <td className="py-1">{t.isClosed ? "closed" : "open"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {trades.status === "CanLoadMore" && (
          <button type="button" className="mt-2 text-xs text-sky-700 underline" onClick={() => trades.loadMore(25)}>
            Load more trades
          </button>
        )}
      </div>
    </section>
  );
}
