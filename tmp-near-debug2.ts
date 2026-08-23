/** Trace the scanForSignals state machine for NEAR to find the exact bug */
import { calculateEMA, hasBrokenBelowEma, hasBrokenAboveEma, detectPivots, detectSwings, calculateMACD } from "./src/lib/strategy";

function findCompleted4hBar(h4Bars: Array<{ closeTime: number; openTime: number }>, openTime15m: number): number {
  let best = -1;
  for (let idx = 0; idx < h4Bars.length; idx++) {
    if (h4Bars[idx].closeTime < openTime15m) best = idx; else break;
  }
  return best;
}
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";
const STEP: Record<string, number> = { Min15: 900, Hour4: 14400 };

async function fetchK(symbol: string, interval: string, bars: number): Promise<Kline[]> {
  const step = STEP[interval];
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (out.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`);
    const json = await res.json();
    if (!json.success || !json.data?.time?.length) break;
    const d = json.data;
    for (let i = 0; i < d.time.length; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000, quoteVolume: 0, trades: 0, isClosed: true });
    }
    end = start - 1;
    if (d.time.length < 900) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
}

async function main() {
  const [k15, k4h] = await Promise.all([
    fetchK("NEAR_USDT", "Min15", 400),
    fetchK("NEAR_USDT", "Hour4", 200),
  ]);

  const closes15 = k15.map((k) => k.close);
  const ema50 = calculateEMA(closes15, 50);

  const closes4h = k4h.map((k) => k.close);
  const macd4h = calculateMACD(closes4h, 8, 17, 9);

  // Build 4H filter
  const h4Filter: { openTime: number; closeTime: number; allowedLong: boolean; allowedShort: boolean; label: string }[] = [];
  for (let i = 0; i < k4h.length; i++) {
    if (isNaN(macd4h.histogram[i])) continue;
    h4Filter.push({
      openTime: k4h[i].openTime,
      closeTime: k4h[i].closeTime,
      allowedLong: macd4h.histogram[i] > 0,
      allowedShort: macd4h.histogram[i] < 0,
      label: `hist=${macd4h.histogram[i].toFixed(4)}`,
    });
  }

  const pivots = detectPivots(k15, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  let longBreakActive = false;
  let shortBreakActive = false;
  let longBreakIndex = -1;
  let shortBreakIndex = -1;
  let recentHigherLow: any = null;
  let recentLowerHigh: any = null;
  let hlIndex = 0;
  let lhIndex = 0;

  console.log(`=== NEAR 15m state machine (last 60 bars) ===\n`);
  const startBar = Math.max(1, k15.length - 60);
  
  for (let i = 1; i < k15.length; i++) {
    const bar = k15[i];
    const prevShortActive = shortBreakActive;
    const prevLongActive = longBreakActive;
    const prevHL = recentHigherLow;
    const prevLH = recentLowerHigh;

    // Break detection
    if (!longBreakActive && hasBrokenAboveEma(closes15, ema50, i)) {
      longBreakActive = true;
      longBreakIndex = i;
    }
    if (!shortBreakActive && hasBrokenBelowEma(closes15, ema50, i)) {
      shortBreakActive = true;
      shortBreakIndex = i;
    }

    // Reset
    if (longBreakActive && closes15[i] < ema50[i]) {
      longBreakActive = false;
    }
    if (shortBreakActive && closes15[i] > ema50[i]) {
      shortBreakActive = false;
    }

    // HL tracking
    while (hlIndex < higherLows.length && higherLows[hlIndex].index <= i) {
      if (higherLows[hlIndex].index > longBreakIndex && longBreakActive) {
        recentHigherLow = higherLows[hlIndex];
      }
      hlIndex++;
    }
    // LH tracking
    while (lhIndex < lowerHighs.length && lowerHighs[lhIndex].index <= i) {
      if (lowerHighs[lhIndex].index > shortBreakIndex && shortBreakActive) {
        recentLowerHigh = lowerHighs[lhIndex];
      }
      lhIndex++;
    }

    // Signal generation check
    let signalAction = "";
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
      const bestIdx = findCompleted4hBar(h4Filter.map(b => ({ closeTime: b.closeTime, openTime: b.openTime })), bar.openTime);
      if (bestIdx >= 0 && h4Filter[bestIdx].allowedShort) {
        signalAction = `← SHORT SIGNAL FIRED!`;
      } else if (bestIdx >= 0) {
        signalAction = `← LH confirmed but 4H filter BLOCKED (${h4Filter[bestIdx].label})`;
      }
    }
    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
      const bestIdx = findCompleted4hBar(h4Filter.map(b => ({ closeTime: b.closeTime, openTime: b.openTime })), bar.openTime);
      if (bestIdx >= 0 && h4Filter[bestIdx].allowedLong) {
        signalAction = `← LONG SIGNAL FIRED!`;
      }
    }

    if (i >= startBar || signalAction || prevShortActive !== shortBreakActive || prevLongActive !== longBreakActive) {
      const date = new Date(bar.openTime).toISOString().slice(0, 16);
      const ema = ema50[i] !== undefined ? ema50[i].toFixed(4) : "NaN";
      const state = `L:${longBreakActive ? "ON" : "off"} S:${shortBreakActive ? "ON" : "off"}`;
      const hl = recentHigherLow ? `HL@${recentHigherLow.price.toFixed(2)}(${recentHigherLow.index})` : "HL:none";
      const lh = recentLowerHigh ? `LH@${recentLowerHigh.price.toFixed(2)}(${recentLowerHigh.index})` : "LH:none";
      
      if (i >= startBar) {
        const brokeBelow = hasBrokenBelowEma(closes15, ema50, i);
        const brokeAbove = hasBrokenAboveEma(closes15, ema50, i);
        const aboveBelow = closes15[i] > ema50[i] ? "ABOVE" : "BELOW";
        console.log(`bar${String(i).padStart(4)} ${date} close=${closes15[i].toFixed(4)} ema=${ema} ${aboveBelow} | ${state} ${hl} ${lh} brkBelow=${brokeBelow} brkAbove=${brokeAbove} ${signalAction}`);
      }
    }
  }

  console.log(`\n=== FINAL STATE ===`);
  console.log(`longBreakActive: ${longBreakActive}`);
  console.log(`shortBreakActive: ${shortBreakActive}`);
  console.log(`shortBreakIndex: ${shortBreakIndex} (${shortBreakIndex >= 0 ? new Date(k15[shortBreakIndex].openTime).toISOString() : "none"})`);
  console.log(`recentLowerHigh: ${recentLowerHigh ? `price=${recentLowerHigh.price} index=${recentLowerHigh.index}` : "null"}`);

  // Check all bars where hasBrokenBelowEma is true
  console.log(`\n=== All bars where hasBrokenBelowEma fires ===`);
  let count = 0;
  for (let i = 1; i < k15.length; i++) {
    if (hasBrokenBelowEma(closes15, ema50, i)) {
      console.log(`  bar${i} ${new Date(k15[i].openTime).toISOString().slice(0, 16)} close=${closes15[i].toFixed(4)} ema=${ema50[i].toFixed(4)}`);
      count++;
    }
  }
  console.log(`Total: ${count} break-below events`);

  // Check what happened right after the LONG signal (bar ~290+)
  console.log(`\n=== Bars 290-310 (after LONG signal) ===`);
  for (let i = 290; i <= 310 && i < k15.length; i++) {
    const date = new Date(k15[i].openTime).toISOString().slice(0, 16);
    console.log(`  bar${i} ${date} close=${closes15[i].toFixed(4)} ema=${ema50[i].toFixed(4)} ${closes15[i] > ema50[i] ? "ABOVE" : "BELOW"}`);
  }
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
