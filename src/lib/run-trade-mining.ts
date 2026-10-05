/**
 * TRADE MINING (2026-10-05) — mine EVERY trade in the managed deployment,
 * with every stored field, then summarise.
 *
 * Source of truth: the managed deployment the app itself talks to
 * (`https://tacit-cow-15.convex.cloud`, pinned in src/main.tsx). The workspace's
 * CONVEX_URL / VITE_CONVEX_URL point at a local backend (127.0.0.1:3210) that
 * holds NO book, so the URL is pinned here for the same reason main.tsx pins it;
 * set MINING_CONVEX_URL to override deliberately. Read over HTTP.
 *
 * Read-only. Nothing here writes to the database, the books, or any config.
 *
 *   bun run lab:mining
 *
 * Writes:
 *   data/lab/mining/trades-<YYYY-MM-DD>.json  full dump: every row, every field
 *                                             (all 85 columns), plus the
 *                                             deployment's own breakdowns
 *   data/lab/trade-mining.json                mined report: headline, cohorts,
 *                                             stability split, per-trade ledger
 *
 * Exit labelling mirrors src/lib/journal-live-book.ts's reconcile() (same rule
 * as audit-live-book.ts: a fill within ±0.5% of a bracket level IS that level).
 * The live-only defect fields (exitOrderId / exchangeStop) do not exist on
 * paperTrades, so the rule here is limited to what a row actually carries.
 */
import fs from "node:fs";
import path from "node:path";

const DEPLOYMENT = process.env.MINING_CONVEX_URL ?? "https://tacit-cow-15.convex.cloud";
const LAB = path.join(process.cwd(), "data/lab");
const MINING = path.join(LAB, "mining");
const DAY = 86_400_000;

type Raw = Record<string, unknown>;

async function call(kind: "query" | "action", fn: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const res = await fetch(`${DEPLOYMENT}/api/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: fn, args, format: "json" }),
  });
  if (!res.ok) throw new Error(`${fn} -> HTTP ${res.status}`);
  const body = (await res.json()) as { status: string; value?: unknown; errorMessage?: string };
  if (body.status !== "success") throw new Error(`${fn} -> ${body.errorMessage ?? JSON.stringify(body).slice(0, 300)}`);
  return body.value;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const r2 = (x: number) => Math.round(x * 100) / 100;

// ── Exit reconciliation (journal-live-book.ts reconcile(), paper-safe subset) ──

type ExitLabel = "Stop" | "TP" | "Trail" | "ABOVE RUNG" | "Max" | "Other";

function reconcileExit(t: Raw): { label: ExitLabel; peakAnomaly: boolean } {
  const px = num(t.exitPrice) ?? 0;
  const r = num(t.realizedR) ?? 0;
  const peak = num(t.trailPeakR) ?? 0;
  const near = (level: number) => level > 0 && px > 0 && Math.abs(px - level) / level <= 0.005;
  // exitOrderId does not exist on paperTrades, so an R above the recorded peak
  // is flagged as a data-quality note rather than assumed to be a manual close.
  const peakAnomaly = peak > 0 && r > peak + 0.05;
  if (near(num(t.slPrice) ?? 0)) return { label: "Stop", peakAnomaly };
  if (near(num(t.tpPrice) ?? 0)) return { label: "TP", peakAnomaly };
  if (r > 0 && peak > 0 && r > peak + 0.05) return { label: "ABOVE RUNG", peakAnomaly };
  if ((num(t.trailLockPrice) ?? 0) > 0 && r > 0) return { label: "Trail", peakAnomaly };
  if (str(t.reason) === "R-Lock Max") return { label: "Max", peakAnomaly };
  return { label: "Other", peakAnomaly };
}

// ── Derived per-trade facts ──────────────────────────────────────────────────

function derive(t: Raw) {
  const entryTime = num(t.entryTime) ?? 0;
  const exitTime = num(t.exitTime);
  const signalTime = num(t.signalTime);
  const confirmedAt = num(t.confirmedAt);
  const r = num(t.realizedR);
  const peak = num(t.trailPeakR);
  const mfe = num(t.mfeR);
  const mae = num(t.maeR);
  const timeToMfe = num(t.timeToMfe);
  const timeToMae = num(t.timeToMae);
  const { label, peakAnomaly } = reconcileExit(t);
  return {
    label,
    peakAnomaly,
    holdHours: exitTime != null ? r2((exitTime - entryTime) / 3_600_000) : null,
    entryDelayMin:
      signalTime != null && confirmedAt != null ? r2((confirmedAt - signalTime) / 60_000) : null,
    capture: num(t.mfeCaptureRatio) ?? (mfe != null && mfe > 0 && r != null ? r2(r / mfe) : null),
    excursionOrder:
      timeToMfe != null && timeToMae != null
        ? timeToMae < timeToMfe
          ? "MAE-first (early)"
          : timeToMfe < timeToMae
            ? "MFE-first (late)"
            : "same-bar"
        : null,
    peakArmed: peak != null ? peak >= 1.5 : null,
    gaveBackR: r != null && peak != null && r < 0 && peak >= 1 ? r2(peak) : null,
    rBucket:
      r == null
        ? null
        : r <= -1
          ? "stop -1R"
          : r < 0
            ? "(-1,0)"
            : r < 1
              ? "[0,1)"
              : r < 1.5
                ? "[1,1.5)"
                : r < 3
                  ? "[1.5,3)"
                  : "3R+",
  };
}

/** Closed-book statistics over a row set (R-based and dollar-based). */
function stats(rows: Raw[]) {
  const closed = rows
    .filter((t) => str(t.status) === "closed")
    .sort((a, b) => (num(a.exitTime) ?? 0) - (num(b.exitTime) ?? 0));
  const rs = closed.map((t) => num(t.realizedR) ?? 0);
  const usd = closed.map((t) => num(t.pnlUsd) ?? 0);
  const n = closed.length;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const usdWin = usd.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const usdLoss = Math.abs(usd.filter((x) => x <= 0).reduce((a, b) => a + b, 0));
  const netR = rs.reduce((a, b) => a + b, 0);
  const netUsd = usd.reduce((a, b) => a + b, 0);
  let cum = 0,
    peak = 0,
    maxDD = 0,
    streak = 0,
    maxWinStreak = 0,
    maxLossStreak = 0;
  for (const r of rs) {
    cum += r;
    peak = Math.max(peak, cum);
    maxDD = Math.max(maxDD, peak - cum);
    streak = r > 0 ? Math.max(streak, 0) + 1 : Math.min(streak, 0) - 1;
    maxWinStreak = Math.max(maxWinStreak, streak);
    maxLossStreak = Math.min(maxLossStreak, streak);
  }
  const stops = closed.filter((t) => reconcileExit(t).label === "Stop").length;
  const armed = closed.filter((t) => (num(t.trailPeakR) ?? 0) >= 1.5);
  return {
    n,
    open: rows.length - n,
    winRate: n ? r2((wins.length / n) * 100) : null,
    netR: r2(netR),
    netUsd: r2(netUsd),
    feesUsd: r2(closed.reduce((a, t) => a + (num(t.totalFeesUsd) ?? 0), 0)),
    fundingUsd: r2(closed.reduce((a, t) => a + (num(t.fundingCostUsd) ?? 0), 0)),
    rPerTrade: n ? r2(netR / n) : null,
    avgWinR: wins.length ? r2(grossWin / wins.length) : null,
    avgLossR: losses.length ? r2(grossLoss / losses.length) : null,
    profitFactorR: grossLoss > 0 ? r2(grossWin / grossLoss) : null,
    profitFactorUsd: usdLoss > 0 ? r2(usdWin / usdLoss) : null,
    maxDrawdownR: r2(maxDD),
    maxWinStreak,
    maxLossStreak: Math.abs(maxLossStreak),
    stopShare: n ? r2((stops / n) * 100) : null,
    armedShare: n ? r2((armed.length / n) * 100) : null,
    usdPerR: netR !== 0 ? r2(netUsd / netR) : null,
  };
}

type Bucket = { key: string; n: number; winRate: number | null; netR: number; rPerTrade: number | null };

function buckets(rows: Raw[], keyOf: (t: Raw) => string | null): Bucket[] {
  const map = new Map<string, number[]>();
  for (const t of rows) {
    if (str(t.status) !== "closed") continue;
    const k = keyOf(t);
    if (k == null) continue;
    const arr = map.get(k) ?? [];
    arr.push(num(t.realizedR) ?? 0);
    map.set(k, arr);
  }
  return [...map.entries()]
    .map(([key, rs]) => ({
      key,
      n: rs.length,
      winRate: rs.length ? r2((rs.filter((r) => r > 0).length / rs.length) * 100) : null,
      netR: r2(rs.reduce((a, b) => a + b, 0)),
      rPerTrade: rs.length ? r2(rs.reduce((a, b) => a + b, 0) / rs.length) : null,
    }))
    .sort((a, b) => b.n - a.n);
}

const band = (v: number | null, edges: number[], labels: string[]): string | null => {
  if (v == null) return null;
  for (let i = 0; i < edges.length; i++) if (v < edges[i]!) return labels[i]!;
  return labels[labels.length - 1]!;
};

async function main() {
  fs.mkdirSync(MINING, { recursive: true });

  const windowInfo = (await call("query", "mining:miningWindow")) as Raw;
  const exportData = (await call("action", "mining:exportTrades")) as { trades: Raw[]; perBook: Raw; byEntryDelay: Raw; winnerProfiles: Raw; byVolatility: Raw };
  const rawRows = (await call("query", "paperTrading:getAllTradesRaw")) as Raw[];
  const rows = exportData.trades ?? rawRows;
  if (!rows.length) throw new Error(`No trades returned from ${DEPLOYMENT}`);

  const bookOf = (t: Raw) => str(t.book) ?? "main";
  const books = [...new Set(rows.map(bookOf))].sort();
  const primary = "layer2";
  const primaryClosed = rows.filter((t) => bookOf(t) === primary && str(t.status) === "closed");

  // ── full dump: every row, every field, plus the deployment's breakdowns ──
  const date = new Date().toISOString().slice(0, 10);
  const dumpFile = path.join(MINING, `trades-${date}.json`);
  fs.writeFileSync(
    dumpFile,
    JSON.stringify(
      { exportedAt: Date.now(), deployment: DEPLOYMENT, window: windowInfo, counts: { rows: rows.length, byBook: Object.fromEntries(books.map((b) => [b, rows.filter((t) => bookOf(t) === b).length])) }, trades: rows },
      null,
      2,
    ),
  );

  // ── stability split for the book under study: first 2/3 vs last 1/3 ──
  const times = primaryClosed.map((t) => num(t.entryTime) ?? 0).sort((a, b) => a - b);
  const t0 = times[0] ?? 0;
  const t1 = times[times.length - 1] ?? 0;
  const split = Math.floor(t0 / DAY) * DAY + Math.floor(((Math.floor(t1 / DAY) * DAY - Math.floor(t0 / DAY) * DAY) * 2) / 3);
  const ratio = primaryClosed.filter((t) => num(t.entryTime)! < split);
  const rest = primaryClosed.filter((t) => num(t.entryTime)! >= split);

  const ledger = rows.map((t) => ({ ...t, derived: derive(t) }));
  const outliersBy = (dir: 1 | -1) =>
    [...primaryClosed]
      .sort((a, b) => dir * ((num(b.realizedR) ?? 0) - (num(a.realizedR) ?? 0)))
      .slice(0, 12)
      .map((t) => ({
        coin: str(t.coin), side: str(t.type), r: num(t.realizedR), usd: num(t.pnlUsd),
        entry: iso(num(t.entryTime) ?? 0), holdHours: derive(t).holdHours, peak: num(t.trailPeakR),
        mfeR: num(t.mfeR), maeR: num(t.maeR), label: derive(t).label, reason: str(t.reason),
      }));

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    deployment: DEPLOYMENT,
    window: windowInfo,
    counts: {
      rows: rows.length,
      closed: rows.filter((t) => str(t.status) === "closed").length,
      open: rows.filter((t) => str(t.status) !== "closed").length,
      byBook: Object.fromEntries(books.map((b) => [b, rows.filter((t) => bookOf(t) === b).length])),
      sides: Object.fromEntries(
        [...new Set(rows.map((t) => str(t.type) ?? "?"))].map((s) => [s, rows.filter((t) => (str(t.type) ?? "?") === s).length]),
      ),
    },
    headline: stats(rows),
    books: Object.fromEntries(books.map((b) => [b, stats(rows.filter((t) => bookOf(t) === b))])),
    primary: {
      book: primary,
      stats: stats(rows.filter((t) => bookOf(t) === primary)),
      exits: buckets(primaryClosed, (t) => reconcileExit(t).label),
      bySide: buckets(primaryClosed, (t) => str(t.type)),
      byCoin: buckets(primaryClosed, (t) => str(t.coin)),
      bySession: buckets(primaryClosed, (t) => str(t.session)),
      byRegime: buckets(primaryClosed, (t) => str(t.regime)),
      byBtcTrend: buckets(primaryClosed, (t) => str(t.btcTrendAtEntry)),
      byHtfTrend: buckets(primaryClosed, (t) => str(t.htfTrend1h)),
      byDayOfWeek: buckets(primaryClosed, (t) => {
        const d = num(t.dayOfWeek);
        return d == null ? null : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d] ?? null;
      }),
      byDuration: buckets(primaryClosed, (t) => str(t.durationBucket)),
      byRBucket: buckets(primaryClosed, (t) => derive(t).rBucket),
      byCapture: buckets(primaryClosed, (t) => band(derive(t).capture, [0.25, 0.5, 0.75, 1.01], ["<0.25", "0.25-0.5", "0.5-0.75", "0.75-1", ">1"])),
      byExcursionOrder: buckets(primaryClosed, (t) => derive(t).excursionOrder),
      byEntryDelay: buckets(primaryClosed, (t) => band(derive(t).entryDelayMin, [0.001, 5, 15, 30, 60], ["≤0m", "0-5m", "5-15m", "15-30m", "30-60m", ">60m"])),
      byScore: buckets(primaryClosed, (t) => {
        const s = str(t.type) === "LONG" ? num(t.longScore) : num(t.shortScore);
        return band(s, [0, 10, 20], ["<0", "0-10", "10-20", "20+"]);
      }),
      byFunding: buckets(primaryClosed, (t) => {
        const f = num(t.fundingRate);
        return f == null ? null : f < 0 ? "negative" : f > 0.0002 ? "high>0.0002" : "neutral";
      }),
      bySpread: buckets(primaryClosed, (t) => band(num(t.spreadPct), [0.02, 0.05, 0.1], ["<0.02%", "0.02-0.05%", "0.05-0.1%", ">0.1%"])),
      byVolRatio: buckets(primaryClosed, (t) => band(num(t.volRatioAtEntry), [2.5, 3, 4, 5], ["<2.5x", "2.5-3x", "3-4x", "4-5x", "5x+"])),
      byAtr: buckets(primaryClosed, (t) => band(num(t.atrPctAtEntry), [0.3, 0.6, 1], ["<0.3%", "0.3-0.6%", "0.6-1%", ">1%"])),
      armedVsNot: buckets(primaryClosed, (t) => ((num(t.trailPeakR) ?? 0) >= 1.5 ? "armed ≥1.5R" : "never armed")),
      gaveBack: primaryClosed.filter((t) => derive(t).gaveBackR != null).map((t) => ({
        coin: str(t.coin), r: num(t.realizedR), peak: num(t.trailPeakR), label: derive(t).label, holdHours: derive(t).holdHours,
      })),
    },
    stability: { start: t0, end: t1, split, first: stats(ratio), last: stats(rest) },
    outliers: { winners: outliersBy(1), losers: outliersBy(-1) },
    deploymentBreakdowns: { perBook: exportData.perBook, byEntryDelay: exportData.byEntryDelay, byVolatility: exportData.byVolatility, winnerProfiles: exportData.winnerProfiles },
    ledger,
  };

  const out = path.join(LAB, "trade-mining.json");
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  const p = report.primary.stats;
  console.log(`dump:   ${dumpFile} (${rows.length} rows, ${rows.filter((t) => str(t.status) === "closed").length} closed)`);
  console.log(`report: ${out}`);
  console.log(`window: ${iso(num(windowInfo.windowStart) ?? t0)} -> ${iso(t1)} (${r2((num(windowInfo.daysElapsed) ?? 0))} d)`);
  console.log(`books:  ${JSON.stringify(report.counts.byBook)}  sides: ${JSON.stringify(report.counts.sides)}`);
  console.log(
    `primary ${primary}: n=${p.n} open=${p.open} WR=${p.winRate}% netR=${p.netR} net$${p.netUsd} fees$${p.feesUsd} PF=${p.profitFactorR} maxDD=${p.maxDrawdownR}R stops=${p.stopShare}% armed=${p.armedShare}%`,
  );
  for (const b of books) if (b !== primary) console.log(`book ${b}: ${JSON.stringify(report.books[b])}`);
  return report;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
