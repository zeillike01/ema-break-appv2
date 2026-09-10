/**
 * STANDALONE 15M MACD HIST-FLIP STRATEGY LAB (2026-09-10)
 *
 * Question: what if the 15m MACD(f,s,g) histogram flip were the ONLY signal —
 * no score, no advisor, no flow/trend/session gates?
 *
 * Method (no lookahead):
 *   - Universe: the 31 pairs present in the strategySignals export.
 *   - One 15m fetch per pair (last ~1150 bars ≈ 12 days).
 *   - Signal: histogram flips sign on a CLOSED 15m bar (up → LONG, down → SHORT).
 *   - Entry at the NEXT bar's open. SL 1.5% / TP 3.0% (= 2R), taker fees
 *     0.08R round trip, SL-first on same-bar touch, 200-bar max hold
 *     (exit at close, marked to market). Identical exit geometry to the
 *     layer2 book for comparability.
 *   - One open position per pair max; a new trade requires a NEW flip.
 *   - Variant B: original strategy's 4H filter — longs only when the last
 *     CLOSED 4h bar closes above EMA75(4h), shorts only below (fail-open).
 *
 * Usage: bun run src/lib/run-15m-macd-standalone.ts [signalsExport.json]
 */

import * as fs from "fs";
import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";

const SIGNALS_FILE = process.argv[2] ?? "/tmp/signals-export.json";
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08;
const MAX_HOLD = 200;
const WARMUP = 40;
const BARS_15M = 1150;
const BARS_4H = 400;

const VARIANTS = [
  { label: "5/12/12", f: 5, s: 12, g: 12 },
  { label: "5/13/8", f: 5, s: 13, g: 8 },
  { label: "12/26/9", f: 12, s: 26, g: 9 },
];

function emaSeries(src: number[], period: number): number[] {
  const out = new Array(src.length).fill(NaN);
  if (src.length < period) return out;
  const k = 2 / (period + 1);
  let acc = 0;
  for (let i = 0; i < period; i++) acc += src[i];
  out[period - 1] = acc / period;
  for (let i = period; i < src.length; i++) out[i] = src[i] * k + out[i - 1] * (1 - k);
  return out;
}

function macdHist(closes: number[], f: number, s: number, g: number): number[] {
  const fast = emaSeries(closes, f);
  const slow = emaSeries(closes, s);
  const line = fast.map((v, i) => v - slow[i]);
  const sig = emaSeries(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
  return line.map((v, i) => v - sig[i]);
}

interface Trade { side: "LONG" | "SHORT"; r: number; t: number }

/** Walk one pair's bars: flips are entries, exits SL-first at 2R geometry. */
function runPair(kl: Kline[], hist: number[], htf?: { time: number[]; close: number[]; ema: number[] }): Trade[] {
  const trades: Trade[] = [];
  let pos: { side: "LONG" | "SHORT"; entryIdx: number; entry: number; sl: number; tp: number } | null = null;

  const htfAllows = (side: "LONG" | "SHORT", t: number): boolean => {
    if (!htf) return true;
    let idx = -1;
    for (let i = htf.time.length - 1; i >= 0; i--) {
      if (htf.time[i] + 4 * 3600 * 1000 <= t) { idx = i; break; } // last CLOSED 4h bar
    }
    if (idx < 0 || !Number.isFinite(htf.ema[idx])) return true; // fail-open
    return side === "LONG" ? htf.close[idx] > htf.ema[idx] : htf.close[idx] < htf.ema[idx];
  };

  for (let i = WARMUP; i < kl.length; i++) {
    const b = kl[i];
    if (pos) {
      const hitSl = pos.side === "LONG" ? b.low <= pos.sl : b.high >= pos.sl;
      const hitTp = pos.side === "LONG" ? b.high >= pos.tp : b.low <= pos.tp;
      if (hitSl) {
        trades.push({ side: pos.side, r: -1 - FEE_R, t: b.closeTime });
        pos = null;
      } else if (hitTp) {
        trades.push({ side: pos.side, r: 2 - FEE_R, t: b.closeTime });
        pos = null;
      } else if (i - pos.entryIdx >= MAX_HOLD) {
        const r = ((pos.side === "LONG" ? b.close - pos.entry : pos.entry - b.close) / pos.entry) / SL_PCT - FEE_R;
        trades.push({ side: pos.side, r, t: b.closeTime });
        pos = null;
      }
    }
    if (!pos && i >= 1 && i < kl.length - 1) {
      const h0 = hist[i - 1], h1 = hist[i];
      if (!Number.isFinite(h0) || !Number.isFinite(h1)) continue;
      const side = h0 < 0 && h1 >= 0 ? "LONG" : h0 > 0 && h1 <= 0 ? "SHORT" : null;
      if (!side || !htfAllows(side, b.closeTime)) continue;
      const nb = kl[i + 1];
      pos = {
        side,
        entryIdx: i + 1,
        entry: nb.open,
        sl: side === "LONG" ? nb.open * (1 - SL_PCT) : nb.open * (1 + SL_PCT),
        tp: side === "LONG" ? nb.open * (1 + TP_PCT) : nb.open * (1 - TP_PCT),
      };
    }
  }
  return trades;
}

function summarize(name: string, trades: Trade[]): void {
  const n = trades.length;
  if (!n) return console.log(`  ${name.padEnd(10)} — no trades`);
  const wr = (trades.filter((t) => t.r > 0).length / n) * 100;
  const r = trades.reduce((a, t) => a + t.r, 0);
  const L = trades.filter((t) => t.side === "LONG");
  const S = trades.filter((t) => t.side === "SHORT");
  const wrOf = (arr: Trade[]) => (arr.length ? ((arr.filter((t) => t.r > 0).length / arr.length) * 100).toFixed(0) : "—");
  const rOf = (arr: Trade[]) => {
    const x = arr.reduce((a, t) => a + t.r, 0);
    return (x >= 0 ? "+" : "") + x.toFixed(1) + "R";
  };
  console.log(
    `  ${name.padEnd(10)} ${String(n).padStart(4)}t · WR ${wr.toFixed(1).padStart(4)}% · ${(r >= 0 ? "+" : "") + r.toFixed(1)}R (avg ${((r / n >= 0 ? "+" : "") + (r / n).toFixed(3))}R) | LONG ${String(L.length).padStart(4)}t ${wrOf(L).padStart(3)}% ${rOf(L).padStart(7)} | SHORT ${String(S.length).padStart(4)}t ${wrOf(S).padStart(3)}% ${rOf(S).padStart(7)}`,
  );
}

async function main(): Promise<void> {
  const doc = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8"));
  const raw: any[] = doc.signals ?? doc;
  const pairs = [...new Set(raw.map((s) => s.pair).filter(Boolean))];
  console.log(
    `universe: ${pairs.length} pairs · last ${BARS_15M} 15m bars (~12d) · SL 1.5%/TP 3.0% (2R) · fees ${FEE_R}R · one position/pair`,
  );

  // Book reference line for the same period shape.
  try {
    const trades: any[] = JSON.parse(fs.readFileSync("/tmp/trades-export2.json", "utf8"));
    const closed = trades.filter((t) => t.book === "layer2" && t.status === "closed");
    const wr = (closed.filter((t) => (t.realizedR ?? 0) > 0).length / closed.length) * 100;
    const r = closed.reduce((a, t) => a + (t.realizedR ?? 0), 0);
    console.log(`book reference (closed layer2, Sep 2-10): ${closed.length}t · WR ${wr.toFixed(1)}% · ${(r >= 0 ? "+" : "") + r.toFixed(1)}R (with all current layers)`);
  } catch { /* optional */ }

  const k15 = new Map<string, Kline[]>();
  const k4h = new Map<string, { time: number[]; close: number[]; ema: number[] }>();
  for (const p of pairs) {
    try {
      k15.set(p, await fetchKlines(p, "15m", BARS_15M));
    } catch { /* skip pair */ }
    try {
      const k4 = await fetchKlines(p, "4h", BARS_4H);
      k4h.set(p, { time: k4.map((k) => k.openTime), close: k4.map((k) => k.close), ema: emaSeries(k4.map((k) => k.close), 75) });
    } catch { /* filter fails open */ }
  }

  for (const v of VARIANTS) {
    console.log(`\n══ MACD(${v.label}) hist-flip, standalone ══`);
    const allRaw: Trade[] = [];
    const allFilt: Trade[] = [];
    for (const p of pairs) {
      const kl = k15.get(p);
      if (!kl || kl.length < WARMUP + 10) continue;
      const hist = macdHist(kl.map((k) => k.close), v.f, v.s, v.g);
      allRaw.push(...runPair(kl, hist));
      allFilt.push(...runPair(kl, hist, k4h.get(p)));
    }
    summarize("raw", allRaw);
    summarize("4H EMA75", allFilt);
  }
  console.log("\n(1R = 1% of balance; at the $150-ish seed book 1R ≈ $1.50 pre-compounding)");
}

main();
