/**
 * Multi-Timeframe Confluence Strategy — Backtest
 *
 * 4-layer gating:
 *   1. 4H: EMA 20 slope direction + MACD alignment → LONG/SHORT/FLAT
 *   2. 1H: Volume spike > 3× 20-period average → confirms setup
 *   3. 15m: Session-spike-style entry (breakout candle + next-bar confirm)
 *   4. Session filter: skip shorts during LDN-NY overlap (12:00-16:00 UTC)
 *
 * Exit: 3-stage trailing stop (breakeven at +1R, lock +0.5R at +1.5R, lock +1R at +2R)
 * Sizing: 2.5% risk per trade, 50x leverage
 * Fees: 0.04% taker × 2, funding 0.01%/8h, slippage 0.02%
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;
const TAKER_FEE_PCT = 0.0004;
const FUNDING_8H_PCT = 0.0001;
const SLIPPAGE_PCT = 0.0002;

const PAIRS = [
  "SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB",
  "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT",
  "ENA", "DOGE", "LINK", "SUI", "HYPE", "XRP", "FET", "FLOKI",
  "RENDER", "TIA", "APT", "SEI", "WLD",
];

interface Kline {
  openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

// ══════════════════════════════════════════════════════════════
// MEXC Kline fetcher
// ══════════════════════════════════════════════════════════════

const IV: Record<string, string> = { "15m": "Min15", "1h": "Min60", "4h": "Hour4" };
const IV_SEC: Record<string, number> = { "15m": 900, "1h": 3600, "4h": 14400 };

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval], step = IV_SEC[interval];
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
    end = start - 1; if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

/** Derive 1H candles from 15m candles (saves API calls) */
function aggregateTo1h(k15m: Kline[]): Kline[] {
  const hourly: Kline[] = [];
  let cur: Kline | null = null;
  for (const k of k15m) {
    const hourKey = Math.floor(k.openTime / 3600000);
    if (!cur || Math.floor(cur.openTime / 3600000) !== hourKey) {
      if (cur) hourly.push(cur);
      cur = { openTime: k.openTime, closeTime: k.closeTime, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume };
    } else {
      cur.high = Math.max(cur.high, k.high);
      cur.low = Math.min(cur.low, k.low);
      cur.close = k.close;
      cur.volume += k.volume;
      cur.closeTime = k.closeTime;
    }
  }
  if (cur) hourly.push(cur);
  return hourly;
}

// ══════════════════════════════════════════════════════════════
// Indicators
// ══════════════════════════════════════════════════════════════

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1), out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function emaAt(values: number[], period: number, idx: number): number {
  const s = emaSeries(values.slice(0, idx + 1), period);
  return s[s.length - 1];
}

function sma(values: number[], period: number, idx: number): number | null {
  if (idx - period + 1 < 0) return null;
  let s = 0; for (let i = idx - period + 1; i <= idx; i++) s += values[i];
  return s / period;
}

/** MACD: returns { macd, signal, histogram } at idx */
function macdAt(closes: number[], idx: number): { macd: number; signal: number; hist: number } | null {
  if (idx < 26 + 8) return null; // need enough data for EMA 26 + EMA 9
  const ema12 = emaSeries(closes.slice(0, idx + 1), 12);
  const ema26 = emaSeries(closes.slice(0, idx + 1), 26);
  const macdLine: number[] = [];
  for (let i = 0; i < ema12.length; i++) macdLine.push(ema12[i] - (ema26[i] ?? ema12[i]));
  // Signal line = EMA 9 of MACD line
  if (macdLine.length < 9) return null;
  const signalLine = emaSeries(macdLine, 9);
  const m = macdLine[macdLine.length - 1];
  const s = signalLine[signalLine.length - 1];
  return { macd: m, signal: s, hist: m - s };
}

function computeATR(k: Kline[], end: number, period: number): number | null {
  if (end - period < 1) return null;
  let s = 0;
  for (let i = end - period; i < end; i++) s += Math.max(k[i].high - k[i].low, Math.abs(k[i].high - k[i - 1].close), Math.abs(k[i].low - k[i - 1].close));
  return s / period;
}

// ══════════════════════════════════════════════════════════════
// Layer 1: 4H Direction Filter
// ══════════════════════════════════════════════════════════════

type Direction = "LONG" | "SHORT" | "FLAT";

/** Compute 4H direction at each bar index.
 *  LONG: EMA 20 slope positive + MACD histogram positive
 *  SHORT: EMA 20 slope negative + MACD histogram negative
 *  FLAT: otherwise
 */
function compute4hDirection(k4h: Kline[]): (Direction | null)[] {
  const n = k4h.length;
  const out: (Direction | null)[] = new Array(n).fill(null);
  if (n < 30) return out;

  const closes = k4h.map(k => k.close);
  const ema20 = emaSeries(closes, 20);

  for (let i = 25; i < n; i++) {
    // EMA 20 slope: compare current vs 4 bars ago (16h on 4H)
    if (i < 4) continue;
    const slope = (ema20[i] - ema20[i - 4]) / ema20[i - 4];
    const macd = macdAt(closes, i);
    if (!macd) continue;

    const emaUp = slope > 0.001;   // >0.1% slope = up
    const emaDown = slope < -0.001;
    const macdBull = macd.hist > 0;
    const macdBear = macd.hist < 0;

    if (emaUp && macdBull) out[i] = "LONG";
    else if (emaDown && macdBear) out[i] = "SHORT";
    else out[i] = "FLAT";
  }
  return out;
}

// ══════════════════════════════════════════════════════════════
// Layer 2: 1H Volume Spike Setup
// ══════════════════════════════════════════════════════════════

interface H1Setup {
  idx: number;
  direction: Direction;
  volRatio: number;
  h1Close: number;
  h1High: number;
  h1Low: number;
}

function detect1hSetups(k1h: Kline[], dir4h: (Direction | null)[], minVolRatio: number): H1Setup[] {
  const setups: H1Setup[] = [];
  if (k1h.length < 25) return setups;

  const vols = k1h.map(k => k.volume);

  for (let i = 20; i < k1h.length; i++) {
    const avgVol = sma(vols, 20, i);
    if (!avgVol || avgVol <= 0) continue;
    const volRatio = k1h[i].volume / avgVol;
    if (volRatio < minVolRatio) continue;

    // Need 4H direction at roughly the same time
    // 1H bar i corresponds to approximately 4H bar floor(i / 4)
    const h4Idx = Math.floor(i / 4);
    if (h4Idx >= dir4h.length) continue;
    const dir = dir4h[h4Idx];
    if (!dir || dir === "FLAT") continue;

    // Volume spike must agree with 4H direction
    const candleDirection: Direction = k1h[i].close > k1h[i].open ? "LONG" : "SHORT";
    if (candleDirection !== dir) continue;

    setups.push({
      idx: i, direction: dir, volRatio,
      h1Close: k1h[i].close, h1High: k1h[i].high, h1Low: k1h[i].low,
    });
  }
  return setups;
}

// ══════════════════════════════════════════════════════════════
// Layer 3+4: 15m Entry + Session Filter
// ══════════════════════════════════════════════════════════════

interface EntrySignal {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  idx15m: number;
  volRatio: number;
  adx4h: number;
  session: string;
}

function getSession(ts: number): string {
  const h = new Date(ts).getUTCHours();
  if (h >= 0 && h < 8) return "ASIA";
  if (h >= 8 && h < 12) return "LDN";
  if (h >= 12 && h < 16) return "LDN-NY";
  if (h >= 16 && h < 21) return "NY";
  return "OFF";
}

function isLdnNyShort(session: string): boolean {
  return session === "LDN-NY"; // skip shorts during overlap
}

function detectEntries(
  k15m: Kline[], setups1h: Map<number, H1Setup>, dir4h: (Direction | null)[],
  cooldownBars: number, maxBarsAfterSetup: number,
): EntrySignal[] {
  const signals: EntrySignal[] = [];
  const closes15m = k15m.map(k => k.close);

  let lastSignalIdx = -Infinity;
  let pendingConfirm: { setup: H1Setup; barIdx: number } | null = null;

  for (let i = 50; i < k15m.length; i++) {
    const bar = k15m[i];

    // Handle pending next-bar confirmation
    if (pendingConfirm && pendingConfirm.barIdx === i - 1) {
      const prev = k15m[pendingConfirm.barIdx];
      const setup = pendingConfirm.setup;
      pendingConfirm = null;

      // Confirmation: close must agree with direction
      const confirmed = setup.direction === "LONG"
        ? bar.close > prev.open && bar.close > bar.open
        : bar.close < prev.open && bar.close < bar.open;

      if (confirmed && i - lastSignalIdx >= cooldownBars) {
        const sig = buildEntry(bar, setup, k15m, i, closes15m);
        if (sig) { signals.push(sig); lastSignalIdx = i; }
      }
      continue;
    }

    // Find if any 1H setup maps to this 15m bar
    // 1H setup at index j maps to 15m bars [j*4, j*4+3]
    const h1Idx = Math.floor(i / 4);
    const setup = setups1h.get(h1Idx);
    if (!setup) continue;

    // Check session filter
    const session = getSession(bar.closeTime);
    if (setup.direction === "SHORT" && isLdnNyShort(session)) continue;

    // Check if setup is still fresh
    const barsSinceSetup = i - h1Idx * 4;
    if (barsSinceSetup > maxBarsAfterSetup) continue;

    // Initiate next-bar confirmation
    pendingConfirm = { setup, barIdx: i };
  }
  return signals;
}

function buildEntry(
  bar: Kline, setup: H1Setup, k15m: Kline[], idx: number, closes15m: number[],
): EntrySignal | null {
  const atr = computeATR(k15m, idx, 14);
  if (!atr) return null;

  const isLong = setup.direction === "LONG";
  const buffer = atr * 0.25;
  const entry = bar.close;
  const sl = isLong ? bar.low - buffer : bar.high + buffer;
  const sd = Math.abs(entry - sl);
  const sp = sd / entry;

  if (sp < 0.001 || sp > 0.03) return null;

  // TP: 2R for this strategy (higher conviction = higher target)
  const tp = isLong ? entry + 2 * sd : entry - 2 * sd;

  return {
    type: setup.direction as "LONG" | "SHORT", entryPrice: entry, slPrice: sl, tpPrice: tp,
    signalTime: bar.closeTime, idx15m: idx,
    volRatio: setup.volRatio, adx4h: 0, session: getSession(bar.closeTime),
  };
}

// ══════════════════════════════════════════════════════════════
// Trade Simulation with Trailing Stop
// ══════════════════════════════════════════════════════════════

interface TradeResult {
  coin: string; type: string; entryPrice: number; exitPrice: number;
  exitReason: string; pnlUsd: number; rMultiple: number;
  mfeR: number; maeR: number; barsHeld: number;
  feesPaid: number; fundingPaid: number;
  volRatio: number; session: string;
}

function simTrade(
  coin: string, sig: EntrySignal, k15m: Kline[], startIdx: number, balance: number,
): TradeResult | null {
  if (balance <= 0) return null;

  const entry = sig.entryPrice * (1 + (sig.type === "LONG" ? SLIPPAGE_PCT : -SLIPPAGE_PCT));
  const initialSl = sig.slPrice;
  const isLong = sig.type === "LONG";
  const sd = Math.abs(sig.entryPrice - initialSl);
  if (sd <= 0) return null;

  const riskUsd = balance * RISK_PCT;
  let sizeCoin = riskUsd / sd;
  if (sizeCoin * entry > balance * 0.5 * LEV) sizeCoin = balance * 0.5 * LEV / entry;

  let effectiveSl = initialSl;
  let exitPrice = 0, exitReason = "";
  let mfeR = 0, maeR = 0;
  let fees = sizeCoin * entry * TAKER_FEE_PCT;
  let funding = 0, bars = 0;

  // Trailing stop state
  let trailArmed1R = false; // breakeven at +1R
  let trailArmed1_5R = false; // lock +0.5R at +1.5R
  let trailArmed2R = false; // lock +1R at +2R
  let breakevenBar = -1;

  for (let i = startIdx + 1; i < k15m.length; i++) {
    const bar = k15m[i]; bars++;
    if (bars % 32 === 0) funding += sizeCoin * entry * FUNDING_8H_PCT;

    if (isLong) {
      const mae = (entry - bar.low) / sd; if (mae > maeR) maeR = mae;
      const mfe = (bar.high - entry) / sd; if (mfe > mfeR) mfeR = mfe;

      // Trailing stop logic
      if (!trailArmed1R && mfeR >= 1.0) {
        trailArmed1R = true;
        effectiveSl = entry; // breakeven
        breakevenBar = bars;
      }
      if (trailArmed1R && !trailArmed1_5R && mfeR >= 1.5) {
        trailArmed1_5R = true;
        effectiveSl = entry + 0.5 * sd; // lock +0.5R
      }
      if (trailArmed1_5R && !trailArmed2R && mfeR >= 2.0) {
        trailArmed2R = true;
        effectiveSl = entry + 1.0 * sd; // lock +1R
      }

      // Skip exit check on breakeven-armed bar
      if (trailArmed1R && bars === breakevenBar) continue;

      // Check SL first (conservative)
      if (bar.low <= effectiveSl) {
        exitPrice = effectiveSl * (1 - SLIPPAGE_PCT);
        exitReason = effectiveSl > initialSl ? "Trailing Stop" :
                     effectiveSl === entry ? "Breakeven" : "Stop Loss";
        break;
      }
      // Check TP
      if (bar.high >= sig.tpPrice) {
        exitPrice = sig.tpPrice;
        exitReason = "Take Profit";
        break;
      }
    } else {
      // SHORT
      const mae = (bar.high - entry) / sd; if (mae > maeR) maeR = mae;
      const mfe = (entry - bar.low) / sd; if (mfe > mfeR) mfeR = mfe;

      if (!trailArmed1R && mfeR >= 1.0) {
        trailArmed1R = true; effectiveSl = entry; breakevenBar = bars;
      }
      if (trailArmed1R && !trailArmed1_5R && mfeR >= 1.5) {
        trailArmed1_5R = true; effectiveSl = entry - 0.5 * sd;
      }
      if (trailArmed1_5R && !trailArmed2R && mfeR >= 2.0) {
        trailArmed2R = true; effectiveSl = entry - 1.0 * sd;
      }

      if (trailArmed1R && bars === breakevenBar) continue;

      if (bar.high >= effectiveSl) {
        exitPrice = effectiveSl * (1 + SLIPPAGE_PCT);
        exitReason = effectiveSl < initialSl ? "Trailing Stop" :
                     effectiveSl === entry ? "Breakeven" : "Stop Loss";
        break;
      }
      if (bar.low <= sig.tpPrice) {
        exitPrice = sig.tpPrice; exitReason = "Take Profit"; break;
      }
    }

    if (bars >= 64) { // 16h max hold
      exitPrice = bar.close * (1 + (isLong ? -SLIPPAGE_PCT : SLIPPAGE_PCT));
      exitReason = "Max Hold"; break;
    }
  }

  if (!exitPrice) { exitPrice = k15m[k15m.length - 1].close; exitReason = "End of Data"; }

  fees += sizeCoin * exitPrice * TAKER_FEE_PCT;
  const side = isLong ? 1 : -1;
  const grossPnl = (exitPrice - entry) * sizeCoin * side;
  const pnlUsd = grossPnl - fees - funding;
  const rMultiple = riskUsd > 0 ? pnlUsd / riskUsd : 0;

  return {
    coin, type: sig.type, entryPrice: sig.entryPrice,
    exitPrice: +exitPrice.toPrecision(8), exitReason,
    pnlUsd: +pnlUsd.toFixed(4), rMultiple: +rMultiple.toFixed(3),
    mfeR: +mfeR.toFixed(3), maeR: +maeR.toFixed(3),
    barsHeld: bars, feesPaid: +fees.toFixed(4), fundingPaid: +funding.toFixed(4),
    volRatio: +sig.volRatio.toFixed(1), session: sig.session,
  };
}

// ══════════════════════════════════════════════════════════════
// Scenario runner
// ══════════════════════════════════════════════════════════════

interface ScenarioResult {
  label: string;
  trades: number; wins: number; wr: number;
  pnl: number; balance: number; pf: number; avgR: number;
  maxDd: number; avgMfe: number; avgMae: number;
  totalFees: number; totalFunding: number;
  allTrades: TradeResult[];
}

function runScenario(
  pairData: Record<string, { k15m: Kline[]; k4h: Kline[] }>,
  minVolRatio: number, cooldownBars: number, maxBarsAfterSetup: number,
  label: string,
): ScenarioResult {
  const allSignals: Array<{ coin: string; sig: EntrySignal; k15m: Kline[] }> = [];

  for (const [coin, { k15m, k4h }] of Object.entries(pairData)) {
    const dir4h = compute4hDirection(k4h);
    const k1h = aggregateTo1h(k15m);
    const setups1h = detect1hSetups(k1h, dir4h, minVolRatio);

    // Build lookup map: h1 index → setup
    const setupMap = new Map<number, H1Setup>();
    for (const s of setups1h) setupMap.set(s.idx, s);

    const entries = detectEntries(k15m, setupMap, dir4h, cooldownBars, maxBarsAfterSetup);
    for (const sig of entries) allSignals.push({ coin, sig, k15m });
  }

  // Sort by signal time
  allSignals.sort((a, b) => a.sig.signalTime - b.sig.signalTime);

  let balance = START_BALANCE, peak = START_BALANCE, maxDd = 0;
  const trades: TradeResult[] = [];
  let haltedAt = -1;

  for (const { coin, sig, k15m } of allSignals) {
    if (balance <= 0) { if (haltedAt < 0) haltedAt = trades.length; continue; }
    const r = simTrade(coin, sig, k15m, sig.idx15m, balance);
    if (!r) continue;
    trades.push(r);
    balance += r.pnlUsd;
    if (balance > peak) peak = balance;
    if (balance < 0) balance = 0;
    const dd = peak > 0 ? (peak - balance) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const wins = trades.filter(t => t.pnlUsd > 0);
  const losers = trades.filter(t => t.pnlUsd <= 0);
  const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const gl = Math.abs(losers.reduce((s, t) => s + t.pnlUsd, 0));

  return {
    label, trades: trades.length, wins: wins.length,
    wr: trades.length > 0 ? +(wins.length / trades.length * 100).toFixed(1) : 0,
    pnl: +trades.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2),
    balance: +balance.toFixed(2),
    pf: gl > 0 ? +(gw / gl).toFixed(2) : 0,
    avgR: trades.length > 0 ? +(trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length).toFixed(3) : 0,
    maxDd: +(maxDd * 100).toFixed(1),
    avgMfe: trades.length > 0 ? +(trades.reduce((s, t) => s + t.mfeR, 0) / trades.length).toFixed(3) : 0,
    avgMae: trades.length > 0 ? +(trades.reduce((s, t) => s + t.maeR, 0) / trades.length).toFixed(3) : 0,
    totalFees: +trades.reduce((s, t) => s + t.feesPaid, 0).toFixed(2),
    totalFunding: +trades.reduce((s, t) => s + t.fundingPaid, 0).toFixed(2),
    allTrades: trades,
  };
}

function printResult(r: ScenarioResult) {
  console.log(`  Trades:        ${r.trades}${r.trades > 0 ? ` (halted at #${r.trades})` : ""}`);
  console.log(`  Winners:       ${r.wins} (${r.wr}%)`);
  console.log(`  PnL:           $${r.pnl}`);
  console.log(`  Final balance: $${r.balance}`);
  console.log(`  Profit Factor: ${r.pf}`);
  console.log(`  Avg R:         ${r.avgR}R`);
  console.log(`  Max DD:        ${r.maxDd}%`);
  console.log(`  Avg MFE:       ${r.avgMfe}R | Avg MAE: ${r.avgMae}R`);
  console.log(`  Fees: $${r.totalFees} | Funding: $${r.totalFunding}`);
  if (r.allTrades.length > 0) {
    const reasons: Record<string, number> = {};
    for (const t of r.allTrades) reasons[t.exitReason] = (reasons[t.exitReason] || 0) + 1;
    console.log(`  Exits: ${Object.entries(reasons).map(([k, v]) => `${k}(${v})`).join(" · ")}`);
  }
}

// ══════════════════════════════════════════════════════════════
// Main
// ══════════════════════════════════════════════════════════════

async function main() {
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  MULTI-TIMEFRAME CONFLUENCE STRATEGY — Backtest");
  console.log("  4H direction · 1H volume spike · 15m entry · trailing stop");
  console.log("  Fees: 0.04%×2 · Funding: 0.01%/8h · Slippage: 0.02%");
  console.log("═══════════════════════════════════════════════════════════════\n");

  // Fetch data
  console.log("Fetching data...");
  const pairData: Record<string, { k15m: Kline[]; k4h: Kline[] }> = {};
  for (const coin of PAIRS) {
    try {
      const k15m = await fetchKlines(coin, "15m", 8640);
      const k4h = await fetchKlines(coin, "4h", 900);
      pairData[coin] = { k15m, k4h };
      process.stdout.write(`${coin}(15m:${k15m.length} 4h:${k4h.length}) `);
      await new Promise(r => setTimeout(r, 150));
    } catch (e: any) { console.log(`${coin}:ERR`); }
  }
  console.log("\n");

  // ═══ TEST 1: Volume spike threshold sweep ═══
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  1. VOLUME SPIKE THRESHOLD SWEEP");
  console.log("═══════════════════════════════════════════════════════════════\n");

  for (const vol of [2.0, 2.5, 3.0, 3.5, 4.0, 5.0]) {
    const r = runScenario(pairData, vol, 12, 16, `vol>${vol}`);
    console.log(`  Vol>${vol}x: ${r.trades.toString().padStart(4)} trades  WR ${r.wr.toFixed(1).padStart(5)}%  PF ${r.pf.toFixed(2).padStart(5)}  AvgR ${r.avgR.toFixed(3).padStart(6)}  PnL $${r.pnl.toFixed(2).padStart(8)}  Fees $${r.totalFees.toFixed(0).padStart(5)}`);
  }

  // ═══ TEST 2: Cooldown sweep ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  2. COOLDOWN SWEEP (best vol threshold)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  for (const cd of [6, 12, 24, 48]) {
    const r = runScenario(pairData, 3.0, cd, 16, `cd=${cd}`);
    console.log(`  CD=${cd.toString().padStart(2)}: ${r.trades.toString().padStart(4)} trades  WR ${r.wr.toFixed(1).padStart(5)}%  PF ${r.pf.toFixed(2).padStart(5)}  AvgR ${r.avgR.toFixed(3).padStart(6)}  PnL $${r.pnl.toFixed(2).padStart(8)}`);
  }

  // ═══ TEST 3: Walk-forward (60d train / 30d test) ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  3. WALK-FORWARD (60d train / 30d test)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const TRAIN_15M = 5760, TEST_15M = 2880;
  const TRAIN_4H = 360, TEST_4H = 180;
  const trainD: Record<string, { k15m: Kline[]; k4h: Kline[] }> = {};
  const testD: Record<string, { k15m: Kline[]; k4h: Kline[] }> = {};

  for (const [c, { k15m, k4h }] of Object.entries(pairData)) {
    trainD[c] = { k15m: k15m.slice(0, TRAIN_15M), k4h: k4h.slice(0, TRAIN_4H) };
    testD[c] = { k15m: k15m.slice(TRAIN_15M), k4h: k4h.slice(TRAIN_4H) };
  }

  for (const vol of [2.5, 3.0, 3.5]) {
    const train = runScenario(trainD, vol, 12, 16, `train vol>${vol}`);
    const test = runScenario(testD, vol, 12, 16, `test vol>${vol}`);
    console.log(`  Vol>${vol}x:`);
    console.log(`    Train (60d): ${train.trades} trades  WR ${train.wr}%  PF ${train.pf}  AvgR ${train.avgR}  PnL $${train.pnl}`);
    console.log(`    Test  (30d): ${test.trades} trades  WR ${test.wr}%  PF ${test.pf}  AvgR ${test.avgR}  PnL $${test.pnl}`);
  }

  // ═══ TEST 4: Best config detailed breakdown ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  4. BEST CONFIG — Detailed Breakdown");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const best = runScenario(pairData, 3.0, 12, 16, "best");
  console.log(`  Config: Vol>3x, CD=12, maxBars=16, TP=2R, trailing stop`);
  printResult(best);

  // Per-pair breakdown
  if (best.allTrades.length > 0) {
    console.log("\n  By Pair:");
    const byPair: Record<string, { count: number; pnl: number; wins: number }> = {};
    for (const t of best.allTrades) {
      if (!byPair[t.coin]) byPair[t.coin] = { count: 0, pnl: 0, wins: 0 };
      byPair[t.coin].count++;
      byPair[t.coin].pnl += t.pnlUsd;
      if (t.pnlUsd > 0) byPair[t.coin].wins++;
    }
    const sorted = Object.entries(byPair).sort((a, b) => b[1].pnl - a[1].pnl);
    for (const [c, s] of sorted) {
      console.log(`    ${c.padEnd(10)} ${s.count.toString().padStart(3)} trades  WR ${((s.wins / s.count) * 100).toFixed(0).padStart(3)}%  PnL $${s.pnl.toFixed(2).padStart(8)}`);
    }

    // By direction
    console.log("\n  By Direction:");
    const longs = best.allTrades.filter(t => t.type === "LONG");
    const shorts = best.allTrades.filter(t => t.type === "SHORT");
    for (const [dir, trades] of [["LONG", longs], ["SHORT", shorts]] as const) {
      const w = trades.filter(t => t.pnlUsd > 0).length;
      const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
      console.log(`    ${dir}: ${trades.length} trades  WR ${(w / (trades.length || 1) * 100).toFixed(1)}%  PnL $${pnl.toFixed(2)}`);
    }

    // By session
    console.log("\n  By Session:");
    const bySession: Record<string, { count: number; pnl: number; wins: number }> = {};
    for (const t of best.allTrades) {
      if (!bySession[t.session]) bySession[t.session] = { count: 0, pnl: 0, wins: 0 };
      bySession[t.session].count++;
      bySession[t.session].pnl += t.pnlUsd;
      if (t.pnlUsd > 0) bySession[t.session].wins++;
    }
    for (const [s, d] of Object.entries(bySession).sort((a, b) => b[1].pnl - a[1].pnl)) {
      console.log(`    ${s.padEnd(8)} ${d.count.toString().padStart(3)} trades  WR ${((d.wins / d.count) * 100).toFixed(0).padStart(3)}%  PnL $${d.pnl.toFixed(2).padStart(8)}`);
    }

    // By volume ratio bucket
    console.log("\n  By Vol Ratio:");
    const byVol: Record<string, { count: number; pnl: number; wins: number }> = {};
    for (const t of best.allTrades) {
      const bucket = t.volRatio < 3 ? "<3x" : t.volRatio < 5 ? "3-5x" : t.volRatio < 8 ? "5-8x" : "8x+";
      if (!byVol[bucket]) byVol[bucket] = { count: 0, pnl: 0, wins: 0 };
      byVol[bucket].count++;
      byVol[bucket].pnl += t.pnlUsd;
      if (t.pnlUsd > 0) byVol[bucket].wins++;
    }
    for (const [b, d] of Object.entries(byVol)) {
      console.log(`    ${b.padEnd(5)} ${d.count.toString().padStart(3)} trades  WR ${((d.wins / d.count) * 100).toFixed(0).padStart(3)}%  PnL $${d.pnl.toFixed(2).padStart(8)}`);
    }
  }

  // ═══ VERDICT ═══
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log(`  VERDICT: ${best.pnl > 0 ? "✅ PROFITABLE" : "❌ UNPROFITABLE"} — ${best.trades} trades | PF ${best.pf} | AvgR ${best.avgR} | PnL $${best.pnl}`);
  console.log("═══════════════════════════════════════════════════════════════\n");
}

main().catch(console.error);
