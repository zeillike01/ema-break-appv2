#!/usr/bin/env bun
// Day-trader multi-TF backtest (4H bias -> 1H zone -> 15M sweep+BOS -> 5M FVG/engulf).
// Uses the shipped strategy code verbatim (src/lib/strategies/day-trader.ts)
// over the longest window the venue retains for 15m/5m (~Oct 2025+, probed
// 2026-10-08: 15m/5m return 0 rows before ~2025-10-15, so a literal 4y LTF
// backtest is impossible from MEXC — this runs the max feasible window).
// Execution: signal on 5m close; stop/target wick-aware, stop-first
// (pessimistic, like luxphase2 engine); 0.05% fee + 0.05% slippage per side;
// 1% risk/trade, notional capped 2x equity; one position per coin at a time;
// BE at +1R, 50% partial at +2R per manage().
// Usage:
//   bun run src/lib/run-day-trader-lab.ts --coins=BTC --start=2025-12-01 --end=2026-09-19
//   bun run src/lib/run-day-trader-lab.ts --coins=BTC,ETH,SOL --resume
import fs from "node:fs";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  evaluate, manage, defaultConfig, type Candle, type Trade as StratTrade,
} from "./strategies/day-trader";

const arg = (n: string) => {
  const h = process.argv.find((a) => a.startsWith(`--${n}=`));
  return h ? h.slice(n.length + 3) : null;
};
const COINS = (arg("coins") ?? "BTC").split(",").filter(Boolean);
const START = Date.parse(arg("start") ?? "2025-12-01T00:00:00Z");
const END = Date.parse(arg("end") ?? "2026-09-19T00:00:00Z");
const OUT = arg("out") ?? "data/lab/day-trader";
const RESUME = process.argv.includes("--resume");
const SOURCE = arg("source") ?? "mexc"; // mexc = kline-cache, okx = data/klines-okx
const OKX_DIR = arg("okx-dir") ?? "data/klines-okx";
const FEE = 0.0005, SLIP = 0.0005;
const EQUITY0 = 10000;
fs.mkdirSync(OUT, { recursive: true });

const toC = (b: CachedKline): Candle => ({
  time: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
});

type DoneTrade = {
  coin: string; side: string; entryTime: string; exitTime: string;
  entry: number; exit: number; stop: number; target: number;
  pnl: number; pnlR: number; exitReason: string; holdMin: number;
};

async function runCoin(coin: string) {
  const outPath = `${OUT}/${coin}.json`;
  if (RESUME && fs.existsSync(outPath)) {
    console.log(`${coin}: resumed (exists, --resume)`);
    return JSON.parse(fs.readFileSync(outPath, "utf8"));
  }
  let c4: Candle[], c1: Candle[], c15: Candle[], c5: Candle[];
  if (SOURCE === "okx") {
    const loadOkx = (iv: string): Candle[] => {
      const j = JSON.parse(fs.readFileSync(`${OKX_DIR}/${coin}-${iv}.json`, "utf8"));
      const out: Candle[] = [];
      for (let i = 0; i < j.time.length; i++) {
        if (j.time[i] < START - 130 * 4 * 3_600_000 || j.time[i] > END) continue;
        out.push({ time: j.time[i], open: j.open[i], high: j.high[i], low: j.low[i], close: j.close[i], volume: j.vol[i] });
      }
      return out;
    };
    c4 = loadOkx("4h"); c1 = loadOkx("1h"); c15 = loadOkx("15m"); c5 = loadOkx("5m");
  } else {
    const [b4h, b1h, b15, b5] = await Promise.all([
      getCachedKlines(coin, "4h", { startMs: START - 120 * 4 * 3_600_000, endMs: END }),
      getCachedKlines(coin, "1h", { startMs: START - 200 * 3_600_000, endMs: END }),
      getCachedKlines(coin, "15m", { startMs: START - 200 * 900_000, endMs: END }),
      getCachedKlines(coin, "5m", { startMs: START - 600 * 300_000, endMs: END }),
    ]);
    c4 = b4h.map(toC); c1 = b1h.map(toC); c15 = b15.map(toC); c5 = b5.map(toC);
  }
  if (!c5.length || !c15.length || !c1.length || !c4.length) {
    console.log(`${coin}: missing data (4h=${c4.length} 1h=${c1.length} 15m=${c15.length} 5m=${c5.length}), skipped`);
    return null;
  }
  // indices of first bars >= START
  let i5 = c5.findIndex((x) => x.time >= START);
  if (i5 < 0) { console.log(`${coin}: no 5m bars in window`); return null; }
  let p4 = 0, p1 = 0, p15 = 0;
  const adv = (arr: Candle[], t: number, from: number) => {
    let p = from;
    while (p + 1 < arr.length && arr[p + 1].time <= t) p++;
    return p;
  };
  let equity = EQUITY0;
  let dayKey = "";
  let tradesToday = 0, realizedToday = 0;
  let open: { t: StratTrade; entryTime: number; riskUsd: number; realized: number; size0: number } | null = null;
  const done: DoneTrade[] = [];
  const cfg = defaultConfig;
  let evals = 0, signals = 0;

  for (let i = i5; i < c5.length; i++) {
    const bar = c5[i];
    const t = bar.time;
    p4 = adv(c4, t, p4); p1 = adv(c1, t, p1); p15 = adv(c15, t, p15);
    if (p4 < 60 || p1 < 60 || p15 < 80 || i < i5 + 10) continue;
    const dk = new Date(t).toISOString().slice(0, 10);
    if (dk !== dayKey) { dayKey = dk; tradesToday = 0; realizedToday = 0; }

    if (open) {
      const dir = open.t.side === "long" ? 1 : -1;
      // wick-aware, stop-first (pessimistic)
      const stopHit = dir === 1 ? bar.low <= open.t.stop : bar.high >= open.t.stop;
      const tgtHit = dir === 1 ? bar.high >= open.t.target : bar.low <= open.t.target;
      const px = (p: number) => p;
      if (stopHit) {
        const fee = (open.t.entry * open.t.size + open.t.stop * open.t.size) * (FEE + SLIP);
        const pnl = (open.t.stop - open.t.entry) * dir * open.t.size - fee + open.realized;
        equity += pnl; realizedToday += pnl;
        done.push({ coin, side: open.t.side, entryTime: new Date(open.entryTime).toISOString(), exitTime: new Date(t).toISOString(), entry: open.t.entry, exit: open.t.stop, stop: open.t.initialStop, target: open.t.target, pnl: Math.round(pnl * 100) / 100, pnlR: Math.round((pnl / open.riskUsd) * 1000) / 1000, exitReason: open.t.movedToBE ? "stop-BE" : "stop", holdMin: Math.round((t - open.entryTime) / 60000) });
        open = null; continue;
      }
      if (tgtHit) {
        const fee = (open.t.entry * open.t.size + open.t.target * open.t.size) * (FEE + SLIP);
        const pnl = (open.t.target - open.t.entry) * dir * open.t.size - fee + open.realized;
        equity += pnl; realizedToday += pnl;
        done.push({ coin, side: open.t.side, entryTime: new Date(open.entryTime).toISOString(), exitTime: new Date(t).toISOString(), entry: open.t.entry, exit: open.t.target, stop: open.t.initialStop, target: open.t.target, pnl: Math.round(pnl * 100) / 100, pnlR: Math.round((pnl / open.riskUsd) * 1000) / 1000, exitReason: "target", holdMin: Math.round((t - open.entryTime) / 60000) });
        open = null; continue;
      }
      const r = manage(open.t, px(bar.close));
      if (r.action === "take_partial") {
        // close half at close
        const half = open.t.size / 2;
        const fee = (bar.close * half + bar.close * half) * 0; // fee accounted at final close; accrue slippage-free approx below
        void fee;
        const gross = (bar.close - open.t.entry) * dir * half;
        const cost = (open.t.entry * half + bar.close * half) * (FEE + SLIP);
        const part = gross - cost;
        open.realized += part; realizedToday += part; equity += part;
        open.t = r.trade;
      } else if (r.action === "move_to_breakeven") {
        open.t = r.trade;
      }
      continue;
    }

    // flat: only evaluate in-session 5m closes (evaluate re-checks anyway)
    const h = new Date(t).getUTCHours(), d = new Date(t).getUTCDay();
    if (d === 0 || d === 6) continue;
    if (!((h >= 7 && h < 11) || (h >= 13 && h < 17))) continue;
    const s4 = c4.slice(Math.max(0, p4 - 119), p4 + 1);
    const s1 = c1.slice(Math.max(0, p1 - 149), p1 + 1);
    const s15 = c15.slice(Math.max(0, p15 - 119), p15 + 1);
    const s5 = c5.slice(Math.max(0, i - 399), i + 1);
    evals++;
    const res = evaluate(
      { c4h: s4, c1h: s1, c15: s15, c5: s5 },
      { equity, tradesToday, realizedPnlToday: realizedToday },
      cfg,
    );
    if (!res.signal) continue;
    signals++;
    const sg = res.signal;
    // cap notional 2x equity (same as luxphase2 engine)
    let size = sg.size;
    const notion = size * sg.entry;
    if (notion > equity * 2) size = (equity * 2) / sg.entry;
    const riskUsd = Math.abs(sg.entry - sg.stop) * size;
    // entry fee accrual at open (half the round trip); rest at close
    const openCost = sg.entry * size * (FEE + SLIP);
    equity -= openCost; realizedToday -= openCost;
    open = {
      t: { side: sg.side, entry: sg.entry, initialStop: sg.stop, stop: sg.stop, target: sg.target, size, movedToBE: false, partialTaken: false },
      entryTime: t, riskUsd: riskUsd || 1, realized: -openCost, size0: size,
    };
    tradesToday++;
  }
  // eod close
  if (open) {
    const last = c5[c5.length - 1];
    const dir = open.t.side === "long" ? 1 : -1;
    const fee = last.close * open.t.size * (FEE + SLIP);
    const pnl = (last.close - open.t.entry) * dir * open.t.size - fee + open.realized;
    equity += pnl;
    done.push({ coin, side: open.t.side, entryTime: new Date(open.entryTime).toISOString(), exitTime: new Date(last.time).toISOString(), entry: open.t.entry, exit: last.close, stop: open.t.initialStop, target: open.t.target, pnl: Math.round(pnl * 100) / 100, pnlR: Math.round((pnl / open.riskUsd) * 1000) / 1000, exitReason: "eod", holdMin: Math.round((last.time - open.entryTime) / 60000) });
    open = null;
  }
  const wins = done.filter((t) => t.pnl > 0);
  const gw = wins.reduce((a, t) => a + t.pnl, 0);
  const gl = -done.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
  const weeks = (END - START) / (7 * 86400000);
  const summary = {
    coin, window: `${new Date(START).toISOString().slice(0, 10)}→${new Date(END).toISOString().slice(0, 10)}`,
    bars5m: c5.length, evals, signals, trades: done.length,
    tradesPerWeek: Math.round((done.length / weeks) * 100) / 100,
    winRate: done.length ? Math.round((10000 * wins.length) / done.length) / 100 : 0,
    profitFactor: gl > 0 ? Math.round((1000 * gw) / gl) / 1000 : gw > 0 ? 99 : 0,
    netPnl: Math.round(done.reduce((a, t) => a + t.pnl, 0) * 100) / 100,
    netR: Math.round(done.reduce((a, t) => a + t.pnlR, 0) * 100) / 100,
    equityEnd: Math.round(equity * 100) / 100,
    retPct: Math.round(((equity / EQUITY0 - 1) * 100) * 100) / 100,
  };
  fs.writeFileSync(outPath, JSON.stringify({ summary, trades: done }, null, 1));
  console.log(`${coin}: ${done.length} trades, ${summary.tradesPerWeek}/wk, WR ${summary.winRate}%, PF ${summary.profitFactor}, netR ${summary.netR}, ret ${summary.retPct}%`);
  return { summary, trades: done };
}

const all: any[] = [];
for (const c of COINS) {
  try { const r = await runCoin(c); if (r) all.push(r); }
  catch (e: any) { console.error(`${c}: ERROR ${e?.message ?? e}`); }
}
if (all.length > 1) {
  const weeks = (END - START) / (7 * 86400000);
  const T = all.reduce((a, r) => a + r.summary.trades, 0);
  const W = all.reduce((a, r) => a + r.summary.netR, 0);
  console.log(`TOTAL: ${T} trades across ${all.length} coins / ${weeks.toFixed(1)} wks = ${(T / weeks).toFixed(2)}/wk portfolio, ${(T / weeks / all.length).toFixed(2)}/wk/coin, netR ${W.toFixed(1)}`);
}
