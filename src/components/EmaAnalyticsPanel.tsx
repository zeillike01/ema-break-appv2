/**
 * EMA ANALYTICS — the Stage 5 read-only surface (2026-10-10).
 *
 * READS PRE-COMPUTED ROWS ONLY. Every number on this page came out of the
 * daily `reports` row (kind = "ema-daily"): the dashboard never collects the
 * candidate log or the outcome table, so opening the page costs a handful of
 * bounded reads. There is NO trading logic here — no config write, no engine
 * call, nothing that can change a book. Every Convex query behind it is
 * auth-protected server-side (emaReports.requireUser).
 *
 * It exists because the gate/tuning questions the spec asks ("what did this
 * gate cost me, on how many days, at what adjusted p") are unanswerable from a
 * P&L panel: this shows the counterfactual, the floors, and the warnings.
 */
import { useMemo, useState } from "react";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";
import { cn } from "@/lib/utils";
import { Activity, AlertTriangle, FlaskConical, LineChart, SlidersHorizontal } from "lucide-react";

// ── shapes (mirror src/lib/ema-reports.ts) ─────────────────────────────────
type GateReport = {
  gate: string;
  blockedCount: number;
  distinctDays: number;
  winnersBlockedR: number;
  losersAvoidedR: number;
  netR: number;
  netDRPerTrade: number;
  blockedExpectancyR: number;
  keptExpectancyR: number;
  t: number;
  pHolm: number;
  verdict: "keep" | "consider-removing" | "no-effect" | "insufficient-data";
  reasons: string[];
};
type Quintile = { label: string; n: number; expectancyR: number; lo: number; hi: number };
type QuintileReport = { component: string; quintiles: Quintile[]; shape: string; spreadR: number };
type VariantComparison = {
  a: string;
  b: string;
  n: number;
  distinctDays: number;
  meanDiffR: number;
  t: number;
  pHolm: number;
  verdict: string;
  reasons: string[];
};
type SampleStats = {
  n: number;
  distinctDays: number;
  winRate: number;
  expectancyR: number;
  totalR: number;
  profitFactor: number | null;
  maxDrawdownR: number;
  longestLosingStreak: number;
  maeOfWinners: number | null;
  sampleStatus: string;
};
type Report = {
  scope: "ema";
  dayKey: string;
  generatedAt: number;
  windowFrom: number;
  windowTo: number;
  variant: string;
  units: Array<{ book: string; n: number }>;
  gates: GateReport[];
  components: QuintileReport[];
  exitVariants: VariantComparison[];
  books: Array<{ book: string; variant: string; stats: SampleStats; mfeVsTargetR: number | null }>;
  paperVsLive: { matched: number; meanDiffR: number; t: number; distinctDays: number; paperOnly: number; liveOnly: number; verdict: string; reasons: string[] };
  skips: Array<{ book: string; ticks: number; qualified: number; taken: number; skipRates: Record<string, number>; failOpen: Record<string, number>; failClosed: Record<string, number> }>;
  parity: { checked: number; mismatches: number; meanSamplingErrorR: number; reason: string };
  leaveOut: { base: SampleStats; without: SampleStats; topDays: string[]; topPairs: string[]; survives: boolean; reasons: string[] };
  holdout: { freezeTs: number; tuning: SampleStats; holdout: SampleStats; passed: boolean | null; reasons: string[] };
  warnings: string[];
};

const fmt = (x: number | null | undefined, d = 3) => (x == null || !Number.isFinite(x) ? "—" : x.toFixed(d));
const pct = (x: number | null | undefined) => (x == null ? "—" : `${(x * 100).toFixed(0)}%`);
const day = (ts: number | null | undefined) => (ts == null ? "—" : new Date(ts).toISOString().slice(0, 10));

const VERDICT_CLS: Record<string, string> = {
  keep: "bg-emerald-100 text-emerald-700",
  "consider-removing": "bg-rose-100 text-rose-700",
  "no-effect": "bg-slate-100 text-slate-600",
  "insufficient-data": "bg-amber-100 text-amber-800",
  "no-difference": "bg-slate-100 text-slate-600",
  "prefer-a": "bg-sky-100 text-sky-700",
  "prefer-b": "bg-indigo-100 text-indigo-700",
  divergent: "bg-rose-100 text-rose-700",
};

function Tag({ text }: { text: string }) {
  return (
    <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-semibold", VERDICT_CLS[text] ?? "bg-slate-100 text-slate-600")}>
      {text.replace(/-/g, " ")}
    </span>
  );
}

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-white/70 bg-white/70 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_8px_24px_-12px_rgba(15,23,42,0.12)] backdrop-blur-xl">
      <header className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
        {right}
      </header>
      {children}
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-white/70 bg-white/60 px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{label}</p>
      <p className="text-sm font-semibold text-slate-800">{value}</p>
      {hint ? <p className="text-[10px] text-slate-400">{hint}</p> : null}
    </div>
  );
}

function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[620px] border-collapse text-left text-xs">
        <thead>
          <tr className="text-[10px] uppercase tracking-wide text-slate-400">
            {head.map((h) => (
              <th key={h} className="border-b border-slate-200/70 px-2 py-1.5 font-semibold">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="text-slate-700">{children}</tbody>
      </table>
    </div>
  );
}

const TABS = ["Gates", "Components", "Exits", "Books", "Records"] as const;
type Tab = (typeof TABS)[number];

export function EmaAnalyticsPanel() {
  const [tab, setTab] = useState<Tab>("Gates");
  const [book, setBook] = useState("layer2");

  const latest = useQuery(api.emaReports.latestReport, {});
  const days = useQuery(api.emaReports.reportDays, { limit: 14 });
  const parity = useQuery(api.candidateOutcomes.paritySummary, {});
  const runs = useQuery(api.candidateOutcomes.latestRuns, { limit: 6 });
  const experiments = useQuery(api.emaReports.experimentList, { limit: 40 });
  const events = useQuery(api.emaReports.systemEventList, { limit: 40 });
  const history = useQuery(api.emaReports.configHistoryList, { book, limit: 12 });

  const report = useMemo<Report | null>(() => {
    if (!latest?.report) return null;
    return latest.report as Report;
  }, [latest]);

  if (latest === undefined) {
    return <p className="p-4 text-xs text-slate-500">Loading EMA analytics…</p>;
  }
  if (!report) {
    return (
      <Card title="EMA analytics">
        <p className="text-xs text-slate-600">
          No report yet. The daily job (<code>ema-daily-report</code>, 04:10 UTC) writes the first one once the candidate
          log and the counterfactual outcomes have rows. Nothing on this page trades.
        </p>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/* ── health strip: the system state, always visible ── */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Report day" value={report.dayKey} hint={`window ${day(report.windowFrom)} → ${day(report.windowTo)}`} />
        <Stat label="Analysis units" value={String(report.units.reduce((s, u) => s + u.n, 0))} hint="first qualified / pair / hour" />
        <Stat label="Exit parity" value={report.parity.reason} hint={`${report.parity.checked} replayed · Δ ${fmt(report.parity.meanSamplingErrorR, 3)}R`} />
        <Stat label="Gate verdicts" value={String(report.gates.filter((g) => g.verdict === "consider-removing").length)} hint="candidates to review" />
        <Stat
          label="Holdout"
          value={report.holdout.passed == null ? "not judged" : report.holdout.passed ? "passed" : "failed"}
          hint={`freeze ${day(report.holdout.freezeTs)}`}
        />
        <Stat label="Warnings" value={String(report.warnings.length)} hint="rules 1–13" />
      </div>

      {report.warnings.length > 0 && (
        <InlineErrorBoundary label="Warnings">
          <Card title="Tuning warnings" right={<AlertTriangle className="size-4 text-amber-500" />}>
            <ul className="space-y-1 text-xs text-slate-600">
              {report.warnings.map((w, i) => (
                <li key={i} className="flex gap-2">
                  <span className="text-slate-300">•</span>
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          </Card>
        </InlineErrorBoundary>
      )}

      <div className="flex w-fit items-center gap-1 rounded-2xl border border-white/70 bg-white/40 p-1">
        {TABS.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={cn(
              "rounded-xl px-3 py-1.5 text-xs font-semibold transition",
              tab === t ? "bg-white/90 text-slate-900 shadow-sm" : "text-slate-500 hover:bg-white/40",
            )}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "Gates" && (
        <Card title="Per-gate counterfactual — what each gate cost or saved">
          <Table head={["Gate", "Blocked", "Days", "Winners blocked", "Losers avoided", "Net R", "ΔR/trade", "t", "p (Holm)", "Verdict"]}>
            {report.gates.length === 0 ? (
              <tr><td className="px-2 py-2 text-slate-500" colSpan={10}>No blocked candidates in the window.</td></tr>
            ) : (
              report.gates.map((g) => (
                <tr key={g.gate} className="align-top">
                  <td className="border-b border-slate-100 px-2 py-1.5 font-medium text-slate-800">{g.gate}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{g.blockedCount}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{g.distinctDays}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5 text-rose-600">+{fmt(g.winnersBlockedR, 1)}R</td>
                  <td className="border-b border-slate-100 px-2 py-1.5 text-emerald-600">+{fmt(g.losersAvoidedR, 1)}R</td>
                  <td className={cn("border-b border-slate-100 px-2 py-1.5 font-medium", g.netR > 0 ? "text-rose-600" : "text-emerald-600")}>
                    {fmt(g.netR, 1)}R
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(g.netDRPerTrade, 3)}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(g.t, 2)}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(g.pHolm, 3)}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5"><Tag text={g.verdict} /></td>
                </tr>
              ))
            )}
          </Table>
          <ul className="mt-3 space-y-1 text-[11px] text-slate-500">
            {report.gates.flatMap((g) => g.reasons.map((r, i) => <li key={`${g.gate}-${i}`}>{g.gate}: {r}</li>))}
          </ul>
          <p className="mt-2 text-[10px] text-slate-400">
            Paired against the clean cohort, t clustered by UTC day, p Holm-adjusted across gates. Floors: 50 trades and
            20 distinct days before any recommendation.
          </p>
        </Card>
      )}

      {tab === "Components" && (
        <Card title="Score components — quintile expectancy (a real component rises)">
          <div className="space-y-4">
            {report.components.map((c) => (
              <div key={c.component}>
                <div className="mb-1 flex items-center gap-2">
                  <span className="text-xs font-semibold text-slate-700">{c.component}</span>
                  <Tag text={c.shape} />
                  <span className="text-[10px] text-slate-400">spread {fmt(c.spreadR, 3)}R</span>
                </div>
                {c.quintiles.length === 0 ? (
                  <p className="text-[11px] text-slate-500">Insufficient sample.</p>
                ) : (
                  <div className="flex h-16 items-end gap-1">
                    {c.quintiles.map((q) => {
                      const max = Math.max(...c.quintiles.map((x) => Math.abs(x.expectancyR)), 1e-6);
                      const h = Math.max(2, (Math.abs(q.expectancyR) / max) * 52);
                      return (
                        <div key={q.label} className="flex flex-1 flex-col items-center justify-end gap-1">
                          <span className="text-[9px] text-slate-500">{fmt(q.expectancyR, 2)}</span>
                          <div
                            className={cn("w-full rounded-t", q.expectancyR >= 0 ? "bg-emerald-400/80" : "bg-rose-400/80")}
                            style={{ height: `${h}px` }}
                            title={`${q.label}: n=${q.n}, value ${fmt(q.lo, 3)} … ${fmt(q.hi, 3)}`}
                          />
                          <span className="text-[9px] font-semibold text-slate-400">{q.label}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {tab === "Exits" && (
        <div className="space-y-4">
          <Card title="Exit variants — paired on identical entries" right={<LineChart className="size-4 text-slate-400" />}>
            <Table head={["A", "B", "Paired n", "Days", "mean ΔR", "t", "p (Holm)", "Verdict"]}>
              {report.exitVariants.length === 0 ? (
                <tr><td className="px-2 py-2 text-slate-500" colSpan={8}>Only one exit variant in the window.</td></tr>
              ) : (
                report.exitVariants.map((v) => (
                  <tr key={`${v.a}-${v.b}`}>
                    <td className="border-b border-slate-100 px-2 py-1.5 font-medium">{v.a}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5 font-medium">{v.b}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{v.n}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{v.distinctDays}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{fmt(v.meanDiffR, 3)}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{fmt(v.t, 2)}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{fmt(v.pHolm, 3)}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5"><Tag text={v.verdict} /></td>
                  </tr>
                ))
              )}
            </Table>
          </Card>
          <Card title="Parity — does the replay reproduce the recorded exit?">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label="Replayed" value={String(report.parity.checked)} />
              <Stat label="Mismatches" value={String(report.parity.mismatches)} hint="rule 11 blocks tuning above 0" />
              <Stat label="Mean sampling error" value={`${fmt(report.parity.meanSamplingErrorR, 3)}R`} hint="|1m − 5m|" />
              <Stat label="Status" value={report.parity.reason} />
            </div>
            {parity?.worst?.length ? (
              <ul className="mt-3 space-y-1 text-[11px] text-slate-600">
                {parity.worst.map((w, i) => (
                  <li key={i}>
                    {w.pair}: recorded {w.recorded} ({fmt(w.recordedR, 2)}R) vs replay {w.replay5} ({fmt(w.replay5R, 2)}R)
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>
        </div>
      )}

      {tab === "Books" && (
        <div className="space-y-4">
          <Card title="Per book and exit variant">
            <Table head={["Book", "Variant", "n", "Days", "Win rate", "Expectancy", "PF", "Max DD", "Losing streak", "MAE of winners", "MFE vs target"]}>
              {report.books.map((b) => (
                <tr key={`${b.book}-${b.variant}`}>
                  <td className="border-b border-slate-100 px-2 py-1.5 font-medium">{b.book}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{b.variant}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{b.stats.n}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{b.stats.distinctDays}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{pct(b.stats.winRate)}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(b.stats.expectancyR, 3)}R</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(b.stats.profitFactor, 2)}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(b.stats.maxDrawdownR, 1)}R</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{b.stats.longestLosingStreak}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(b.stats.maeOfWinners, 2)}R</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{fmt(b.mfeVsTargetR, 2)}R</td>
                </tr>
              ))}
            </Table>
          </Card>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card title="Paper vs live on matched candidates">
              <div className="grid grid-cols-2 gap-2">
                <Stat label="Matched" value={String(report.paperVsLive.matched)} hint={`${report.paperVsLive.distinctDays} days`} />
                <Stat label="mean ΔR" value={fmt(report.paperVsLive.meanDiffR, 3)} hint={`t = ${fmt(report.paperVsLive.t, 2)}`} />
                <Stat label="Paper only" value={String(report.paperVsLive.paperOnly)} />
                <Stat label="Live only" value={String(report.paperVsLive.liveOnly)} />
              </div>
              <p className="mt-2 text-[11px] text-slate-500">{report.paperVsLive.reasons.join(" ")}</p>
            </Card>

            <Card title="Leave-out and holdout (rules 5 & 7)">
              <div className="grid grid-cols-2 gap-2">
                <Stat label="Base expectancy" value={`${fmt(report.leaveOut.base.expectancyR, 3)}R`} hint={`n=${report.leaveOut.base.n}`} />
                <Stat label="Top 3 days + 3 pairs out" value={`${fmt(report.leaveOut.without.expectancyR, 3)}R`} hint={`n=${report.leaveOut.without.n}`} />
                <Stat label="Tuning window" value={`${fmt(report.holdout.tuning.expectancyR, 3)}R`} hint={`n=${report.holdout.tuning.n}`} />
                <Stat label="Holdout" value={`${fmt(report.holdout.holdout.expectancyR, 3)}R`} hint={`n=${report.holdout.holdout.n}`} />
              </div>
              <ul className="mt-2 space-y-1 text-[11px] text-slate-500">
                {[...report.leaveOut.reasons, ...report.holdout.reasons].map((r, i) => <li key={i}>{r}</li>)}
              </ul>
            </Card>
          </div>

          <Card title="Skip rates and fail-open counts" right={<Activity className="size-4 text-slate-400" />}>
            <Table head={["Book", "Ticks", "Qualified", "Taken", "State skips", "Fail-open", "Fail-closed"]}>
              {report.skips.map((s) => (
                <tr key={s.book}>
                  <td className="border-b border-slate-100 px-2 py-1.5 font-medium">{s.book}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{s.ticks}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{s.qualified}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{s.taken}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">
                    {Object.entries(s.skipRates).map(([k, v]) => `${k} ${v}%`).join(" · ") || "—"}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1.5">
                    {Object.entries(s.failOpen).map(([k, v]) => `${k} ${v}`).join(" · ") || "—"}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1.5">
                    {Object.entries(s.failClosed).map(([k, v]) => `${k} ${v}`).join(" · ") || "—"}
                  </td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>
      )}

      {tab === "Records" && (
        <div className="space-y-4">
          <Card title="Report days (headers only)">
            <div className="flex flex-wrap gap-2">
              {(days ?? []).map((d) => (
                <span key={d.dayKey} className="rounded-lg border border-white/70 bg-white/60 px-2 py-1 text-[11px] text-slate-600">
                  {d.dayKey} · {d.tradeCount} trades · {d.warnings} warnings
                </span>
              ))}
            </div>
          </Card>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card title="Experiments (failed tests included)" right={<FlaskConical className="size-4 text-slate-400" />}>
              <Table head={["Key", "Kind", "n", "Days", "ΔR", "p (Holm)", "Decision"]}>
                {(experiments ?? []).length === 0 ? (
                  <tr><td className="px-2 py-2 text-slate-500" colSpan={7}>No hypotheses recorded yet.</td></tr>
                ) : (
                  (experiments ?? []).map((e) => (
                    <tr key={String(e._id)}>
                      <td className="border-b border-slate-100 px-2 py-1.5 font-medium">{e.key}</td>
                      <td className="border-b border-slate-100 px-2 py-1.5">{e.kind}</td>
                      <td className="border-b border-slate-100 px-2 py-1.5">{e.nTrades}</td>
                      <td className="border-b border-slate-100 px-2 py-1.5">{e.distinctDays}</td>
                      <td className="border-b border-slate-100 px-2 py-1.5">{fmt(e.dR, 3)}</td>
                      <td className="border-b border-slate-100 px-2 py-1.5">{fmt(e.pHolm ?? e.pRaw, 3)}</td>
                      <td className="border-b border-slate-100 px-2 py-1.5">{e.decision}</td>
                    </tr>
                  ))
                )}
              </Table>
            </Card>

            <Card title="System events" right={<Activity className="size-4 text-slate-400" />}>
              <ul className="max-h-72 space-y-1 overflow-y-auto text-[11px] text-slate-600">
                {(events ?? []).length === 0 ? (
                  <li className="text-slate-500">Nothing recorded yet.</li>
                ) : (
                  (events ?? []).map((e) => (
                    <li key={String(e._id)} className="flex gap-2">
                      <span className="text-slate-400">{new Date(e.ts).toISOString().slice(5, 16).replace("T", " ")}</span>
                      <span className={cn("font-semibold", e.severity === "error" ? "text-rose-600" : e.severity === "warn" ? "text-amber-600" : "text-slate-500")}>
                        {e.kind}
                      </span>
                      <span>{e.detail}</span>
                    </li>
                  ))
                )}
              </ul>
            </Card>
          </div>

          <Card title="Config history" right={<SlidersHorizontal className="size-4 text-slate-400" />}>
            <div className="mb-2 flex gap-1">
              {["layer2", "live"].map((b) => (
                <button
                  key={b}
                  onClick={() => setBook(b)}
                  className={cn("rounded-lg px-2 py-1 text-[11px] font-semibold", book === b ? "bg-white/90 text-slate-900" : "text-slate-500")}
                >
                  {b}
                </button>
              ))}
            </div>
            <Table head={["Version", "Hash", "Commit", "Actor", "When", "Changed"]}>
              {(history ?? []).length === 0 ? (
                <tr><td className="px-2 py-2 text-slate-500" colSpan={6}>No config changes recorded yet.</td></tr>
              ) : (
                (history ?? []).map((h) => (
                  <tr key={`${h.configVersion}-${h.changedAt}`}>
                    <td className="border-b border-slate-100 px-2 py-1.5 font-medium">v{h.configVersion}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{h.configHash}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{h.gitCommit}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{h.actor}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{day(h.changedAt)}</td>
                    <td className="border-b border-slate-100 px-2 py-1.5">{h.changedKeys.join(", ")}</td>
                  </tr>
                ))
              )}
            </Table>
          </Card>

          <Card title="Replay runs">
            <Table head={["Kind", "Status", "Started", "Pairs", "Decisions", "Resolved", "Written", "Errors"]}>
              {(runs ?? []).map((r) => (
                <tr key={`${r.kind}-${r.startedAt}`}>
                  <td className="border-b border-slate-100 px-2 py-1.5 font-medium">{r.kind}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{r.status}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{new Date(r.startedAt).toISOString().slice(5, 16).replace("T", " ")}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{r.pairs}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{r.decisions}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{r.resolved}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{r.written}</td>
                  <td className="border-b border-slate-100 px-2 py-1.5">{r.errors.length ? r.errors[0] : "—"}</td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>
      )}
    </div>
  );
}

export default EmaAnalyticsPanel;
