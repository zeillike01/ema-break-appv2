/**
 * TRIX SCORE-COMPONENT LAB (2026-09-10)
 *
 * Question: TRIX(15) zero-cross showed the first advisor-gated positive edge
 * as a raw entry (+8.5R 15m / +10.9R 1h). Should it instead/also live inside
 * the layer2 15m score as points? What point value?
 *
 * Re-simulates the exact decision stream (3006 stored signal rows, 290
 * outcome-matched closed trades, no lookahead):
 *   - TRIX(15) zero-cross flags computed on the last CLOSED 15m bar of each
 *     signal (lastBar) or within the last 3 closed bars (win3).
 *   - Directions: add (cross helps its own side — momentum confirmation),
 *     sub (cross penalizes — late/exhausted), fade (cross helps the
 *     opposite side — reversion).
 *   - P ∈ {2,4,6,8,12,16}; decision = minScore 8 / minGap 2 recomputed with
 *     the adjusted scores. Rows only exist where a side already crossed, so
 *     points can only FLIP sides: a flip on an entered row = veto (charge
 *     realized PnL as saved); a flip on a non-entered row = churn (already
 *     blocked downstream).
 *   - Also reports flag quality on entered trades (aligned vs against).
 *
 * Usage: bun run src/lib/run-trix-score-lab.ts [signalsExport.json] [tradesExport.json]
 */

import * as fs from "fs";
import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";

const SIGNALS_FILE = process.argv[2] ?? "/tmp/signals-export.json";
const TRADES_FILE = process.argv[3] ?? "/tmp/trades-export2.json";

const MIN_SCORE = 8;
const MIN_GAP = 2;
const TRIX_N = 15;

interface Sig {
  pair: string;
  timestamp: number;
  longScore: number;
  shortScore: number;
  entered: boolean;
  side: string | null;
  realizedR?: number;
  pnlUsd?: number;
}

const money = (f: number) => (f >= 0 ? "+" : "-") + "$" + Math.abs(f).toFixed(2);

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

function trixSeries(closes: number[], n: number): number[] {
  const e1 = emaSeries(closes, n);
  const e2 = emaSeries(e1.map((v) => (Number.isFinite(v) ? v : 0)), n);
  const e3 = emaSeries(e2.map((v) => (Number.isFinite(v) ? v : 0)), n);
  return e3.map((v, i) =>
    i > 0 && Number.isFinite(v) && Number.isFinite(e3[i - 1]) && e3[i - 1] !== 0
      ? (v - e3[i - 1]) / e3[i - 1]
      : NaN,
  );
}

interface Flags { upLast: boolean; dnLast: boolean; upWin: boolean; dnWin: boolean }

function zeroCrossFlags(trix: number[], end: number): Flags {
  const fin = (x: number) => Number.isFinite(x);
  const up = (i: number) => i >= 1 && fin(trix[i - 1]) && fin(trix[i]) && trix[i - 1] <= 0 && trix[i] > 0;
  const dn = (i: number) => i >= 1 && fin(trix[i - 1]) && fin(trix[i]) && trix[i - 1] >= 0 && trix[i] < 0;
  let upWin = false, dnWin = false;
  for (let i = Math.max(1, end - 2); i <= end; i++) {
    if (up(i)) upWin = true;
    if (dn(i)) dnWin = true;
  }
  return { upLast: up(end), dnLast: dn(end), upWin, dnWin };
}

async function main(): Promise<void> {
  const sigDoc = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8"));
  const raw: any[] = sigDoc.signals ?? sigDoc;
  const trades: any[] = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));

  // Outcome join: trade.signalTime = signal-bar close; signal row timestamp =
  // wall clock. Match each closed layer2 trade to its NEAREST same-pair row.
  const outcomes = new Map<string, { r: number; pnl: number }>();
  for (const t of trades) {
    if (t.book !== "layer2" || t.status !== "closed" || !t.signalTime) continue;
    let bestKey: string | null = null;
    let bestD = Infinity;
    for (const s of raw) {
      if (!s || s.pair !== t.coin || typeof s.timestamp !== "number") continue;
      const d = Math.abs(s.timestamp - t.signalTime);
      if (d < bestD) { bestD = d; bestKey = `${s.pair}|${s.timestamp}`; }
    }
    if (bestKey && bestD <= 15.5 * 60 * 1000) {
      outcomes.set(bestKey, { r: t.realizedR ?? 0, pnl: t.pnlUsd ?? 0 });
    }
  }

  const seen = new Set<string>();
  const sigs: Sig[] = [];
  for (const s of raw) {
    if (!s || typeof s.longScore !== "number" || !s.timestamp || !s.pair) continue;
    const key = `${s.pair}|${s.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const oc = outcomes.get(key);
    sigs.push({
      pair: s.pair, timestamp: s.timestamp,
      longScore: s.longScore, shortScore: s.shortScore,
      entered: !!s.entered, side: s.side ?? null,
      realizedR: oc?.r, pnlUsd: oc?.pnl,
    });
  }
  console.log(
    `signals (deduped): ${sigs.length} · outcome-matched: ${sigs.filter((s) => s.realizedR != null).length} · pairs: ${new Set(sigs.map((s) => s.pair)).size}`,
  );

  const byPair = new Map<string, Kline[]>();
  for (const p of new Set(sigs.map((s) => s.pair))) {
    try { byPair.set(p, await fetchKlines(p, "15m", 1150)); } catch { /* skip */ }
  }

  const flagged = sigs
    .map((s) => {
      const kl = byPair.get(s.pair);
      if (!kl) return null;
      const win = kl.filter((k) => k.closeTime <= s.timestamp);
      if (win.length < 40) return null;
      const trix = trixSeries(win.map((k) => k.close), TRIX_N);
      return { s, fl: zeroCrossFlags(trix, trix.length - 1) };
    })
    .filter((x): x is NonNullable<typeof x> => x != null);

  // ── Flag quality on entered trades ──
  const bucket = (name: string, rows: typeof flagged) => {
    const t = rows.filter((x) => x.s.entered && x.s.realizedR != null);
    if (!t.length) return console.log(`  ${name.padEnd(30)} — no trades`);
    const wr = (t.filter((x) => (x.s.realizedR ?? 0) > 0).length / t.length) * 100;
    const r = t.reduce((a, x) => a + (x.s.realizedR ?? 0), 0);
    const pnl = t.reduce((a, x) => a + (x.s.pnlUsd ?? 0), 0);
    console.log(`  ${name.padEnd(30)} ${String(t.length).padStart(3)}t  WR ${wr.toFixed(0).padStart(3)}%  ${(r >= 0 ? "+" : "") + r.toFixed(1)}R  ${money(pnl)}`);
  };
  const withSide = flagged.filter((x) => x.s.side === "LONG" || x.s.side === "SHORT");
  const aligned = withSide.filter((x) => (x.s.side === "LONG" ? x.fl.upWin : x.fl.dnWin));
  const against = withSide.filter((x) => (x.s.side === "LONG" ? x.fl.dnWin : x.fl.upWin));
  console.log("  flag quality (entered trades, zero-cross in last 3 bars):");
  bucket("cross ALIGNED with side", aligned);
  bucket("cross AGAINST side", against);
  bucket("no cross", withSide.filter((x) => !aligned.includes(x) && !against.includes(x)));

  // ── Decision re-simulation ──
  console.log(`  decision sim on ${flagged.length} signals (flip = side change only):`);
  for (const mode of ["last", "win3"] as const) {
    for (const dir of ["add", "sub", "fade"] as const) {
      for (const P of [2, 4, 6, 8, 12, 16]) {
        let flips = 0, flipEntered = 0, savedR = 0, savedPnl = 0, flipWin = 0, flipLoss = 0, churn = 0;
        for (const x of flagged) {
          const up = mode === "last" ? x.fl.upLast : x.fl.upWin;
          const dn = mode === "last" ? x.fl.dnLast : x.fl.dnWin;
          if (!up && !dn) continue;
          let L = x.s.longScore, S = x.s.shortScore;
          if (up) { if (dir === "add") L += P; else if (dir === "sub") L -= P; else S += P; }
          if (dn) { if (dir === "add") S += P; else if (dir === "sub") S -= P; else L += P; }
          const newSide =
            L >= MIN_SCORE && L >= S + MIN_GAP ? "LONG"
            : S >= MIN_SCORE && S >= L + MIN_GAP ? "SHORT"
            : null;
          const oldSide = x.s.side;
          if (newSide === oldSide) continue;
          flips++;
          if (x.s.entered && x.s.realizedR != null) {
            flipEntered++;
            const r = x.s.realizedR ?? 0;
            savedR += -r;
            savedPnl += -(x.s.pnlUsd ?? 0);
            if (r > 0) flipWin++; else flipLoss++;
          } else churn++;
        }
        console.log(
          `  P=${String(P).padStart(2)} ${mode.padEnd(5)} ${dir.padEnd(4)} | side-flips ${String(flips).padStart(3)} (on trades ${String(flipEntered).padStart(3)}: ${flipWin}W/${flipLoss}L, avoided ${savedR >= 0 ? "+" : ""}${savedR.toFixed(1)}R / ${money(savedPnl)}) | churn-only ${String(churn).padStart(3)} | net ${savedR >= 0 ? "+" : ""}${savedR.toFixed(1)}R`,
        );
      }
    }
  }
  console.log("\n(net ΔR = avoided R on side-flipped trades; positive = the component earns its points)");
}

main();
