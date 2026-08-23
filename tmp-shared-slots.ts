/**
 * SHARED-ACCOUNT backtest — $150 TOTAL across all 6 pairs.
 * Progressive concurrency: start with 1 open trade allowed;
 * +1 slot each time equity grows by another $150 (cap 6):
 *     slots = min(6, 1 + floor(max(0, equity-150)/150))
 * Margin math backs this: each trade uses ~16.7% of equity as margin,
 * so N slots ≈ fully deployed at the Nth unlock threshold.
 * Same strategy/exits/friction as the bots; risk 2.5% of live equity per trade.
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const COINS = ["SOL", "NEAR", "INJ", "ENA", "DOT", "PUMPFUN"];
const DAYS = 90;
const START = 150;
const RISK = 0.025;
const LEV = 50;
const SL_PCT = 0.3; // percent — R denominator

function loadAny(coin: string): { k15: Kline[]; k4h: Kline[] } | null {
  const tryPaths = (p15: string, p4h: string) =>
    fs.existsSync(p15) && fs.existsSync(p4h)
      ? {
          k15: JSON.parse(fs.readFileSync(p15, "utf8")) as Kline[],
          k4h: JSON.parse(fs.readFileSync(p4h, "utf8")) as Kline[],
        }
      : null;
  return (
    tryPaths(`/tmp/mexc-${coin}_USDT-Min15-18060.json`, `/tmp/mexc-${coin}_USDT-Hour4-1160.json`) ??
    tryPaths(`/tmp/cand-${coin}-Min15.json`, `/tmp/cand-${coin}-Hour4.json`)
  );
}

interface T { coin: string; entryTime: number; exitTime: number; netPct: number }

const startMs = Date.now() - DAYS * 86400_000;
const all: T[] = [];
for (const coin of COINS) {
  const data = loadAny(coin);
  if (!data) { console.log(`${coin}: no data`); continue; }
  const cfg = getPairConfig(coin);
  const t15 = data.k15.filter((k) => k.closeTime >= startMs);
  const t4h = data.k4h.filter((k) => k.closeTime >= startMs - 30 * 86400_000);
  const pump = coin === "PUMPFUN";
  const r = runBacktest(t15, t4h, {
    ...cfg, pivotLookback: 4,
    stopLossPercent: cfg.slPct * 100, takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd", ema15m: cfg.ema15m, leverage: LEV, startingCapital: START, riskPct: RISK,
    tpMode: "rlock", lockStartR: 3, maxTargetR: 8,
    entrySlipPct: pump ? 0.08 : 0.03, exitSlipPct: pump ? 0.10 : 0.05,
    fundingPctPer8h: 0.01,
  });
  for (const tr of r.trades) {
    if (tr.reason === "End of data") continue;
    all.push({ coin, entryTime: tr.entryTime, exitTime: tr.exitTime ?? tr.entryTime, netPct: tr.pnlPercent / LEV });
  }
}
all.sort((a, b) => a.entryTime - b.entryTime);

function run(slotsFn: (eq: number) => number, label: string, unlockStep: number | null, riskCapUsd?: number) {
  let eq = START;
  let peak = eq, maxDD = 0;
  const open: Array<{ pair: string; exitTime: number; netPct: number }> = [];
  let taken = 0, skipSlots = 0, skipDup = 0;
  const slotLog = new Map<number, { eq: number; day: number }>();
  const monthly = new Map<number, number>();
  let lastSlots = slotsFn(eq);
  const t0 = all[0]?.entryTime ?? Date.now();

  for (const t of all) {
    // settle finished trades before this entry
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i].exitTime <= t.entryTime) {
        const riskUsd = riskCapUsd ? Math.min(eq * RISK, riskCapUsd) : eq * RISK;
        eq += riskUsd * (open[i].netPct / SL_PCT);
        open.splice(i, 1);
      }
    }
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);

    // settle finished trades before this entry
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i].exitTime <= t.entryTime) {
        const riskUsd = riskCapUsd ? Math.min(eq * RISK, riskCapUsd) : eq * RISK;
        eq += riskUsd * (open[i].netPct / SL_PCT);
        open.splice(i, 1);
      }
    }
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);

    const day = Math.floor((t.entryTime - t0) / 86400_000);
    for (const m of [30, 60, 90]) if (day >= m && !monthly.has(m)) monthly.set(m, eq);

    const slots = slotsFn(eq);
    if (slots > lastSlots && !slotLog.has(slots)) { slotLog.set(slots, { eq, day }); lastSlots = slots; }
    if (open.length >= slots) { skipSlots++; continue; }
    if (open.some((o) => o.pair === t.coin)) { skipDup++; continue; }

    open.push({ pair: t.coin, exitTime: t.exitTime, netPct: t.netPct });
    taken++;
  }
  for (const o of open) {
    const riskUsd = riskCapUsd ? Math.min(eq * RISK, riskCapUsd) : eq * RISK;
    eq += riskUsd * (o.netPct / SL_PCT);
  }
  peak = Math.max(peak, eq);

  console.log(`\n── ${label} ──`);
  const ms = [...slotLog.entries()].sort((a, b) => a[0] - b[0]);
  console.log(`  Final equity: $${eq.toFixed(2)} from $${START} (${(((eq / START) - 1) * 100).toFixed(0)}% in ${DAYS}d) | MaxDD: -${maxDD.toFixed(1)}%`);
  console.log(`  Trades taken: ${taken} / ${all.length} signals (skipped: ${skipSlots} no-slot, ${skipDup} pair-busy)`);
  const mo = [...monthly.entries()].sort((a, b) => a[0] - b[0]);
  if (mo.length) console.log("  Milestones:   " + mo.map(([d, e]) => `day ${d}: $${e.toFixed(0)}`).join(" · "));
  if (unlockStep !== null && ms.length) {
    console.log("  Slot unlocks: " + ms.map(([s, v]) => `${s} slot @ $${v.eq.toFixed(0)} (day ${v.day})`).join(" → "));
  }
  return { eq, maxDD, taken };
}

console.log("═".repeat(96));
console.log(`  SHARED ACCOUNT · $${START} · ${COINS.length} pairs · ${DAYS}d · friction-inclusive · risk ${(RISK * 100).toFixed(1)}%/trade`);
console.log(`  Total raw signals across pairs: ${all.length}`);
console.log("═".repeat(96));

// A) progressive slots: 1 → 6, one per +$150 of equity
run(
  (eq) => Math.min(COINS.length, 1 + Math.floor(Math.max(0, eq - START) / 150)),
  `A · PROGRESSIVE SLOTS (start 1, +1 per +$150, cap 6)`,
  150,
);

// B) always-allowed comparison (no gating, duplicate-block only)
run(() => COINS.length, "B · NO GATE (all 6 concurrent allowed)", null);

// C/D) REALISTIC: compounding until risk $ hits the liquidity cap, then linear
//   cap = max $ risked per trade (notional = cap / 0.3%):
//     $25  → ~$8.3k notional  — safe even for PUMPFUN's thin book
//     $100 → ~$33k notional   — fine for SOL/INJ/ENA, stretchy for PUMPFUN
run(
  (eq) => Math.min(COINS.length, 1 + Math.floor(Math.max(0, eq - START) / 150)),
  `C · PROGRESSIVE SLOTS + risk capped at $25/trade (≈$8.3k notional)`,
  150, 25,
);
run(
  (eq) => Math.min(COINS.length, 1 + Math.floor(Math.max(0, eq - START) / 150)),
  `D · PROGRESSIVE SLOTS + risk capped at $100/trade (≈$33k notional)`,
  150, 100,
);
run(
  (eq) => Math.min(COINS.length, 1 + Math.floor(Math.max(0, eq - START) / 150)),
  `E · PROGRESSIVE SLOTS + risk capped at $2000/trade (≈$667k notional)`,
  150, 2000,
);
// F) same but PUMPFUN excluded — $667k notional is too big for its thin book
const NO_PUMP = all.filter((t) => t.coin !== "PUMPFUN");
{
  const saved = all.splice(0, all.length, ...NO_PUMP);
  run(
    (eq) => Math.min(COINS.length, 1 + Math.floor(Math.max(0, eq - START) / 150)),
    `F · SAME AS E but PUMPFUN dropped (5 pairs)`,
    150, 2000,
  );
  all.splice(0, all.length, ...saved);
}
