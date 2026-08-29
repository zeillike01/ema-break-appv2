/**
 * Comparison: 5m (LB 60) vs 15m (LB 20) — same 5h lookback window
 *
 * Isolates timeframe as the only variable. Both use:
 * - Same 5-hour lookback (60×5m = 20×15m)
 * - Same fixed rejection check (zone must be entered)
 * - Same cooldown per pair
 * - Same risk/leverage/fee parameters
 * - 90 days of data for meaningful trade count
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;

// ── Strategy constants ──

const FIB_LEVELS = [0.382, 0.5, 0.618];
const ATR_PERIOD = 14;
const SL_BUFFER_ATR_MULT = 0.15;
const MIN_STOP_PCT = 0.003;
const MAX_STOP_PCT = 0.02;
const FIB_ZONE_HALF_WIDTH_PCT = 0.0015;
const MIN_SWING_SIZE_PCT = 0.008;
const RATCHET_STAGES = [
  { triggerR: 1.0, newTpR: 2.0, newSlR: 0.0 },
  { triggerR: 2.0, newTpR: 3.0, newSlR: 1.0 },
];
const INITIAL_TP_R = 1.0;

interface Kline {
  openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

// ── MEXC fetcher ──

const IV: Record<string, string> = { "5m": "Min5", "15m": "Min15", "4h": "Hour4" };
const IV_SEC: Record<string, number> = { "5m": 300, "15m": 900, "4h": 14400 };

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
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

// ── Shared math ──

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function computeATR(klines: Kline[], endIdx: number, period: number): number | null {
  if (endIdx - period < 1) return null;
  let s = 0;
  for (let i = endIdx - period; i < endIdx; i++) {
    s += Math.max(klines[i].high - klines[i].low, Math.abs(klines[i].high - klines[i - 1].close), Math.abs(klines[i].low - klines[i - 1].close));
  }
  return s / period;
}

function get4hMacdDirection(klines4h: Kline[]): "up" | "down" | null {
  if (klines4h.length < 35) return null;
  const closes = klines4h.map(k => k.close);
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const macd = e12.map((v, i) => v - e26[i]);
  const sig = ema(macd.slice(-Math.max(9, macd.length - 26)), 9);
  const hist = macd[macd.length - 1] - sig[sig.length - 1];
  const atr = computeATR(klines4h, klines4h.length - 1, ATR_PERIOD);
  if (atr === null) return null;
  const dz = atr * 0.1;
  if (hist > dz) return "up";
  if (hist < -dz) return "down";
  return null;
}

// ── Generic detector (parameterized by lookback) ──

function findSwing(klines: Kline[], endIdx: number, lookback: number) {
  const start = Math.max(0, endIdx - lookback);
  if (endIdx - start < lookback) return null;
  let hIdx = start, lIdx = start;
  for (let i = start; i < endIdx; i++) {
    if (klines[i].high > klines[hIdx].high) hIdx = i;
    if (klines[i].low < klines[lIdx].low) lIdx = i;
  }
  const sH = klines[hIdx].high, sL = klines[lIdx].low;
  if ((sH - sL) / sL < MIN_SWING_SIZE_PCT) return null;
  return { swingHigh: sH, swingLow: sL, direction: lIdx < hIdx ? "up" as const : "down" as const };
}

function checkFibRejection(bar: Kline, swing: { swingHigh: number; swingLow: number; direction: "up" | "down" }) {
  const range = swing.swingHigh - swing.swingLow;
  if (range <= 0) return null;
  const levelsDeepFirst = [...FIB_LEVELS].sort((a, b) => b - a);
  for (const fib of levelsDeepFirst) {
    if (swing.direction === "up") {
      const lp = swing.swingHigh - range * fib;
      const zLo = lp * (1 - FIB_ZONE_HALF_WIDTH_PCT), zHi = lp * (1 + FIB_ZONE_HALF_WIDTH_PCT);
      if (bar.low <= zHi && bar.low >= zLo && bar.close > lp && bar.close > bar.open && bar.low >= swing.swingLow) {
        return { level: fib, type: "LONG" as const };
      }
    } else {
      const lp = swing.swingLow + range * fib;
      const zLo = lp * (1 - FIB_ZONE_HALF_WIDTH_PCT), zHi = lp * (1 + FIB_ZONE_HALF_WIDTH_PCT);
      if (bar.high >= zLo && bar.high <= zHi && bar.close < lp && bar.close < bar.open && bar.high <= swing.swingHigh) {
        return { level: fib, type: "SHORT" as const };
      }
    }
  }
  return null;
}

interface Signal {
  type: "LONG" | "SHORT"; entryPrice: number; slPrice: number;
  fibLevel: number; signalTime: number; originalRiskDistance: number; idx: number;
}

function detectBatch(klines: Kline[], klines4h: Kline[], lookback: number, cooldown: number): Signal[] {
  const out: Signal[] = [];
  const minBars = lookback + ATR_PERIOD + 1;
  if (klines.length < minBars) return out;
  let lastSig = -Infinity;
  for (let idx = minBars; idx < klines.length; idx++) {
    if (idx - lastSig < cooldown) continue;
    const bar = klines[idx];
    const swing = findSwing(klines, idx, lookback);
    if (!swing) continue;
    const rej = checkFibRejection(bar, swing);
    if (!rej) continue;
    const rel4h = klines4h.filter(k => k.closeTime <= bar.closeTime);
    const dir = get4hMacdDirection(rel4h);
    if (dir === null) continue;
    if (rej.type === "LONG" && dir !== "up") continue;
    if (rej.type === "SHORT" && dir !== "down") continue;
    const atr = computeATR(klines, idx, ATR_PERIOD);
    if (atr === null) continue;
    const buf = atr * SL_BUFFER_ATR_MULT;
    const isL = rej.type === "LONG";
    const sl = isL ? swing.swingLow - buf : swing.swingHigh + buf;
    const ep = bar.close;
    const rd = Math.abs(ep - sl);
    const sp = rd / ep;
    if (sp < MIN_STOP_PCT || sp > MAX_STOP_PCT) continue;
    out.push({ type: rej.type, entryPrice: ep, slPrice: sl, fibLevel: rej.level, signalTime: bar.closeTime, originalRiskDistance: rd, idx });
    lastSig = idx;
  }
  return out;
}

// ── Trade simulator with ratchet ──

interface TradeResult {
  coin: string; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number;
  exitPrice: number; exitTime: number; reason: string; pnlUsd: number;
  mfeR: number; maeR: number; holdBars: number; signalTime: number;
  fibLevel: number; finalStage: number; timeframe: string;
}

function simulateTrade(coin: string, klines: Kline[], sigIdx: number, sig: Signal, tf: string): TradeResult {
  const { entryPrice, slPrice, type, signalTime, fibLevel, originalRiskDistance: rd } = sig;
  const sizeCoin = (START_BALANCE * RISK_PCT) / rd;
  const notional = entryPrice * sizeCoin;
  const margin = notional / LEV;
  let mfeR = 0, maeR = 0, peakR = 0, effSl = slPrice, currentTp = entryPrice + INITIAL_TP_R * rd * (type === "LONG" ? 1 : -1);
  let exitPrice = entryPrice, reason = "timeout", holdBars = 0, finalStage = 0;

  for (let i = sigIdx + 1; i < klines.length; i++) {
    const bar = klines[i]; holdBars++;
    if (rd > 0) {
      const fav = type === "LONG" ? (bar.high - entryPrice) / rd : (entryPrice - bar.low) / rd;
      const adv = type === "LONG" ? (entryPrice - bar.low) / rd : (bar.high - entryPrice) / rd;
      if (fav > mfeR) mfeR = fav; if (adv > maeR) maeR = adv;
    }
    const highR = type === "LONG" ? (bar.high - entryPrice) / rd : (entryPrice - bar.low) / rd;
    peakR = Math.max(peakR, mfeR, highR);
    let applicable = null, stage = 0;
    for (let j = 0; j < RATCHET_STAGES.length; j++) {
      if (peakR >= RATCHET_STAGES[j].triggerR) { applicable = RATCHET_STAGES[j]; stage = j + 1; }
    }
    if (applicable) {
      finalStage = stage;
      const nSl = type === "LONG" ? entryPrice + applicable.newSlR * rd : entryPrice - applicable.newSlR * rd;
      effSl = type === "LONG" ? Math.max(effSl, nSl) : Math.min(effSl, nSl);
      currentTp = type === "LONG" ? entryPrice + applicable.newTpR * rd : entryPrice - applicable.newTpR * rd;
    }
    if (type === "LONG") {
      if (bar.low <= effSl) { exitPrice = effSl; reason = effSl > slPrice ? "BE Stop" : "Stop Loss"; break; }
      if (bar.high >= currentTp) { exitPrice = currentTp; reason = finalStage > 0 ? `Ratchet ${finalStage}R` : "TP"; break; }
    } else {
      if (bar.high >= effSl) { exitPrice = effSl; reason = effSl < slPrice ? "BE Stop" : "Stop Loss"; break; }
      if (bar.low <= currentTp) { exitPrice = currentTp; reason = finalStage > 0 ? `Ratchet ${finalStage}R` : "TP"; break; }
    }
    if (holdBars >= 200) { exitPrice = bar.close; reason = "timeout"; break; }
  }

  const side = type === "LONG" ? 1 : -1;
  const fees = notional * 0.0012;
  const pnl = (exitPrice - entryPrice) * sizeCoin * side - fees;
  return { coin, type, entryPrice, slPrice, exitPrice, exitTime: klines[Math.min(sigIdx + holdBars, klines.length - 1)]?.closeTime ?? 0, reason, pnlUsd: pnl, mfeR, maeR, holdBars, signalTime, fibLevel, finalStage, timeframe: tf };
}

// ── Metrics ──

function printMetrics(trades: TradeResult[], label: string) {
  const closed = trades.filter(t => t.reason !== "timeout");
  const timeouts = trades.filter(t => t.reason === "timeout");
  const wins = closed.filter(t => t.pnlUsd > 0);
  const losses = closed.filter(t => t.pnlUsd <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
  const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = gl > 0 ? gw / gl : Infinity;
  const avgMfe = closed.length ? closed.reduce((s, t) => s + t.mfeR, 0) / closed.length : 0;
  const avgMae = closed.length ? closed.reduce((s, t) => s + t.maeR, 0) / closed.length : 0;
  const avgHold = closed.length ? closed.reduce((s, t) => s + t.holdBars, 0) / closed.length : 0;
  const wr = closed.length ? ((wins.length / closed.length) * 100).toFixed(1) : "N/A";

  console.log(`\n=== ${label} ===`);
  console.log(`Trades: ${trades.length} | Closed: ${closed.length} | Timeouts: ${timeouts.length}`);
  console.log(`PnL: $${totalPnl.toFixed(2)} | WR: ${wr}% (${wins.length}W / ${losses.length}L)`);
  console.log(`PF: ${pf.toFixed(2)} | Avg Win: $${wins.length ? (gw / wins.length).toFixed(2) : "N/A"} | Avg Loss: $${losses.length ? (-gl / losses.length).toFixed(2) : "N/A"}`);
  console.log(`Avg MFE: ${avgMfe.toFixed(2)}R | Avg MAE: ${avgMae.toFixed(2)}R | Avg Hold: ${avgHold.toFixed(0)} bars`);

  const reasons: Record<string, number> = {};
  for (const t of closed) reasons[t.reason] = (reasons[t.reason] || 0) + 1;
  console.log(`Exit reasons: ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(" | ")}`);

  // By fib level
  console.log(`\n  By Fib Level:`);
  for (const fib of FIB_LEVELS) {
    const ft = closed.filter(t => t.fibLevel === fib);
    const fw = ft.filter(t => t.pnlUsd > 0);
    const fp = ft.reduce((s, t) => s + t.pnlUsd, 0);
    console.log(`    ${fib} → ${ft.length}T  WR:${ft.length ? ((fw.length / ft.length) * 100).toFixed(0) : "N/A"}%  PnL:$${fp.toFixed(2)}`);
  }

  // By pair
  const byPair: Record<string, { t: number; w: number; p: number }> = {};
  for (const t of closed) {
    if (!byPair[t.coin]) byPair[t.coin] = { t: 0, w: 0, p: 0 };
    byPair[t.coin].t++; byPair[t.coin].p += t.pnlUsd;
    if (t.pnlUsd > 0) byPair[t.coin].w++;
  }
  console.log(`\n  By Pair:`);
  for (const [p, d] of Object.entries(byPair).sort((a, b) => b[1].p - a[1].p)) {
    console.log(`    ${p.padEnd(10)} ${d.t}T  WR:${((d.w / d.t) * 100).toFixed(0)}%  PnL:$${d.p.toFixed(2)}`);
  }

  // By direction
  const longs = closed.filter(t => t.type === "LONG");
  const shorts = closed.filter(t => t.type === "SHORT");
  console.log(`\n  By Direction:`);
  if (longs.length) console.log(`    LONG   ${longs.length}T  WR:${((longs.filter(t => t.pnlUsd > 0).length / longs.length) * 100).toFixed(0)}%  PnL:$${longs.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  if (shorts.length) console.log(`    SHORT  ${shorts.length}T  WR:${((shorts.filter(t => t.pnlUsd > 0).length / shorts.length) * 100).toFixed(0)}%  PnL:$${shorts.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ── Main ──

const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB", "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE"];

async function main() {
  const BARS_5M = 90 * 24 * 12;  // 90 days
  const BARS_15M = 90 * 24 * 4;  // 90 days
  const BARS_4H = 90 * 6;

  // Configs: [timeframe, lookback, cooldown, bars]
  const configs: [string, number, number, number, string][] = [
    ["5m", 60, 12, BARS_5M, "5m-LB60"],
    ["15m", 20, 4, BARS_15M, "15m-LB20"],
  ];

  console.log(`\nTimeframe Comparison: 5m (LB60) vs 15m (LB20)`);
  console.log(`================================================`);
  console.log(`Both cover 5h lookback window (60×5m = 20×15m)`);
  console.log(`90 days of data | 14 pairs | Fixed rejection check`);
  console.log(`Ratchet: 1R→2R (BE) → 2R→3R (+1R lock)`);
  console.log(`\nFetching data...\n`);

  // Fetch all data upfront with rate-limit delays
  const dataCache: Map<string, { k5m: Kline[]; k15m: Kline[]; k4h: Kline[] }> = new Map();
  for (const pair of PAIRS) {
    try {
      // Stagger: fetch 5m, wait, fetch 15m, wait, fetch 4h
      const k5m = await fetchKlines(pair, "5m", BARS_5M);
      await sleep(500);
      const k15m = await fetchKlines(pair, "15m", BARS_15M);
      await sleep(500);
      const k4h = await fetchKlines(pair, "4h", BARS_4H);
      dataCache.set(pair, { k5m, k15m, k4h });
      console.error(`  ${pair}: ${k5m.length}×5m, ${k15m.length}×15m, ${k4h.length}×4h`);
      await sleep(300);
    } catch (e: any) {
      console.error(`  ${pair}: ERROR ${e.message}`);
      await sleep(1000);
    }
  }

  for (const [tf, lookback, cooldown, bars, label] of configs) {
    console.log(`\n${"═".repeat(60)}`);
    console.log(`Running ${label} (LB=${lookback}, CD=${cooldown})`);
    console.log(`${"═".repeat(60)}`);

    const allTrades: TradeResult[] = [];

    for (const pair of PAIRS) {
      const data = dataCache.get(pair);
      if (!data) continue;
      const klines = tf === "5m" ? data.k5m : data.k15m;
      const signals = detectBatch(klines, data.k4h, lookback, cooldown);
      if (signals.length > 0) console.error(`  ${pair}: ${signals.length} signals`);
      for (const sig of signals) {
        allTrades.push(simulateTrade(pair, klines, sig.idx, sig, tf));
      }
    }

    allTrades.sort((a, b) => a.signalTime - b.signalTime);
    printMetrics(allTrades, label);
  }
}

main().catch(console.error);
