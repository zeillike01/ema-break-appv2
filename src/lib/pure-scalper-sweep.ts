/**
 * PURE SCALPER CONFIG SWEEP — find profitable parameters.
 *
 * Tests combinations of:
 *   TP:         1R / 1.5R / 2R
 *   Filters:    basic / +volume / +session / +volume+session
 *   Cooldown:   1h / 2h / 3h
 *   Risk:       0.5% / 1% / 2%
 *
 * Usage: bun run src/lib/pure-scalper-sweep.ts
 */
import * as fs from "fs";
import * as path from "path";

const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "ARB"];
const STARTING_CAPITAL = 150;

const FEE_BPS: Record<string, number> = {
  SOL: 18, ADA: 20, PEPE: 24, OP: 20,
  NEAR: 20, INJ: 22, DOGE: 24, ARB: 24,
};

interface Bar {
  time: number; openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

interface Config {
  name: string;
  tpR: number;
  riskPct: number;
  cooldownMs: number;
  volumeFilter: boolean;    // require volume > 1.5x SMA20
  sessionFilter: boolean;   // London + NY only
  adxFilter: boolean;       // ADX 15-45
}

const CONFIGS: Config[] = [
  { name: "baseline-1R",        tpR: 1,   riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: false, sessionFilter: false, adxFilter: false },
  { name: "baseline-1.5R",      tpR: 1.5, riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: false, sessionFilter: false, adxFilter: false },
  { name: "baseline-2R",        tpR: 2,   riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: false, sessionFilter: false, adxFilter: false },
  { name: "vol-1.5R",           tpR: 1.5, riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: true,  sessionFilter: false, adxFilter: false },
  { name: "session-1.5R",       tpR: 1.5, riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: false, sessionFilter: true,  adxFilter: false },
  { name: "vol+session-1.5R",   tpR: 1.5, riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: true,  sessionFilter: true,  adxFilter: false },
  { name: "vol+session+adx-1.5R", tpR: 1.5, riskPct: 0.005, cooldownMs: 3600000, volumeFilter: true, sessionFilter: true, adxFilter: true },
  { name: "vol+session-2R",     tpR: 2,   riskPct: 0.005, cooldownMs: 3600000,  volumeFilter: true,  sessionFilter: true,  adxFilter: false },
  { name: "vol+session-2R-2h",  tpR: 2,   riskPct: 0.005, cooldownMs: 7200000,  volumeFilter: true,  sessionFilter: true,  adxFilter: false },
  { name: "vol+session-2R-3h",  tpR: 2,   riskPct: 0.005, cooldownMs: 10800000, volumeFilter: true,  sessionFilter: true,  adxFilter: false },
  { name: "vol+session-1.5R-2h", tpR: 1.5, riskPct: 0.005, cooldownMs: 7200000, volumeFilter: true,  sessionFilter: true,  adxFilter: false },
  { name: "vol+session-1R-2h",  tpR: 1,   riskPct: 0.005, cooldownMs: 7200000,  volumeFilter: true,  sessionFilter: true,  adxFilter: false },
  // Higher risk configs
  { name: "vol+session-1.5R-1pct", tpR: 1.5, riskPct: 0.01, cooldownMs: 3600000, volumeFilter: true, sessionFilter: true, adxFilter: false },
  { name: "vol+session-2R-2pct",   tpR: 2,   riskPct: 0.02, cooldownMs: 7200000, volumeFilter: true, sessionFilter: true, adxFilter: false },
];

// ── Load data ──
function loadBars(pair: string, tf: "Min1" | "Min5" | "Min15"): Bar[] {
  const fp = path.join("/tmp", `cand-${pair}-${tf}.json`);
  if (!fs.existsSync(fp)) return [];
  const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
  if (!raw.time || !Array.isArray(raw.time)) return [];
  const isSeconds = tf === "Min15" && raw.time[0] < 1e12;
  return raw.time.map((t: number, i: number) => {
    const ms = isSeconds ? t * 1000 : t;
    return {
      time: ms, openTime: ms,
      closeTime: ms + (tf === "Min1" ? 60000 : tf === "Min5" ? 300000 : 900000),
      open: raw.open[i], high: raw.high[i],
      low: raw.low[i], close: raw.close[i],
      volume: raw.vol[i],
    };
  });
}

function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const mult = 2 / (period + 1);
  let r = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) r = (values[i] - r) * mult + r;
  return r;
}

function sma(values: number[], period: number): number {
  if (values.length < period) return NaN;
  return values.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function adx(k5: Bar[], period: number): number {
  if (k5.length < period + 2) return NaN;
  const dms: { plus: number; minus: number; tr: number }[] = [];
  for (let i = 1; i < k5.length; i++) {
    const high = k5[i].high, low = k5[i].low;
    const prevHigh = k5[i-1].high, prevLow = k5[i-1].low, prevClose = k5[i-1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    const plusDM = high - prevHigh > prevLow - low ? Math.max(high - prevHigh, 0) : 0;
    const minusDM = prevLow - low > high - prevHigh ? Math.max(prevLow - low, 0) : 0;
    dms.push({ plus: plusDM, minus: minusDM, tr });
  }
  if (dms.length < period) return NaN;
  let smoothTR = dms.slice(0, period).reduce((s, d) => s + d.tr, 0);
  let smoothPlus = dms.slice(0, period).reduce((s, d) => s + d.plus, 0);
  let smoothMinus = dms.slice(0, period).reduce((s, d) => s + d.minus, 0);
  const dxArr: number[] = [];
  for (let i = period; i < dms.length; i++) {
    smoothTR = smoothTR - smoothTR / period + dms[i].tr;
    smoothPlus = smoothPlus - smoothPlus / period + dms[i].plus;
    smoothMinus = smoothMinus - smoothMinus / period + dms[i].minus;
    const diP = smoothPlus / smoothTR * 100;
    const diM = smoothMinus / smoothTR * 100;
    dxArr.push(Math.abs(diP - diM) / (diP + diM + 1e-10) * 100);
  }
  return sma(dxArr, period);
}

function isLondonOrNY(ts: number): boolean {
  const h = new Date(ts).getUTCHours();
  return (h >= 7 && h < 12) || (h >= 17 && h < 21);
}

// ── Signal detection with optional filters ──
function detectSignal(
  k5: Bar[], k15: Bar[], idx5: number, cfg: Config,
): { type: "LONG" | "SHORT"; entry: number; sl: number; tp: number; time: number } | null {
  if (idx5 < 30) return null;

  const c15 = k15.map(b => b.close);
  const ema50_15 = ema(c15, 50);
  if (isNaN(ema50_15)) return null;
  const lastPrice15 = c15[c15.length - 1];
  const trendUp = lastPrice15 > ema50_15;
  const trendDown = lastPrice15 < ema50_15;
  if (!trendUp && !trendDown) return null;

  const c5 = k5.slice(0, idx5 + 1).map(b => b.close);
  const ema8_5 = ema(c5, 8);
  const ema21_5 = ema(c5, 21);
  if (isNaN(ema8_5) || isNaN(ema21_5)) return null;

  const last = k5[idx5];
  const lookback = k5.slice(Math.max(0, idx5 - 4), idx5 + 1);

  // Volume filter
  if (cfg.volumeFilter) {
    const vols = k5.slice(Math.max(0, idx5 - 20), idx5 + 1).map(b => b.volume);
    const volSma = sma(vols, 20);
    if (!isNaN(volSma) && last.volume < volSma * 1.5) return null;
  }

  // Session filter
  if (cfg.sessionFilter && !isLondonOrNY(last.closeTime)) return null;

  // ADX filter
  if (cfg.adxFilter) {
    const adxVal = adx(k5.slice(0, idx5 + 1), 14);
    if (isNaN(adxVal) || adxVal < 15 || adxVal > 45) return null;
  }

  // EMA zone touch
  const zoneHigh = Math.max(ema8_5, ema21_5) * 1.001;
  const zoneLow = Math.min(ema8_5, ema21_5) * 0.999;
  if (!lookback.some(b => b.low <= zoneHigh && b.high >= zoneLow)) return null;

  if (trendUp) {
    if (last.close <= last.open) return null;
    if (last.close < ema8_5 * 0.998) return null;
    const range = last.high - last.low;
    if (range <= 0) return null;
    if ((last.close - last.low) / range < 0.5) return null;
    const recentLow = Math.min(...lookback.map(b => b.low));
    const sl = recentLow - last.close * 0.0005;
    const stopDist = last.close - sl;
    const stopPct = stopDist / last.close;
    if (stopPct < 0.001 || stopPct > 0.012) return null;
    return { type: "LONG", entry: last.close, sl, tp: last.close + stopDist * cfg.tpR, time: last.closeTime };
  } else {
    if (last.close >= last.open) return null;
    if (last.close > ema8_5 * 1.002) return null;
    const range = last.high - last.low;
    if (range <= 0) return null;
    if ((last.close - last.low) / range > 0.5) return null;
    const recentHigh = Math.max(...lookback.map(b => b.high));
    const sl = recentHigh + last.close * 0.0005;
    const stopDist = sl - last.close;
    const stopPct = stopDist / last.close;
    if (stopPct < 0.001 || stopPct > 0.012) return null;
    return { type: "SHORT", entry: last.close, sl, tp: last.close - stopDist * cfg.tpR, time: last.closeTime };
  }
}

// ── Backtest ──
function backtest(pair: string, cfg: Config) {
  const k1 = loadBars(pair, "Min1");
  const k5 = loadBars(pair, "Min5");
  const k15 = loadBars(pair, "Min15");
  if (!k1.length || !k5.length || !k15.length) return { trades: [], balance: STARTING_CAPITAL };

  const startMs = k1[0].time;
  const k15f = k15.filter(b => b.time >= startMs - 900000);

  let balance = STARTING_CAPITAL;
  const trades: { side: string; pnlUsd: number; feesUsd: number; result: string; entryTime: number }[] = [];
  let current: any = null;
  let lastCloseTime = 0;
  let lastSignalBarTime = 0;
  const feeBps = FEE_BPS[pair] || 20;
  let fiveMinIdx = 0;

  for (let i = 0; i < k1.length; i++) {
    const bar = k1[i];
    while (fiveMinIdx < k5.length - 1 && k5[fiveMinIdx + 1].openTime <= bar.time) fiveMinIdx++;

    const k15Window = k15f.filter(b => b.closeTime <= bar.time).slice(-55);

    if (current) {
      let closed = false;
      if (current.side === "LONG") {
        if (bar.low <= current.sl) { current.exitPrice = current.sl; current.result = "LOSS"; closed = true; }
        else if (bar.high >= current.tp) { current.exitPrice = current.tp; current.result = "WIN"; closed = true; }
      } else {
        if (bar.high >= current.sl) { current.exitPrice = current.sl; current.result = "LOSS"; closed = true; }
        else if (bar.low <= current.tp) { current.exitPrice = current.tp; current.result = "WIN"; closed = true; }
      }
      if (closed) {
        current.exitTime = bar.time;
        const stopDist = current.side === "LONG" ? current.entry - current.sl : current.sl - current.entry;
        const riskUsd = balance * cfg.riskPct;
        current.pnlUsd = current.result === "WIN" ? riskUsd * cfg.tpR : -riskUsd;
        const notional = riskUsd / (stopDist / current.entry);
        const feeUsd = notional * feeBps / 10000;
        current.feesUsd = feeUsd;
        current.pnlUsd -= feeUsd;
        balance += current.pnlUsd;
        trades.push({ ...current });
        lastCloseTime = current.exitTime;
        current = null;
      }
    }

    if (!current && bar.time - lastCloseTime >= cfg.cooldownMs) {
      const prev5 = fiveMinIdx > 0 ? k5[fiveMinIdx - 1] : null;
      if (prev5 && prev5.closeTime === bar.time && prev5.time !== lastSignalBarTime) {
        const sig = detectSignal(k5, k15Window, fiveMinIdx - 1, cfg);
        if (sig) {
          lastSignalBarTime = prev5.time;
          const stopDist = sig.type === "LONG" ? sig.entry - sig.sl : sig.sl - sig.entry;
          const slipEntry = sig.type === "LONG"
            ? sig.entry * (1 + feeBps / 20000)
            : sig.entry * (1 - feeBps / 20000);
          current = {
            side: sig.type, entry: slipEntry, sl: sig.sl,
            tp: sig.type === "LONG" ? slipEntry + stopDist * cfg.tpR : slipEntry - stopDist * cfg.tpR,
            entryTime: bar.time,
          };
        }
      }
    }
  }

  if (current) {
    const lastBar = k1[k1.length - 1];
    current.exitPrice = lastBar.close;
    current.exitTime = lastBar.time;
    current.result = "FORCE";
    const stopDist = current.side === "LONG" ? current.entry - current.sl : current.sl - current.entry;
    const riskUsd = balance * cfg.riskPct;
    const fav = current.side === "LONG"
      ? (current.exitPrice - current.entry) / stopDist
      : (current.entry - current.exitPrice) / stopDist;
    current.pnlUsd = riskUsd * fav;
    const notional = riskUsd / (stopDist / current.entry);
    current.feesUsd = notional * feeBps / 10000;
    current.pnlUsd -= current.feesUsd;
    balance += current.pnlUsd;
    trades.push({ ...current });
  }

  return { trades, balance };
}

// ── Run sweep ──
console.log("╔════════════════════════════════════════════════════════╗");
console.log("║   PURE SCALPER CONFIG SWEEP — 30 DAYS                ║");
console.log("╚════════════════════════════════════════════════════════╝\n");

const results: { cfg: string; totalPnl: number; trades: number; wr: string; pf: string }[] = [];

for (const cfg of CONFIGS) {
  let totalPnl = 0;
  let totalTrades = 0;
  let totalWins = 0;
  let totalGrossProfit = 0;
  let totalGrossLoss = 0;

  for (const pair of PAIRS) {
    const { trades, balance } = backtest(pair, cfg);
    totalPnl += balance - STARTING_CAPITAL;
    totalTrades += trades.length;
    totalWins += trades.filter(t => t.result === "WIN").length;
    totalGrossProfit += trades.filter(t => t.result === "WIN").reduce((s, t) => s + t.pnlUsd, 0);
    totalGrossLoss += Math.abs(trades.filter(t => t.result === "LOSS").reduce((s, t) => s + t.pnlUsd, 0));
  }

  const wr = totalTrades ? (totalWins / totalTrades * 100).toFixed(1) : "0";
  const pf = totalGrossLoss > 0 ? (totalGrossProfit / totalGrossLoss).toFixed(2) : "∞";
  const emoji = totalPnl > 0 ? "🟢" : totalPnl > -100 ? "🟡" : "🔴";

  results.push({ cfg: cfg.name, totalPnl, trades: totalTrades, wr, pf });
  console.log(`${emoji} ${cfg.name.padEnd(30)} ${String(totalTrades).padStart(5)}t  ${wr.padStart(5)}% WR  PF=${pf.padStart(5)}  PnL=$${totalPnl.toFixed(2).padStart(8)}`);
}

// Sort by PnL
results.sort((a, b) => b.totalPnl - a.totalPnl);

console.log("\n═══ TOP 5 CONFIGURATIONS ═══");
for (const r of results.slice(0, 5)) {
  const emoji = r.totalPnl > 0 ? "🟢" : "🟡";
  console.log(`${emoji} ${r.cfg.padEnd(30)} ${r.trades}t  ${r.wr}% WR  PF=${r.pf}  PnL=$${r.totalPnl.toFixed(2)}`);
}

console.log("\n═══ BOTTOM 3 ═══");
for (const r of results.slice(-3)) {
  console.log(`🔴 ${r.cfg.padEnd(30)} ${r.trades}t  ${r.wr}% WR  PF=${r.pf}  PnL=$${r.totalPnl.toFixed(2)}`);
}
