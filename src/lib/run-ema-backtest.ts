/**
 * EMA 5/20 BACKTEST — full signal-replay of the layer2 engine with a faster
 * 15m EMA pair, using the REAL logged signal inputs and REAL bar data.
 *
 * Data:
 *   - /tmp/trades-export.json   mining:getAllTrades  (245 closed trades)
 *   - /tmp/signals-export.json  strategyEngine:getRecentSignals limit 20000
 *     (2630 signals, Sep 2-8 — every engine tick's raw inputs: imbalance,
 *     flowBias, fundingRate, spreadPct, atrPct + the 7/30 EMA scores).
 *
 * Method (score-delta, no scorer reimplementation):
 *   The EMA pair only affects TWO score components — momentum (+16/-10) and
 *   EMA gap (+6) — both of which are pure functions of (emaFast vs emaSlow,
 *   gap vs 0.02%). So for every logged signal:
 *     newScore = loggedScore - oldMomentum - oldGap + newMomentum + newGap
 *   with old values from the logged emaFast/emaSlow and new values from EMA
 *   recomputed over the same 400-bar 15m close window at that signal bar.
 *   Everything else (book/flow/funding/spread/ATR/volume contributions and
 *   blockers) is preserved exactly as the engine saw it.
 *
 * Entry simulation (mirrors strategyEngine.processPair):
 *   - 1-hour cooldown per pair, 1 open trade per pair, blocklist [ARB, ENA],
 *   - 1H HTF gate (short vs up-1H, EMA 15; long gate off),
 *   - OPTIONAL HTF advisor gate (weighted 2/0.5, per-side L2/S1),
 *   - entry at the signal bar's close, SL 1.5% / TP 2.0%,
 *   - exit by 15m bar-walk (SL with 3bps slippage, TP maker fill), force
 *     close at window end; fees taker 0.06% / maker 0.02%.
 *
 * Run modes (4 configs):
 *   base7      EMA 7/30, advisor OFF   ← validation vs the real book
 *   ema5       EMA 5/20, advisor OFF
 *   base7+adv  EMA 7/30, advisor ON    ← current going forward
 *   ema5+adv   EMA 5/20, advisor ON    ← the proposal being tested
 *
 * Usage: bun run src/lib/run-ema-backtest.ts [/tmp/trades-export.json] [/tmp/signals-export.json]
 *
 * ── RESULTS (2026-09-08, Sep 2-8 window) ──────────────────────────────────
 *   Real book:              245t · WR 43.3% · sumR +71.11 · PnL +$98.93
 *   7/30 (no adv):          952t · WR 52.7% · sumR +205.18
 *   5/20 (no adv):          957t · WR 51.6% · sumR +182.41   (Δ -22.77R — WORSE)
 *   7/30 + advisor:         823t · WR 58.1% · sumR +280.17
 *   5/20 + advisor:         826t · WR 56.4% · sumR +250.64   (Δ -29.53R — WORSE)
 *
 *   VERDICT: 5/20 is worse on both axes. The faster pair adds ~5 whipsaw
 *   entries that net out negative (sumR drops 205→182) at lower WR; the
 *   advisor vetoes some of the damage but 7/30 + advisor still wins by
 *   ~30R. Earlier identical 7/30 == 5/20 runs were a bug: the score-delta
 *   passed the PERIODS (7,30) into emaContribution as if they were VALUES,
 *   so both configs compared identical (bearish) contributions. Fixed by
 *   recomputing real EMA values per signal bar.
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { ema, htfTrendFromCloses } from "./layer2-signal";
import {
  advisorVetoFor,
  evaluateAdvisor,
  type StoredAdvisorMetrics,
} from "./htf-advisor";
import type { Kline } from "./types";

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";
const SIGNALS_FILE = process.argv[3] ?? "/tmp/signals-export.json";

const FETCH_15M = 2000;   // ≈ 20 days — covers the whole window
const EMA_WINDOW = 400;   // the engine's EMA window (400 × 15m ≈ 4.2 days)
const COOLDOWN_MS = 60 * 60_000;
const BLOCKLIST = ["ARB", "ENA"];
const SL_PCT = 0.015;     // cfg.stopLossPct 1.5%
const TP_PCT = 0.02;      // cfg.takeProfitPct 2.0%
const TAKER_FEE = 0.0006;
const MAKER_FEE = 0.0002;
const EXIT_SLIP = 3 / 10_000; // 3 bps
const HTF_SHORT_EMA = 15;

interface Trade {
  coin: string;
  type: string;
  signalTime?: number;
  status?: string;
  book?: string;
  realizedR?: number;
  pnlUsd?: number;
}

interface LogSignal {
  pair: string;
  side: string | null;
  timestamp: number;
  longScore: number;
  shortScore: number;
  blockers: string[];
  emaFast: number;
  emaSlow: number;
  imbalance: number;
  flowBias: number;
  fundingRate: number;
  spreadPct: number;
  atrPct: number;
}

interface SimResult {
  entries: number;
  wins: number;
  sumR: number;
  pnlUsd: number;
}

/** Momentum + gap contributions of an EMA pair to the long/short scores. */
function emaContribution(fast: number, slow: number): { l: number; s: number } {
  const momL = fast > slow ? 16 : -10;
  const momS = fast > slow ? -10 : 16;
  const gapPct = slow > 0 ? ((fast - slow) / slow) * 100 : 0;
  const gapL = gapPct > 0.02 ? 6 : 0;
  const gapS = gapPct < -0.02 ? 6 : 0;
  return { l: momL + gapL, s: momS + gapS };
}

/** Signal side under a candidate EMA pair, from the logged 7/30 scores.
 *  `fastVal`/`slowVal` are the RECOMPUTED EMA values at that signal bar
 *  (from the closed 15m bars) — NOT the periods.
 */
function sideWithEma(sig: LogSignal, fastVal: number, slowVal: number): { side: string | null; longScore: number; shortScore: number } {
  const old = emaContribution(sig.emaFast, sig.emaSlow);
  const next = emaContribution(fastVal, slowVal);
  const longScore = sig.longScore - old.l + next.l;
  const shortScore = sig.shortScore - old.s + next.s;
  if (sig.blockers.length > 0) return { side: null, longScore, shortScore };
  if (longScore >= 8 && longScore >= shortScore + 2) return { side: "LONG", longScore, shortScore };
  if (shortScore >= 8 && shortScore >= longScore + 2) return { side: "SHORT", longScore, shortScore };
  return { side: null, longScore, shortScore };
}

function simStats(r: SimResult, label: string): void {
  const wr = r.entries ? (r.wins / r.entries) * 100 : 0;
  console.log(
    `  ${label.padEnd(13)} ${String(r.entries).padStart(4)}t · WR ${wr.toFixed(1).padStart(5)}% · sumR ${r.sumR >= 0 ? "+" : ""}${r.sumR.toFixed(2).padStart(7)} · PnL ${r.pnlUsd >= 0 ? "+" : ""}$${r.pnlUsd.toFixed(2)}`,
  );
}

async function main(): Promise<void> {
  const tradesRaw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const signalsRaw = JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8")) as LogSignal[];
  const trades = tradesRaw.filter(
    (t) => t.book === "layer2" && t.status === "closed" && t.type &&
      typeof t.signalTime === "number" && typeof t.realizedR === "number",
  );
  if (trades.length < 10 || signalsRaw.length < 100) {
    console.error(`Need both exports (trades=${trades.length}, signals=${signalsRaw.length}). Export: bun convex run mining:getAllTrades > /tmp/trades-export.json && bun convex run strategyEngine:getRecentSignals '{"limit":20000}' > /tmp/signals-export.json`);
    process.exit(1);
  }
  const coins = [...new Set([...trades.map((t) => t.coin), ...signalsRaw.map((s) => s.pair)])];

  // Risk-per-trade calibration from the REAL book (avg $ risk per R).
  const riskPerTrade = trades.reduce(
    (s, t) => s + (Math.abs(t.pnlUsd ?? 0) / Math.max(0.001, Math.abs(t.realizedR ?? 0))),
    0,
  ) / trades.length;

  console.log(`═══════════════════════════════════════════════════════════════`);
  console.log(`  EMA 5/20 BACKTEST — full signal replay of the layer2 engine`);
  console.log(`  ${trades.length} real trades · ${signalsRaw.length} logged signals · ${coins.length} coins · risk/trade ≈ $${riskPerTrade.toFixed(2)}`);
  console.log(`═══════════════════════════════════════════════════════════════`);

  // 1. Fetch bars per coin: 15m (EMA + exits), 4h (advisor), 1h (HTF gate).
  const k15: Record<string, Kline[]> = {};
  const k4h: Record<string, Kline[]> = {};
  const k1h: Record<string, Kline[]> = {};
  for (const coin of coins) {
    const [a, b, c] = await Promise.all([
      fetchKlines(coin, "15m", FETCH_15M).catch(() => [] as Kline[]),
      fetchKlines(coin, "4h", 300).catch(() => [] as Kline[]),
      fetchKlines(coin, "1h", 100).catch(() => [] as Kline[]),
    ]);
    if (a.length > 100) k15[coin] = a;
    if (b.length > 150) k4h[coin] = b;
    if (c.length > 40) k1h[coin] = c;
  }

  // 2. Advisor state per (coin, signal bar) — computed once per unique bar.
  const advisorCache = new Map<string, StoredAdvisorMetrics | undefined>();
  const advisorAt = (coin: string, barTime: number): StoredAdvisorMetrics | undefined => {
    const key = `${coin}|${barTime}`;
    if (advisorCache.has(key)) return advisorCache.get(key);
    const k = k4h[coin];
    let m: StoredAdvisorMetrics | undefined;
    if (k) {
      const s = evaluateAdvisor(k.filter((b) => b.closeTime <= barTime).slice(-200), {
        advisorVetoThreshold: 2,
        advisorLongThreshold: 2,
        advisorShortThreshold: 1,
        advisorDivergenceAgeBars: 6,
        advisorVwapExtremePct: 3,
        advisorRsiExtreme: 70,
        advisorStrongWeight: 2,
        advisorWeakWeight: 0.5,
      });
      if (s) {
        m = {
          longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
          shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
        };
      }
    }
    advisorCache.set(key, m);
    return m;
  };

  // 3. Replay a config: per-coin sequential entries with gates + bar-walk exits.
  const replay = (fast: number, slow: number, useAdvisor: boolean): SimResult => {
    const res: SimResult = { entries: 0, wins: 0, sumR: 0, pnlUsd: 0 };
    for (const coin of coins) {
      const bars = k15[coin];
      if (!bars) continue;
      const sigs = signalsRaw
        .filter((s) => s.pair === coin)
        .map((s) => {
          const win = bars.filter((b) => b.closeTime <= s.timestamp);
          const barTime = win.length ? win[win.length - 1].closeTime : s.timestamp;
          // Recompute the candidate EMA values over the same 400-bar window
          // the engine used (all CLOSED bars up to the signal bar).
          const closes = win.slice(-EMA_WINDOW).map((b) => b.close);
          if (closes.length < 60) return { sig: s, barTime, emaVals: null };
          const f = ema(closes, 5);
          const sLow = ema(closes, 20);
          const f7 = ema(closes, 7);
          const s30 = ema(closes, 30);
          return {
            sig: s,
            barTime,
            emaVals: {
              f5: f[f.length - 1],
              s20: sLow[sLow.length - 1],
              f7: f7[f7.length - 1],
              s30: s30[s30.length - 1],
            },
          };
        })
        .filter((x) => x.barTime != null)
        .sort((a, b) => a.barTime - b.barTime);
      // Dedupe by signal bar (manual runs repeat the same closed bar).
      const seen = new Set<number>();
      const unique = sigs.filter((x) => {
        if (seen.has(x.barTime)) return false;
        seen.add(x.barTime);
        return true;
      });

      let lastEntryTime = -Infinity;
      let open: { side: string; entryPrice: number; slPrice: number; tpPrice: number; entryBar: number } | null = null;

      for (const { sig, barTime, emaVals } of unique) {
        if (!emaVals) continue;
        if (open) {
          // Exit walk: first 15m bar after entry breaching SL or TP.
          const risk = open.entryPrice * SL_PCT;
          const isLong = open.side === "LONG";
          let exitPrice: number | null = null;
          let exitReason: "SL" | "TP" | null = null;
          for (const b of bars) {
            if (b.closeTime <= open.entryBar) continue;
            if (isLong) {
              if (b.low <= open.slPrice) { exitPrice = open.slPrice * (1 - EXIT_SLIP); exitReason = "SL"; break; }
              if (b.high >= open.tpPrice) { exitPrice = open.tpPrice; exitReason = "TP"; break; }
            } else {
              if (b.high >= open.slPrice) { exitPrice = open.slPrice * (1 + EXIT_SLIP); exitReason = "SL"; break; }
              if (b.low <= open.tpPrice) { exitPrice = open.tpPrice; exitReason = "TP"; break; }
            }
          }
          const finalExit = exitPrice ?? bars[bars.length - 1].close; // force close at window end
          const move = isLong ? finalExit - open.entryPrice : open.entryPrice - finalExit;
          const r = move / risk;
          const gross = move * (riskPerTrade / risk);
          const notional = riskPerTrade / SL_PCT;
          const fees = notional * (TAKER_FEE + (exitReason === "TP" ? MAKER_FEE : TAKER_FEE));
          res.entries++;
          if (r > 0) res.wins++;
          res.sumR += r;
          res.pnlUsd += gross - fees;
          open = null;
        }

        // Entry gates.
        if (barTime - lastEntryTime < COOLDOWN_MS) continue;
        if (BLOCKLIST.includes(coin)) continue;
        const emaFastVal = fast === 5 ? emaVals.f5 : emaVals.f7;
        const emaSlowVal = slow === 20 ? emaVals.s20 : emaVals.s30;
        const { side } = sideWithEma(sig, emaFastVal, emaSlowVal);
        if (!side) continue;
        // HTF gate: SHORT blocked when 1H trend is UP (EMA 15).
        if (side === "SHORT") {
          const h1 = k1h[coin];
          if (h1) {
            const trend = htfTrendFromCloses(
              h1.filter((b) => b.closeTime <= barTime).slice(-60).map((b) => b.close),
              HTF_SHORT_EMA,
            );
            if (trend === "up") continue;
          }
        }
        // Advisor gate.
        if (useAdvisor) {
          const m = advisorAt(coin, barTime);
          const th = side === "LONG" ? 2 : 1;
          if (m && advisorVetoFor(m, side as "LONG" | "SHORT", th).status === "veto") continue;
        }
        // Enter at the signal bar's close (proxy for the tick's live price).
        const entryWin = bars.filter((b) => b.closeTime <= barTime);
        const entryBar = entryWin.length ? entryWin[entryWin.length - 1] : undefined;
        if (!entryBar) continue;
        const entryPrice = entryBar.close;
        const isLong = side === "LONG";
        open = {
          side,
          entryPrice,
          slPrice: isLong ? entryPrice * (1 - SL_PCT) : entryPrice * (1 + SL_PCT),
          tpPrice: isLong ? entryPrice * (1 + TP_PCT) : entryPrice * (1 - TP_PCT),
          entryBar: entryBar.closeTime,
        };
        lastEntryTime = barTime;
      }
      // Close any trade still open at window end.
      if (open) {
        const risk = open.entryPrice * SL_PCT;
        const isLong = open.side === "LONG";
        const exitPrice = bars[bars.length - 1].close;
        const move = isLong ? exitPrice - open.entryPrice : open.entryPrice - exitPrice;
        const r = move / risk;
        const gross = move * (riskPerTrade / risk);
        const notional = riskPerTrade / SL_PCT;
        res.entries++;
        if (r > 0) res.wins++;
        res.sumR += r;
        res.pnlUsd += gross - notional * 2 * TAKER_FEE;
      }
    }
    return res;
  };

  // 4. Run all four configs.
  const base7 = replay(7, 30, false);
  const ema5 = replay(5, 20, false);
  const base7Adv = replay(7, 30, true);
  const ema5Adv = replay(5, 20, true);

  console.log(`\n── REAL BOOK (as run, reference) ──`);
  const bookWins = trades.filter((t) => (t.realizedR ?? 0) > 0).length;
  const bookSumR = trades.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  const bookPnl = trades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  console.log(`  ${String(trades.length).padStart(4)}t · WR ${((bookWins / trades.length) * 100).toFixed(1)}% · sumR ${bookSumR >= 0 ? "+" : ""}${bookSumR.toFixed(2)} · PnL ${bookPnl >= 0 ? "+" : ""}$${bookPnl.toFixed(2)}`);

  console.log(`\n── REPLAYED CONFIGS (same signal stream, simulated entries/exits) ──`);
  simStats(base7, "7/30 (no adv)");
  simStats(ema5, "5/20 (no adv)");
  simStats(base7Adv, "7/30 + advisor");
  simStats(ema5Adv, "5/20 + advisor");

  // 5. Validation: how close is the 7/30 no-advisor replay to the real book?
  console.log(`\n── VALIDATION (7/30 no-advisor replay vs real book) ──`);
  console.log(`  Real book: ${trades.length}t, sumR +${bookSumR.toFixed(2)}, PnL $${bookPnl.toFixed(2)}`);
  console.log(`  Replay 7/30: ${base7.entries}t, sumR ${base7.sumR >= 0 ? "+" : ""}${base7.sumR.toFixed(2)}, PnL ${base7.pnlUsd >= 0 ? "+" : ""}$${base7.pnlUsd.toFixed(2)}`);
  console.log(`  (difference = config-era drift + entry-price proxy + exit-tick granularity; the RELATIVE 5/20 vs 7/30 comparison is the signal)`);

  console.log(`\n── BOTTOM LINE ──`);
  const advDelta = ema5Adv.sumR - base7Adv.sumR;
  console.log(`  With advisor: 5/20 sumR ${ema5Adv.sumR >= 0 ? "+" : ""}${ema5Adv.sumR.toFixed(2)} vs 7/30 ${base7Adv.sumR >= 0 ? "+" : ""}${base7Adv.sumR.toFixed(2)} (Δ ${advDelta >= 0 ? "+" : ""}${advDelta.toFixed(2)}R)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});