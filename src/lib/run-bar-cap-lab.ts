/**
 * PER-SIGNAL-BAR SLOT CAP — replay on the recorded books.
 *
 * The question (2026-10-24, live Asia session): the engine filled 10 slots on
 * three 15m bars, one direction, inside 30 minutes. Identical entry logic paid
 * +29.8R on 10-22 and −8.6R on 10-23. If a single bar can only supply N slots,
 * what do the books actually look like?
 *
 * Method — no simulation, no re-pricing:
 * - population: CLOSED rows from the live and paper (layer2) books, each with
 *   the signal bar (`signalTime`) it came from and the realized R the engine
 *   booked on the real bracket;
 * - a "burst" is one (book, signalTime) group;
 * - a cap of N keeps the first N fills of each burst, ordered by `entryTime`
 *   then `_creationTime` — the engine's own fill order, i.e. what a cap
 *   enforced at entry time would have done. Later bars still enter freely;
 * - because fill order is one arbitrary rule, each cap is also drawn 500× at
 *   random within each burst to show how much of the result is the ranking and
 *   how much is simply "fewer correlated bets".
 *
 * Reports ΣR, mean R/trade, win rate, daily-R mean/std and their ratio, worst
 * day, and max drawdown of the realized-R equity curve. The cap is only useful
 * if the ratio rises while mean R/trade holds — fewer bets is not a strategy,
 * uncorrelated bets at the same edge is.
 *
 * Reads the production deployment via the Convex HTTP query API. Writes nothing.
 */

const CONVEX_URL = process.env.CONVEX_URL ?? "https://tacit-cow-15.convex.cloud/api/query";

async function query<T = any>(path: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(CONVEX_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, args, format: "json" }),
  });
  const json: any = await res.json();
  if (json.status !== "success") throw new Error(`${path}: ${JSON.stringify(json).slice(0, 200)}`);
  return json.value as T;
}

type Row = {
  coin: string;
  type: string;
  status: string;
  signalTime: number;
  entryTime: number;
  exitTime: number;
  realizedR: number;
  _creationTime: number;
};

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const stdev = (xs: number[]): number => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const f2 = (x: number): string => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "   -  ");

type Burst = { key: string; day: string; size: number; rows: Row[] };

function burstsOf(rows: Row[]): Burst[] {
  const g = new Map<string, Row[]>();
  for (const r of rows) {
    const k = String(r.signalTime);
    g.set(k, [...(g.get(k) ?? []), r]);
  }
  return [...g].map(([key, rs]) => {
    const ordered = [...rs].sort((a, b) => a.entryTime - b.entryTime || a._creationTime - b._creationTime);
    return { key, day: dayOf(ordered[0].entryTime), size: ordered.length, rows: ordered };
  });
}

type Stats = {
  trades: number;
  sumR: number;
  meanR: number;
  winRate: number;
  dayMean: number;
  dayStd: number;
  ratio: number;
  worstDay: number;
  bestDay: number;
  maxDD: number;
  burstsCapped: number;
};

function score(kept: Row[]): Stats {
  const byDay = new Map<string, number>();
  for (const r of kept) byDay.set(dayOf(r.entryTime), (byDay.get(dayOf(r.entryTime)) ?? 0) + r.realizedR);
  const days = [...byDay.values()];
  const sumR = kept.reduce((s, r) => s + r.realizedR, 0);
  // Drawdown on the realized-R curve, ordered by when each R was booked.
  let eq = 0, peak = 0, dd = 0;
  for (const r of [...kept].sort((a, b) => a.exitTime - b.exitTime)) {
    eq += r.realizedR;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq - peak);
  }
  return {
    trades: kept.length,
    sumR,
    meanR: mean(kept.map((r) => r.realizedR)),
    winRate: kept.length ? (kept.filter((r) => r.realizedR > 0).length / kept.length) * 100 : NaN,
    dayMean: mean(days),
    dayStd: stdev(days),
    ratio: mean(days) / (stdev(days) || NaN),
    worstDay: days.length ? Math.min(...days) : NaN,
    bestDay: days.length ? Math.max(...days) : NaN,
    maxDD: dd,
    burstsCapped: 0,
  };
}

function applyCap(bursts: Burst[], cap: number, pick?: (rows: Row[], n: number) => Row[]): Row[] {
  if (!Number.isFinite(cap)) return bursts.flatMap((b) => b.rows);
  const out: Row[] = [];
  for (const b of bursts) {
    if (b.size <= cap) out.push(...b.rows);
    else out.push(...(pick ? pick(b.rows, cap) : b.rows.slice(0, cap)));
  }
  return out;
}

function randomPick(rows: Row[], n: number, rnd: () => number): Row[] {
  const copy = [...rows];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

function mulberry(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function report(label: string, rows: Row[]): void {
  if (!rows.length) {
    console.log(`${label}: no closed rows`);
    return;
  }
  const bursts = burstsOf(rows);
  const sizes = bursts.map((b) => b.size).sort((a, b) => b - a);
  const maxBurst = sizes[0];
  const days = new Set(rows.map((r) => dayOf(r.entryTime))).size;
  const base = score(rows);
  const rnd = mulberry(20261024);

  console.log(`\n=== ${label} ===`);
  console.log(
    `closed rows ${rows.length} · days ${days} · bursts ${bursts.length} · largest burst ${maxBurst} · ` +
      `mean burst ${(rows.length / bursts.length).toFixed(2)}`,
  );
  console.log(
    `burst size histogram: ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
      .map((n) => `${n}:${sizes.filter((s) => s === n).length}`)
      .join(" ")}`,
  );

  const hdr =
    "cap  kept  ΣR      meanR   win%   dayMean  dayStd   mean/sd  worstDay  bestDay  maxDD   cappedBursts  random ΣR [5-95%]";
  console.log("\n" + hdr);
  console.log("-".repeat(hdr.length));

  const line = (cap: number, kept: Row[], extra = ""): string => {
    const s = score(kept);
    const capped = bursts.filter((b) => b.size > cap).length;
    return (
      `${String(cap).padStart(3)}  ${String(s.trades).padStart(4)}  ${f2(s.sumR).padStart(7)}  ${f2(s.meanR).padStart(7)}  ` +
      `${s.winRate.toFixed(0).padStart(4)}  ${f2(s.dayMean).padStart(7)}  ${s.dayStd.toFixed(2).padStart(6)}  ` +
      `${(days >= 5 ? s.ratio.toFixed(2) : "  -  ").padStart(7)}  ${f2(s.worstDay).padStart(8)}  ${f2(s.bestDay).padStart(7)}  ` +
      `${f2(s.maxDD).padStart(6)}  ${String(capped).padStart(12)}  ${extra}`
    );
  };

  console.log(line(0, applyCap(bursts, Infinity)));
  for (let cap = 1; cap <= Math.min(10, maxBurst); cap++) {
    const kept = applyCap(bursts, cap);
    // 500 random draws: how much of the cap's effect is the fill-order ranking?
    const draws: number[] = [];
    for (let d = 0; d < 500; d++) draws.push(score(applyCap(bursts, cap, (rs, n) => randomPick(rs, n, rnd))).sumR);
    draws.sort((a, b) => a - b);
    const lo = draws[Math.floor(0.05 * draws.length)];
    const hi = draws[Math.floor(0.95 * draws.length)];
    console.log(line(cap, kept, `${f2(mean(draws))} [${f2(lo)} .. ${f2(hi)}]`));
  }

  // Where the cap actually binds: R contributed by bursts that a cap of 3 would cut.
  const big = bursts.filter((b) => b.size > 3);
  const bigR = big.reduce((s, b) => s + b.rows.reduce((t, r) => t + r.realizedR, 0), 0);
  console.log(
    `\nbursts >3 slots: ${big.length} (${((big.length / bursts.length) * 100).toFixed(0)}% of bursts) carrying ` +
      `${f2(bigR)}R of ${f2(base.sumR)}R total (${((bigR / (base.sumR || NaN)) * 100).toFixed(0)}%)`,
  );

  // Per-day concentration: what the worst day costs at each cap.
  const worstAt = (cap: number): { day: string; r: number } => {
    const byDay = new Map<string, number>();
    for (const r of applyCap(bursts, cap)) byDay.set(dayOf(r.entryTime), (byDay.get(dayOf(r.entryTime)) ?? 0) + r.realizedR);
    const worst = [...byDay].sort((a, b) => a[1] - b[1])[0];
    return { day: worst?.[0] ?? "-", r: worst?.[1] ?? NaN };
  };
  console.log(
    "worst day: " +
      `all=${worstAt(Infinity).r.toFixed(1)}R  ` +
      [1, 2, 3, 4, 5].filter((c) => c <= maxBurst).map((c) => `${c}=${worstAt(c).r.toFixed(1)}R`).join("  "),
  );
}

const live: Row[] = (await query<Row[]>("liveEngine:getLiveTradesRaw")).filter((t) => t.status === "closed");
const paper: Row[] = (await query<Row[]>("paperTrading:getAllTradesRaw")).filter((t) => t.status === "closed");

console.log("PER-SIGNAL-BAR SLOT CAP — recorded books, real bracket R, no re-pricing");
console.log(`live closed ${live.length} · paper closed ${paper.length}`);
report("LIVE book", live);
report("PAPER (layer2) book", paper);
report("LIVE + PAPER", [...live, ...paper]);
