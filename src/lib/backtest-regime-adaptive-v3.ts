/**
 * Focused Backtest v3 — ADX 20-30 Trend Band Only
 *
 * Fixes:
 * 1. Balance floors at zero — halts trading when broke (no negative sizing)
 * 2. Isolates ADX 20-30 trend band (the edge Claude identified)
 * 3. Tests range-only separately as an isolated hypothesis
 * 4. Proper compounding with floor
 */

import { COSTS, BARS_PER_8H } from "./costs";

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;
// AUDIT FIX 2026-09-11: this lab charged 0.04% taker (the real MEXC taker is
// 0.06%), 2bps slip and 0.01% funding while other labs used different numbers.
// Costs now come from the one shared model so results are comparable and
// honest.
const TAKER_FEE_PCT = COSTS.takerFeePct / 100;
const FUNDING_8H_PCT = COSTS.fundingPctPer8h / 100;
const SLIPPAGE_PCT = COSTS.entrySlipPct / 100;

interface Kline {
  openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

const IV: Record<string, string> = { "15m": "Min15" };
const IV_SEC: Record<string, number> = { "15m": 900 };

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval]; const step = IV_SEC[interval];
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC: ${json.message}`);
    const d = json.data as any; const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000 });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

// SURVIVORSHIP CAVEAT (2026-09-11 audit): this is a hand-picked list of coins
// that still exist and were the movers of the test period. Delisted, renamed
// and dead pairs are absent, which flatters any long-biased momentum edge. A
// real validation must replay the point-in-time universe for the sample.
const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB", "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "ENA", "DOGE", "LINK", "SUI", "HYPE", "XRP", "FET", "FLOKI", "RENDER", "TIA", "APT", "SEI", "WLD"];

// ── Indicators ──
const ADX_PERIOD = 14, EMA_FAST = 20, EMA_SLOW = 50, TREND_TP_R = 1.5;
const BB_PERIOD = 20, BB_STDDEV_MULT = 2, ATR_PERIOD = 14;
const SL_BUFFER_ATR_MULT = 0.25, MIN_STOP_PCT = 0.001, MAX_STOP_PCT = 0.03;
const COOLDOWN_BARS = 12;

function computeATR(k: Kline[], end: number, p: number): number | null {
  if (end - p < 1) return null;
  let s = 0;
  for (let i = end - p; i < end; i++) s += Math.max(k[i].high - k[i].low, Math.abs(k[i].high - k[i - 1].close), Math.abs(k[i].low - k[i - 1].close));
  return s / p;
}

function ema(v: number[], p: number): number[] {
  const k2 = 2 / (p + 1), o = [v[0]];
  for (let i = 1; i < v.length; i++) o.push(v[i] * k2 + o[i - 1] * (1 - k2));
  return o;
}

function bb(k: Kline[], i: number, p: number, m: number): { mid: number; upper: number; lower: number } | null {
  if (i - p + 1 < 0) return null;
  let s = 0; for (let j = i - p + 1; j <= i; j++) s += k[j].close;
  const mid = s / p; let v = 0;
  for (let j = i - p + 1; j <= i; j++) v += (k[j].close - mid) ** 2;
  const sd = Math.sqrt(v / p);
  return { mid, upper: mid + sd * m, lower: mid - sd * m };
}

function adx(k: Kline[], p: number): ({ adx: number } | null)[] {
  const n = k.length, o: ({ adx: number } | null)[] = new Array(n).fill(null);
  if (n < p * 2 + 1) return o;
  const tr = new Array(n).fill(0), pdm = new Array(n).fill(0), mdm = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const u = k[i].high - k[i - 1].high, d = k[i - 1].low - k[i].low;
    pdm[i] = u > d && u > 0 ? u : 0; mdm[i] = d > u && d > 0 ? d : 0;
    tr[i] = Math.max(k[i].high - k[i].low, Math.abs(k[i].high - k[i - 1].close), Math.abs(k[i].low - k[i - 1].close));
  }
  let sTR = 0, sP = 0, sM = 0;
  for (let i = 1; i <= p; i++) { sTR += tr[i]; sP += pdm[i]; sM += mdm[i]; }
  const pdi = new Array(n).fill(0), mdi = new Array(n).fill(0), dx = new Array(n).fill(0);
  const si = p;
  pdi[si] = sTR > 0 ? 100 * sP / sTR : 0; mdi[si] = sTR > 0 ? 100 * sM / sTR : 0;
  dx[si] = pdi[si] + mdi[si] > 0 ? 100 * Math.abs(pdi[si] - mdi[si]) / (pdi[si] + mdi[si]) : 0;
  for (let i = si + 1; i < n; i++) {
    sTR = sTR - sTR / p + tr[i]; sP = sP - sP / p + pdm[i]; sM = sM - sM / p + mdm[i];
    pdi[i] = sTR > 0 ? 100 * sP / sTR : 0; mdi[i] = sTR > 0 ? 100 * sM / sTR : 0;
    dx[i] = pdi[i] + mdi[i] > 0 ? 100 * Math.abs(pdi[i] - mdi[i]) / (pdi[i] + mdi[i]) : 0;
  }
  const asi = si + p; if (asi >= n) return o;
  let as = 0; for (let i = si; i < asi; i++) as += dx[i];
  let a = as / p; o[asi] = { adx: a };
  for (let i = asi + 1; i < n; i++) { a = (a * (p - 1) + dx[i]) / p; o[i] = { adx: a }; }
  return o;
}

// ── Flexible signal detector ──
type Filter = { adxMin?: number; adxMax?: number; regime?: "trend" | "range" };

function detect(klines: Kline[], filter: Filter, requireConfirm: boolean): Array<{
  type: "LONG" | "SHORT"; regime: "trend" | "range"; entryPrice: number; slPrice: number; tpPrice: number; idx: number; adx: number;
}> {
  const out: Array<{ type: "LONG" | "SHORT"; regime: "trend" | "range"; entryPrice: number; slPrice: number; tpPrice: number; idx: number; adx: number }> = [];
  const minBars = Math.max(EMA_SLOW, BB_PERIOD, ADX_PERIOD * 2 + 1) + 1;
  if (klines.length < minBars) return out;
  const closes = klines.map(k => k.close);
  const emaF = ema(closes, EMA_FAST), emaS = ema(closes, EMA_SLOW), adxS = adx(klines, ADX_PERIOD);
  let lastSig = -Infinity;
  let pending: any = null;

  for (let idx = minBars - 1; idx < klines.length; idx++) {
    const bar = klines[idx];
    if (pending && pending.idx === idx - 1) {
      const { type, regime, bb: bbVal, adx: ax } = pending;
      const prev = klines[pending.idx];
      const ok = type === "LONG" ? bar.close >= prev.open : bar.close <= prev.open;
      pending = null;
      if (ok && idx - lastSig >= COOLDOWN_BARS) {
        const sig = buildSig(bar, type, regime, klines, idx, bbVal, ax);
        if (sig) { out.push(sig); lastSig = idx; }
      }
      continue;
    }
    const ax = adxS[idx]; if (!ax) continue;
    const adxVal = ax.adx;
    // Apply filter
    if (filter.adxMin != null && adxVal < filter.adxMin) continue;
    if (filter.adxMax != null && adxVal > filter.adxMax) continue;
    const isTrend = adxVal >= 20;
    if (filter.regime === "trend" && !isTrend) continue;
    if (filter.regime === "range" && isTrend) continue;
    const regime: "trend" | "range" = isTrend ? "trend" : "range";

    let type: "LONG" | "SHORT" | null = null;
    let bbVal: { mid: number; upper: number; lower: number } | null = null;

    if (regime === "trend") {
      if (bar.close > emaS[idx]) {
        if (bar.low <= emaF[idx] && bar.close > emaF[idx] && bar.close > bar.open) type = "LONG";
      } else if (bar.close < emaS[idx]) {
        if (bar.high >= emaF[idx] && bar.close < emaF[idx] && bar.close < bar.open) type = "SHORT";
      }
    } else {
      bbVal = bb(klines, idx, BB_PERIOD, BB_STDDEV_MULT);
      if (bbVal) {
        if (bar.low <= bbVal.lower && bar.close > bbVal.lower && bar.close > bar.open) type = "LONG";
        else if (bar.high >= bbVal.upper && bar.close < bbVal.upper && bar.close < bar.open) type = "SHORT";
      }
    }
    if (!type) continue;
    if (requireConfirm) { pending = { idx, type, regime, bb: bbVal, adx: adxVal }; }
    else if (idx - lastSig >= COOLDOWN_BARS) {
      const sig = buildSig(bar, type, regime, klines, idx, bbVal, adxVal);
      if (sig) { out.push(sig); lastSig = idx; }
    }
  }
  return out;
}

function buildSig(bar: Kline, type: "LONG" | "SHORT", regime: "trend" | "range", klines: Kline[], idx: number,
  bbVal: { mid: number; upper: number; lower: number } | null, adxVal: number) {
  const atr = computeATR(klines, idx, ATR_PERIOD); if (!atr) return null;
  const buf = atr * SL_BUFFER_ATR_MULT; const isLong = type === "LONG";
  const sl = isLong ? bar.low - buf : bar.high + buf; const entry = bar.close;
  const sd = Math.abs(entry - sl); const sp = sd / entry;
  if (sp < MIN_STOP_PCT || sp > MAX_STOP_PCT) return null;
  let tp: number;
  if (regime === "trend") { tp = isLong ? entry + TREND_TP_R * sd : entry - TREND_TP_R * sd; }
  else { if (!bbVal) return null; tp = bbVal.mid; if (isLong && tp <= entry) return null; if (!isLong && tp >= entry) return null; }
  return { type, regime, entryPrice: entry, slPrice: sl, tpPrice: tp, idx, adx: adxVal };
}

// ── Trade simulation with balance floor ──
interface TradeResult {
  coin: string; type: string; regime: string; entryPrice: number; exitPrice: number;
  exitReason: string; pnlUsd: number; rMultiple: number; mfeR: number; maeR: number;
  barsHeld: number; adx: number; feesPaid: number; fundingPaid: number;
  /** Bar index the position exited on — used to model real concurrency. */
  exitIdx: number;
}

// Real portfolios cannot be in every pair at once. The live bot caps open
// positions at 3 (liveEngine.LIVE_DEFAULT_MAX_OPEN_POSITIONS); the lab used to
// take every signal serially with no cap, which is not a portfolio that can
// exist. AUDIT FIX 2026-09-11.
const MAX_CONCURRENT = 3;

function simTrade(coin: string, sig: any, klines: Kline[], idx: number, balance: number): TradeResult | null {
  if (balance <= 0) return null; // HALT: no more trading
  const entry = sig.entryPrice * (1 + (sig.type === "LONG" ? SLIPPAGE_PCT : -SLIPPAGE_PCT));
  const sl = sig.slPrice, tp = sig.tpPrice, isLong = sig.type === "LONG";
  const sd = Math.abs(sig.entryPrice - sig.slPrice);
  if (sd <= 0) return null;
  const riskUsd = balance * RISK_PCT;
  let sizeCoin = riskUsd / sd;
  if (sizeCoin * entry > balance * 0.5 * LEV) sizeCoin = balance * 0.5 * LEV / entry;

  let exitPrice = 0, exitReason = "", mfeR = 0, maeR = 0;
  let fees = sizeCoin * entry * TAKER_FEE_PCT, funding = 0, bars = 0;
  // Exit bar index: defaults to the last bar (End of Data / Max Hold at end).
  let exitIdx = klines.length - 1;

  for (let i = idx + 1; i < klines.length; i++) {
    const bar = klines[i]; bars++; exitIdx = i;
    if (bars % BARS_PER_8H === 0) funding += sizeCoin * entry * FUNDING_8H_PCT;
    if (isLong) {
      const mae = (entry - bar.low) / sd; if (mae > maeR) maeR = mae;
      const mfe = (bar.high - entry) / sd; if (mfe > mfeR) mfeR = mfe;
      if (bar.low <= sl) { exitPrice = sl * (1 - SLIPPAGE_PCT); exitReason = "Stop Loss"; break; }
      if (bar.high >= tp) { exitPrice = tp; exitReason = "Take Profit"; break; }
    } else {
      const mae = (bar.high - entry) / sd; if (mae > maeR) maeR = mae;
      const mfe = (entry - bar.low) / sd; if (mfe > mfeR) mfeR = mfe;
      if (bar.high >= sl) { exitPrice = sl * (1 + SLIPPAGE_PCT); exitReason = "Stop Loss"; break; }
      if (bar.low <= tp) { exitPrice = tp; exitReason = "Take Profit"; break; }
    }
    if (bars >= 48) { exitPrice = bar.close * (1 + (isLong ? -SLIPPAGE_PCT : SLIPPAGE_PCT)); exitReason = "Max Hold"; break; }
  }
  if (!exitPrice) { exitPrice = klines[klines.length - 1].close; exitReason = "End of Data"; }
  fees += sizeCoin * exitPrice * TAKER_FEE_PCT;
  const side = isLong ? 1 : -1;
  const grossPnl = (exitPrice - entry) * sizeCoin * side;
  const pnlUsd = grossPnl - fees - funding;
  const rMultiple = riskUsd > 0 ? pnlUsd / riskUsd : 0;

  return {
    coin, type: sig.type, regime: sig.regime, entryPrice: sig.entryPrice,
    exitPrice: +exitPrice.toPrecision(8), exitReason,
    pnlUsd: +pnlUsd.toFixed(4), rMultiple: +rMultiple.toFixed(3),
    mfeR: +mfeR.toFixed(3), maeR: +maeR.toFixed(3),
    barsHeld: bars, adx: +sig.adx.toFixed(1),
    feesPaid: +fees.toFixed(4), fundingPaid: +funding.toFixed(4),
    exitIdx,
  };
}

function runScenario(pairData: Record<string, Kline[]>, filter: Filter, confirm: boolean, label: string) {
  // Collect all signals
  const allSignals: Array<{ coin: string; sig: any }> = [];
  for (const [coin, klines] of Object.entries(pairData)) {
    for (const sig of detect(klines, filter, confirm)) allSignals.push({ coin, sig });
  }
  allSignals.sort((a, b) => a.sig.idx - b.sig.idx);

  let balance = START_BALANCE, peak = START_BALANCE, maxDd = 0;
  const trades: TradeResult[] = [];
  let haltedAt = -1;
  let skippedConcurrency = 0;
  // Open positions as their exit bar indices (a real, capped portfolio).
  let open: number[] = [];

  for (const { coin, sig } of allSignals) {
    if (balance <= 0) { if (haltedAt < 0) haltedAt = trades.length; continue; }
    // Release slots whose position already closed by this bar.
    if (open.length > 0) open = open.filter((e) => e > sig.idx);
    if (open.length >= MAX_CONCURRENT) { skippedConcurrency++; continue; }
    const klines = pairData[coin];
    const r = simTrade(coin, sig, klines, sig.idx, balance);
    if (!r) continue;
    open.push(r.exitIdx);
    trades.push(r);
    balance += r.pnlUsd;
    if (balance > peak) peak = balance;
    if (balance < 0) balance = 0; // FLOOR
    const dd = peak > 0 ? (peak - balance) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const wins = trades.filter(t => t.pnlUsd > 0), losers = trades.filter(t => t.pnlUsd <= 0);
  const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const gl = Math.abs(losers.reduce((s, t) => s + t.pnlUsd, 0));
  const totalFees = trades.reduce((s, t) => s + t.feesPaid, 0);
  const totalFunding = trades.reduce((s, t) => s + t.fundingPaid, 0);
  const avgMfe = trades.length > 0 ? trades.reduce((s, t) => s + t.mfeR, 0) / trades.length : 0;
  const avgMae = trades.length > 0 ? trades.reduce((s, t) => s + t.maeR, 0) / trades.length : 0;
  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;

  return {
    label, trades: trades.length, wins: wins.length,
    wr: trades.length > 0 ? +(wins.length / trades.length * 100).toFixed(1) : 0,
    pnl: +trades.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2),
    balance: +balance.toFixed(2),
    pf: gl > 0 ? +(gw / gl).toFixed(2) : 0,
    avgR: +avgR.toFixed(3),
    maxDd: +(maxDd * 100).toFixed(1),
    avgMfe: +avgMfe.toFixed(3),
    avgMae: +avgMae.toFixed(3),
    totalFees: +totalFees.toFixed(2),
    totalFunding: +totalFunding.toFixed(2),
    haltedAt,
    skippedConcurrency,
    allTrades: trades,
  };
}

// ── Main ──
async function main() {
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  FOCUSED BACKTEST v3 — ADX 20-30 Trend Band Isolation");
  console.log("  Balance floors at $0 · Compounding stops when broke");
  console.log("═══════════════════════════════════════════════════════════════\n");

  console.log("Fetching data for 29 pairs (90 days × 15m)...");
  const pairData: Record<string, Kline[]> = {};
  for (const coin of PAIRS) {
    try { pairData[coin] = await fetchKlines(coin, "15m", 8640); process.stdout.write(`${coin}(${pairData[coin].length}) `); await new Promise(r => setTimeout(r, 100)); }
    catch (e: any) { console.log(`${coin}:ERR`); }
  }
  console.log("\n");

  // ═══ TEST 1: Trend-Only, ADX 20-30 Band ═══
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  1. TREND-ONLY, ADX 20-30 (the identified sweet spot)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const r1 = runScenario(pairData, { adxMin: 20, adxMax: 30, regime: "trend" }, true, "Trend 20-30 confirm");
  console.log(`  Trades:        ${r1.trades} (halted at trade #${r1.haltedAt ?? "never"})`);
  console.log(`  Skipped (cap): ${r1.skippedConcurrency} signals dropped at ${MAX_CONCURRENT} concurrent positions`);
  console.log(`  Winners:       ${r1.wins} (${r1.wr}%)`);
  console.log(`  PnL:           $${r1.pnl}`);
  console.log(`  Final balance: $${r1.balance}`);
  console.log(`  Profit Factor: ${r1.pf}`);
  console.log(`  Avg R:         ${r1.avgR}R`);
  console.log(`  Max DD:        ${r1.maxDd}%`);
  console.log(`  Avg MFE:       ${r1.avgMfe}R`);
  console.log(`  Avg MAE:       ${r1.avgMae}R`);
  console.log(`  Total fees:    $${r1.totalFees}`);
  console.log(`  Total funding: $${r1.totalFunding}`);

  // Per-bar breakdown
  if (r1.allTrades.length > 0) {
    console.log(`\n  Exit reasons:`);
    const reasons: Record<string, number> = {};
    for (const t of r1.allTrades) reasons[t.exitReason] = (reasons[t.exitReason] || 0) + 1;
    for (const [r, c] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) console.log(`    ${r.padEnd(16)} ${c} (${(c / r1.allTrades.length * 100).toFixed(1)}%)`);
  }

  // ═══ TEST 2: Trend-Only, ADX 20-30, No Confirmation ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  2. TREND-ONLY, ADX 20-30, NO next-bar confirm");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const r2 = runScenario(pairData, { adxMin: 20, adxMax: 30, regime: "trend" }, false, "Trend 20-30 no-confirm");
  console.log(`  Trades:        ${r2.trades} (halted at #${r2.haltedAt ?? "never"})`);
  console.log(`  Winners:       ${r2.wins} (${r2.wr}%)`);
  console.log(`  PnL:           $${r2.pnl}`);
  console.log(`  Final balance: $${r2.balance}`);
  console.log(`  Profit Factor: ${r2.pf}`);
  console.log(`  Avg R:         ${r2.avgR}R`);
  console.log(`  Max DD:        ${r2.maxDd}%`);

  // ═══ TEST 3: Range-Only Isolated Hypothesis ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  3. RANGE-ONLY (isolated hypothesis — BB fade)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const r3 = runScenario(pairData, { regime: "range" }, true, "Range only confirm");
  console.log(`  Trades:        ${r3.trades} (halted at #${r3.haltedAt ?? "never"})`);
  console.log(`  Winners:       ${r3.wins} (${r3.wr}%)`);
  console.log(`  PnL:           $${r3.pnl}`);
  console.log(`  Final balance: $${r3.balance}`);
  console.log(`  Profit Factor: ${r3.pf}`);
  console.log(`  Avg R:         ${r3.avgR}R`);
  console.log(`  Max DD:        ${r3.maxDd}%`);

  // ═══ TEST 4: Full Range of ADX Bands (trend-only) ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  4. ADX BAND SWEEP (trend-branch only, confirm on)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  for (const [lo, hi] of [[15, 20], [20, 25], [25, 30], [20, 30], [30, 40], [20, 40]] as [number, number][]) {
    const r = runScenario(pairData, { adxMin: lo, adxMax: hi, regime: "trend" }, true, `Trend ${lo}-${hi}`);
    console.log(`  ADX ${lo}-${hi.toString().padStart(2)}:  ${r.trades.toString().padStart(4)} trades  WR ${r.wr.toFixed(1).padStart(5)}%  PF ${r.pf.toFixed(2).padStart(5)}  AvgR ${r.avgR.toFixed(3).padStart(6)}  PnL $${r.pnl.toFixed(2).padStart(8)}  Fees $${r.totalFees.toFixed(0).padStart(5)}  ${r.haltedAt != null ? `HALTED @#${r.haltedAt}` : "survived"}`);
  }

  // ═══ TEST 5: Walk-forward on the sweet spot ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  5. WALK-FORWARD — Trend ADX 20-30 (60d train / 30d test)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const TRAIN = 5760, TEST = 2880;
  const trainD: Record<string, Kline[]> = {}, testD: Record<string, Kline[]> = {};
  for (const [c, k] of Object.entries(pairData)) {
    trainD[c] = k.slice(0, TRAIN);
    testD[c] = k.slice(TRAIN, TRAIN + TEST);
  }

  // NESTED WALK-FORWARD (audit fix 2026-09-11): the band is chosen on TRAIN
  // ONLY and then evaluated, unseen, on TEST. The old version swept every band
  // over the whole sample (Test 4) and then "validated" 20-30 on a slice of
  // that same sample — the test number was in-sample with extra steps.
  const bands: Array<[number, number]> = [[15, 20], [20, 25], [25, 30], [20, 30], [30, 40], [20, 40]];
  let best: { lo: number; hi: number; score: number } | null = null;
  for (const [lo, hi] of bands) {
    const r = runScenario(trainD, { adxMin: lo, adxMax: hi, regime: "trend" }, true, `train ${lo}-${hi}`);
    // Selection criterion: train avg R (comparable across band widths).
    if (!best || r.avgR > best.score) best = { lo, hi, score: r.avgR };
  }
  const chosen = best ?? { lo: 20, hi: 30, score: 0 };
  console.log(`  Band chosen on TRAIN only: ADX ${chosen.lo}-${chosen.hi} (train AvgR ${chosen.score.toFixed(3)})\n`);

  const train = runScenario(trainD, { adxMin: chosen.lo, adxMax: chosen.hi, regime: "trend" }, true, "chosen-train");
  const test = runScenario(testD, { adxMin: chosen.lo, adxMax: chosen.hi, regime: "trend" }, true, "chosen-test");
  console.log(`  Train (60d): ${train.trades} trades  WR ${train.wr}%  PF ${train.pf}  AvgR ${train.avgR}  PnL $${train.pnl}`);
  console.log(`  Test  (30d): ${test.trades} trades  WR ${test.wr}%  PF ${test.pf}  AvgR ${test.avgR}  PnL $${test.pnl}`);
  console.log(`  TRAIN→TEST decay (honest OOS): PF ${train.pf} → ${test.pf}  |  AvgR ${train.avgR} → ${test.avgR}`);

  // ═══ VERDICT ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log(`  VERDICT (IN-SAMPLE, full period, 20-30): PnL $${r1.pnl} | PF ${r1.pf} | ${r1.trades} trades | WR ${r1.wr}% | AvgR ${r1.avgR}`);
  console.log(`  VERDICT (OUT-OF-SAMPLE, ${chosen.lo}-${chosen.hi} chosen on train): AvgR ${test.avgR} · ${test.trades} trades · WR ${test.wr}% · PnL $${test.pnl}`);
  console.log("═══════════════════════════════════════════════════════════════\n");
}

main().catch(console.error);
