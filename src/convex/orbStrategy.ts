/**
 * ORB (Opening Range Breakout) Strategy Detector
 *
 * Session-based entry: compute the range of the first N bars of each
 * trading session, then enter when price breaks out.
 *
 * Sessions (UTC):
 *   Asian:  00:00–07:00  (7 bars)
 *   London: 07:00–12:00  (5 bars)
 *   NY:     12:00–21:00  (9 bars)
 *
 * Entry: First 15m candle that CLOSES outside the session range
 * 4H filter: MACD histogram (computed from 15m closes on-the-fly)
 * SL: Opposite side of the range + 0.2% buffer
 * TP: Fixed 2R
 * Risk: 2.5% | Leverage: 50x
 */

import type { Kline } from "../lib/types";

// Session definitions (UTC hours)
const SESSIONS = [
  { name: "Asia",   startHour: 0,  endHour: 7,  orbBars: 7 },
  { name: "London", startHour: 7,  endHour: 12, orbBars: 5 },
  { name: "NY",     startHour: 12, endHour: 21, orbBars: 9 },
];

const TP_R = 2;
const SL_BUFFER_PCT = 0.002; // 0.2% buffer beyond range

// ── EMA helper ──
function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) {
      result.push(data[0]);
    } else {
      prev = data[i] * k + prev * (1 - k);
      result.push(prev);
    }
  }
  return result;
}

// ── MACD histogram from 15m closes (approximates 4H filter) ──
function computeMacdHistogram(closes: number[]): number {
  if (closes.length < 120) return 0;
  const window = closes.slice(-480);
  const e12 = ema(window, 12);
  const e26 = ema(window, 26);
  const macdLine = e12.map((v, i) => v - e26[i]);
  const signalLine = ema(macdLine, 9);
  return macdLine[macdLine.length - 1] - signalLine[signalLine.length - 1];
}

// ── Detect session range from 15m klines ──
function detectSessionRange(klines: Kline[]): {
  session: string;
  rangeHigh: number;
  rangeLow: number;
  orbBars: number;
} | null {
  if (klines.length < 20) return null;

  const lastBar = klines[klines.length - 2]; // Use second-to-last (last is forming)
  const lastHour = new Date(lastBar.closeTime).getUTCHours();

  // Find which session this bar belongs to
  let session = null;
  for (const s of SESSIONS) {
    if (lastHour >= s.startHour && lastHour < s.endHour) {
      session = s;
      break;
    }
  }
  if (!session) return null;

  // Find session start time
  const sessionStart = new Date(lastBar.closeTime);
  sessionStart.setUTCHours(session.startHour, 0, 0, 0);
  const sessionStartMs = sessionStart.getTime();

  // Get bars within this session
  const sessionBars = klines.filter(
    (k) => k.openTime >= sessionStartMs && k.closeTime <= lastBar.closeTime
  );

  if (sessionBars.length < session.orbBars) return null; // Still forming range

  // Compute range from first N bars
  let rangeHigh = -Infinity;
  let rangeLow = Infinity;
  for (let i = 0; i < Math.min(session.orbBars, sessionBars.length); i++) {
    rangeHigh = Math.max(rangeHigh, sessionBars[i].high);
    rangeLow = Math.min(rangeLow, sessionBars[i].low);
  }

  return { session: session.name, rangeHigh, rangeLow, orbBars: session.orbBars };
}

/**
 * Detect ORB signal on the latest closed bar.
 * Returns signal if the bar closes outside the session range with MACD confirmation.
 */
export function detectOrbSignal(klines: Kline[]): {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  session: string;
  rangeHigh: number;
  rangeLow: number;
  macdDir: string;
} | null {
  if (klines.length < 60) return null;

  // Use the last closed bar (second-to-last if last is still forming)
  const lastBar = klines[klines.length - 1];
  const prevBar = klines[klines.length - 2];

  // Detect session range
  const range = detectSessionRange(klines);
  if (!range) return null;

  // Check if we're past the ORB formation period
  const lastHour = new Date(lastBar.closeTime).getUTCHours();
  const session = SESSIONS.find((s) => s.name === range.session);
  if (!session) return null;

  // Only enter AFTER the ORB bars have formed (not during range building)
  const sessionStart = new Date(lastBar.closeTime);
  sessionStart.setUTCHours(session.startHour, 0, 0, 0);
  const barsSinceStart = Math.floor(
    (lastBar.closeTime - sessionStart.getTime()) / 900_000
  );
  if (barsSinceStart <= range.orbBars) return null; // Still in formation

  // Minimum range size: 0.1% of price
  const rangeSize = range.rangeHigh - range.rangeLow;
  if (rangeSize < lastBar.close * 0.001) return null;

  // Compute 4H MACD filter from 15m closes
  const closes = klines.map((k) => k.close);
  const macdHist = computeMacdHistogram(closes);
  const macdDir = macdHist > 0 ? "bullish" : macdHist < 0 ? "bearish" : "neutral";

  // LONG: close above range high + MACD bullish
  if (lastBar.close > range.rangeHigh && macdDir === "bullish") {
    const entryPrice = lastBar.close;
    const slPrice = range.rangeLow * (1 - SL_BUFFER_PCT);
    const riskDist = entryPrice - slPrice;
    const tpPrice = entryPrice + TP_R * riskDist;

    return {
      type: "LONG",
      entryPrice,
      slPrice,
      tpPrice,
      signalTime: lastBar.closeTime,
      session: range.session,
      rangeHigh: range.rangeHigh,
      rangeLow: range.rangeLow,
      macdDir,
    };
  }

  // SHORT: close below range low + MACD bearish
  if (lastBar.close < range.rangeLow && macdDir === "bearish") {
    const entryPrice = lastBar.close;
    const slPrice = range.rangeHigh * (1 + SL_BUFFER_PCT);
    const riskDist = slPrice - entryPrice;
    const tpPrice = entryPrice - TP_R * riskDist;

    return {
      type: "SHORT",
      entryPrice,
      slPrice,
      tpPrice,
      signalTime: lastBar.closeTime,
      session: range.session,
      rangeHigh: range.rangeHigh,
      rangeLow: range.rangeLow,
      macdDir,
    };
  }

  return null;
}
