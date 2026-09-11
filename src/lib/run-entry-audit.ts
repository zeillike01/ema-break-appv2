/**
 * ENTRY-LOGIC AUDIT LAB (2026-09-11) — "is the entry an edge or curve-fit noise?"
 *
 * Scope: the ENTRY pipeline only. Exits/sizing/execution are out of scope.
 * The entry is treated as a pure function inputs → qualified signal or not,
 * exactly as shipped (it calls the REAL computeLayer2Signal, htfTrendFromCloses
 * and evaluateAdvisor — no re-implementation).
 *
 * ── HONESTY CONSTRAINT (read this before trusting any number below) ─────────
 * The shipped entry depends on Layer-1 MICROSTRUCTURE that has NO historical
 * archive: order-book imbalance (±22 pts), taker flow bias (±22 pts), the hard
 * `shortFlowGate` (short requires flowBias < 0), and the live spread. Those
 * inputs only ever existed as 5-minute live snapshots. This harness therefore
 * scores with imbalance = flowBias = 0 and a NEUTRAL spread (0.06%, between
 * spreadTight 0.04 and spreadWide 0.12), which removes those terms rather than
 * pretending to reconstruct them. Everything reported is the
 * HISTORICALLY-RECONSTRUCTABLE SUBSET of the entry:
 *
 *   TESTABLE   : EMA5/EMA20 momentum + gap, ATR-spike blocker, missing-volume
 *                blocker, EMA-stretch veto, RSI(7) long guard, hard EMA trend
 *                gates, funding bonus/veto, 1H HTF gate, 4H advisor veto
 *   UNTESTABLE : order-book imbalance, taker flow bias, shortFlowGate, spread
 *
 * Consequence: a SHORT that passes this subset is NECESSARY but not SUFFICIENT
 * for a live short. The measured numbers are an UPPER BOUND on trade count and
 * say nothing about the 44 points of microstructure the live score adds.
 *
 * Run:  bun src/lib/run-entry-audit.ts
 */
import { writeFile } from "node:fs/promises";
import type { Kline } from "./types";
import { COSTS } from "./costs";
import {
  computeLayer2Signal,
  DEFAULT_CONFIG,
  htfTrendFromCloses,
} from "./layer2-signal";
import { evaluateAdvisor } from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";

const MEXC_BASE = "https://contract.mexc.com";
const BARS_15M = 5760; // 60 days
const BARS_1H = 1080;
const BARS_4H = 420;
const PAIR_LIMIT = 20;
const WARMUP = 200; // bars before the first evaluated candle
const H1 = 4, H4 = 16, H24 = 96; // horizons in 15m bars
// Round-trip cost as a FRACTION of notional: taker entry+exit, entry slip, exit slip.
const COST = (2 * COSTS.takerFeePct + COSTS.entrySlipPct + COSTS.exitSlipPct) / 100;

const FUNDING_ROUNDTRIP_COST = COST; // same units; kept named for clarity

// ── fetch ────────────────────────────────────────────────────────────────────

interface MexcKlineData {
  time: number[]; open: number[]; high: number[]; low: number[]; close: number[]; vol: number[]; amount?: number[];
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

const IV_STEP: Record<string, number> = { Min15: 900, Min60: 3600, Hour4: 14400 };

async function fetchKlines(coin: string, iv: string, bars: number): Promise<Kline[]> {
  const step = IV_STEP[iv];
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (out.length < bars) {
    const start = end - 999 * step;
    const j = await getJson(
      `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`,
    );
    if (!j?.success) throw new Error(`MEXC ${j?.message ?? "error"}`);
    const d = j.data as MexcKlineData;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        closeTime: d.time[i] * 1000 + step * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], quoteVolume: d.amount?.[i] ?? d.vol[i], trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out.slice(-bars);
}

async function fetchFunding(coin: string): Promise<{ ts: number; rate: number }[]> {
  const rows: { ts: number; rate: number }[] = [];
  for (let page = 1; page <= 2; page++) {
    const j = await getJson(
      `${MEXC_BASE}/api/v1/contract/funding_rate/history?symbol=${coin}_USDT&page_num=${page}&page_size=1000`,
    );
    const list = j?.data?.resultList ?? [];
    if (list.length === 0) break;
    for (const r of list) rows.push({ ts: Number(r.settleTime), rate: Number(r.fundingRate) });
    if (list.length < 1000) break;
  }
  rows.sort((a, b) => a.ts - b.ts);
  return rows;
}

function fundingAt(series: { ts: number; rate: number }[], t: number): number | null {
  let lo = 0, hi = series.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].ts <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best >= 0 ? series[best].rate : null;
}

/** Index of the last kline whose closeTime <= t (its info is fully known at t). */
function lastClosedIdx(klines: Kline[], t: number): number {
  let lo = 0, hi = klines.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (klines[mid].closeTime <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

// ── row model ────────────────────────────────────────────────────────────────

interface Row {
  t: number; pair: string; price: number;
  emaFast: number; emaSlow: number; emaGap: number;
  funding: number; atr: number; range: number; vol24: number;
  scoreShort: number; scoreLong: number;
  preFlightPass: boolean; blockersPass: boolean; htfPass: boolean; advisorVeto: boolean;
  entrySignal: boolean;
  fwd1h: number; fwd4h: number; fwd24h: number; mae4h: number; mfe4h: number;
}

function mean(a: number[]): number {
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
}
function std(a: number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}
function tStat(a: number[]): number {
  const s = std(a);
  return s > 0 ? mean(a) / (s / Math.sqrt(a.length)) : 0;
}
function pearson(x: number[], y: number[]): number {
  const mx = mean(x), my = mean(y);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < x.length; i++) { num += (x[i] - mx) * (y[i] - my); dx += (x[i] - mx) ** 2; dy += (y[i] - my) ** 2; }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}
function ranks(a: number[]): number[] {
  const idx = a.map((v, i) => [v, i] as const).sort((p, q) => p[0] - q[0]);
  const r = new Array(a.length).fill(0);
  for (let i = 0; i < idx.length; i++) r[idx[i][1]] = i;
  return r;
}
function spearman(x: number[], y: number[]): number {
  return pearson(ranks(x), ranks(y));
}
function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pct(a: number): string { return `${(a * 100).toFixed(3)}%`; }
function pad(s: string, n: number): string { return s.length >= n ? s : " ".repeat(n - s.length) + s; }

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const pairs = LAYER1_PAIRS.slice(0, PAIR_LIMIT);
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log("  ENTRY-LOGIC AUDIT — reconstructable subset of the shipped entry");
  console.log(`  ${pairs.length} pairs · ${BARS_15M}×15m (~60d) · round-trip cost ${pct(COST)}`);
  console.log("  microstructure (imbalance/flow/shortFlowGate/spread) DROPPED — no archive");
  console.log("═══════════════════════════════════════════════════════════════════════\n");

  const rows: Row[] = [];
  const cfg = DEFAULT_CONFIG;
  const HTF_PERIODS = [cfg.htfShortEma, 25, 30];
  const htfPassByPeriod: Record<number, boolean[]> = { 15: [], 25: [], 30: [] };

  for (const pair of pairs) {
    let k15: Kline[] = [], k1h: Kline[] = [], k4h: Kline[] = [];
    try {
      k15 = await fetchKlines(pair, "Min15", BARS_15M);
      k1h = await fetchKlines(pair, "Min60", BARS_1H);
      k4h = await fetchKlines(pair, "Hour4", BARS_4H);
    } catch (e: any) { console.log(`  ${pair}: FETCH ERR ${e?.message ?? e}`); continue; }
    let funding: { ts: number; rate: number }[] = [];
    try { funding = await fetchFunding(pair); } catch { /* funding optional */ }
    if (k15.length < WARMUP + H24 + 5 || k1h.length < 60 || k4h.length < 130) {
      console.log(`  ${pair}: skip (15m ${k15.length} / 1h ${k1h.length} / 4h ${k4h.length})`);
      continue;
    }

    const closes = k15.map((k) => k.close);
    const times = k15.map((k) => k.closeTime);
    const atr = new Array(k15.length).fill(0);
    for (let i = 14; i < k15.length; i++) {
      let s = 0;
      for (let j = i - 13; j <= i; j++) {
        s += Math.max(k15[j].high - k15[j].low,
          Math.abs(k15[j].high - k15[j - 1].close), Math.abs(k15[j].low - k15[j - 1].close));
      }
      atr[i] = (s / 14 / k15[i].close) * 100;
    }
    const vol24 = new Array(k15.length).fill(0);
    for (let i = 96; i < k15.length; i++) {
      let s = 0;
      for (let j = i - 95; j <= i; j++) s += k15[j].quoteVolume;
      vol24[i] = s;
    }
    // Pre-compute the 4H advisor reading for every closed 4H bar.
    const advState = new Array(k4h.length).fill(null) as any[];
    for (let j = 200; j < k4h.length; j++) {
      advState[j] = evaluateAdvisor(k4h.slice(0, j + 1), cfg) ?? null;
    }
    const htfPass: Record<number, boolean[]> = { 15: [], 25: [], 30: [] };

    for (let i = WARMUP; i < k15.length - H24 - 1; i++) {
      const window = closes.slice(i - 149, i + 1);
      const sig = computeLayer2Signal(
        window, 0, 0, fundingAt(funding, times[i]),
        atr[i], ((k15[i].high - k15[i].low) / k15[i].close) * 100, 0.06, vol24[i], cfg,
      );
      // HTF gate: SHORT is blocked only when the last closed 1H close is ABOVE its EMA.
      const j1h = lastClosedIdx(k1h, times[i]);
      const closes1h = j1h >= 0 ? k1h.slice(0, j1h + 1).map((k) => k.close) : [];
      const htfFlags: Record<number, boolean> = {};
      for (const p of HTF_PERIODS) {
        const tr = closes1h.length >= 20 ? htfTrendFromCloses(closes1h, p) : undefined;
        const pass = tr !== "up"; // undefined (missing) fails OPEN, matching the engine
        htfFlags[p] = pass;
        htfPass[p].push(pass);
      }
      // 4H advisor veto for SHORT (shipped: threshold 1 = any single flag).
      const j4h = lastClosedIdx(k4h, times[i]);
      const st = j4h >= 0 ? advState[j4h] : null;
      const advisorVeto = !!(st && st.short && st.short.status === "veto" && st.short.votes >= cfg.advisorShortThreshold);

      const px = closes[i];
      const preFlightPass = true; // allowShort/blocklist/cooldown/breaker are portfolio state, not per-candle inputs
      const blockersPass = sig.blockers.length === 0;
      const entrySignal = sig.side === "SHORT" && preFlightPass && blockersPass && htfFlags[15] && !advisorVeto;
      const fwd = (n: number) => closes[i + n] / px - 1;
      let hi = -Infinity, lo = Infinity;
      for (let j = i + 1; j <= i + H4; j++) { if (k15[j].high > hi) hi = k15[j].high; if (k15[j].low < lo) lo = k15[j].low; }
      rows.push({
        t: times[i], pair, price: px,
        emaFast: sig.emaFast, emaSlow: sig.emaSlow,
        emaGap: sig.emaSlow > 0 ? (sig.emaFast - sig.emaSlow) / sig.emaSlow : 0,
        funding: fundingAt(funding, times[i]) ?? 0, atr: atr[i],
        range: ((k15[i].high - k15[i].low) / px) * 100, vol24: vol24[i],
        scoreShort: sig.shortScore, scoreLong: sig.longScore,
        preFlightPass, blockersPass, htfPass: htfFlags[15], advisorVeto, entrySignal,
        fwd1h: fwd(H1), fwd4h: fwd(H4), fwd24h: fwd(H24),
        mae4h: hi / px - 1, mfe4h: 1 - lo / px, // SHORT perspective: adverse = up, favorable = down
      });
    }
    for (const p of HTF_PERIODS) htfPassByPeriod[p].push(...htfPass[p]);
    process.stdout.write(`  ${pair}(${k15.length}) `);
  }

  console.log(`\n\n  ROWS: ${rows.length} candles across ${new Set(rows.map((r) => r.pair)).size} pairs`);
  const sigs = rows.filter((r) => r.entrySignal);
  console.log(`  SHORT signals (reconstructable subset): ${sigs.length}\n`);

  // ── ORIENTATION ───────────────────────────────────────────────────────────
  // fwd* is the PRICE change. A SHORT profits when price FALLS, so the short's
  // per-trade gross edge = -fwd. Every edge table below is in SHORT orientation;
  // the CSV keeps raw price-change columns as specified. Getting this wrong
  // inverts every gate/component conclusion, so it is stated once here.
  type H = "fwd1h" | "fwd4h" | "fwd24h";
  const edge = (r: Row, h: H = "fwd4h") => -r[h] - COST;
  const sigEdge = sigs.map((r) => edge(r));
  const rand = mulberry32(12345);

  // ── NULL HYPOTHESIS ───────────────────────────────────────────────────────
  const universe = rows.map((r) => edge(r));
  const k = sigs.length;
  const nullMeans: number[] = [];
  for (let it = 0; it < 2000; it++) {
    let s = 0;
    for (let n = 0; n < k; n++) s += universe[Math.floor(rand() * universe.length)];
    nullMeans.push(s / Math.max(k, 1));
  }
  nullMeans.sort((a, b) => a - b);
  const realEdge = mean(sigEdge);
  const asGood = nullMeans.filter((v) => v >= realEdge).length / nullMeans.length;
  console.log("── NULL HYPOTHESIS: random SHORT, same count & 4h horizon, net of cost ──");
  console.log(`  real signals    : ${pct(realEdge)} per short (n=${k})`);
  console.log(`  random mean     : ${pct(mean(nullMeans))}`);
  console.log(`  random 5%–95%   : ${pct(nullMeans[Math.floor(nullMeans.length * 0.05)])} … ${pct(nullMeans[Math.floor(nullMeans.length * 0.95)])}`);
  console.log(`  P(random >= real): ${(asGood * 100).toFixed(1)}%  → ${asGood <= 0.05 ? "real beats random" : "INDISTINGUISHABLE OR WORSE than random"}\n`);

  // ── REGIME-MATCHED NULL ──────────────────────────────────────────────────
  // The full-universe null above mixes in candles where no short filter would
  // ever look. If the signal's only edge is "be short while fast EMA < slow EMA",
  // then a random draw from the SAME eligible pool should match it. Sampling
  // from the eligible pool is the stricter, fairer test of entry TIMING.
  const eligRows = rows.filter((r) => r.scoreShort >= 8);
  const eligible = eligRows.map((r) => edge(r));
  const eligNull: number[] = [];
  for (let it = 0; it < 2000; it++) {
    let s = 0;
    for (let n = 0; n < k; n++) s += eligible[Math.floor(rand() * eligible.length)];
    eligNull.push(s / Math.max(k, 1));
  }
  eligNull.sort((a, b) => a - b);
  const eligAsGood = eligNull.filter((v) => v >= realEdge).length / eligNull.length;
  console.log("── REGIME-MATCHED NULL: random SHORT from the same score≥8 pool ──");
  console.log(`  real signals          : ${pct(realEdge)} per short (n=${k})`);
  console.log(`  regime-matched random : ${pct(mean(eligNull))}`);
  console.log(`  random 5%–95%         : ${pct(eligNull[Math.floor(eligNull.length * 0.05)])} … ${pct(eligNull[Math.floor(eligNull.length * 0.95)])}`);
  console.log(`  P(random >= real): ${(eligAsGood * 100).toFixed(1)}%  → ${eligAsGood <= 0.05 ? "signal timing adds value" : "signal is NOT distinguishable from an untimed short in the same regime"}`);
  console.log(`  gross timing edge  : ${pct(-mean(sigs.map((r) => r.fwd4h)) - -mean(eligRows.map((r) => r.fwd4h)))} (signal gross − pool gross)`);
  console.log(`  signal gross ${pct(-mean(sigs.map((r) => r.fwd4h)))} vs pool gross ${pct(-mean(eligRows.map((r) => r.fwd4h)))}\n`);

  // ── COMPONENT TABLE ───────────────────────────────────────────────────────
  const edgeAll = rows.map((r) => edge(r));
  function decile(xs: number[]) {
    const order = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
    const d = Math.max(1, Math.floor(order.length / 10));
    const top = order.slice(order.length - d).map((i) => edgeAll[i]);
    const bot = order.slice(0, d).map((i) => edgeAll[i]);
    const se = Math.sqrt(std(top) ** 2 / top.length + std(bot) ** 2 / bot.length);
    const spread = mean(top) - mean(bot);
    return { spread, t: se > 0 ? spread / se : 0 };
  }
  console.log("── COMPONENT EDGE (IC vs SHORT net; decile spread = top − bottom, two-sample t) ──");
  const comps: Array<[string, (r: Row) => number]> = [
    ["emaGap", (r) => r.emaGap],
    ["scoreShort", (r) => r.scoreShort],
    ["scoreLong", (r) => r.scoreLong],
    ["funding", (r) => r.funding],
    ["atr", (r) => r.atr],
    ["range", (r) => r.range],
    ["vol24(log)", (r) => Math.log10(Math.max(r.vol24, 1))],
  ];
  console.log(`  ${"component".padEnd(12)} ${pad("IC", 9)} ${pad("decile spread", 14)} ${pad("t", 7)} verdict`);
  for (const [name, f] of comps) {
    const xs = rows.map(f);
    const ic = spearman(xs, edgeAll);
    const { spread, t } = decile(xs);
    const verdict = Math.abs(ic) < 0.02 ? "noise" : Math.abs(t) < 3 ? "weak" : "informative";
    console.log(`  ${name.padEnd(12)} ${pad(ic.toFixed(4), 9)} ${pad(pct(spread), 14)} ${pad(t.toFixed(2), 7)} ${verdict}`);
  }

  // ── THRESHOLD SENSITIVITY ─────────────────────────────────────────────────
  console.log("\n── score_short THRESHOLD (SHORT net 4h) ──");
  for (const th of [4, 6, 8, 10, 12, 14, 16, 20, 25, 30]) {
    const sub = rows.filter((r) => r.scoreShort >= th);
    const e = sub.map((r) => edge(r));
    console.log(`  >= ${pad(String(th), 3)}  n=${pad(String(sub.length), 6)}  gross ${pad(pct(-mean(sub.map((r) => r.fwd4h))), 9)}  net ${pad(pct(mean(e)), 9)}  t=${tStat(e).toFixed(2)}`);
  }
  console.log("\n── score_short − score_long THRESHOLD (score_short >= 8) ──");
  for (const sp of [0, 1, 2, 3, 5, 8, 10]) {
    const sub = rows.filter((r) => r.scoreShort - r.scoreLong >= sp && r.scoreShort >= 8);
    const e = sub.map((r) => edge(r));
    console.log(`  >= ${pad(String(sp), 3)}  n=${pad(String(sub.length), 6)}  gross ${pad(pct(-mean(sub.map((r) => r.fwd4h))), 9)}  net ${pad(pct(mean(e)), 9)}  t=${tStat(e).toFixed(2)}`);
  }

  // ── PLACEBO ───────────────────────────────────────────────────────────────
  // Permute the score across candles and re-apply the SAME threshold: same
  // selection size, but the score no longer knows anything about time/price.
  console.log("\n── PLACEBO: shuffle score_short across candles, threshold 8 (1000×) ──");
  const realSel = mean(rows.filter((r) => r.scoreShort >= 8).map((r) => edge(r)));
  const scores = rows.map((r) => r.scoreShort);
  const nullSel: number[] = [];
  for (let it = 0; it < 1000; it++) {
    const perm = scores.slice();
    for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
    let s = 0, c = 0;
    for (let i = 0; i < perm.length; i++) if (perm[i] >= 8) { s += edgeAll[i]; c++; }
    nullSel.push(s / Math.max(c, 1));
  }
  nullSel.sort((a, b) => a - b);
  const better = (nullSel.filter((v) => v >= realSel).length / nullSel.length) * 100;
  console.log(`  real selected net: ${pct(realSel)}  |  placebo mean: ${pct(mean(nullSel))}`);
  console.log(`  share of placebos >= real: ${better.toFixed(1)}%  → ${better <= 5 ? "informative (top 5%)" : "NOT informative"}\n`);

  // ── BLOCKERS ──────────────────────────────────────────────────────────────
  // Tested on the SHORT candidate set (score + spread pass), before the HTF
  // gate, so we can see what each blocker removes.
  console.log("── HARD BLOCKERS on SHORT candidates (gross 4h, SHORT orientation) ──");
  const cand = rows.filter((r) => r.scoreShort >= 8 && r.scoreShort - r.scoreLong >= 2);
  const blockers: Array<[string, (r: Row) => boolean, string]> = [
    ["ATR spike >2x", (r) => r.atr > 0 && r.range > cfg.atrSpikeMult * r.atr, "--"],
    ["EMA-stretch >1.5%", (r) => r.emaFast > 0 && ((r.emaFast - r.price) / r.emaFast) * 100 > cfg.maxEmaStretchPct, "1.0/2.0/3.0%"],
    ["Missing 24h vol", (r) => !r.vol24 || r.vol24 <= 0, "--"],
  ];
  for (const [name, failing] of blockers) {
    const removed = cand.filter(failing);
    const kept = cand.filter((r) => !failing(r));
    const rE = mean(removed.map((r) => -r.fwd4h));
    const kE = mean(kept.map((r) => -r.fwd4h));
    console.log(`  ${name.padEnd(18)} removed n=${pad(String(removed.length), 6)} gross ${pad(pct(rE), 9)} | kept n=${pad(String(kept.length), 6)} gross ${pad(pct(kE), 9)}  ${removed.length === 0 ? "never fires" : rE < kE ? "PROTECTS" : "DESTROYS EDGE"}`);
  }
  console.log("  (spread blocker NOT testable — no historical spread archive)");

  // ── HTF GATE ──────────────────────────────────────────────────────────────
  console.log("\n── 1H HTF GATE (SHORT blocked when 1H close above EMA) — SHORT orientation ──");
  for (const p of HTF_PERIODS) {
    const arr = htfPassByPeriod[p];
    const passed: number[] = [], failed: number[] = [];
    for (let i = 0; i < rows.length; i++) (arr[i] ? passed : failed).push(edge(rows[i]));
    const removed = rows.filter((r, i) => !arr[i] && r.scoreShort >= 8 && r.scoreShort - r.scoreLong >= 2);
    console.log(`  EMA${pad(String(p), 3)}  pass net ${pad(pct(mean(passed)), 9)} | blocked net ${pad(pct(mean(failed)), 9)} | blocked signals n=${pad(String(removed.length), 5)} their net ${pad(pct(mean(removed.map((r) => edge(r)))), 9)}  ${mean(failed) < mean(passed) ? "GATE ADDS VALUE" : "gate adds NO value"}`);
  }

  // ── 4H ADVISOR ────────────────────────────────────────────────────────────
  // Measured on candidates BEFORE the advisor (entrySignal excludes vetoes, so
  // counting vetoes inside sigs would always be zero).
  console.log("\n── 4H ADVISOR VETO (SHORT, threshold 1) ──");
  const vetoedC = cand.filter((r) => r.advisorVeto);
  const allowedC = cand.filter((r) => !r.advisorVeto);
  console.log(`  vetoed  n=${pad(String(vetoedC.length), 6)} net ${pad(pct(mean(vetoedC.map((r) => edge(r)))), 9)}`);
  console.log(`  allowed n=${pad(String(allowedC.length), 6)} net ${pad(pct(mean(allowedC.map((r) => edge(r)))), 9)}  ${vetoedC.length === 0 ? "(veto never binds)" : mean(vetoedC.map((r) => edge(r))) < mean(allowedC.map((r) => edge(r))) ? "veto removes losers → KEEP" : "veto removes winners → DESTROYS EDGE"}`);

  // ── COST-ADJUSTED + OOS ───────────────────────────────────────────────────
  console.log("\n── COST-ADJUSTED EDGE + WALK-FORWARD (SHORT net) ──");
  console.log(`  signals gross 1h ${pct(-mean(sigs.map((r) => r.fwd1h)))}  net ${pct(mean(sigs.map((r) => edge(r, "fwd1h"))))}`);
  console.log(`  signals gross 4h ${pct(-mean(sigs.map((r) => r.fwd4h)))}  net ${pct(mean(sigs.map((r) => edge(r, "fwd4h"))))}`);
  console.log(`  signals gross 24h ${pct(-mean(sigs.map((r) => r.fwd24h)))}  net ${pct(mean(sigs.map((r) => edge(r, "fwd24h") - COST * 5)))} (5 more funding windows)`);
  const sorted = rows.slice().sort((a, b) => a.t - b.t);
  const n = sorted.length;
  const cuts = [Math.floor(n * 0.6), Math.floor(n * 0.8)];
  for (const [label, part] of [["IS   60%", sorted.slice(0, cuts[0])], ["VAL  20%", sorted.slice(cuts[0], cuts[1])], ["OOS  20%", sorted.slice(cuts[1])]] as Array<[string, Row[]]>) {
    const s = part.filter((r) => r.entrySignal);
    const e = s.map((r) => edge(r));
    console.log(`  ${label}: signals ${pad(String(s.length), 5)}  net ${pad(pct(mean(e)), 9)}  t=${tStat(e).toFixed(2)}`);
  }
  const ci = 1.96 * (std(sigEdge) / Math.sqrt(Math.max(sigEdge.length, 1)));
  console.log(`\n  NET EDGE per short (4h): ${pct(realEdge)} ± ${pct(ci)} (95% CI) · n=${sigEdge.length} · round-trip cost ${pct(COST)}`);
  console.log(`  MFE/MAE 4h: avg MFE ${pct(mean(sigs.map((r) => r.mfe4h)))} / avg MAE ${pct(mean(sigs.map((r) => r.mae4h)))}`);

  // ── INSTRUMENTED CSV ──────────────────────────────────────────────────────
  const header = ["timestamp", "pair", "emaFast", "emaSlow", "ema_gap", "order_book_imbalance", "trade_flow",
    "funding", "spread", "atr", "candle_range", "price", "score_short", "score_long", "pre_flight_pass",
    "hard_blockers_pass", "htf_gate_pass", "advisor_veto", "entry_signal", "forward_return_1h",
    "forward_return_4h", "forward_return_24h", "max_adverse_excursion_4h", "max_favorable_excursion_4h"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push([new Date(r.t).toISOString(), r.pair, r.emaFast.toFixed(6), r.emaSlow.toFixed(6), r.emaGap.toFixed(6),
      "NA", "NA", r.funding, 0.06, r.atr.toFixed(4), r.range.toFixed(4), r.price, r.scoreShort.toFixed(3),
      r.scoreLong.toFixed(3), r.preFlightPass, r.blockersPass, r.htfPass, r.advisorVeto, r.entrySignal,
      r.fwd1h.toFixed(6), r.fwd4h.toFixed(6), r.fwd24h.toFixed(6), r.mae4h.toFixed(6), r.mfe4h.toFixed(6)].join(","));
  }
  const path = "entry-audit.csv";
  await writeFile(path, lines.join("\n"));
  console.log(`\n  CSV written: ./${path} (${rows.length} rows; imbalance/trade_flow are NA — no historical archive)`);
  console.log(`  (FUNDING_ROUNDTRIP_COST ${pct(FUNDING_ROUNDTRIP_COST)} — placeholder for any funding held through)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
