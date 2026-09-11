/**
 * STRATEGY AUDIT BACKTEST — end-to-end, cost-realistic, multi-pair.
 *
 * Runs the SHIPPED spec (15m EMA break + market-structure HL/LH, 4H EMA 75
 * filter) through the real `runBacktest`, then stress-tests it so the report
 * says WHAT IS LACKING rather than only "it made/lost money":
 *
 *   A  shipped          confirmLag on (causal), real fees+slip+funding
 *   B  frictionless     same, but slip/funding zeroed  → cost drag in R
 *   C  optimistic       confirmLag OFF                  → look-ahead inflation
 *   D  sides            LONG-only vs SHORT-only expectancy
 *   E  exits            SL/TP grid                      → exit fragility
 *   F  structure        pivot lookback 4/5/8            → parameter stability
 *
 * Each pair is fetched and backtested in ISOLATION (its own klines, its own
 * run) — no shared arrays across pairs, which is what corrupted the L1 entry
 * audit. Every variant is scored on expectancy in R, so leverage can't flatter
 * it, and the report states the cost floor in R per trade.
 *
 * Usage:  bun src/lib/run-strategy-audit.ts [DAYS] [COIN ...]
 *         default: 60 days, BTC ETH SOL DOGE NEAR
 */
import type { Kline, Trade } from "./types";
import { runBacktest, type BacktestConfig } from "./backtest";
import { getPairConfig } from "./pair-config";
import { COSTS, roundTripCostR } from "./costs";

const OKX_BASE = "https://www.okx.com";
const SYMBOL_MAP: Record<string, string> = {
  BTC: "BTC-USDT-SWAP", ETH: "ETH-USDT-SWAP", SOL: "SOL-USDT-SWAP",
  DOGE: "DOGE-USDT-SWAP", NEAR: "NEAR-USDT-SWAP", ONDO: "ONDO-USDT-SWAP",
  HYPE: "HYPE-USDT-SWAP", ADA: "ADA-USDT-SWAP", LINK: "LINK-USDT-SWAP",
};
const LEV = 50;
const CAPITAL = 300;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function okx(url: string): Promise<string[][]> {
  for (let a = 0; a < 5; a++) {
    const res = await fetch(url);
    if (res.status === 429) {
      await sleep(1200 * (a + 1));
      continue;
    }
    const j: any = await res.json();
    if (j.code !== "0") throw new Error(`OKX ${j.msg}`);
    return (j.data ?? []) as string[][];
  }
  throw new Error("OKX rate limited");
}

async function fetchBars(instId: string, bar: string, bars: number): Promise<Kline[]> {
  const out: Kline[] = [];
  let after: string | undefined;
  const step = bar === "4H" ? 14_400_000 : 900_000;
  while (out.length < bars) {
    const limit = Math.min(300, bars - out.length);
    const q = new URLSearchParams({ instId, bar, limit: String(limit) });
    if (after) q.set("after", after);
    const rows = await okx(`${OKX_BASE}/api/v5/market/history-candles?${q}`);
    if (rows.length === 0) break;
    const batch: Kline[] = rows
      .map((r) => ({
        openTime: +r[0],
        open: +r[1],
        high: +r[2],
        low: +r[3],
        close: +r[4],
        volume: +r[5],
        closeTime: +r[0] + step,
        quoteVolume: +r[7],
        trades: 0,
        isClosed: r[8] === "1",
      }))
      .reverse();
    out.unshift(...batch);
    after = String(batch[0].openTime - 1);
    await sleep(120);
  }
  // dedupe + ascending
  const seen = new Set<number>();
  return out
    .filter((k) => (seen.has(k.openTime) ? false : (seen.add(k.openTime), true)))
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-bars);
}

// ── stats ────────────────────────────────────────────────────────────────────

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
function stdev(a: number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}
const tStat = (a: number[]) => (stdev(a) > 0 ? mean(a) / (stdev(a) / Math.sqrt(a.length)) : 0);
function median(a: number[]): number {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[s.length >> 1];
}
const padL = (s: string, n: number) => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const padR = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));
const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");

/** Per-trade R: pnlPercent is a leveraged % move, so 1R = SL% × leverage. */
function rMultiples(trades: Trade[], slPct: number): number[] {
  const oneR = slPct * 100 * LEV;
  return trades.filter((t) => t.pnlPercent != null).map((t) => (t.pnlPercent as number) / oneR);
}

interface Stats {
  n: number; wr: number; expR: number; tR: number; pf: number; maxDD: number; retPct: number;
}
function stats(r: ReturnType<typeof runBacktest>, slPct: number): Stats {
  const rs = rMultiples(r.trades, slPct);
  const wins = rs.filter((v) => v > 0);
  const losses = rs.filter((v) => v <= 0);
  const gp = wins.reduce((s, v) => s + v, 0);
  const gl = Math.abs(losses.reduce((s, v) => s + v, 0));
  return {
    // n/WR come from the TRADES actually scored (r.totalTrades is the whole run
    // and is wrong once a caller filters to one side).
    n: rs.length,
    wr: rs.length ? (wins.length / rs.length) * 100 : 0,
    expR: mean(rs),
    tR: rs.length >= 3 ? tStat(rs) : 0, // <3 trades: no meaningful t
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    maxDD: r.maxDrawdown,
    retPct: r.totalReturnPct,
  };
}
const sr = (v: number, d = 3) => (v >= 0 ? "+" : "") + f(v, d);
function line(label: string, s: Stats): string {
  return (
    `  ${padR(label, 26)} n=${padL(String(s.n), 4)} WR ${padL(f(s.wr, 1) + "%", 7)} ` +
    `expR ${padL(sr(s.expR), 8)} t=${padL(s.n >= 3 ? f(s.tR) : "n/a", 6)} ` +
    `PF ${padL(s.pf === Infinity ? "inf" : f(s.pf), 6)} DD ${padL(f(s.maxDD, 1) + "%", 7)} ret ${padL(sr(s.retPct, 1) + "%", 9)}`
  );
}
/** Side split: equity stats (DD/ret) are whole-run only, so omit them here. */
function sideLine(label: string, s: Stats): string {
  return (
    `  ${padR(label, 26)} n=${padL(String(s.n), 4)} WR ${padL(f(s.wr, 1) + "%", 7)} ` +
    `expR ${padL(sr(s.expR), 8)} t=${padL(s.n >= 3 ? f(s.tR) : "n/a", 6)} PF ${padL(s.pf === Infinity ? "inf" : f(s.pf), 6)}`
  );
}

async function main() {
  const args = process.argv.slice(2);
  const days = Number(args[0]) > 0 ? Number(args[0]) : 60;
  const coins = args.slice(1).length ? args.slice(1) : ["BTC", "ETH", "SOL", "DOGE", "NEAR"];
  const bars15 = Math.ceil((days * 86_400_000) / 900_000);
  const bars4h = Math.ceil((days * 86_400_000) / 14_400_000);

  console.log("═══════════════════════════════════════════════════════════════════════════════");
  console.log("  STRATEGY AUDIT BACKTEST — 15m EMA break + MSS, 4H EMA 75 filter");
  console.log(`  ${coins.join(" ")} · ${days}d · ${bars15} × 15m / ${bars4h} × 4h · ${LEV}x · $${CAPITAL}`);
  console.log(`  cost model: ${COSTS.takerFeePct}% taker/side + ${COSTS.entrySlipPct}% entry slip + ${COSTS.exitSlipPct}% exit slip + ${COSTS.fundingPctPer8h}%/8h funding`);
  console.log("═══════════════════════════════════════════════════════════════════════════════");

  const agg: Record<string, Stats[]> = {};
  const push = (k: string, s: Stats) => (agg[k] ??= []).push(s);

  for (const coin of coins) {
    const inst = SYMBOL_MAP[coin];
    if (!inst) {
      console.log(`  ${coin}: no OKX symbol mapping`);
      continue;
    }
    let k15: Kline[], k4h: Kline[];
    try {
      [k15, k4h] = await Promise.all([fetchBars(inst, "15m", bars15), fetchBars(inst, "4H", bars4h)]);
    } catch (e: any) {
      console.log(`  ${coin}: FETCH ERR ${e?.message ?? e}`);
      continue;
    }
    if (k15.length < 500 || k4h.length < 100) {
      console.log(`  ${coin}: skip (15m ${k15.length} / 4h ${k4h.length})`);
      continue;
    }
    const pc = getPairConfig(coin);
    const slPct = pc?.slPct ?? 0.003;
    const tpPct = pc?.tpPct ?? 0.012;
    const base: Partial<BacktestConfig> = {
      stopLossPercent: slPct * 100,
      takeProfitPercent: tpPct * 100,
      leverage: LEV,
      startingCapital: CAPITAL,
      filterType: "ema", // 4H EMA(75) gate
      pivotLookback: pc?.pivotLookback ?? 5,
    };
    const span = `${new Date(k15[0].openTime).toISOString().slice(0, 10)}→${new Date(k15[k15.length - 1].openTime).toISOString().slice(0, 10)}`;

    const A = runBacktest(k15, k4h, base);
    const B = runBacktest(k15, k4h, { ...base, entrySlipPct: 0, exitSlipPct: 0, fundingPctPer8h: 0 });
    const C = runBacktest(k15, k4h, { ...base, confirmLag: false });
    const sA = stats(A, slPct), sB = stats(B, slPct), sC = stats(C, slPct);

    console.log(`\n── ${coin}USDT  ${span}  (15m ${k15.length} / 4h ${k4h.length}) ──`);
    console.log(line("A shipped (causal+cost)", sA));
    console.log(line("B frictionless (slip=0)", sB));
    console.log(line("C optimistic (no lag)", sC));
    console.log(
      `  ${padR("→ cost drag", 26)} ${padL((sA.expR - sB.expR >= 0 ? "+" : "") + f(sA.expR - sB.expR, 3) + "R/trade", 3)}` +
      `  ·  look-ahead inflation ${padL((sC.expR - sA.expR >= 0 ? "+" : "") + f(sC.expR - sA.expR, 3) + "R/trade", 3)}` +
      `  ·  cost floor ${f(roundTripCostR(base.stopLossPercent ?? 0.3), 3)}R`,
    );

    const longs = stats({ ...A, trades: A.trades.filter((t) => t.entrySignal.type === "LONG") } as typeof A, slPct);
    const shorts = stats({ ...A, trades: A.trades.filter((t) => t.entrySignal.type === "SHORT") } as typeof A, slPct);
    console.log(sideLine("D long-only", longs));
    console.log(sideLine("D short-only", shorts));

    // E — exit grid (SL/TP in % of price)
    const grid: string[] = [];
    for (const sl of [0.3, 0.5, 0.8]) {
      for (const tp of [0.6, 1.2, 2.0]) {
        const s = stats(runBacktest(k15, k4h, { ...base, stopLossPercent: sl, takeProfitPercent: tp }), sl / 100);
        grid.push(`    SL${sl}/TP${tp} expR ${sr(s.expR)} n=${s.n} WR ${f(s.wr, 0)}% PF ${s.pf === Infinity ? "inf" : f(s.pf)}`);
      }
    }
    console.log("  E exit grid:");
    console.log(grid.join("\n"));

    // F — structure lookback
    const struct = [4, 5, 8]
      .map((lb) => {
        const s = stats(runBacktest(k15, k4h, { ...base, pivotLookback: lb }), slPct);
        return `    LB${lb} expR ${sr(s.expR)} n=${s.n} t=${s.n >= 3 ? f(s.tR) : "n/a"}`;
      })
      .join("\n");
    console.log("  F structure lookback:");
    console.log(struct);

    push("A shipped (causal+cost)", sA);
    push("B frictionless", sB);
    push("C optimistic (no lag)", sC);
    push("D long-only", longs);
    push("D short-only", shorts);
  }

  // ── aggregate ──────────────────────────────────────────────────────────────
  console.log("\n═══════════════════════════════════════════════════════════════════════════════");
  console.log("  AGGREGATE (mean across pairs; per-pair expectancy pooled by trade count)");
  console.log("═══════════════════════════════════════════════════════════════════════════════");
  console.log(`  ${padR("variant", 26)} ${padL("pairs", 6)} ${padL("trades", 7)} ${padL("mean expR", 10)} ${padL("med expR", 10)} ${padL("pos/neg", 8)}`);
  for (const [k, list] of Object.entries(agg)) {
    const exps = list.map((s) => s.expR);
    const n = list.reduce((s, x) => s + x.n, 0);
    const pos = exps.filter((v) => v > 0).length;
    console.log(
      `  ${padR(k, 26)} ${padL(String(list.length), 6)} ${padL(String(n), 7)} ` +
      `${padL((mean(exps) >= 0 ? "+" : "") + f(mean(exps), 3), 10)} ${padL(f(median(exps), 3), 10)} ${padL(`${pos}/${list.length - pos}`, 8)}`,
    );
  }
  const a = agg["A shipped (causal+cost)"];
  if (a) {
    const exps = a.map((s) => s.expR);
    const pooled = exps.filter((v) => v > 0).length;
    console.log(
      `\n  → ${mean(exps) > 0 ? "net-positive" : "NET-NEGATIVE"} on this sample: mean expectancy ${(mean(exps) >= 0 ? "+" : "") + f(mean(exps), 3)}R per trade ` +
      `across ${a.length} pairs, ${pooled} profitable.`,
    );
    console.log("    A single sample cannot prove a durable edge; it CAN fail one. Check the cost drag and look-ahead lines per pair.");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
