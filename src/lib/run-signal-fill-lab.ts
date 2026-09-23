#!/usr/bin/env bun
/**
 * THE FILL LAB — how much edge is lost between the signal bar and the fill?
 * (2026-09-23)
 *
 *   bun convex data paperTrades --limit 3000 --format jsonLines \
 *     | bun run src/lib/run-signal-fill-lab.ts --book=paper
 *
 * WHY THIS EXISTS. Every entry-side A/B in this repo has measured a GATE and
 * failed: chop gate, stretch floor, displacement core, RSI pullback band, and —
 * 2026-09-23 — the concurrency-cap + contested-setup + cluster-pause family,
 * which cut drawdown 49% against a volume-matched random block's 41.8% median
 * while taking netR/DD backwards (11.58 → 11.45). All of those measure whether
 * a setup should be TAKEN. None of them measure whether the setup we decided to
 * take was actually the one we got.
 *
 * The strategy's own spec says the Higher Low alone is enough — price does not
 * need to retest the EMA. So the setup is confirmed at a 15m bar close, and the
 * only question left is execution: how late do we fill, and what does that cost?
 *
 * WHAT IS MEASURED
 *   signalTime      the signal bar's **CLOSE** time, NOT its open time.
 *                   resolveSignalBarTime() (strategy-utils.ts:19) returns
 *                   `klines[last].closeTime`, and fetchKlines excludes the live
 *                   candle — so signalTime is the instant the signal bar closed.
 *   lagFromClose    entryTime − signalTime — the action delay after the close.
 *   barsLate        floor(lagFromClose / 15m)
 *   chasePct        (entryPrice − signalBarClose) / signalBarClose × 100 × sideSign
 *                   POSITIVE = ADVERSE (paid up for a LONG / sold down for a
 *                   SHORT) relative to the close the strategy actually read.
 *
 * A LOOK-AHEAD BUG THE FIRST RUN OF THIS LAB HAD, KEPT HERE AS A WARNING.
 * signalTime is the signal bar's CLOSE time, so the bar the strategy read is the
 * one that CLOSED at signalTime — i.e. the bar whose openTime is signalTime − 15m.
 * Selecting `openTime <= signalTime` instead picks the bar that OPENS at that
 * instant, whose close lands 15m AFTER the fill. That version of this lab
 * reported Spearman(chase, R) = −0.250 with a day-paired t of −3.37 and a top
 * quintile at 70.6% WR / +1.024 avgR — all of it manufactured, because a
 * "favourable" fill was one compared against a future price that had already
 * moved in the trade's favour. signalBar() below carries the off-by-one guard.
 *
 * WHY THE SERIES IS REFETCHED. `signalPrice` is written as `signalPrice:
 * entryPrice` in strategyEngine.ts, so the stored price gap is zero by
 * construction and carries no information. The honest chase cost needs the real
 * signal-bar close from a fetched 15m series.
 *
 * NOT A FILTER. This measures a cost, not a setup. If the delay is real and
 * expensive, the fix is scheduling (act on bar close) or order type — not
 * another veto, which is the species that keeps failing.
 *
 * Manual taps (`variant: "manual"`) are excluded from every lag/chase section:
 * that path writes signalTime = entryTime = confirmedAt = now, so its lag is
 * zero by construction and would dilute the distribution.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fetchKlines } from "./mexc/mexcFetchers";

const argBook = (process.argv.find((a) => a.startsWith("--book=")) ?? "--book=paper").split("=")[1];
const BOOK_TAG = argBook === "live" ? "live" : "layer2";
const BOOK_LABEL = argBook === "live" ? "LIVE" : "PAPER";

const BARS = 900; // 15m × 900 ≈ 9.4 days — covers the record and the warmup
const BAR_MS = 15 * 60_000;
const TMP = "/tmp/fill-lab-klines";
const MIN_PER_DAY = 15; // a day needs this many trades to contribute a rho

interface Bar { openTime: number; close: number }

interface Row {
  src: "paper" | "live";
  coin: string;
  side: "LONG" | "SHORT";
  variant?: string;
  manual: boolean;
  signalTime: number;
  entryTime: number;
  entryPrice: number;
  r: number;
  session?: string;
  atrPct?: number;
  /** filled by the series pass */
  barClose?: number;
  chasePct?: number;
  chaseAtr?: number;
  lagFromClose?: number;
  barsLate?: number;
}

function readStdin(): string {
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}

function parseRows(raw: string): { rows: Row[]; skipped: number } {
  const rows: Row[] = [];
  let skipped = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let t: any;
    try { t = JSON.parse(line); } catch { continue; }
    if (t.book !== undefined && t.book !== BOOK_TAG) continue;
    if (t.status !== "closed") continue;
    const side = ((t.type ?? t.side) ?? "").toUpperCase();
    if (side !== "LONG" && side !== "SHORT") { skipped++; continue; }
    let r = t.realizedR;
    if (typeof r !== "number" || !Number.isFinite(r)) { skipped++; continue; }
    const entryTime = t.entryTime;
    if (typeof entryTime !== "number") { skipped++; continue; }
    const signalTime = typeof t.signalTime === "number" ? t.signalTime : NaN;
    const entryPrice = typeof t.entryPrice === "number" ? t.entryPrice : NaN;
    rows.push({
      src: t.book === "layer2" || BOOK_TAG === "layer2" ? "paper" : "live",
      coin: t.coin,
      side,
      variant: t.variant,
      manual: t.variant === "manual",
      signalTime,
      entryTime,
      entryPrice,
      r,
      session: t.session,
      atrPct: typeof t.atrPctAtEntry === "number" ? t.atrPctAtEntry : undefined,
    });
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  return { rows, skipped };
}

// ── Stats helpers (same conventions as the EMA-shape lab) ────────────────────

function rank(xs: number[]): number[] {
  const idx = xs.map((x, i) => [x, i] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out = new Array(xs.length).fill(0);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[idx[k][1]] = avg;
    i = j + 1;
  }
  return out;
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  if (n < 3) return NaN;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : NaN;
}

const spearman = (a: number[], b: number[]) => pearson(rank(a), rank(b));

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Day-paired test: Spearman computed WITHIN each UTC day, then t across the
 * daily rhos. Demeaning by day removes the regime/date effect that makes an
 * unpaired correlation on a 10-day book look stronger than it is.
 */
function dayPairedT(feature: number[], r: number[], times: number[], minPerDay = MIN_PER_DAY) {
  const byDay = new Map<string, number[]>();
  for (let i = 0; i < feature.length; i++) {
    const d = day(times[i]);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(i);
  }
  const rhos: number[] = [];
  for (const [, idxs] of byDay) {
    if (idxs.length < minPerDay) continue;
    const rho = spearman(idxs.map((i) => feature[i]), idxs.map((i) => r[i]));
    if (Number.isFinite(rho)) rhos.push(rho);
  }
  const k = rhos.length;
  if (k < 3) return { t: NaN, k, mean: NaN };
  const mean = rhos.reduce((a, b) => a + b, 0) / k;
  const varr = rhos.reduce((a, b) => a + (b - mean) ** 2, 0) / (k - 1);
  const se = Math.sqrt(varr / k);
  return { t: se > 0 ? mean / se : NaN, k, mean };
}

interface Stats { n: number; wr: number; net: number; avgR: number; pf: number; maxDDr: number }

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, avgR: NaN, pf: NaN, maxDDr: 0 };
  const chrono = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const gp = rows.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(rows.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return {
    n,
    wr: (100 * rows.filter((t) => t.r > 0).length) / n,
    net: cum,
    avgR: cum / n,
    pf: gl > 0 ? gp / gl : NaN,
    maxDDr,
  };
}

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "—");
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "—");
const pct = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : "—");
const mins = (x: number) => (Number.isFinite(x) ? (x / 60_000).toFixed(1) : "—");

function quant(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];
}

// ── Series (cached on disk so re-runs are free) ──────────────────────────────

async function seriesFor(coin: string): Promise<Bar[] | null> {
  const f = path.join(TMP, `${coin}-15m.json`);
  if (fs.existsSync(f)) {
    try { return JSON.parse(fs.readFileSync(f, "utf8")) as Bar[]; } catch { /* refetch */ }
  }
  try {
    const ks = await fetchKlines(coin, "15m", BARS);
    const bars: Bar[] = ks
      .map((k: any) => ({ openTime: k.openTime, close: k.close }))
      .filter((b) => Number.isFinite(b.close) && b.close > 0);
    if (bars.length < 50) return null;
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(bars));
    return bars;
  } catch {
    return null;
  }
}

/**
 * The bar the strategy read: the one that CLOSED at signalTime. signalTime is a
 * close time, so this is the latest bar with openTime <= signalTime − 15m.
 * Taking openTime <= signalTime instead would select the bar that opens at the
 * signal instant — a bar closing AFTER the fill — and manufacture look-ahead.
 */
function signalBar(bars: Bar[], sigMs: number): Bar | null {
  const cutoff = sigMs - BAR_MS;
  let found: Bar | null = null;
  for (const b of bars) {
    if (b.openTime <= cutoff) found = b;
    else break;
  }
  return found;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { rows, skipped } = parseRows(readStdin());
  console.log(`══════ FILL LAB · ${BOOK_LABEL} book · book="${BOOK_TAG}" ══════`);
  console.log(`Question: how late do we act on the signal bar, and what does that delay cost in R?`);
  console.log(`Cost is measured against the REAL signal-bar close (fetched series) — the stored`);
  console.log(`signalPrice is written as signalPrice: entryPrice, so it carries no information.`);
  console.log(`Manual taps excluded from lag/chase sections (signalTime = entryTime = now by construction).\n`);

  if (!rows.length) {
    console.log(`no rows for book="${BOOK_TAG}" on stdin (skipped ${skipped}). Piped the right table?`);
    return;
  }

  const bot = rows.filter((t) => !t.manual);
  const manual = rows.filter((t) => t.manual);
  const anchor = stats(rows);

  console.log("── ANCHOR ──");
  console.log(`  ${anchor.n} closed · ${day(rows[0].entryTime)} → ${day(rows[rows.length - 1].entryTime)} · ` +
    `LONG ${rows.filter((t) => t.side === "LONG").length} / SHORT ${rows.filter((t) => t.side === "SHORT").length}`);
  console.log(`  bot ${bot.length} · manual ${manual.length} (excluded below) · skipped ${skipped}`);
  console.log(`  net ${f2(anchor.net)}R · avgR ${f3(anchor.avgR)} · WR ${pct(anchor.wr)} · PF ${f2(anchor.pf)} · maxDD ${f2(anchor.maxDDr)}R\n`);

  // ── Coverage: signal-time rows only ────────────────────────────────────────
  const timed = bot.filter((t) => Number.isFinite(t.signalTime) && t.signalTime > 0);
  if (!timed.length) {
    console.log("── LAG ── no bot rows carry signalTime — nothing to measure.");
    return;
  }

  // ── Fetch series and compute chase ─────────────────────────────────────────
  const coins = [...new Set(timed.map((t) => t.coin))];
  console.log(`── FETCHING 15m series · ${coins.length} coins (cached in ${TMP}) ──`);
  const cache = new Map<string, Bar[] | null>();
  for (const c of coins) cache.set(c, await seriesFor(c));
  const missing = coins.filter((c) => !cache.get(c));
  console.log(`  fetched ${coins.length - missing.length}/${coins.length}${missing.length ? ` · unavailable: ${missing.join(", ")}` : ""}`);

  let covered = 0;
  for (const t of timed) {
    const bars = cache.get(t.coin);
    if (!bars || !Number.isFinite(t.entryPrice) || t.entryPrice <= 0) continue;
    const sb = signalBar(bars, t.signalTime);
    if (!sb || !(sb.close > 0)) continue;
    const sideSign = t.side === "LONG" ? 1 : -1;
    const chasePct = ((t.entryPrice - sb.close) / sb.close) * 100 * sideSign;
    t.barClose = sb.close;
    t.chasePct = chasePct;
    t.chaseAtr = t.atrPct && t.atrPct > 0 ? chasePct / t.atrPct : NaN;
    t.lagFromClose = t.entryTime - t.signalTime; // signalTime is the CLOSE time
    t.barsLate = Math.floor((t.entryTime - t.signalTime) / BAR_MS);
    covered++;
  }
  console.log(`  matched ${covered}/${timed.length} trades to their signal bar (${pct((100 * covered) / timed.length)})`);
  if (!covered) {
    console.log(`  no signal bars matched — the fetched window may predate the record.`);
    return;
  }
  const have = timed.filter((t) => Number.isFinite(t.lagFromClose!));

  // ── 1. The delay ───────────────────────────────────────────────────────────
  const lags = have.map((t) => t.lagFromClose!).sort((a, b) => a - b);
  const late = have.filter((t) => t.barsLate! >= 1);
  console.log(`\n── THE DELAY · lag after the signal bar CLOSED (minutes) ──`);
  console.log(`  min ${mins(lags[0])} · p25 ${mins(quant(lags, 0.25))} · median ${mins(quant(lags, 0.5))} · ` +
    `p75 ${mins(quant(lags, 0.75))} · p90 ${mins(quant(lags, 0.9))} · max ${mins(lags[lags.length - 1])}`);
  console.log(`  acted BEFORE the bar closed (impossible on closed candles): ${have.filter((t) => t.lagFromClose! < 0).length}`);
  const byBars = new Map<number, number>();
  for (const t of have) byBars.set(t.barsLate!, (byBars.get(t.barsLate!) ?? 0) + 1);
  console.log(`  bars late distribution: ${[...byBars.entries()].sort((a, b) => a[0] - b[0]).map(([b, n]) => `${b}:${n}`).join(" · ")}`);
  console.log(`  ≥1 full bar late: ${late.length} of ${have.length} (${pct((100 * late.length) / have.length)})`);

  // ── 2. The chase ───────────────────────────────────────────────────────────
  const chases = have.map((t) => t.chasePct!).sort((a, b) => a - b);
  const adverse = have.filter((t) => t.chasePct! > 0);
  console.log(`\n── THE CHASE · fill vs the signal bar's close (% of price · POSITIVE = adverse) ──`);
  console.log(`  min ${f3(chases[0])} · p25 ${f3(quant(chases, 0.25))} · median ${f3(quant(chases, 0.5))} · ` +
    `p75 ${f3(quant(chases, 0.75))} · p90 ${f3(quant(chases, 0.9))} · max ${f3(chases[chases.length - 1])}`);
  console.log(`  mean ${f3(have.reduce((a, t) => a + t.chasePct!, 0) / have.length)}% · adverse ${adverse.length}/${have.length} (${pct((100 * adverse.length) / have.length)})`);
  const atrRatios = have.map((t) => t.chaseAtr!).filter(Number.isFinite).sort((a, b) => a - b);
  if (atrRatios.length) {
    const meanAtr = atrRatios.reduce((a, b) => a + b, 0) / atrRatios.length;
    console.log(`  as a fraction of one 15m ATR: mean ${f3(meanAtr)} · median ${f3(quant(atrRatios, 0.5))} · p90 ${f3(quant(atrRatios, 0.9))}`);
  }
  for (const side of ["LONG", "SHORT"] as const) {
    const s = have.filter((t) => t.side === side);
    if (!s.length) continue;
    const m = s.reduce((a, t) => a + t.chasePct!, 0) / s.length;
    console.log(`  ${side.padEnd(5)} n=${String(s.length).padStart(3)} · mean chase ${f3(m)}% · adverse ${pct((100 * s.filter((t) => t.chasePct! > 0).length) / s.length)}`);
  }

  // ── 3. Do they predict R? ──────────────────────────────────────────────────
  const R = have.map((t) => t.r);
  const times = have.map((t) => t.entryTime);
  console.log(`\n── DO THEY PREDICT R? · Spearman + day-paired t (days with ≥${MIN_PER_DAY} trades) ──`);
  console.log("feature                     rho      t(pairs)  k    read");
  for (const [name, vals] of [
    ["chase % (adverse)", have.map((t) => t.chasePct!)],
    ["chase as ATR fraction", have.map((t) => t.chaseAtr!)],
    ["lag after bar close", have.map((t) => t.lagFromClose!)],
    ["bars late", have.map((t) => t.barsLate!)],
  ] as const) {
    const mask = vals.map((v) => Number.isFinite(v));
    const f = vals.filter((_, i) => mask[i]);
    const rr = R.filter((_, i) => mask[i]);
    const tt = times.filter((_, i) => mask[i]);
    if (f.length < 10) { console.log(`${name.padEnd(26)} too few (${f.length})`); continue; }
    const rho = spearman(f, rr);
    const dp = dayPairedT(f, rr, tt);
    const read = !Number.isFinite(rho) ? "—"
      : Math.abs(rho) < 0.08 ? "no order"
      : Math.abs(dp.t) >= 2 ? "ORDER (survives day-pairing)"
      : "weak — inside date noise";
    console.log(`${name.padEnd(26)} ${f3(rho).padStart(7)} ${f3(dp.t).padStart(10)} ${String(dp.k).padStart(3)}    ${read}`);
  }

  // ── 4. Cohort quintiles on the strongest candidate ─────────────────────────
  const showCohorts = (label: string, key: (t: Row) => number) => {
    const list = have.filter((t) => Number.isFinite(key(t))).sort((a, b) => key(a) - key(b));
    if (list.length < 25) return;
    console.log(`\n── QUINTILES · ${label} ──`);
    console.log("band                n     WR      net R   avgR    PF");
    const size = Math.floor(list.length / 5);
    for (let i = 0; i < 5; i++) {
      const slice = list.slice(i * size, i === 4 ? list.length : (i + 1) * size);
      const s = stats(slice);
      const lo = f3(key(slice[0])), hi = f3(key(slice[slice.length - 1]));
      console.log(`Q${i + 1} (${lo}→${hi})`.padEnd(18) + ` ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${f2(s.net).padStart(8)} ${f3(s.avgR).padStart(7)} ${f2(s.pf).padStart(5)}`);
    }
  };
  showCohorts("chase % (adverse = paid away from the signal bar close)", (t) => t.chasePct!);
  showCohorts("lag after bar close (ms)", (t) => t.lagFromClose!);

  // ── 5. The chain — does the delay cause the chase? ─────────────────────────
  const chain = have.filter((t) => Number.isFinite(t.chasePct!) && Number.isFinite(t.lagFromClose!));
  console.log(`\n── THE CHAIN · does acting late cause paying up? ──`);
  console.log(`  Spearman(lag, chase) = ${f3(spearman(chain.map((t) => t.lagFromClose!), chain.map((t) => t.chasePct!)))}`);
  console.log("  lag bucket            n    mean chase %   avgR");
  const buckets: [string, number, number][] = [
    ["< 1m", -Infinity, 60_000],
    ["1–2m", 60_000, 2 * 60_000],
    ["2–3m", 2 * 60_000, 3 * 60_000],
    ["3–5m", 3 * 60_000, 5 * 60_000],
    ["≥ 5m", 5 * 60_000, Infinity],
  ];
  for (const [label, lo, hi] of buckets) {
    const b = chain.filter((t) => t.lagFromClose! >= lo && t.lagFromClose! < hi);
    if (!b.length) { console.log(`  ${label.padEnd(24)}  0`); continue; }
    const mc = b.reduce((a, t) => a + t.chasePct!, 0) / b.length;
    const s = stats(b);
    console.log(`  ${label.padEnd(24)} ${String(b.length).padStart(3)} ${f3(mc).padStart(12)} ${f3(s.avgR).padStart(7)}`);
  }

  // ── 6. Is the delay infrastructure? ────────────────────────────────────────
  console.log(`\n── IS THE DELAY INFRASTRUCTURE? · lag by session (a cron cadence signature) ──`);
  const bySession = new Map<string, number[]>();
  for (const t of have) {
    const s = t.session ?? "?";
    if (!bySession.has(s)) bySession.set(s, []);
    bySession.get(s)!.push(t.lagFromClose!);
  }
  for (const [s, v] of [...bySession.entries()].sort()) {
    const sorted = [...v].sort((a, b) => a - b);
    console.log(`  ${s.padEnd(10)} n=${String(v.length).padStart(3)} · median lag ${mins(quant(sorted, 0.5))}m · p90 ${mins(quant(sorted, 0.9))}m`);
  }
  const byHour = new Map<number, number[]>();
  for (const t of have) {
    const h = new Date(t.entryTime).getUTCHours();
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h)!.push(t.lagFromClose!);
  }
  const hourLines = [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([h, v]) => {
    const sorted = [...v].sort((a, b) => a - b);
    return `${String(h).padStart(2, "0")}Z:${mins(quant(sorted, 0.5))}m`;
  });
  console.log(`  median lag by UTC hour: ${hourLines.join(" · ")}`);

  // ── 7. Verdict + limits ────────────────────────────────────────────────────
  const meanChase = have.reduce((a, t) => a + t.chasePct!, 0) / have.length;
  const feePct = 0.06; // config feePct — one side
  console.log(`\n── VERDICT ──`);
  console.log(`  median delay after the bar closes: ${mins(quant(lags, 0.5))} min · p90 ${mins(quant(lags, 0.9))} min · ${pct((100 * late.length) / have.length)} a full bar or more late`);
  console.log(`  mean chase ${f3(meanChase)}% against a one-side fee of ${feePct}% → chase is ${f2(meanChase / feePct)}× the fee`);
  console.log(`  verdict: see the day-paired t column above — a feature only counts if it survives it.`);
  console.log(`\n── LIMITS ──`);
  console.log(`  1. This measures a COST, not a setup. It cannot tell you which entries to skip.`);
  console.log(`  2. Chase is reconstructed from a fetched 15m series; a coin whose window predates the`);
  console.log(`     record is dropped, so coverage is ${pct((100 * covered) / timed.length)} and not random.`);
  console.log(`  3. ${manual.length} manual taps are excluded — their lag is zero by construction.`);
  console.log(`  4. Entry/fill timing on a paper book is the ENGINE's cadence, not an exchange's. Live`);
  console.log(`     fill timing is a different measurement and live records no signalTime on old rows.`);
  console.log(`  5. signalTime is a CLOSE time (strategy-utils.ts:19). Any analysis of this table that`);
  console.log(`     treats it as a bar OPEN time reads one bar into the future — see the header note.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
