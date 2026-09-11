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
 *   - entry at the signal bar's close, SL 1.5% / TP 3.0% (2R),
 *   - exit by 15m bar-walk (SL with 3bps slippage, TP maker fill), force
 *     close at window end; fees taker 0.06% / maker 0.02%.
 *
 * Run modes (configs):
 *   base7      EMA 7/30, advisor OFF      ← validation vs the real book
 *   ema5       EMA 5/20, advisor OFF
 *   base7+adv  EMA 7/30, advisor ON       ← current going forward
 *   ema5+adv   EMA 5/20, advisor ON       ← the proposal being tested
 *   align      + EMA-alignment gate (LONG needs fast>slow, SHORT fast<slow)
 *              — the hard rule the user expects from the original spec;
 *              would have blocked the 09-08 23:31 XRP LONG (price 1.417
 *              under EMA7 1.4176 / EMA30 1.4190).
 *   flow8      + flowWeight 22 → 8 (one reading can't outvote the EMA)
 *   flow8+align  both fixes together
 *   late-long  + LONG only in the late session (22:00-24:00 UTC — the only
 *              replay-validated green window; SHORT unchanged)
 *
 * Usage: bun run src/lib/run-ema-backtest.ts [/tmp/trades-export.json] [/tmp/signals-export.json]
 *
 * ── RESULTS (2026-09-08, Sep 2-8 window, TP 2R, 265 closed / 2871 signals) ──
 *   Real book:              265t · sumR +84.92 · PnL +$201.46
 *   7/30 (no adv):          1017t · WR 47.1% · avgR +0.385 · sumR +391.22
 *   5/20 (no adv):          1026t · WR 46.6% · avgR +0.366 · sumR +375.90  (Δ -15.32R)
 *   7/30 + advisor:         884t · WR 52.5% · avgR +0.544 · sumR +481.17  ← current config
 *   5/20 + advisor:         895t · WR 51.4% · avgR +0.503 · sumR +450.54  (Δ -30.63R)
 *
 *   CANDIDATE FIXES (on 7/30 + advisor):
 *     + EMA align gate      846t · WR 53.4% · sumR +479.58  (Δ -1.6R — NEUTRAL)
 *     + flow weight 8       863t · WR 52.7% · sumR +475.98  (Δ -5.2R — worse)
 *     + late-long only      296t · sumR -65.25              (flawed config — see below)
 *     + shorts off          709t · WR 61.8% · avgR +0.824 · sumR +584.47 (Δ +103.3R ✅)
 *     + late-long, no shorts 72t · WR 63.9% · sumR +63.22   (Δ -418R — kills the edge)
 *
 *   SIDE BREAKDOWN (7/30+adv): LONG 682t · WR 62.6% · +582.61R  vs
 *     SHORT 202t · WR 18.3% · -101.44R. The ENTIRE edge is long-side;
 *     shorts bleed even WITH the advisor veto + 1H short gate (the replay
 *     applies the 1H gate unconditionally while the real configs run it OFF,
 *     so real shorts are worse than this). Biggest lever in the table:
 *     allowShort=false nets +103R and cuts drawdown risk per edge.
 *
 *   VERDICT: the shipped scoring model (7/30 + advisor at 2R) validates as
 *   the best baseline. The EMA-alignment gate the user expected from the
 *   original spec is a wash (-1.6R — blocks ~38 trades that cancel), flow
 *   cuts hurt, late-long-only abandons 92% of the edge. The real leak is
 *   the SHORT side.
 *
 *   NOTE: absolute sums drift between runs because MEXC data is live (the
 *   window-end force-close uses the latest fetched bar) — compare configs
 *   WITHIN one run, not across runs.
 *
 *   Earlier identical 7/30 == 5/20 runs were a bug: the score-delta passed
 *   the PERIODS (7,30) into emaContribution as if they were VALUES, so both
 *   configs compared identical (bearish) contributions. Fixed by recomputing
 *   real EMA values per signal bar.
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { ema, htfTrendFromCloses } from "./layer2-signal";
import { sessionOf } from "./trade-context";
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
const TP_PCT = 0.03;      // cfg.takeProfitPct 3.0% (2R as of 2026-09-08; was 2.0 then 4.0 in stored rows)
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

interface SimTrade {
  coin: string;
  side: string;
  entryTime: number;
  r: number;
  pnlUsd: number;
  exitReason: string;
  flow?: number; // flowBias at entry (logged value, up to 5 min stale)
  session?: string;
  flip?: boolean; // entered via the flip-friendly cooldown bypass
  emaFast?: number; // logged EMA fast value at the signal bar
  emaSlow?: number; // logged EMA slow value at the signal bar
}

interface SimResult {
  entries: number;
  wins: number;
  sumR: number;
  pnlUsd: number;
  trades: SimTrade[];
  vetoed: number; // entries blocked by the advisor gate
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
 *  (from the closed 15m bars) — NOT the periods. `shortVals` optionally
 *  overrides the SHORT leg's EMA pair only (per-side EMA, 2026-09-09):
 *  the LONG leg keeps the main pair while the SHORT leg scores against
 *  its own (e.g. 5/16 — faster so shorts print closer to the bounce top).
 */
function sideWithEma(
  sig: LogSignal,
  fastVal: number,
  slowVal: number,
  shortVals?: { fast: number; slow: number },
): { side: string | null; longScore: number; shortScore: number } {
  const old = emaContribution(sig.emaFast, sig.emaSlow);
  const nextL = emaContribution(fastVal, slowVal);
  const nextS = shortVals ? emaContribution(shortVals.fast, shortVals.slow) : emaContribution(fastVal, slowVal);
  const longScore = sig.longScore - old.l + nextL.l;
  const shortScore = sig.shortScore - old.s + nextS.s;
  if (sig.blockers.length > 0) return { side: null, longScore, shortScore };
  if (longScore >= 8 && longScore >= shortScore + 2) return { side: "LONG", longScore, shortScore };
  if (shortScore >= 8 && shortScore >= longScore + 2) return { side: "SHORT", longScore, shortScore };
  return { side: null, longScore, shortScore };
}

function simStats(r: SimResult, label: string): void {
  const wr = r.entries ? (r.wins / r.entries) * 100 : 0;
  const avgR = r.entries ? r.sumR / r.entries : 0;
  console.log(
    `  ${label.padEnd(13)} ${String(r.entries).padStart(4)}t · WR ${wr.toFixed(1).padStart(5)}% · avgR ${avgR >= 0 ? "+" : ""}${avgR.toFixed(3).padStart(7)} · sumR ${r.sumR >= 0 ? "+" : ""}${r.sumR.toFixed(2).padStart(7)} · PnL ${r.pnlUsd >= 0 ? "+" : ""}$${r.pnlUsd.toFixed(2)}`,
  );
}

/** Max peak-to-trough drawdown of cumulative sumR over entry-ordered trades. */
function maxDrawdown(trades: SimTrade[]): number {
  const sorted = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  let cum = 0;
  let peak = 0;
  let worst = 0;
  for (const t of sorted) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > worst) worst = peak - cum;
  }
  return worst;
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

  // 1. Fetch bars per coin: 15m (EMA + exits), 4h (advisor), 1h (HTF gate +
  //    1H-advisor variant). 1h is fetched deep (600 ≈ 25 days) so the advisor
  //    detector (MIN_BARS 120 + 96-bar profile + pivots) can run on it.
  const k15: Record<string, Kline[]> = {};
  const k4h: Record<string, Kline[]> = {};
  const k1h: Record<string, Kline[]> = {};
  for (const coin of coins) {
    const [a, b, c] = await Promise.all([
      fetchKlines(coin, "15m", FETCH_15M).catch(() => [] as Kline[]),
      fetchKlines(coin, "4h", 300).catch(() => [] as Kline[]),
      fetchKlines(coin, "1h", 600).catch(() => [] as Kline[]),
    ]);
    if (a.length > 100) k15[coin] = a;
    if (b.length > 150) k4h[coin] = b;
    if (c.length > 120) k1h[coin] = c;
  }
  // BTC 4H bars for the "BTC as sole advisor" variant (BTC is a regime read,
  // not an entry pair, so it isn't in the coin list above).
  const btc4h = await fetchKlines("BTC", "4h", 300).catch(() => [] as Kline[]);
  if (btc4h.length > 150) k4h["BTC"] = btc4h;
  const btc1h = await fetchKlines("BTC", "1h", 600).catch(() => [] as Kline[]);
  if (btc1h.length > 120) k1h["BTC"] = btc1h;

  // 2. Advisor state per (coin, signal bar) — computed once per unique bar.
  const advisorCache = new Map<string, StoredAdvisorMetrics | undefined>();
  const advisorAt = (coin: string, barTime: number, tf?: "1h" | "4h", shortThresh = 1): StoredAdvisorMetrics | undefined => {
    const key = `${coin}|${barTime}|${tf ?? "4h"}|st${shortThresh}`;
    if (advisorCache.has(key)) return advisorCache.get(key);
    const k = (tf === "1h" ? k1h : k4h)[coin];
    let m: StoredAdvisorMetrics | undefined;
    if (k) {
      const s = evaluateAdvisor(k.filter((b) => b.closeTime <= barTime).slice(-200), {
        advisorVetoThreshold: 2,
        advisorLongThreshold: 2,
        advisorShortThreshold: shortThresh,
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
          thinZoneLong: s.thinZoneLong, thinZoneShort: s.thinZoneShort,
        };
      }
    }
    advisorCache.set(key, m);
    return m;
  };

  // 3. Replay a config: per-coin sequential entries with gates + bar-walk exits.
  const replay = (
    fast: number,
    slow: number,
    opts: {
      useAdvisor?: boolean;
      alignGate?: boolean;    // hard EMA-alignment gate (LONG fast>slow, SHORT fast<slow)
      flowWeight?: number;    // flow-bias weight override (22 shipped)
      lateLongOnly?: boolean; // LONG entries only in the late session
      shortOff?: boolean;     // block ALL shorts (allowShort=false)
      btcSoleAdvisor?: boolean; // gate EVERY entry on BTC's 4H advisor verdict
      btcPlusPair?: boolean;  // gate on BOTH BTC's verdict and the pair's own
      shortEma?: { fast: number; slow: number }; // per-side SHORT EMA pair only
      shortFlowMin?: number; // SHORT requires flowBias < this (sell-flow confirmation)
      flowWeightShort?: number; // per-side SHORT flow weight (0 = ignore flow)
      shortThinHigh?: boolean; // SHORT requires advisor thin-volume zone near 4H highs
      allowFlip?: boolean; // opposing-side signal passing ALL gates bypasses the 1h cooldown
      htfShortOff?: boolean; // disable the HTF 1H short gate (live currently runs it off)
      gateMode?: "off" | "old-slope" | "price-ema"; // HTF 1H gate semantics (default price-ema — shipped 2026-09-11)
      htfLongEma?: number; // LONG-side 1H gate EMA period; 0 = long gate off (default 0)
      htfShortEma?: number; // SHORT-side 1H gate EMA period (default HTF_SHORT_EMA 15)
      advisorTf?: "1h" | "4h"; // advisor detector's HTF stream (default 4h; 1h = same detector on 1h bars)
      shortSlPct?: number;   // per-side SHORT stop-loss (default 1.5%) — exit tuning
      shortTpPct?: number;   // per-side SHORT take-profit (default 3%) — exit tuning
      btcTrendShortGate?: boolean; // SHORT requires BTC 4H EMA50 trend DOWN (macro direction, not divergence)
      shortImbMax?: number;  // SHORT requires book imbalance < this (book + tape double confirmation)
      shortAdvThreshold?: number; // advisor SHORT veto threshold override (default 1)
      gapVetoLong?: boolean; // block LONG when the EMA gap is strongly bearish (< -gapThreshold) — the LINK 09-09 flip
      gapVetoShort?: boolean; // mirror: block SHORT when the EMA gap is strongly bullish
    } = {},
  ): SimResult => {
    const useAdvisor = opts.useAdvisor ?? false;
    const res: SimResult = { entries: 0, wins: 0, sumR: 0, pnlUsd: 0, trades: [], vetoed: 0 };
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
          const s16 = ema(closes, 16);
          const f4 = ema(closes, 4);
          const s14 = ema(closes, 14);
          const s15 = ema(closes, 15);
          return {
            sig: s,
            barTime,
            emaVals: {
              f5: f[f.length - 1],
              s20: sLow[sLow.length - 1],
              f7: f7[f7.length - 1],
              s30: s30[s30.length - 1],
              s16: s16[s16.length - 1],
              f4: f4[f.length - 1],
              s14: s14[s14.length - 1],
              s15: s15[s15.length - 1],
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
      let open: { side: string; entryPrice: number; slPrice: number; tpPrice: number; entryBar: number; flow?: number; flip?: boolean; emaFast?: number; emaSlow?: number } | null = null;

      for (const { sig, barTime, emaVals } of unique) {
        if (!emaVals) continue;
        // Side of the position closed at the top of this iteration — the
        // flip variant uses it to decide whether the cooldown can be
        // bypassed (only for a genuine opposite-side reversal).
        let closedSide: string | null = null;
        if (open) {
          // Exit walk: first 15m bar after entry breaching SL or TP.
          const risk = Math.abs(open.entryPrice - open.slPrice); // honors per-side SL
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
          res.trades.push({ coin, side: open.side, entryTime: open.entryBar, r, pnlUsd: gross - fees, exitReason: exitReason ?? "EOW", flow: open.flow, session: sessionOf(open.entryBar), flip: open.flip });
          closedSide = open.side;
          open = null;
        }

        // Entry gates. Cooldown is DEFERRED when allowFlip is on — the final
        // verdict (below) only bypasses it for an opposite-side reversal.
        if (barTime - lastEntryTime < COOLDOWN_MS && !opts.allowFlip) continue;
        if (BLOCKLIST.includes(coin)) continue;
        const emaFastVal = fast === 5 ? emaVals.f5 : emaVals.f7;
        const emaSlowVal = slow === 20 ? emaVals.s20 : emaVals.s30;
        const shortVals = opts.shortEma
          ? {
              fast:
                opts.shortEma.fast === 4
                  ? emaVals.f4
                  : opts.shortEma.fast === 5
                    ? emaVals.f5
                    : emaVals.f7,
              slow:
                opts.shortEma.slow === 14
                  ? emaVals.s14
                  : opts.shortEma.slow === 15
                    ? emaVals.s15
                    : opts.shortEma.slow === 16
                      ? emaVals.s16
                      : emaVals.s20,
            }
          : undefined;
        let { side, longScore, shortScore } = sideWithEma(sig, emaFastVal, emaSlowVal, shortVals);
        // Candidate fix: flow-weight cut. The engine adds flowBias × weight
        // to LONG (mirrored to SHORT), so re-derive the score under a lower
        // weight by score-delta on the logged 22-weight contribution.
        if (opts.flowWeight != null && opts.flowWeight !== 22) {
          const flowDelta = sig.flowBias * (opts.flowWeight - 22);
          longScore += flowDelta;
          shortScore -= flowDelta;
          if (sig.blockers.length > 0) side = null;
          else if (longScore >= 8 && longScore >= shortScore + 2) side = "LONG";
          else if (shortScore >= 8 && shortScore >= longScore + 2) side = "SHORT";
          else side = null;
        }
        if (!side) continue;
        // SHORT flow-confirmation gate (2026-09-09): flow-bucket audit on the
        // 5/16 shorts showed strong-sell-flow shorts are profitable (46% WR,
        // +8.6R) while no-flow shorts bleed (23% WR, -29.5R) — so shorts
        // require aggressive-seller confirmation (flowBias < shortFlowMin).
        // LONG is untouched. Flow also drives the score for these entries, so
        // a per-side weight 0 removes it from the SHORT score entirely.
        // Thin-volume-high complement (2026-09-09): shorting into a
        // thin-volume zone near 4H highs (weak resistance, low liquidity)
        // with sell-flow confirmation — the advisor's "tell with confluence".
        if (side === "SHORT" && opts.shortThinHigh) {
          const m = advisorAt(coin, barTime, opts.advisorTf, opts.shortAdvThreshold);
          if (!m || !m.thinZoneLong) continue;
        }
        if (side === "SHORT" && opts.shortFlowMin != null && sig.flowBias >= opts.shortFlowMin) continue;
        if (side === "SHORT" && opts.flowWeightShort != null) {
          // Engine: shortScore gets -flowBias*weight. Re-derive the SHORT
          // score under the per-side weight (22 logged): delta =
          // flowBias*(22 - flowWeightShort). LONG's flow leg is untouched.
          shortScore = sig.shortScore + sig.flowBias * (22 - opts.flowWeightShort);
          if (sig.blockers.length > 0) side = null;
          else if (longScore >= 8 && longScore >= shortScore + 2) side = "LONG";
          else if (shortScore >= 8 && shortScore >= longScore + 2) side = "SHORT";
          else side = null;
          if (!side) continue;
        }
        // Candidate fix: EMA-alignment gate — the hard rule from the original
        // spec. LONG requires fast > slow, SHORT requires fast < slow. This
        // blocks entries like the 09-08 23:31 XRP LONG (fast 1.4179 < slow
        // 1.4192) that the flow reading outvoted.
        if (opts.alignGate) {
          if (side === "LONG" && emaFastVal <= emaSlowVal) continue;
          if (side === "SHORT" && emaFastVal >= emaSlowVal) continue;
        }
        // Candidate fix: SHORT book+tape double confirmation — sellers must be
        // on BOTH the order book (imbalance < 0) and the tape (flow < 0).
        if (side === "SHORT" && opts.shortImbMax != null && sig.imbalance >= opts.shortImbMax) continue;
        // Candidate fix: BTC macro trend-direction gate for SHORT — the combo
        // advisor gates on BTC's 4H DIVERGENCES; this adds BTC's 4H EMA50
        // TREND (price below the 4H EMA50 = down). Different information.
        if (side === "SHORT" && opts.btcTrendShortGate) {
          const btcBars = k4h["BTC"];
          if (btcBars) {
            const btcCloses = btcBars.filter((b) => b.closeTime <= barTime).map((b) => b.close);
            const btcEma50 = ema(btcCloses, 50);
            const last = btcEma50[btcEma50.length - 1];
            if (last == null || btcCloses[btcCloses.length - 1] >= last) continue;
          }
        }
        // Candidate fix: STRONG-GAP veto (surgical, 2026-09-09). Only blocks
        // the flow-flip-against-trend case — LONG while the 15m EMA gap is
        // strongly bearish (< -gapThreshold, e.g. LINK 09-09 -0.53%) or SHORT
        // while strongly bullish. Unlike alignGate it leaves every other
        // entry untouched, so it doesn't rewire the short funnel.
        if (opts.gapVetoLong && side === "LONG" && emaFastVal < emaSlowVal) {
          const gapPctNow = emaSlowVal > 0 ? ((emaFastVal - emaSlowVal) / emaSlowVal) * 100 : 0;
          if (gapPctNow < -0.02) continue;
        }
        if (opts.gapVetoShort && side === "SHORT" && emaFastVal > emaSlowVal) {
          const gapPctNow = emaSlowVal > 0 ? ((emaFastVal - emaSlowVal) / emaSlowVal) * 100 : 0;
          if (gapPctNow > 0.02) continue;
        }
        // Candidate fix: late-session LONGs only (22:00-24:00 UTC — the only
        // replay-validated green window).
        if (opts.lateLongOnly && side === "LONG" && sessionOf(barTime) !== "late") continue;
        // Candidate fix: shorts off entirely (the replay's short side is a
        // -100R leak even with the 1H gate + advisor veto).
        if (opts.shortOff && side === "SHORT") continue;
        // HTF 1H gate — three semantics for A/B/C (2026-09-11):
        //   off        no 1h gate at all
        //   old-slope  the pre-09-11 rule: EMA(period) vs the PRIOR 1h close
        //              (lets counter-trend entries through while the EMA lags)
        //   price-ema  the shipped rule: last closed 1h CLOSE vs EMA(period)
        // SHORT blocked when trend reads "up"; LONG blocked when it reads
        // "down" (only when htfLongEma > 0). htfShortOff keeps priority for
        // the legacy configs above.
        {
          const gateMode = opts.gateMode ?? "price-ema";
          const shortEma = opts.htfShortEma ?? HTF_SHORT_EMA;
          const longEma = opts.htfLongEma ?? 0;
          const gateApplies =
            gateMode !== "off" &&
            !opts.htfShortOff &&
            (side === "SHORT" ? true : longEma > 0);
          if (gateApplies) {
            const h1 = k1h[coin];
            if (h1) {
              const closes = h1.filter((b) => b.closeTime <= barTime).slice(-60).map((b) => b.close);
              const period = side === "SHORT" ? shortEma : longEma;
              let trend: "up" | "down" | "flat" | undefined;
              if (gateMode === "price-ema") {
                trend = htfTrendFromCloses(closes, period);
              } else if (closes.length >= 20) {
                // old-slope: EMA vs the prior 1h close (the rule that let the
                // 09-11 counter-trend long wave through)
                const e = ema(closes, period);
                const lastE = e[e.length - 1];
                const prevC = closes[closes.length - 2];
                trend = lastE > prevC ? "up" : lastE < prevC ? "down" : "flat";
              }
              if (side === "SHORT" && trend === "up") continue;
              if (side === "LONG" && trend === "down") continue;
            }
          }
        }
        // Advisor gate. Default: the traded pair's own 4H verdict. With
        // btcSoleAdvisor: every coin is gated by BTC's verdict instead — a
        // pure macro/regime layer, no per-pair divergence input at all.
        if (useAdvisor) {
          const th = side === "LONG" ? 2 : 1;
          const btcM = opts.btcSoleAdvisor || opts.btcPlusPair ? advisorAt("BTC", barTime, opts.advisorTf, opts.shortAdvThreshold) : null;
          const pairM = opts.btcSoleAdvisor ? null : advisorAt(coin, barTime, opts.advisorTf, opts.shortAdvThreshold);
          const btcVeto = btcM && advisorVetoFor(btcM, side as "LONG" | "SHORT", th).status === "veto";
          const pairVeto = pairM && advisorVetoFor(pairM, side as "LONG" | "SHORT", th).status === "veto";
          if (btcVeto || pairVeto) {
            res.vetoed++;
            continue;
          }
        }
        // FLIP-FRIENDLY (2026-09-09): the position was closed at the top of
        // this iteration — if this signal passed EVERY gate and is the
        // opposite side, bypass the 1h cooldown and flip the coin now. Same-
        // side re-entry still respects the cooldown.
        const flipping: boolean = opts.allowFlip === true && closedSide != null && side !== closedSide;
        if (barTime - lastEntryTime < COOLDOWN_MS && !flipping) continue;
        // Enter at the signal bar's close (proxy for the tick's live price).
        const entryWin = bars.filter((b) => b.closeTime <= barTime);
        const entryBar = entryWin.length ? entryWin[entryWin.length - 1] : undefined;
        if (!entryBar) continue;
        const entryPrice = entryBar.close;
        const isLong = side === "LONG";
        // Per-side exit tuning (2026-09-09): the SHORT leg can carry its own
        // SL/TP — never tested before; all previous tuning was entry-side.
        const slPct = !isLong && opts.shortSlPct != null ? opts.shortSlPct : SL_PCT;
        const tpPct = !isLong && opts.shortTpPct != null ? opts.shortTpPct : TP_PCT;
        open = {
          side,
          entryPrice,
          slPrice: isLong ? entryPrice * (1 - SL_PCT) : entryPrice * (1 + slPct),
          tpPrice: isLong ? entryPrice * (1 + TP_PCT) : entryPrice * (1 - tpPct),
          entryBar: entryBar.closeTime,
          flow: sig.flowBias,
          flip: flipping,
          emaFast: sig.emaFast,
          emaSlow: sig.emaSlow,
        };
        lastEntryTime = barTime;
      }
      // Close any trade still open at window end.
      if (open) {
        const risk = Math.abs(open.entryPrice - open.slPrice);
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
        res.trades.push({ coin, side: open.side, entryTime: open.entryBar, r, pnlUsd: gross - notional * 2 * TAKER_FEE, exitReason: "EOW", flow: open.flow, session: sessionOf(open.entryBar), flip: open.flip, emaFast: open.emaFast, emaSlow: open.emaSlow });
      }
    }
    return res;
  };

  // 4. Run all configs: the original four + the candidate fixes on 7/30+adv.
  const base7 = replay(7, 30, { useAdvisor: false });
  const ema5 = replay(5, 20, { useAdvisor: false });
  const base7Adv = replay(7, 30, { useAdvisor: true });
  const ema5Adv = replay(5, 20, { useAdvisor: true });
  const align = replay(7, 30, { useAdvisor: true, alignGate: true });
  const flow8 = replay(7, 30, { useAdvisor: true, flowWeight: 8 });
  const flow8Align = replay(7, 30, { useAdvisor: true, flowWeight: 8, alignGate: true });
  const lateLong = replay(7, 30, { useAdvisor: true, lateLongOnly: true });
  const noShort = replay(7, 30, { useAdvisor: true, shortOff: true });
  const lateNoShort = replay(7, 30, { useAdvisor: true, lateLongOnly: true, shortOff: true });
  // BTC as the SOLE advisor: every entry gated by BTC's 4H verdict only.
  const btcAdv = replay(7, 30, { useAdvisor: true, btcSoleAdvisor: true });
  const btcAdvNoShort = replay(7, 30, { useAdvisor: true, btcSoleAdvisor: true, shortOff: true });
  // Combo: BTC macro gate AND the pair's own verdict — either blocks.
  const bothAdv = replay(7, 30, { useAdvisor: true, btcPlusPair: true });
  const bothAdvNoShort = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortOff: true });
  // Per-side SHORT EMA (2026-09-09): the SHORT leg scores against a faster
  // pair (5/16) so shorts print closer to the bounce top; LONG keeps the
  // main pair. Tested on both the live pair (7/30) and paper pair (5/20).
  const short516 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 16 } });
  const short516b = replay(5, 20, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 16 } });
  // Faster still: SHORT 4/16 (LONG untouched 7/30) — 2026-09-09.
  const short416 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 4, slow: 16 } });
  // Slow-leg sweep: SHORT 5/14 and 5/15 (LONG untouched 7/30) — 2026-09-09.
  const short514 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 14 } });
  const short515 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 15 } });
  // Flow tunings on the 5/16 short leg (flow audit drove these): require
  // sell-flow confirmation at 3 strictness levels + zero-weight flow.
  const sf0 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 16 }, shortFlowMin: 0 });
  const sfM1 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 16 }, shortFlowMin: -0.1 });
  const sfM2 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 16 }, shortFlowMin: -0.2 });
  const sfW0 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortEma: { fast: 5, slow: 16 }, flowWeightShort: 0 });
  // Does the flow gate ALONE (7/30 shorts, no 5/16) beat it? The 5/16 leg
  // costs the long side ~-28R via score cross-talk — the gate on 7/30 keeps
  // the long side untouched.
  const sf0_730 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0 });
  const sf0_730_htfOff = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, htfShortOff: true });
  // FLOW-WEIGHT REBALANCE (2026-09-09): flowWeight 22 lets one 5s flow
  // snapshot outvote strongly bearish EMA momentum (LINK 11:30 Manila: EMA
  // gap -0.53% → LONG on flowBias +1.0). Sweep the weight on the shipped
  // stack — does cutting flow's authority remove the conflicted longs
  // without costing the good dip-buys?
  const fw16 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, flowWeight: 16 });
  const fw12 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, flowWeight: 12 });
  const fw8 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, flowWeight: 8 });
  const fw4 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, flowWeight: 4 });
  // HARD EMA-ALIGNMENT GATE on the shipped stack: LONG requires EMA7 > EMA30,
  // SHORT requires EMA7 < EMA30 — the original spec's trend rule. Blocks the
  // LINK-style flip where a max flow reading outvoted strongly bearish EMA.
  const alignShip = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, alignGate: true });
  // ADVISOR TF COMPARISON (2026-09-09): the advisor is a 4H detector; does the
  // SAME divergence logic on 1H bars veto better or noisier? Same stack
  // (7/30 + combo advisor + flow gate), only the advisor stream differs.
  const adv4h = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0 });
  const adv1h = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, advisorTf: "1h" });
  // STRONG-GAP VETO on the shipped stack: surgical — blocks LONG only when the
  // 15m EMA gap is strongly bearish (< -gapThreshold), the exact LINK 09-09
  // condition, without re-requiring full trend alignment on every long.
  const gapVetoLongShip = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, gapVetoLong: true });
  // SHORT TUNING DIMENSIONS NEVER TESTED (2026-09-09): the short leg has only
  // had entry-gate tuning (flow gate, advisor veto). These are the untested
  // levers — per-side EXITS, BTC 4H TREND direction (vs divergence), book+tape
  // double confirmation, and the advisor short veto threshold.
  const stTp133 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortTpPct: 0.02 });   // 1.33R
  const stTp15 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortTpPct: 0.0225 }); // 1.5R
  // The user's exact ask (2026-09-09): 1H gate OFF (live's current state)
  // + SHORT TP 1.5R — does the TP tweak make up for losing the gate?
  const stTp15NoGate = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, htfShortOff: true, shortTpPct: 0.0225 });
  const stSl12 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortSlPct: 0.012 });  // 1.2% SL
  const stBtcTrend = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, btcTrendShortGate: true });
  const stImb = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortImbMax: 0 });
  const stAdv2 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortAdvThreshold: 2 });
  const stAdv0_5 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortAdvThreshold: 0.5 });
  const sfw0_730 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, flowWeightShort: 0 });
  // Thin-volume complement: flow<0 AND price in thin volume near 4H highs.
  const sft730 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, shortThinHigh: true });
  const sftThinOnly = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortThinHigh: true });
  // FLIP-FRIENDLY (2026-09-09): with the flow gate making shorts quality,
  // does freeing the same-coin lock help? A signal that passes ALL gates and
  // is the OPPOSITE side of the just-closed position bypasses the cooldown.
  const flipFlow = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, allowFlip: true });
  const flipCombo = replay(7, 30, { useAdvisor: true, btcPlusPair: true, allowFlip: true });
  const flipOff = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortOff: true, allowFlip: true });
  // 1H GATE SEMANTICS A/B/C (2026-09-11): the day's 0-for-10 counter-trend
  // long wave (every stop entered with the last closed 1h close BELOW the 1h
  // EMA30) prompted the price-vs-EMA rewrite. Does it hold up over the whole
  // Sep 2-11 window, and how does it compare to the old slope rule it
  // replaced? Short side: EMA 15 (long-standing lab setting); long side: 30
  // (the user's pick), plus a 25 variant.
  const gOff = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, gateMode: "off" });
  const gOld = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, gateMode: "old-slope", htfLongEma: 30 });
  const gNew = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, gateMode: "price-ema", htfLongEma: 30 });
  const gNew25 = replay(7, 30, { useAdvisor: true, btcPlusPair: true, shortFlowMin: 0, gateMode: "price-ema", htfLongEma: 25 });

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
  console.log(`\n── CANDIDATE FIXES (on 7/30 + advisor) ──`);
  simStats(align, "+ EMA align gate");
  simStats(flow8, "+ flow weight 8");
  simStats(flow8Align, "+ flow8 + align");
  simStats(lateLong, "+ late-long only");
  simStats(noShort, "+ shorts off");
  simStats(lateNoShort, "+ late-long + no shorts");
  console.log(`\n── BTC AS SOLE ADVISOR (7/30, gate = BTC 4H verdict only) ──`);
  simStats(btcAdv, "BTC adv only");
  simStats(btcAdvNoShort, "BTC adv + no shorts");
  console.log(`  (per-pair advisor vetoed ${base7Adv.vetoed} entries · BTC-only advisor vetoed ${btcAdv.vetoed} · combo vetoed ${bothAdv.vetoed})`);
  simStats(bothAdv, "BTC + pair adv");
  simStats(bothAdvNoShort, "BTC + pair + no shorts");
  // Flow-predictiveness audit (2026-09-09): does flowBias at entry predict
  // the 5/16 short outcome? flowBias is a 5s aggressive-trade snapshot read
  // up to 5 min late — if bearish-flow shorts are NOT better than neutral
  // ones, the flow leg is pure lag for the short side.
  console.log(`\n── FLOW BUCKETS (SHORT 5/16 entries, by flowBias at entry) ──`);
  for (const [label, pred] of [
    ["flow < -0.3 (strong sell)", (f: number | undefined) => (f ?? 0) < -0.3],
    ["-0.3..0.3 (neutral)", (f: number | undefined) => (f ?? 0) >= -0.3 && (f ?? 0) <= 0.3],
    ["flow > 0.3 (strong buy)", (f: number | undefined) => (f ?? 0) > 0.3],
    ["  of which flow == 0", (f: number | undefined) => (f ?? 0) === 0],
  ] as [string, (f: number | undefined) => boolean][]) {
    const ts = short516.trades.filter((t) => t.side === "SHORT" && pred(t.flow));
    if (!ts.length) continue;
    const wr = (ts.filter((t) => t.r > 0).length / ts.length) * 100;
    const sum = ts.reduce((s, t) => s + t.r, 0);
    console.log(`  ${label.padEnd(28)} ${String(ts.length).padStart(4)}t · WR ${wr.toFixed(1)}% · avgR ${(sum / ts.length).toFixed(3)} · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)}`);
  }

  console.log(`\n── PER-SIDE SHORT EMA (combo advisor, LONG untouched) ──`);
  simStats(short516, "7/30 + SHORT 5/16");
  simStats(short516b, "5/20 + SHORT 5/16");
  simStats(short416, "7/30 + SHORT 4/16");
  simStats(short514, "7/30 + SHORT 5/14");
  simStats(short515, "7/30 + SHORT 5/15");
  // Flow-gate shorts by session (2026-09-09): live already restricts shorts
  // to london — does flow<0 add value beyond that, or is it a proxy for it?
  console.log(`\n── FLOW-GATE SHORTS BY SESSION (7/30 + flow<0, combo advisor) ──`);
  for (const sess of ["asia", "london", "ldn-ny", "ny", "late"]) {
    const ts = sf0_730.trades.filter((t) => t.side === "SHORT" && t.session === sess);
    if (!ts.length) continue;
    const wr = (ts.filter((t) => t.r > 0).length / ts.length) * 100;
    const sum = ts.reduce((s, t) => s + t.r, 0);
    console.log(`  ${sess.padEnd(7)} ${String(ts.length).padStart(3)}t · WR ${wr.toFixed(1)}% · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)}`);
  }

  console.log(`\n── SHORT FLOW TUNING (on SHORT 5/16, combo advisor) ──`);
  simStats(sf0, "+ flow<0 req");
  simStats(sfM1, "+ flow<-0.1");
  simStats(sfM2, "+ flow<-0.2");
  simStats(sfW0, "+ flow weight 0");
  simStats(sf0_730, "gate on 7/30 shorts");
  simStats(sfw0_730, "weight0 on 7/30 shorts");
  simStats(sft730, "+ thin-high (with flow gate)");
  simStats(sftThinOnly, "+ thin-high only");

  console.log(`\n── FLIP-FRIENDLY (opposing-side signal passing all gates bypasses cooldown) ──`);
  simStats(sf0_730, "current (flow gate)");
  simStats(flipFlow, "current + flip");
  simStats(flipCombo, "combo + flip (no flow gate)");
  simStats(flipOff, "shorts off + flip");
  for (const [label, r] of [
    ["current + flip", flipFlow],
    ["combo + flip", flipCombo],
    ["shorts off + flip", flipOff],
  ] as [string, SimResult][]) {
    const flips = r.trades.filter((t) => t.flip);
    if (!flips.length) continue;
    const wr = (flips.filter((t) => t.r > 0).length / flips.length) * 100;
    const sum = flips.reduce((s, t) => s + t.r, 0);
    console.log(`  ${label.padEnd(20)} flip entries: ${flips.length} · WR ${wr.toFixed(1)}% · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)}`);
  }
  console.log(`  drawdown: current ${maxDrawdown(sf0_730.trades).toFixed(1)}R · +flip ${maxDrawdown(flipFlow.trades).toFixed(1)}R · combo+flip ${maxDrawdown(flipCombo.trades).toFixed(1)}R`);

  console.log(`\n── HTF 1H SHORT GATE under the flow gate (live runs it OFF) ──`);
  simStats(sf0_730, "flow gate + 1H gate ON");
  simStats(sf0_730_htfOff, "flow gate + 1H gate OFF (live now)");

  // 1H GATE SEMANTICS A/B/C (2026-09-11): same signal stream, same advisor,
  // same exits — only the 1h gate differs. "off" = no 1h gate; "old-slope" =
  // EMA vs prior 1h close (the pre-09-11 rule); "price-ema" = last closed 1h
  // close vs EMA (shipped). Sides reported separately: the long side is where
  // the 09-11 damage happened (0-for-10 counter-trend wave).
  console.log(`\n── 1H GATE SEMANTICS A/B/C (shipped stack; SHORT EMA15 · LONG EMA30) ──`);
  const gRows = [
    ["no gate", gOff],
    ["old slope (pre-0911)", gOld],
    ["price-vs-EMA (shipped)", gNew],
    ["price-vs-EMA, long E25", gNew25],
  ] as [string, SimResult][];
  for (const [label, r] of gRows) simStats(r, label);
  for (const [label, r] of gRows) {
    for (const side of ["LONG", "SHORT"] as const) {
      const ts = r.trades.filter((t) => t.side === side);
      if (!ts.length) continue;
      const wr = ts.filter((t) => t.r > 0).length / ts.length;
      const sum = ts.reduce((s, t) => s + t.r, 0);
      const avg = sum / ts.length;
      console.log(`  ${label.padEnd(24)} ${side.padEnd(5)} ${String(ts.length).padStart(4)}t · WR ${(wr * 100).toFixed(1).padStart(5)}% · avgR ${avg >= 0 ? "+" : ""}${avg.toFixed(3)} · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)} · DD ${maxDrawdown(r.trades).toFixed(1)}R`);
    }
  }
  // Block-quality check: what did each gate variant REMOVE vs the no-gate
  // baseline, and did removing it help? (sumR of removed trades + stops count)
  {
    const key = (t: SimTrade) => `${t.coin}|${t.side}|${t.entryTime}`;
    const base = new Map(gOff.trades.map((t) => [key(t), t]));
    for (const [label, r] of [["old slope", gOld], ["price-vs-EMA", gNew]] as [string, SimResult][]) {
      const keptKeys = new Set(r.trades.map(key));
      const removed = gOff.trades.filter((t) => !keptKeys.has(key(t)));
      const removedSum = removed.reduce((s, t) => s + t.r, 0);
      const removedStops = removed.filter((t) => t.exitReason === "SL").length;
      const added = r.trades.filter((t) => !base.has(key(t)));
      console.log(`  ${label}: removed ${removed.length}t (${removed.filter((t) => t.side === "LONG").length}L/${removed.filter((t) => t.side === "SHORT").length}S) worth ${removedSum >= 0 ? "+" : ""}${removedSum.toFixed(1)}R · ${removedStops} stops avoided · newly-unlocked ${added.length}t ${added.reduce((s, t) => s + t.r, 0) >= 0 ? "+" : ""}${added.reduce((s, t) => s + t.r, 0).toFixed(1)}R`);
    }
  }

  console.log(`\n── SHORT TUNING — untested dimensions (shipped stack + one lever each) ──`);
  const stSweep = [
    ["shipped (flow gate)", sf0_730],
    ["SHORT TP 1.33R", stTp133],
    ["SHORT TP 1.5R", stTp15],
    ["1H off + TP 1.5R", stTp15NoGate],
    ["SHORT SL 1.2%", stSl12],
    ["+ BTC 4H trend gate", stBtcTrend],
    ["+ book+tape confirm", stImb],
    ["adv SHORT thr 2", stAdv2],
    ["adv SHORT thr 0.5", stAdv0_5],
  ] as [string, SimResult][];
  for (const [label, r] of stSweep) simStats(r, label);
  for (const [label, r] of stSweep) {
    const ts = r.trades.filter((t) => t.side === "SHORT");
    if (!ts.length) continue;
    const wr = ts.filter((t) => t.r > 0).length / ts.length;
    const sum = ts.reduce((s, t) => s + t.r, 0);
    const avg = sum / ts.length;
    console.log(`  ${label.padEnd(22)} SHORT ${String(ts.length).padStart(3)}t · WR ${(wr * 100).toFixed(1)}% · avgR ${avg >= 0 ? "+" : ""}${avg.toFixed(3)} · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)} · DD ${maxDrawdown(r.trades).toFixed(1)}R`);
  }
  // PER-SESSION SHORT PROFITABILITY (2026-09-09): which sessions actually pay
  // for shorts, per config. Live's shortSessions=[london] is the current cap.
  console.log(`\n  ── SHORT by session (which sessions pay?) ──`);
  for (const [label, r] of [
    ["gate ON + TP2R", sf0_730],
    ["gate ON + TP1.5R", stTp15],
    ["gate OFF + TP1.5R", stTp15NoGate],
  ] as [string, SimResult][]) {
    console.log(`  ${label}:`);
    for (const sess of ["asia", "london", "ldn-ny", "ny", "late"]) {
      const ts = r.trades.filter((t) => t.side === "SHORT" && t.session === sess);
      if (!ts.length) continue;
      const wr = ts.filter((t) => t.r > 0).length / ts.length;
      const sum = ts.reduce((s, t) => s + t.r, 0);
      const avg = sum / ts.length;
      console.log(`    ${sess.padEnd(7)} ${String(ts.length).padStart(3)}t · WR ${(wr * 100).toFixed(1).padStart(5)}% · avgR ${avg >= 0 ? "+" : ""}${avg.toFixed(3)} · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)}`);
    }
  }

  // SESSION REALITY CHECK (2026-09-09): the replay runs ALL sessions, but live
  // only takes london shorts. Show each config's SHORT funnel split the way
  // live would actually trade it (london-only) vs the full sample.
  console.log(`\n  ── SHORT funnel: all-sessions (backtest) vs london-only (live's constraint) ──`);
  for (const [label, r] of [
    ["gate ON + TP2R", sf0_730],
    ["gate ON + TP1.5R", stTp15],
    ["gate OFF + TP1.5R", stTp15NoGate],
    ["gate OFF + TP2R (live)", sf0_730_htfOff],
  ] as [string, SimResult][]) {
    const all = r.trades.filter((t) => t.side === "SHORT");
    const ldn = all.filter((t) => t.session === "london");
    const rest = all.filter((t) => t.session !== "london");
    const f = (ts: typeof all) => {
      if (!ts.length) return "—";
      const wr = ts.filter((t) => t.r > 0).length / ts.length;
      const sum = ts.reduce((s, t) => s + t.r, 0);
      return `${String(ts.length).padStart(3)}t · WR ${(wr * 100).toFixed(1).padStart(5)}% · ${sum >= 0 ? "+" : ""}${sum.toFixed(2)}R`;
    };
    console.log(`  ${label.padEnd(20)} all ${f(all).padEnd(24)} | london-only ${f(ldn).padEnd(24)} | non-london ${f(rest)}`);
  }

  console.log(`\n── ADVISOR TF (same 4H detector on 1H vs 4H bars, shipped stack) ──`);
  for (const [label, r] of [
    ["advisor 4H (shipped)", adv4h],
    ["advisor 1H", adv1h],
  ] as [string, SimResult][]) simStats(r, label);
  for (const [label, r] of [
    ["advisor 4H (shipped)", adv4h],
    ["advisor 1H", adv1h],
  ] as [string, SimResult][]) {
    const longs = r.trades.filter((t) => t.side === "LONG");
    const shorts = r.trades.filter((t) => t.side === "SHORT");
    const lw = longs.length ? longs.filter((t) => t.r > 0).length / longs.length : 0;
    const sw = shorts.length ? shorts.filter((t) => t.r > 0).length / shorts.length : 0;
    console.log(`  ${label.padEnd(20)} LONG ${longs.length}t WR ${(lw * 100).toFixed(1)}% ${longs.reduce((s, t) => s + t.r, 0) >= 0 ? "+" : ""}${longs.reduce((s, t) => s + t.r, 0).toFixed(1)}R · SHORT ${shorts.length}t WR ${(sw * 100).toFixed(1)}% ${shorts.reduce((s, t) => s + t.r, 0) >= 0 ? "+" : ""}${shorts.reduce((s, t) => s + t.r, 0).toFixed(1)}R · DD ${maxDrawdown(r.trades).toFixed(1)}R`);
  }

  const fwSweep = [
    ["flowW 22 (shipped)", sf0_730],
    ["flowW 16", fw16],
    ["flowW 12", fw12],
    ["flowW 8", fw8],
    ["flowW 4", fw4],
    ["+ alignGate (trend)", alignShip],
    ["+ gapVetoLong (strong)", gapVetoLongShip],
  ] as [string, SimResult][];
  for (const [label, r] of fwSweep) simStats(r, label);
  for (const [label, r] of fwSweep) {
    const longs = r.trades.filter((t) => t.side === "LONG");
    const conflicted = longs.filter((t) => t.emaFast != null && t.emaSlow != null && t.emaFast < t.emaSlow);
    if (!longs.length) continue;
    const lw = longs.filter((t) => t.r > 0).length / longs.length;
    const cw = conflicted.length ? conflicted.filter((t) => t.r > 0).length / conflicted.length : 0;
    const cSum = conflicted.reduce((s, t) => s + t.r, 0);
    const goodSum = longs.filter((t) => !(t.emaFast != null && t.emaSlow != null && t.emaFast < t.emaSlow)).reduce((s, t) => s + t.r, 0);
    console.log(`  ${label.padEnd(17)} LONG ${String(longs.length).padStart(4)}t · WR ${(lw * 100).toFixed(1)}% · conflicted(EMA-bearish) ${String(conflicted.length).padStart(3)}t · WR ${(cw * 100).toFixed(1)}% · ${cSum >= 0 ? "+" : ""}${cSum.toFixed(1)}R | clean ${goodSum >= 0 ? "+" : ""}${goodSum.toFixed(1)}R`);
  }
  for (const [label, r] of fwSweep) {
    console.log(`  ${label.padEnd(17)} drawdown ${maxDrawdown(r.trades).toFixed(1)}R · SHORT ${r.trades.filter((t) => t.side === "SHORT").length}t`);
  }
  for (const [label, r] of [
    ["shipped", sf0_730],
    ["gapVetoLong", gapVetoLongShip],
  ] as [string, SimResult][]) {
    const conflicted = r.trades.filter((t) => t.side === "LONG" && t.emaFast != null && t.emaSlow != null && t.emaFast < t.emaSlow);
    for (const t of conflicted) {
      console.log(`  ${label.padEnd(12)} conflicted LONG: ${t.coin} ${new Date(t.entryTime).toISOString().slice(5, 16)} r ${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)} · logged EMA ${t.emaFast!.toFixed(4)}/${t.emaSlow!.toFixed(4)} (gap ${(((t.emaFast! - t.emaSlow!) / t.emaSlow!) * 100).toFixed(3)}%)`);
    }
  }

  // 5. Validation: how close is the 7/30 no-advisor replay to the real book?
  console.log(`\n── VALIDATION (7/30 no-advisor replay vs real book) ──`);
  console.log(`  Real book: ${trades.length}t, sumR +${bookSumR.toFixed(2)}, PnL $${bookPnl.toFixed(2)}`);
  console.log(`  Replay 7/30: ${base7.entries}t, sumR ${base7.sumR >= 0 ? "+" : ""}${base7.sumR.toFixed(2)}, PnL ${base7.pnlUsd >= 0 ? "+" : ""}$${base7.pnlUsd.toFixed(2)}`);
  console.log(`  (difference = config-era drift + entry-price proxy + exit-tick granularity; the RELATIVE 5/20 vs 7/30 comparison is the signal)`);

  // 5b. Side breakdown (advisor configs + fixes).
  console.log(`\n── SIDE BREAKDOWN (with advisor) ──`);
  for (const [label, r] of [
    ["7/30 · LONG", base7Adv], ["7/30 · SHORT", base7Adv],
    ["align · LONG", align], ["align · SHORT", align],
    ["flow8 · LONG", flow8], ["flow8 · SHORT", flow8],
    ["late · LONG", lateLong], ["late · SHORT", lateLong],
    ["BTC-only · LONG", btcAdv], ["BTC-only · SHORT", btcAdv],
    ["S516 · LONG", short516], ["S516 · SHORT", short516],
    ["S416 · LONG", short416], ["S416 · SHORT", short416],
    ["S514 · LONG", short514], ["S514 · SHORT", short514],
    ["S515 · LONG", short515], ["S515 · SHORT", short515],
    ["SF0 · LONG", sf0], ["SF0 · SHORT", sf0],
    ["SFM1 · LONG", sfM1], ["SFM1 · SHORT", sfM1],
    ["SFW0 · LONG", sfW0], ["SFW0 · SHORT", sfW0],
    ["SF0_730 · LONG", sf0_730], ["SF0_730 · SHORT", sf0_730],
    ["SFW0_730 · LONG", sfw0_730], ["SFW0_730 · SHORT", sfw0_730],
    ["SFT730 · LONG", sft730], ["SFT730 · SHORT", sft730],
    ["SFTTHIN · LONG", sftThinOnly], ["SFTTHIN · SHORT", sftThinOnly],
  ] as [string, SimResult][]) {
    const side = label.endsWith("LONG") ? "LONG" : "SHORT";
    const ts = r.trades.filter((t) => t.side === side);
    if (!ts.length) continue;
    const wr = (ts.filter((t) => t.r > 0).length / ts.length) * 100;
    const sum = ts.reduce((s, t) => s + t.r, 0);
    console.log(`  ${label.padEnd(12)} ${String(ts.length).padStart(4)}t · WR ${wr.toFixed(1)}% · avgR ${(sum / ts.length).toFixed(3)} · sumR ${sum >= 0 ? "+" : ""}${sum.toFixed(2)}`);
  }

  // 5c. Per-coin comparison (with advisor).
  console.log(`\n── PER-COIN (with advisor, coins with ≥ 5 trades in either) ──`);
  const coins7 = new Map<string, SimTrade[]>();
  const coins5 = new Map<string, SimTrade[]>();
  for (const t of base7Adv.trades) { const a = coins7.get(t.coin) ?? []; a.push(t); coins7.set(t.coin, a); }
  for (const t of ema5Adv.trades) { const a = coins5.get(t.coin) ?? []; a.push(t); coins5.set(t.coin, a); }
  const coinRows: Array<[string, SimTrade[], SimTrade[]]> = [];
  for (const c of new Set([...coins7.keys(), ...coins5.keys()])) {
    const a = coins7.get(c) ?? [];
    const b = coins5.get(c) ?? [];
    if (a.length >= 5 || b.length >= 5) coinRows.push([c, a, b]);
  }
  coinRows.sort((x, y) => Math.abs(sumTrades(y[2]) - sumTrades(y[1])) - Math.abs(sumTrades(x[2]) - sumTrades(x[1])));
  console.log(`  ${"COIN".padEnd(6)} ${`7/30`.padStart(14)} ${`5/20`.padStart(14)} ΔsumR`);
  for (const [c, a, b] of coinRows) {
    const sa = sumTrades(a);
    const sb = sumTrades(b);
    console.log(`  ${c.padEnd(6)} ${`${a.length}t ${sa >= 0 ? "+" : ""}${sa.toFixed(1)}R`.padStart(14)} ${`${b.length}t ${sb >= 0 ? "+" : ""}${sb.toFixed(1)}R`.padStart(14)} ${(sb - sa >= 0 ? "+" : "")}${(sb - sa).toFixed(1)}`);
  }

  // 5d. Drawdown (max peak-to-trough of cumulative sumR).
  console.log(`\n── DRAWDOWN (max peak-to-trough, cumulative sumR) ──`);
  for (const [label, r] of [
    ["7/30 (no adv)", base7], ["5/20 (no adv)", ema5],
    ["7/30 + advisor", base7Adv], ["5/20 + advisor", ema5Adv],
    ["+ EMA align gate", align], ["+ flow8 + align", flow8Align],
    ["+ late-long only", lateLong], ["+ shorts off", noShort],
    ["+ late-long, no shorts", lateNoShort],
    ["BTC adv only", btcAdv], ["BTC adv + no shorts", btcAdvNoShort],
    ["BTC + pair adv", bothAdv], ["BTC + pair + no shorts", bothAdvNoShort],
    ["7/30 + S 5/16", short516], ["5/20 + S 5/16", short516b],
    ["7/30 + S 4/16", short416],
    ["7/30 + S 5/14", short514], ["7/30 + S 5/15", short515],
    ["+ flow<0 req", sf0], ["+ flow<-0.2", sfM2], ["+ flow weight 0", sfW0],
    ["gate on 7/30 shorts", sf0_730], ["weight0 on 7/30 shorts", sfw0_730],
    ["+ thin-high (with flow)", sft730], ["+ thin-high only", sftThinOnly],
  ] as [string, SimResult][]) {
    console.log(`  ${label.padEnd(15)} ${maxDrawdown(r.trades).toFixed(2)}R`);
  }

  // 5e. Entry-level diff: trades 5/20 has that 7/30 doesn't, and vice versa.
  console.log(`\n── ENTRY DIFF 5/20 vs 7/30 (with advisor) ──`);
  const keyOf = (t: SimTrade) => `${t.coin}|${t.entryTime}`;
  const set7 = new Set(base7Adv.trades.map(keyOf));
  const set5 = new Set(ema5Adv.trades.map(keyOf));
  const only5 = ema5Adv.trades.filter((t) => !set7.has(keyOf(t)));
  const only7 = base7Adv.trades.filter((t) => !set5.has(keyOf(t)));
  const sumOnly5 = sumTrades(only5);
  const sumOnly7 = sumTrades(only7);
  console.log(`  In 5/20 only: ${only5.length}t · sumR ${sumOnly5 >= 0 ? "+" : ""}${sumOnly5.toFixed(2)}`);
  console.log(`  In 7/30 only: ${only7.length}t · sumR ${sumOnly7 >= 0 ? "+" : ""}${sumOnly7.toFixed(2)}`);
  // Shared entry bars where the EMA pair changed the SIDE.
  const byKey7 = new Map<string, SimTrade>();
  for (const t of base7Adv.trades) byKey7.set(keyOf(t), t);
  const byKey5 = new Map<string, SimTrade>();
  for (const t of ema5Adv.trades) byKey5.set(keyOf(t), t);
  const flips: Array<[SimTrade, SimTrade]> = [];
  for (const [k, t7] of byKey7) {
    const t5 = byKey5.get(k);
    if (t5 && t5.side !== t7.side) flips.push([t7, t5]);
  }
  const flipSum7 = sumTrades(flips.map(([a]) => a));
  const flipSum5 = sumTrades(flips.map(([, b]) => b));
  console.log(`  Side flips at same entry bar: ${flips.length}t · 7/30 ${flipSum7 >= 0 ? "+" : ""}${flipSum7.toFixed(2)}R → 5/20 ${flipSum5 >= 0 ? "+" : ""}${flipSum5.toFixed(2)}R (Δ ${(flipSum5 - flipSum7) >= 0 ? "+" : ""}${(flipSum5 - flipSum7).toFixed(2)}R)`);

  const worst = [...only5, ...only7].sort((a, b) => a.r - b.r).slice(0, 8);
  for (const t of worst) {
    console.log(`  ${t.coin.padEnd(6)} ${t.side.padEnd(5)} ${new Date(t.entryTime).toISOString().slice(5, 16)}  r ${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}  ${t.exitReason}`);
  }

  console.log(`\n── BOTTOM LINE ──`);
  const advDelta = ema5Adv.sumR - base7Adv.sumR;
  console.log(`  With advisor: 5/20 sumR ${ema5Adv.sumR >= 0 ? "+" : ""}${ema5Adv.sumR.toFixed(2)} vs 7/30 ${base7Adv.sumR >= 0 ? "+" : ""}${base7Adv.sumR.toFixed(2)} (Δ ${advDelta >= 0 ? "+" : ""}${advDelta.toFixed(2)}R)`);
}

function sumTrades(ts: SimTrade[]): number {
  return ts.reduce((s, t) => s + t.r, 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});