/**
 * Trailing Stop Strategy Backtest
 * Graduated lock-in: 0.5R -> 1R -> 1.5R -> ... -> 5R (hard max)
 */

interface Kline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

interface Trade {
  direction: "LONG" | "SHORT";
  entry: number;
  exit: number;
  rMultiple: number;
  result: "win" | "loss" | "trail";
  bars: number;
  maxR: number;
}

// Trailing stop levels: [triggerR, lockR]
const TRAILING_LEVELS: [number, number][] = [
  [0.7, 0.5],
  [1.2, 1.0],
  [1.7, 1.5],
  [2.2, 2.0],
  [2.7, 2.5],
  [3.2, 3.0],
  [3.8, 3.5],
  [4.2, 4.0],
  [4.5, 4.5],
];
const HARD_MAX_R = 5.0;

// ── Indicators ────────────────────────────────────────────────
function emaCalc(closes: number[], period: number): number[] {
  if (closes.length === 0) return [];
  const r = new Array(closes.length).fill(NaN);
  if (closes.length < period) return r;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += closes[i];
  r[period - 1] = sum / period;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) {
    r[i] = (closes[i] - r[i - 1]) * k + r[i - 1];
  }
  return r;
}

function macdHist(closes: number[]): number[] {
  const e12 = emaCalc(closes, 12);
  const e26 = emaCalc(closes, 26);
  const line = closes.map((_, i) =>
    isNaN(e12[i]) || isNaN(e26[i]) ? NaN : e12[i] - e26[i]
  );
  const valid = line.filter((v) => !isNaN(v));
  const sig = emaCalc(valid, 9);
  const sigLine = new Array(closes.length).fill(NaN);
  let vi = 0;
  for (let i = 0; i < closes.length; i++) {
    if (!isNaN(line[i])) {
      if (vi < sig.length) sigLine[i] = sig[vi];
      vi++;
    }
  }
  return closes.map((_, i) =>
    isNaN(line[i]) || isNaN(sigLine[i]) ? NaN : line[i] - sigLine[i]
  );
}

// ── Backtest ──────────────────────────────────────────────────
function runBacktest(
  k15: Kline[], k4h: Kline[], emaP: number, useTrailing: boolean
): { trades: Trade[]; stats: any } {
  const c15 = k15.map((k) => k.close);
  const h15 = k15.map((k) => k.high);
  const l15 = k15.map((k) => k.low);
  const c4h = k4h.map((k) => k.close);
  const emaV = emaCalc(c15, emaP);
  const macd4h = macdHist(c4h);

  const slPct = 0.003;
  const lev = 50;
  const trades: Trade[] = [];
  let lastST = 0;

  for (let i = emaP + 5; i < k15.length - 1; i++) {
    if (isNaN(emaV[i]) || isNaN(emaV[i - 1])) continue;
    if (k15[i].closeTime <= lastST) continue;

    const pc = c15[i - 1], cc = c15[i], pe = emaV[i - 1], ce = emaV[i];
    let h4i = -1;
    for (let j = k4h.length - 1; j >= 0; j--) {
      if (k4h[j].openTime <= k15[i].openTime) { h4i = j; break; }
    }
    if (h4i < 0 || isNaN(macd4h[h4i])) continue;

    // LONG
    if (pc <= pe && cc > ce && macd4h[h4i] > 0) {
      let prevSL: number | null = null;
      for (let j = i - 5; j < i; j++) {
        if (j > 0 && j < k15.length - 1 && l15[j] < l15[j - 1] && l15[j] < l15[j + 1]) {
          prevSL = l15[j]; break;
        }
      }
      for (let j = i + 1; j < Math.min(i + 30, k15.length - 1); j++) {
        if (l15[j] < l15[j - 1] && l15[j] < l15[j + 1]) {
          if (prevSL !== null && l15[j] > prevSL) {
            const entry = cc;
            const slP = entry * (1 - slPct);
            const slD = entry - slP;
            let exitP = slP, exitR = -1, maxR = 0, lockedR = 0;
            let exitType: "loss" | "trail" | "win" = "loss";
            let eBar = 0;

            for (let k = j + 1; k < k15.length; k++) {
              eBar = k - j;
              const hiR = (h15[k] - entry) / slD;
              const loR = (l15[k] - entry) / slD;
              if (hiR > maxR) maxR = hiR;

              if (!useTrailing) {
                if (l15[k] <= slP) { exitR = -1; exitType = "loss"; break; }
                if (h15[k] >= entry + slPct * 4) { exitP = entry + slPct * 4; exitR = 4; exitType = "win"; break; }
              } else {
                if (hiR >= HARD_MAX_R) { exitP = entry + slD * HARD_MAX_R; exitR = HARD_MAX_R; exitType = "win"; break; }
                for (const [tr, lk] of TRAILING_LEVELS) {
                  if (hiR >= tr && lockedR < lk) lockedR = lk;
                }
                if (lockedR > 0 && loR <= lockedR) { exitP = entry + slD * lockedR; exitR = lockedR; exitType = lockedR > 0 ? "trail" : "loss"; break; }
                if (l15[k] <= slP) { exitR = -1; exitType = "loss"; break; }
              }
            }
            trades.push({ direction: "LONG", entry, exit: exitP, rMultiple: exitR, result: exitType, bars: eBar, maxR });
            lastST = k15[Math.min(eBar + j, k15.length - 1)].closeTime;
            break;
          }
          if (prevSL === null) prevSL = l15[j];
        }
      }
    }

    // SHORT
    if (pc >= pe && cc < ce && macd4h[h4i] < 0) {
      let prevSH: number | null = null;
      for (let j = i - 5; j < i; j++) {
        if (j > 0 && j < k15.length - 1 && h15[j] > h15[j - 1] && h15[j] > h15[j + 1]) {
          prevSH = h15[j]; break;
        }
      }
      for (let j = i + 1; j < Math.min(i + 30, k15.length - 1); j++) {
        if (h15[j] > h15[j - 1] && h15[j] > h15[j + 1]) {
          if (prevSH !== null && h15[j] < prevSH) {
            const entry = cc;
            const slP = entry * (1 + slPct);
            const slD = slP - entry;
            let exitP = slP, exitR = -1, maxR = 0, lockedR = 0;
            let exitType: "loss" | "trail" | "win" = "loss";
            let eBar = 0;

            for (let k = j + 1; k < k15.length; k++) {
              eBar = k - j;
              const hiR = (slP - l15[k]) / slD;
              const loR = (slP - h15[k]) / slD;
              if (hiR > maxR) maxR = hiR;

              if (!useTrailing) {
                if (h15[k] >= slP) { exitR = -1; exitType = "loss"; break; }
                if (l15[k] <= entry - slPct * 4) { exitP = entry - slPct * 4; exitR = 4; exitType = "win"; break; }
              } else {
                if (hiR >= HARD_MAX_R) { exitP = entry - slD * HARD_MAX_R; exitR = HARD_MAX_R; exitType = "win"; break; }
                for (const [tr, lk] of TRAILING_LEVELS) {
                  if (hiR >= tr && lockedR < lk) lockedR = lk;
                }
                if (lockedR > 0 && loR <= lockedR) { exitP = entry - slD * lockedR; exitR = lockedR; exitType = lockedR > 0 ? "trail" : "loss"; break; }
                if (h15[k] >= slP) { exitR = -1; exitType = "loss"; break; }
              }
            }
            trades.push({ direction: "SHORT", entry, exit: exitP, rMultiple: exitR, result: exitType, bars: eBar, maxR });
            lastST = k15[Math.min(eBar + j, k15.length - 1)].closeTime;
            break;
          }
          if (prevSH === null) prevSH = h15[j];
        }
      }
    }
  }

  // Stats
  const wins = trades.filter((t) => t.rMultiple > 0);
  const losses = trades.filter((t) => t.rMultiple <= 0);
  const winRate = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;
  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;
  const maxR = trades.length > 0 ? Math.max(...trades.map((t) => t.rMultiple)) : 0;
  const avgBars = trades.length > 0 ? trades.reduce((s, t) => s + t.bars, 0) / trades.length : 0;
  const totalWR = wins.reduce((s, t) => s + t.rMultiple, 0);
  const totalLR = Math.abs(losses.reduce((s, t) => s + t.rMultiple, 0));
  const pf = totalLR > 0 ? totalWR / totalLR : totalWR > 0 ? Infinity : 0;

  let bal = 300, peak = 300, maxDD = 0;
  const exitDist: Record<string, number> = {};
  for (const t of trades) {
    bal *= 1 + t.rMultiple * 0.01 * lev;
    if (bal > peak) peak = bal;
    const dd = (peak - bal) / peak;
    if (dd > maxDD) maxDD = dd;
    const key = t.rMultiple.toFixed(1);
    exitDist[key] = (exitDist[key] || 0) + 1;
  }

  return {
    trades,
    stats: {
      total: trades.length, wins: wins.length, losses: losses.length,
      winRate, avgR, maxR, pf, avgBars, bal, maxDD, exitDist,
    },
  };
}

// ── Fetch ─────────────────────────────────────────────────────
async function fetchK(coin: string, interval: string, start: number, end: number): Promise<Kline[]> {
  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: start, endTime: end } }),
  });
  if (!res.ok) throw new Error("HL: " + res.status);
  const data = (await res.json()) as any[];
  return data.map((r) => ({
    openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h),
    low: parseFloat(r.l), close: parseFloat(r.c), volume: parseFloat(r.v), closeTime: r.T,
  }));
}

// ── Main ──────────────────────────────────────────────────────
(async () => {
  const now = Date.now();
  const lb = 90 * 24 * 60 * 60 * 1000;

  for (const coin of ["BTC", "ETH", "HYPE"]) {
    console.log(`\n${"=".repeat(70)}`);
    console.log(`${coin}`);
    console.log(`${"=".repeat(70)}`);

    const [k15, k4h] = await Promise.all([fetchK(coin, "15m", now - lb, now), fetchK(coin, "4h", now - lb, now)]);
    console.log(`Data: ${k15.length} 15m, ${k4h.length} 4H | $${k15[0].close.toFixed(2)} -> $${k15[k15.length - 1].close.toFixed(2)}`);

    for (const [label, trail] of [["FIXED TP (1:4)", false], ["TRAILING STOP", true]] as [string, boolean][]) {
      const { stats } = runBacktest(k15, k4h, 50, trail);
      console.log(`\n--- ${label} ---`);
      console.log(`Trades: ${stats.total} (${stats.wins}W / ${stats.losses}L)`);
      console.log(`Win Rate: ${stats.winRate.toFixed(1)}%`);
      console.log(`Avg R: ${stats.avgR.toFixed(3)}R`);
      console.log(`Max R: ${stats.maxR.toFixed(1)}R`);
      console.log(`Profit Factor: ${stats.pf.toFixed(2)}`);
      console.log(`$300 -> $${stats.bal.toFixed(0)} (${((stats.bal / 300 - 1) * 100).toFixed(1)}%)`);
      console.log(`Max Drawdown: ${(stats.maxDD * 100).toFixed(1)}%`);
      console.log(`Avg Time: ${(stats.avgBars * 15 / 60).toFixed(1)} hours`);

      if (trail) {
        console.log(`\nExit Distribution:`);
        const sorted = Object.entries(stats.exitDist)
          .map(([r, c]) => ({ r: parseFloat(r), c: c as number }))
          .sort((a, b) => a.r - b.r);
        for (const { r, c } of sorted) {
          const pct = ((c / stats.total) * 100).toFixed(1);
          const bar = "█".repeat(Math.max(1, Math.round(c / 2)));
          console.log(`  ${r >= 0 ? "+" : ""}${r.toFixed(1)}R: ${String(c).padStart(3)} (${pct}%) ${bar}`);
        }
      }
    }

    // Head-to-head
    const fixed = runBacktest(k15, k4h, 50, false);
    const trail = runBacktest(k15, k4h, 50, true);

    console.log(`\n--- HEAD-TO-HEAD ---`);
    console.log(`              FIXED     TRAILING   DELTA`);
    console.log(`Avg R:        ${fixed.stats.avgR.toFixed(3)}     ${trail.stats.avgR.toFixed(3)}     ${(trail.stats.avgR - fixed.stats.avgR).toFixed(3)}`);
    console.log(`Win Rate:     ${fixed.stats.winRate.toFixed(1)}%      ${trail.stats.winRate.toFixed(1)}%      ${(trail.stats.winRate - fixed.stats.winRate).toFixed(1)}%`);
    console.log(`PF:           ${fixed.stats.pf.toFixed(2)}       ${trail.stats.pf.toFixed(2)}       ${(trail.stats.pf - fixed.stats.pf).toFixed(2)}`);
    console.log(`Final:        $${fixed.stats.bal.toFixed(0).padStart(7)}  $${trail.stats.bal.toFixed(0).padStart(7)}  $${(trail.stats.bal - fixed.stats.bal).toFixed(0)}`);
    console.log(`Max DD:       ${(fixed.stats.maxDD * 100).toFixed(1)}%      ${(trail.stats.maxDD * 100).toFixed(1)}%      ${((trail.stats.maxDD - fixed.stats.maxDD) * 100).toFixed(1)}%`);

    // Problem analysis
    console.log(`\n--- PROBLEMS ---`);
    const earlyExits = trail.trades.filter((t) => t.maxR > 3 && t.rMultiple < 2);
    console.log(`1. Early Stops: ${earlyExits.length} trades reached 3R+ but exited below 2R`);
    const missedFull = trail.trades.filter((t) => t.maxR >= 4.5 && t.rMultiple < 4.5);
    console.log(`2. Missed 5R: ${missedFull.length} trades touched 4.5R+ but didn't reach 5R`);
    const avgMaxR = trail.trades.length > 0 ? trail.trades.reduce((s, t) => s + t.maxR, 0) / trail.trades.length : 0;
    const rDiff = avgMaxR - trail.stats.avgR;
    console.log(`3. Avg Max R: ${avgMaxR.toFixed(2)}R vs Avg Exit: ${trail.stats.avgR.toFixed(2)}R → Gave back ${(rDiff).toFixed(2)}R avg`);
    if (trail.stats.avgR < fixed.stats.avgR) {
      console.log(`4. ⚠️ Trailing WORSE than fixed by ${(fixed.stats.avgR - trail.stats.avgR).toFixed(3)}R per trade`);
    } else {
      console.log(`4. ✅ Trailing BETTER by +${(trail.stats.avgR - fixed.stats.avgR).toFixed(3)}R per trade`);
    }
  }
})();
