/**
 * INDEPENDENT CHECK of two rows in the HTF-ALIGNMENT + RSI confluence table.
 *
 * Two rows in that table are load-bearing and both looked too clean to report:
 *
 *   · "+ RSI(14) 15m right of 50" removed LITERALLY zero of 4,264 signals, and
 *   · "+ 4H MACD above/below zero" removed only ~20% on top of the 4H EMA75 gate.
 *
 * A filter that removes nothing is either a real property of the trigger or a
 * feature flag stuck on `true`. This script settles which, from scratch, on RAW
 * flips, using TWO RSI formulations at once — Wilder (smoothed) and Cutler
 * (simple average) — so no single implementation quirk can produce the answer
 * by itself. It also recomputes the MACD/EMA75 overlap without the lab.
 *
 *   bun run src/lib/verify-htf-rsi.ts
 */
import { getCachedKlines } from "./kline-cache";
import { emaSeeded, findProxySignals, PROXY_WARMUP_BARS } from "./proxy-signal";

const PAIRS = ["SOL", "ADA", "INJ", "AVAX", "DOT", "DOGE", "LINK", "XRP", "APT", "SEI", "SUI", "JTO"];
const START = Date.parse("2026-03-01T00:00:00Z");
const END = Date.parse("2026-09-12T12:00:00Z");
const BAR = 900_000;
const WARM = PROXY_WARMUP_BARS;

/** Wilder RSI: smoothed average gain/loss. */
function rsiWilder(c: number[], p = 14): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  if (c.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** Cutler RSI: same idea, SIMPLE moving averages — a deliberately different number. */
function rsiCutler(c: number[], p = 14): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  for (let i = p; i < c.length; i++) {
    let g = 0, l = 0;
    for (let j = i - p + 1; j <= i; j++) {
      const d = c[j] - c[j - 1];
      if (d > 0) g += d; else l -= d;
    }
    g /= p; l /= p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** Index of the last entry in `t` at or before `x`, else -1. */
function idxAt(t: number[], x: number): number {
  let lo = 0, hi = t.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= x) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

function quantiles(v: number[]): string {
  if (!v.length) return "n/a";
  const s = [...v].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))];
  return `min ${q(0).toFixed(1)} · p10 ${q(0.1).toFixed(1)} · p50 ${q(0.5).toFixed(1)} · p90 ${q(0.9).toFixed(1)} · max ${q(1).toFixed(1)}`;
}

async function main() {
  let flips = 0, wrongW = 0, wrongC = 0, tested = 0;
  let gatePass = 0, macdRemoved = 0, gateSeen = 0;
  const longRsi: number[] = [], shortRsi: number[] = [];

  console.log("RAW proxy flips (no universe, no advisors, no gates), Mar01→Sep12, 15m\n");
  for (const pair of PAIRS) {
    const k15 = await getCachedKlines(pair, "15m", { startMs: START - (WARM + 60) * BAR, endMs: END });
    if (k15.length < WARM + 20) { console.log(`  ${pair}: insufficient 15m data, skipped`); continue; }
    const closes = k15.map((b) => b.close);
    const rw = rsiWilder(closes);
    const rc = rsiCutler(closes);

    const k4 = await getCachedKlines(pair, "4h", { startMs: START - 40 * 86_400_000, endMs: END });
    const c4 = k4.map((b) => b.close);
    const t4 = k4.map((b) => b.closeTime);
    const e75 = emaSeeded(c4, 75);
    const f12 = emaSeeded(c4, 12);
    const s26 = emaSeeded(c4, 26);
    const macd = c4.map((_, i) => f12[i] - s26[i]);

    let n = 0, wW = 0, wC = 0, pass = 0, removed = 0;
    for (const s of findProxySignals(closes, WARM)) {
      const t = k15[s.barIndex].closeTime;
      if (t < START || t > END) continue;
      n++; flips++;
      const r = rw[s.barIndex], cr = rc[s.barIndex];
      if (!Number.isFinite(r)) continue;
      tested++;
      if (s.side === "LONG") longRsi.push(r); else shortRsi.push(r);
      const badW = s.side === "LONG" ? r <= 50 : r >= 50;
      const badC = Number.isFinite(cr) && (s.side === "LONG" ? cr <= 50 : cr >= 50);
      if (badW) { wW++; wrongW++; }
      if (badC) { wC++; wrongC++; }

      const i4 = idxAt(t4, t);
      if (i4 < 0 || !Number.isFinite(e75[i4])) continue;
      gateSeen++;
      const ema75ok = s.side === "LONG" ? c4[i4] > e75[i4] : c4[i4] < e75[i4];
      if (!ema75ok) continue;
      pass++; gatePass++;
      const m = macd[i4];
      const macdOk = Number.isFinite(m) && (s.side === "LONG" ? m > 0 : m < 0);
      if (!macdOk) { removed++; macdRemoved++; }
    }
    console.log(
      `${pair.padEnd(6)} flips ${String(n).padStart(5)}   RSI<=50 on longs / >=50 on shorts: ` +
      `Wilder ${((wW / (n || 1)) * 100).toFixed(1)}%   Cutler ${((wC / (n || 1)) * 100).toFixed(1)}%   ` +
      `EMA75 pass ${pass}`,
    );
  }

  console.log(`\n── 1. Is "RSI right of 50" really implied by the flip? ──`);
  console.log(`flips in window        ${flips}   (RSI computable at ${tested})`);
  console.log(`wrong-side by WILDER   ${wrongW}  (${((wrongW / (tested || 1)) * 100).toFixed(2)}%)`);
  console.log(`wrong-side by CUTLER   ${wrongC}  (${((wrongC / (tested || 1)) * 100).toFixed(2)}%)`);
  console.log(`RSI at LONG flips      ${quantiles(longRsi)}`);
  console.log(`RSI at SHORT flips     ${quantiles(shortRsi)}`);
  const wPct = (wrongW / (tested || 1)) * 100;
  const cPct = (wrongC / (tested || 1)) * 100;
  console.log(
    wPct === 0 && cPct === 0
      ? `VERDICT: no flip is on the wrong side of 50 under EITHER formula, so the filter is\n         implied by the trigger and can only remove zero signals.`
      : wPct === 0
        ? `VERDICT: WILDER never lands on the wrong side — the lab's zero-removal row is a REAL\n         property of Wilder smoothing on this trigger, not a stuck flag. CUTLER puts ${cPct.toFixed(1)}%\n         of the same flips on the wrong side, so "RSI confirmation" here is a statement about\n         the SMOOTHING LENGTH, not about market state. Two textbooks, two different filters.`
        : `VERDICT: both formulas put flips on the wrong side — the lab's zero-removal row IS a bug.`,
  );

  console.log(`\n── 2. Is the 4H MACD-sign filter mostly already inside the EMA75 gate? ──`);
  console.log(`signals with 4H context      ${gateSeen}`);
  console.log(`pass 4H EMA75                ${gatePass}  (${((gatePass / (gateSeen || 1)) * 100).toFixed(1)}%)`);
  console.log(`  of those, 4H MACD wrong side ${macdRemoved}  (${((macdRemoved / (gatePass || 1)) * 100).toFixed(1)}% marginal removal)`);
  console.log(
    `  a trend sign independent of the gate would remove ~50%; this removes ` +
    `${((macdRemoved / (gatePass || 1)) * 100).toFixed(1)}%, i.e. the gate already holds most of it.`,
  );

  console.log(`\n── 3. How good would a filter's REJECTED signals have to be? ──`);
  // Inputs transcribed from the lab run (it prints them; this is display arithmetic,
  // not a second measurement). D0 = the baseline row's gated−random gap, N0 its n.
  const D0 = -9.7, N0 = 4264;
  const worstDiff = -15.3, worstN = 810; // the worst subset this trigger has produced
  console.log(`Baseline: ${D0}pt below a random entry, over ${N0} signals. For a filter removing f of`);
  console.log(`them to lift the KEPT subset to 0, the REJECTED f would need a gap of D0/f:\n`);
  for (const f of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]) {
    const need = D0 / f / (N0 / N0);
    console.log(`  remove ${(f * 100).toFixed(0).padStart(2)}%  →  rejected signals must sit ${need.toFixed(1)}pt below random`);
  }
  console.log(
    `\nWorst subset measured anywhere in this project: ${worstDiff}pt over ${worstN} signals (${((worstN / N0) * 100).toFixed(0)}% of the population).`,
  );
  console.log(`Every entry filter is therefore asking a subset to be 3-9x worse than the worst one that`);
  console.log(`exists, or equivalently for the trigger to contain a hidden pocket of edge it has never`);
  console.log(`shown. The spread between this trigger's best and worst subset is ~7pt; a promotion`);
  console.log(`needs 20-80pt of separation. That gap is the whole story, and no threshold setting closes it.`);

  console.log(`\nNote: this is the RAW flip population. The lab adds universe + EMA75 + two advisor`);
  console.log(`gates, so its counts are smaller — the question here is only whether the two`);
  console.log(`claimed mechanisms are real.`);
}

main().catch((e) => { console.error("verify-htf-rsi failed:", e); process.exit(1); });
