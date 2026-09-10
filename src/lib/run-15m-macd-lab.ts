/**
 * 15M MACD HIST-FLIP SCORING LAB (2026-09-10)
 *
 * Question: should the 15m Layer-2 score carry a MACD(5,12,12) histogram
 * flip component, and how many points should it be worth?
 *
 * Method (no lookahead, no wiring):
 *   1. Load every stored strategySignal (score-decision inputs: longScore,
 *      shortScore, blockers, entered) + the closed-trade book (realized
 *      outcomes) joined by pair+signalTime.
 *   2. Per pair, fetch ONE 15m kline window ending now (~8.6 days + EMA
 *      warmup), then slice per signal to its closed-bar boundary.
 *   3. Compute MACD(f,s,g) histogram flags on the last CLOSED 15m bar:
 *        flipUpLast / flipDownLast  — flip on the signal bar itself
 *        flipUpWin3  / flipDownWin3 — flip within the last 3 bars
 *   4. A) Flag quality on entered trades (realized R/PnL): aligned vs
 *      against the trade side.
 *      B) Decision re-simulation for point values P ∈ {2,4,6,8,12,16}:
 *         - flip FOR a side adds P to that side's score; decision recomputed
 *           with minScore 8 / minGap 2 / blockers must be empty.
 *         - marginal VETOES  = decisions that flip away from the stored side
 *           (charge/book the trade's realized PnL as saved).
 *         - marginal ENTRIES = signals that newly cross the threshold; their
 *           exit is simulated forward (SL 1.5% / TP 3.0% = 2R, next-bar-open
 *           entry, conservative same-bar SL-first, −0.08R round-trip fees).
 *      Net delta = saved vetoes − marginal-entry PnL. Positive = the
 *      component earns its points.
 *   5. Also sweeps MACD variants (5,12,12 proposal vs 5,13,8 and 12,26,9).
 *
 * Usage: bun run src/lib/run-15m-macd-lab.ts /tmp/signals-export.json /tmp/trades-export2.json
 */

import * as fs from "fs";
import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";

const SIGNALS_FILE = process.argv[2] ?? "/tmp/signals-export.json";
const TRADES_FILE = process.argv[3] ?? "/tmp/trades-export2.json";

const MIN_SCORE = 8;
const MIN_GAP = 2;
const SL_PCT = 0.015;
const TP_PCT = 0.03;
const FEE_R = 0.08; // round-trip taker fees ≈ 0.12% / 1.5% risk
const MAX_HOLD_BARS = 200;

interface Sig {
  pair: string;
  timestamp: number;
  longScore: number;
  shortScore: number;
  blockers: string[];
  entered: boolean;
  side: string | null;
  realizedR?: number; // joined from the closed-trade book
  pnlUsd?: number;
}

const money = (f: number) => (f >= 0 ? "+" : "-") + "$" + Math.abs(f).toFixed(2);

/** MACD via EMA chain — same construction as htf-advisor.macdSeries. */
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
  const line = emaSeries(closes, f).map((v, i) => v - emaSeries(closes, s)[i]);
  const sig = emaSeries(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
  return line.map((v, i) => v - sig[i]);
}

function flags(closes: number[], f: number, s: number, g: number) {
  const hist = macdHist(closes, f, s, g);
  const n = hist.length - 1;
  const fin = (x: number) => Number.isFinite(x);
  const upLast = n >= 1 && fin(hist[n - 1]) && fin(hist[n]) && hist[n - 1] < 0 && hist[n] >= 0;
  const dnLast = n >= 1 && fin(hist[n - 1]) && fin(hist[n]) && hist[n - 1] > 0 && hist[n] <= 0;
  let upWin = false, dnWin = false;
  for (let i = Math.max(1, n - 2); i <= n; i++) {
    if (!fin(hist[i - 1]) || !fin(hist[i])) continue;
    if (hist[i - 1] < 0 && hist[i] >= 0) upWin = true;
    if (hist[i - 1] > 0 && hist[i] <= 0) dnWin = true;
  }
  return { upLast, dnLast, upWin, dnWin };
}

/**
 * Conservative SL/TP walk. bars[0] = entry bar (entry at its OPEN, its own
 * high/low can hit SL/TP same-bar — SL wins ties). Returns R or null.
 */
function simExit(bars: Kline[], side: "LONG" | "SHORT"): number | null {
  if (bars.length < 1) return null;
  const entry = bars[0].open;
  const sl = side === "LONG" ? entry * (1 - SL_PCT) : entry * (1 + SL_PCT);
  const tp = side === "LONG" ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  for (let i = 0; i < Math.min(bars.length, MAX_HOLD_BARS); i++) {
    const b = bars[i];
    const hitSl = side === "LONG" ? b.low <= sl : b.high >= sl;
    const hitTp = side === "LONG" ? b.high >= tp : b.low <= tp;
    if (hitSl) return -1 - FEE_R; // conservative: SL first on same-bar touch
    if (hitTp) return 2 - FEE_R;
  }
  const last = bars[Math.min(bars.length, MAX_HOLD_BARS) - 1].close;
  const r = ((side === "LONG" ? last - entry : entry - last) / entry) / SL_PCT;
  return r - FEE_R;
}

async function main(): Promise<void> {
  const sigDoc = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8"));
  const raw: any[] = sigDoc.signals ?? sigDoc;
  const trades: any[] = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));

  // Outcome join from the closed-trade book. trade.signalTime is the signal
  // BAR close (aligned to the kline grid) while the signal row's timestamp is
  // the wall-clock tick a few seconds later — exact equality can't work.
  // Match each trade to the NEAREST same-pair signal row within 15.5 min.
  const outcomes = new Map<string, { r: number; pnl: number }>();
  const tradesArr: any[] = trades;
  for (const t of tradesArr) {
    if (t.book !== "layer2" || t.status !== "closed" || !t.signalTime) continue;
    let bestKey: string | null = null;
    let bestD = Infinity;
    for (const s of raw) {
      if (!s || s.pair !== t.coin || typeof s.timestamp !== "number") continue;
      const d = Math.abs(s.timestamp - t.signalTime);
      if (d < bestD) {
        bestD = d;
        bestKey = `${s.pair}|${s.timestamp}`;
      }
    }
    if (bestKey && bestD <= 15.5 * 60 * 1000) {
      outcomes.set(bestKey, { r: t.realizedR ?? 0, pnl: t.pnlUsd ?? 0 });
    }
  }

  // Dedupe signals (same pair+time may be logged by both books).
  const seen = new Set<string>();
  const sigs: Sig[] = [];
  for (const s of raw) {
    if (!s || typeof s.longScore !== "number" || !s.timestamp || !s.pair) continue;
    const key = `${s.pair}|${s.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const oc = outcomes.get(key);
    sigs.push({
      pair: s.pair,
      timestamp: s.timestamp,
      longScore: s.longScore,
      shortScore: s.shortScore,
      blockers: s.blockers ?? [],
      entered: !!s.entered,
      side: s.side ?? null,
      realizedR: oc?.r,
      pnlUsd: oc?.pnl,
    });
  }
  const enteredSigs = sigs.filter((s) => s.entered && s.realizedR != null);
  console.log(
    `signals (deduped): ${sigs.length} · entered with realized outcome: ${enteredSigs.length} · pairs: ${new Set(sigs.map((s) => s.pair)).size}`,
  );

  // One 15m fetch per pair; slice per signal.
  const byPair = new Map<string, Kline[]>();
  const pairs = [...new Set(sigs.map((s) => s.pair))];
  for (const p of pairs) {
    try {
      byPair.set(p, await fetchKlines(p, "15m", 1150));
    } catch {
      // pair missing from the exchange — its signals just won't flag
    }
  }

  const VARIANTS = [
    { label: "5/12/12", f: 5, s: 12, g: 12 },
    { label: "5/13/8", f: 5, s: 13, g: 8 },
    { label: "12/26/9", f: 12, s: 26, g: 9 },
  ];

  for (const v of VARIANTS) {
    console.log(`\n════ MACD(${v.label}) on 15m ════`);

    // Slice per signal + compute flags once per variant.
    const flagged = sigs
      .map((s) => {
        const kl = byPair.get(s.pair);
        if (!kl) return null;
        const win = kl.filter((k) => k.closeTime <= s.timestamp); // closed bars only
        if (win.length < 40) return null;
        const closes = win.map((k) => k.close);
        const after = kl.filter((k) => k.openTime >= s.timestamp); // entry bar onward
        return { s, after, fl: flags(closes, v.f, v.s, v.g) };
      })
      .filter((x): x is NonNullable<typeof x> => x != null);

    // ── A) Flag quality on entered trades ──
    const bucket = (name: string, rows: typeof flagged) => {
      const t = rows.filter((x) => x.s.entered && x.s.realizedR != null);
      if (!t.length) return console.log(`  ${name.padEnd(28)} — no trades`);
      const wr = (t.filter((x) => (x.s.realizedR ?? 0) > 0).length / t.length) * 100;
      const r = t.reduce((a, x) => a + (x.s.realizedR ?? 0), 0);
      const pnl = t.reduce((a, x) => a + (x.s.pnlUsd ?? 0), 0);
      console.log(
        `  ${name.padEnd(28)} ${String(t.length).padStart(3)}t  WR ${wr.toFixed(0).padStart(3)}%  ${(r >= 0 ? "+" : "") + r.toFixed(1)}R  ${money(pnl)}`,
      );
    };
    const withSide = flagged.filter((x) => x.s.side === "LONG" || x.s.side === "SHORT");
    const aligned = withSide.filter((x) =>
      x.s.side === "LONG" ? x.fl.upLast || x.fl.upWin : x.fl.dnLast || x.fl.dnWin,
    );
    const against = withSide.filter((x) =>
      x.s.side === "LONG" ? x.fl.dnLast || x.fl.dnWin : x.fl.upLast || x.fl.upWin,
    );
    console.log("  flag quality (entered trades, flip in last 3 bars):");
    bucket("flip ALIGNED with side", aligned);
    bucket("flip AGAINST side", against);
    bucket("no flip", withSide.filter((x) => !aligned.includes(x) && !against.includes(x)));

    // ── B) Decision re-simulation per point value ──
    // Data-model note: strategySignals rows exist ONLY for evaluations where
    // a side already crossed (minScore+gap) — the "no signal" early-return
    // happens BEFORE logSignal. So added points can never CREATE an entry
    // from this log; they can only FLIP the winning side (L↔S) or drop a
    // marginal side below minScore. A flip on an entered row = the component
    // would have vetoed that trade (charge its realized PnL as saved). A flip
    // on a non-entered row = downstream gates had already blocked it — no PnL
    // effect, just churn.
    //
    // Three scoring directions are tested (bucket A motivates them):
    //   add  — flip helps its own side (up→LONG, dn→SHORT): the user proposal
    //   sub  — flip penalizes its own side (fresh flip = exhaustion)
    //   fade — flip helps the OPPOSITE side (fade the flip)
    const clean = flagged;
    console.log(`  decision sim on ${clean.length} signals (flip = side change only):`);
    for (const mode of ["last", "win3"] as const) {
      for (const dir of ["add", "sub", "fade"] as const) {
        for (const P of [2, 4, 6, 8, 12, 16]) {
          let flips = 0, flipEntered = 0, savedR = 0, savedPnl = 0, flipWin = 0, flipLoss = 0, churn = 0;
          for (const x of clean) {
            const up = mode === "last" ? x.fl.upLast : x.fl.upWin;
            const dn = mode === "last" ? x.fl.dnLast : x.fl.dnWin;
            if (!up && !dn) continue;
            let L = x.s.longScore;
            let S = x.s.shortScore;
            if (up) { if (dir === "add") L += P; else if (dir === "sub") L -= P; else S += P; }
            if (dn) { if (dir === "add") S += P; else if (dir === "sub") S -= P; else L += P; }
            const newSide =
              L >= MIN_SCORE && L >= S + MIN_GAP ? "LONG"
              : S >= MIN_SCORE && S >= L + MIN_GAP ? "SHORT"
              : null;
            const oldSide = x.s.side; // every logged row had a crossed side
            if (newSide === oldSide) continue;
            flips++;
            if (x.s.entered && x.s.realizedR != null) {
              flipEntered++;
              const r = x.s.realizedR ?? 0;
              savedR += -r;
              savedPnl += -(x.s.pnlUsd ?? 0);
              if (r > 0) flipWin++; else flipLoss++;
            } else {
              churn++;
            }
          }
          console.log(
            `  P=${String(P).padStart(2)} ${mode.padEnd(5)} ${dir.padEnd(4)} | side-flips ${String(flips).padStart(3)} (on trades ${String(flipEntered).padStart(3)}: ${flipWin}W/${flipLoss}L, avoided ${savedR >= 0 ? "+" : ""}${savedR.toFixed(1)}R / ${money(savedPnl)}) | churn-only ${String(churn).padStart(3)} | net ${savedR >= 0 ? "+" : ""}${savedR.toFixed(1)}R`,
          );
          // Detail dump for the headline cell (5/12/12 win3 sub P=12): show
          // exactly which trades the component would have vetoed.
          if (v.label === "5/12/12" && mode === "win3" && dir === "sub" && P === 12) {
            for (const x of clean) {
              const L0 = x.s.longScore, S0 = x.s.shortScore;
              let L = L0, S = S0;
              if (x.fl.upWin) L -= P; else if (x.fl.dnWin) S -= P; else continue;
              const newSide =
                L >= MIN_SCORE && L >= S + MIN_GAP ? "LONG"
                : S >= MIN_SCORE && S >= L + MIN_GAP ? "SHORT"
                : null;
              if (newSide === x.s.side || !(x.s.entered && x.s.realizedR != null)) continue;
              const margin = Math.abs(L0 - S0).toFixed(1);
              console.log(
                `      veto: ${x.s.pair.padEnd(6)} ${String(x.s.side).padEnd(5)} L${L0.toFixed(1)}/S${S0.toFixed(1)} margin ${margin} flip ${x.fl.upWin ? "UP" : "DOWN"} → ${x.s.realizedR != null && x.s.realizedR > 0 ? "+" : ""}${(x.s.realizedR ?? 0).toFixed(1)}R ${money(x.s.pnlUsd ?? 0)} ${new Date(x.s.timestamp).toISOString().slice(5, 16)}`,
              );
            }
          }
        }
      }
    }
  }
  console.log("\n(net ΔR = avoided R on side-flipped trades; positive = the component earns its points)");
}

main();
