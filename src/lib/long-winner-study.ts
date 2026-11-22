/**
 * The arithmetic behind run-long-winner-lab.ts — extracted so a vitest can pin
 * the 2026-11-21 study's base numbers without capturing stdout.
 *
 * Nothing here reads stdin, argv or files, and nothing prints: the lab keeps
 * the reporting, this module keeps the statistics. Every reader still treats a
 * missing stamped field as MISSING (null), never as zero, because the whole
 * point of the LONG study was that the 4H stamp block was null on the cohort
 * and could not be tested at all.
 */

export type Row = Record<string, unknown>;

export const PHT_OFFSET_MS = 8 * 3600_000;

// ── Stamped-field readers ────────────────────────────────────────────────────

export function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function num(r: Row, k: string): number | null {
  const v = r[k];
  return isNum(v) ? v : null;
}

export function str(r: Row, k: string): string | null {
  const v = r[k];
  return typeof v === "string" ? v : null;
}

/** Missing value as a fallback — the gate predicates treat a missing reading
 *  as failing the condition, never as passing it. */
export function numOr(r: Row, k: string, fallback: number): number {
  const v = num(r, k);
  return v === null ? fallback : v;
}

// ── Stats ────────────────────────────────────────────────────────────────────

export function mean(a: number[]): number | null {
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
}

export function median(a: number[]): number | null {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** P(random winner > random loser), ties counted 0.5 via average ranks. */
export function auc(pos: number[], neg: number[]): number | null {
  if (!pos.length || !neg.length) return null;
  const all = [
    ...pos.map((v) => ({ v, cls: 1 })),
    ...neg.map((v) => ({ v, cls: 0 })),
  ].sort((a, b) => a.v - b.v);
  const rankOf = new Map<number, number>();
  let i = 0;
  while (i < all.length) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++;
    rankOf.set(all[i].v, (i + j) / 2 + 1);
    i = j + 1;
  }
  let rankSum = 0;
  for (const v of pos) rankSum += rankOf.get(v) ?? 0;
  const u = rankSum - (pos.length * (pos.length + 1)) / 2;
  return u / (pos.length * neg.length);
}

/** Hanley–McNeil standard error on the AUC. */
export function aucZ(a: number, n1: number, n2: number): number | null {
  const q1 = a / (2 - a);
  const q2 = (2 * a * a) / (1 + a);
  const se = Math.sqrt(
    (a * (1 - a) + (n1 - 1) * (q1 - a * a) + (n2 - 1) * (q2 - a * a)) / (n1 * n2),
  );
  return se > 0 ? (a - 0.5) / se : null;
}

export function welchZ(a: number[], b: number[]): number | null {
  if (a.length < 2 || b.length < 2) return null;
  const ma = mean(a)!;
  const mb = mean(b)!;
  const va = a.reduce((s, x) => s + (x - ma) ** 2, 0) / (a.length - 1);
  const vb = b.reduce((s, x) => s + (x - mb) ** 2, 0) / (b.length - 1);
  const se = Math.sqrt(va / a.length + vb / b.length);
  return se > 0 ? (ma - mb) / se : null;
}

export function propZ(winA: number, nA: number, winB: number, nB: number): number | null {
  if (!nA || !nB) return null;
  const p = (winA + winB) / (nA + nB);
  const se = Math.sqrt(p * (1 - p) * (1 / nA + 1 / nB));
  return se > 0 ? (winA / nA - winB / nB) / se : null;
}

// ── PHT time helpers ─────────────────────────────────────────────────────────

export function pht(ms: number): Date {
  return new Date(ms + PHT_OFFSET_MS);
}

export function phtDay(ms: number): string {
  return pht(ms).toISOString().slice(0, 10);
}

export function phtStamp(ms: number): string {
  return pht(ms).toISOString().slice(0, 16).replace("T", " ");
}

// ── Population ───────────────────────────────────────────────────────────────

export type BookLabel = "PAPER" | "LIVE" | "UNKNOWN";

// Fields only one ledger writes. `book`/`variant`/`confirmedAt` are paper's
// layer2 era; the live row carries order-lifecycle ids and exchange sizing.
const PAPER_ONLY_KEYS = ["book", "variant", "confirmedAt", "shadowBankedR", "shadowResolvedAt"];
const LIVE_ONLY_KEYS = [
  "positionId",
  "volContracts",
  "externalOid",
  "entryIntentStatus",
  "bracketIntentStatus",
  "exchangeStop",
  "notionalUsd",
  "marginUsd",
];

/**
 * Which book a dump came from, read off the rows themselves. The lab used to
 * default the label to PAPER whenever `--book` was omitted, which mislabelled a
 * liveTrades dump. Rows that carry neither ledger's fields are UNKNOWN rather
 * than guessed.
 */
export function detectBook(rows: Row[]): BookLabel {
  let paper = 0;
  let live = 0;
  for (const r of rows) {
    if (PAPER_ONLY_KEYS.some((k) => r[k] !== undefined && r[k] !== null)) paper++;
    if (LIVE_ONLY_KEYS.some((k) => r[k] !== undefined && r[k] !== null)) live++;
  }
  if (paper === 0 && live === 0) return "UNKNOWN";
  if (paper === 0) return "LIVE";
  if (live === 0) return "PAPER";
  return paper === live ? "UNKNOWN" : paper > live ? "PAPER" : "LIVE";
}

/** Closed LONGs carrying a numeric realizedR, in entry-time order. */
export function selectLongs(rows: Row[]): Row[] {
  return rows
    .filter((r) => (str(r, "type") ?? "").toUpperCase() === "LONG")
    .filter((r) => str(r, "status") === null || str(r, "status") === "closed")
    .filter((r) => num(r, "realizedR") !== null && num(r, "entryTime") !== null)
    .sort((a, b) => (num(a, "entryTime") ?? 0) - (num(b, "entryTime") ?? 0));
}

export function realizedR(r: Row): number {
  return num(r, "realizedR") ?? 0;
}

export function isWin(r: Row): boolean {
  return realizedR(r) > 0;
}

export type CohortStats = {
  n: number;
  wins: number;
  winRate: number; // 0..1
  avgR: number | null;
  medR: number | null;
  sumR: number;
  pnl: number;
  stops: number;
  stopRate: number; // 0..1
  medianMfe: number | null;
  medianCapture: number | null;
  medianBars: number | null;
};

export function summarize(g: Row[]): CohortStats {
  const R = g.map(realizedR);
  const wins = g.filter(isWin).length;
  const stops = g.filter((r) => str(r, "reason") === "Stop Loss").length;
  const mfe = g.map((r) => num(r, "mfeR")).filter((v): v is number => v !== null);
  const capture = g.map((r) => num(r, "mfeCaptureRatio")).filter((v): v is number => v !== null);
  const bars = g.map((r) => num(r, "barsHeld")).filter((v): v is number => v !== null);
  return {
    n: g.length,
    wins,
    winRate: g.length ? wins / g.length : 0,
    avgR: mean(R),
    medR: median(R),
    sumR: R.reduce((s, x) => s + x, 0),
    pnl: g.reduce((s, r) => s + (num(r, "pnlUsd") ?? 0), 0),
    stops,
    stopRate: g.length ? stops / g.length : 0,
    medianMfe: median(mfe),
    medianCapture: median(capture),
    medianBars: median(bars),
  };
}

// ── 4H stamp coverage ────────────────────────────────────────────────────────

/** The six raw 4H stamps the study wanted and the cohort did not have. */
export const STAMP_COLUMNS = [
  "btcEma8_4h",
  "btcEma75_4h",
  "btcClose4h",
  "htfClose4h",
  "htfEma8_4h",
  "htfEma75_4h",
] as const;

export type StampCoverage = {
  n: number;
  columns: { column: string; n: number; share: number }[];
  /** Rows carrying ALL six stamps — the only rows the extension tests can use. */
  complete: number;
  /** Rows carrying at least one stamp. */
  partial: number;
};

/**
 * Per-column coverage, not a block-level "live" flag. A single stamped row used
 * to flip the whole 4H block to "live"; the share below cannot do that.
 */
export function stampCoverage(longs: Row[]): StampCoverage {
  const n = longs.length;
  const columns = STAMP_COLUMNS.map((column) => {
    const hit = longs.filter((r) => r[column] !== null && r[column] !== undefined).length;
    return { column, n: hit, share: n ? hit / n : 0 };
  });
  const complete = longs.filter((r) => STAMP_COLUMNS.every((k) => r[k] !== null && r[k] !== undefined)).length;
  const partial = longs.filter((r) => STAMP_COLUMNS.some((k) => r[k] !== null && r[k] !== undefined)).length;
  return { n, columns, complete, partial };
}

// ── Features ─────────────────────────────────────────────────────────────────

function relTo(pairKey: string, baseKey: string): (r: Row) => number | null {
  return (r) => {
    const p = num(r, pairKey);
    const b = num(r, baseKey);
    if (p === null || b === null || b === 0) return null;
    return ((p - b) / b) * 100;
  };
}

export type Feature = { label: string; get: (r: Row) => number | null };

export const FEATURES: Feature[] = [
  { label: "longScore", get: (r) => num(r, "longScore") },
  { label: "shortScore", get: (r) => num(r, "shortScore") },
  { label: "btcChange1h", get: (r) => num(r, "btcChange1h") },
  { label: "btcEma8Slope4h", get: (r) => num(r, "btcEma8SlopePct_4h") },
  { label: "btcEma75Slope4h", get: (r) => num(r, "btcEma75SlopePct_4h") },
  { label: "btcVsEma8_4h", get: relTo("btcClose4h", "btcEma8_4h") },
  { label: "btcVsEma75_4h", get: relTo("btcClose4h", "btcEma75_4h") },
  { label: "htfSlope8_4h", get: (r) => num(r, "htfEma8SlopePct_4h") },
  { label: "htfSlope75_4h", get: (r) => num(r, "htfEma75SlopePct_4h") },
  { label: "pairVsEma20_4h", get: relTo("htfClose4h", "htfEma20_4h") },
  { label: "pairVsEma50_4h", get: relTo("htfClose4h", "htfEma50_4h") },
  { label: "distToSwingSr", get: (r) => num(r, "distToSwingSr") },
  { label: "d1R5Pct", get: (r) => num(r, "d1R5Pct") },
  { label: "d1StochK", get: (r) => num(r, "d1StochK") },
  { label: "d1UpWickPct", get: (r) => num(r, "d1UpWickPct") },
  { label: "atrPct", get: (r) => num(r, "atrPctAtEntry") },
  { label: "volRatio", get: (r) => num(r, "volRatioAtEntry") },
  { label: "spreadPct", get: (r) => num(r, "spreadPct") },
  { label: "bidAskImb", get: (r) => num(r, "bidAskImbalance") },
  { label: "streak", get: (r) => num(r, "consecutiveStreak") },
  { label: "oiDelta", get: (r) => num(r, "openInterestDelta") },
  { label: "pairVsBtc1h", get: (r) => num(r, "pairVsBtc1h") },
  {
    label: "fundingBps",
    get: (r) => {
      const v = num(r, "fundingRate");
      return v === null ? null : v * 10_000;
    },
  },
  { label: "rollingWr20", get: (r) => num(r, "rollingWr20") },
  {
    label: "htfVolExp",
    get: (r) => {
      const v = num(r, "htfVol4h");
      const avg = num(r, "htfVol4hAvg");
      return v === null || avg === null || avg === 0 ? null : v / avg;
    },
  },
  {
    label: "hourPHT",
    get: (r) => {
      const t = num(r, "entryTime");
      if (t === null) return null;
      const d = pht(t);
      return d.getUTCHours() + d.getUTCMinutes() / 60;
    },
  },
  { label: "leverage", get: (r) => num(r, "leverage") },
  { label: "sizeCoin", get: (r) => num(r, "sizeCoin") },
  { label: "trailStartR", get: (r) => num(r, "trailStartR") },
];

// ── Counterfactual gates ─────────────────────────────────────────────────────

export type Gate = { name: string; keep: (r: Row) => boolean };

/** keep = the LONG would still be allowed; drop = it would have been blocked. */
export const LONG_GATES: Gate[] = [
  { name: "A) htfTrend1h == up", keep: (r) => str(r, "htfTrend1h") === "up" },
  { name: "B) NOT btcTrendAtEntry == up", keep: (r) => str(r, "btcTrendAtEntry") !== "up" },
  { name: "C) pairVsBtc1h >= 0.4", keep: (r) => numOr(r, "pairVsBtc1h", -9) >= 0.4 },
  { name: "D) atrPctAtEntry >= 0.8", keep: (r) => numOr(r, "atrPctAtEntry", 0) >= 0.8 },
  { name: "E) bidAskImbalance < 0.5", keep: (r) => numOr(r, "bidAskImbalance", 9) < 0.5 },
  { name: "F) d1StochK < 20", keep: (r) => numOr(r, "d1StochK", 99) < 20 },
  {
    name: "G) htf up AND btcTrend != up",
    keep: (r) => str(r, "htfTrend1h") === "up" && str(r, "btcTrendAtEntry") !== "up",
  },
  {
    name: "H) htf up AND pairVsBtc1h >= 0.4",
    keep: (r) => str(r, "htfTrend1h") === "up" && numOr(r, "pairVsBtc1h", -9) >= 0.4,
  },
  {
    name: "I) htf up AND atr >= 0.8",
    keep: (r) => str(r, "htfTrend1h") === "up" && numOr(r, "atrPctAtEntry", 0) >= 0.8,
  },
  {
    name: "J) htf up AND btc!=up AND pvB>=0.4 AND atr>=0.8",
    keep: (r) =>
      str(r, "htfTrend1h") === "up" &&
      str(r, "btcTrendAtEntry") !== "up" &&
      numOr(r, "pairVsBtc1h", -9) >= 0.4 &&
      numOr(r, "atrPctAtEntry", 0) >= 0.8,
  },
  {
    name: "K) pairVsBtc1h>=0.4 AND atr>=0.8",
    keep: (r) => numOr(r, "pairVsBtc1h", -9) >= 0.4 && numOr(r, "atrPctAtEntry", 0) >= 0.8,
  },
  {
    name: "L) htf up AND atr>=0.8 AND bidAsk<0.5",
    keep: (r) =>
      str(r, "htfTrend1h") === "up" &&
      numOr(r, "atrPctAtEntry", 0) >= 0.8 &&
      numOr(r, "bidAskImbalance", 9) < 0.5,
  },
];

/** The five gates the stability pass (halves / per-day / bootstrap) walks. */
export const STABILITY_GATES: Gate[] = LONG_GATES.filter((g) =>
  ["A)", "B)", "G)", "C)", "D)"].some((p) => g.name.startsWith(p)),
);
