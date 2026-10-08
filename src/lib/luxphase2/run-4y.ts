#!/usr/bin/env bun
// Phase-4y orchestrator: same engine/execution/costs as Phase 2 (run.ts), but
// over ~4y of 1H (2022-03 -> 2026-10) for the 13 MEXC-futures coins listed 4y
// ago. Chunked so each invocation fits a bounded command:
//   bun run src/lib/luxphase2/run-4y.ts --group=s1 --coins=BTC,ETH,SOL,ADA,INJ,JASMY,AVAX
//   bun run src/lib/luxphase2/run-4y.ts --finalize   # correlation + family + config
import fs from "node:fs";
import type { Bars } from "./indicators";
import { buildCache, classify, backtest, metrics, WARMUP, FEE, SLIP, RISK, type Regime } from "./engine";
import { S1 } from "./strategies1";
import { S2 } from "./strategies2";
import { S3 } from "./strategies3";
import { S4 } from "./strategies4";

const arg = (n: string) => {
  const h = process.argv.find((a) => a.startsWith(`--${n}=`));
  return h ? h.slice(n.length + 3) : null;
};
// Overridable so an audited re-run can land beside the original and be diffed
// byte-for-byte without touching it. `--no-csv` skips the ~1.9GB of per-run
// trades/equity CSVs (the reproducibility diff only needs the metrics JSONs).
const CACHE = arg("cache") ?? "data/lab/luxalgo/cache-4y";
const RES = arg("out") ?? "data/lab/luxalgo/results-4y";
const REG = arg("reg") ?? "data/lab/luxalgo/regimes-4y";
const NO_CSV = process.argv.includes("--no-csv");
const RESUME = process.argv.includes("--resume");
const COINS4Y = ["BTC", "ETH", "SOL", "ADA", "INJ", "JASMY", "AVAX", "DOT", "DOGE", "LINK", "XRP", "ZEC", "SHIB"];
fs.mkdirSync(RES, { recursive: true });
fs.mkdirSync(REG, { recursive: true });
const GROUPS: Record<string, any[]> = { s1: S1, s2: S2, s3: S3, s4: S4, orig: S4, all: [...S1, ...S2, ...S3] };

function loadCoin(coin: string): Bars {
  const j = JSON.parse(fs.readFileSync(`${CACHE}/${coin}-1h.json`, "utf8"));
  return { t: j.time, o: j.open, h: j.high, l: j.low, c: j.close, v: j.vol ?? j.time.map(() => 0) } as Bars;
}

if (process.argv.includes("--finalize")) {
  // engine config from actual data on disk
  const bs = COINS4Y.map((coin) => ({ coin, b: loadCoin(coin) }));
  let start = 0, end = Infinity;
  for (const c of bs) { start = Math.max(start, c.b.t[0]); end = Math.min(end, c.b.t[c.b.t.length - 1]); }
  const cfg = {
    timeframe: "1H", coins: COINS4Y, windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(),
    warmupBars: WARMUP, feesPerSide: FEE, slippagePerSide: SLIP, riskPerTrade: RISK,
    execution: "next-bar-open; intrabar stop-before-target (pessimistic)",
    dataSource: "data/lab/luxalgo/cache-4y/*-1h.json (MEXC via /api/forward-klines, 8x5000-bar chunks)",
    seed: 7, engineVersion: "luxphase2-v1", dataset: "4y-13coin",
  };
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(`${CACHE}/engine-config-4y.json`, JSON.stringify(cfg, null, 1));
  fs.writeFileSync(`${RES}/_engine_config.json`, JSON.stringify(cfg, null, 1));
  // daily returns per strategy (avg across coins) from result files
  const files = fs.readdirSync(RES).filter((f) => /__.*\.json$/.test(f) && !f.startsWith("_") && !f.includes("regime_breakdown"));
  const daily: Record<string, Record<string, number>> = {};
  const famAgg: Record<string, { tr: number[]; dd: number[]; wr: number[]; pf: number[]; nt: number[] }> = {};
  for (const f of files) {
    const m = JSON.parse(fs.readFileSync(`${RES}/${f}`, "utf8"));
    if (!m.strategy) continue;
    const eqf = `${RES}/${m.strategy}__${m.coin}_equity.csv`;
    if (!fs.existsSync(eqf)) continue;
    const lines = fs.readFileSync(eqf, "utf8").trim().split("\n").slice(1);
    const byDay: Record<string, number[]> = {};
    for (const ln of lines) {
      const [ts, e] = ln.split(",");
      const d = ts.slice(0, 10);
      (byDay[d] ??= []).push(Number(e));
    }
    const days = Object.keys(byDay).sort();
    for (let i = 1; i < days.length; i++) {
      const prev = byDay[days[i - 1]], cur = byDay[days[i]];
      const r = cur[cur.length - 1] / prev[prev.length - 1] - 1;
      if (!Number.isFinite(r)) continue;
      (daily[m.strategy] ??= {})[days[i]] = ((daily[m.strategy] ?? {})[days[i]] ?? 0) + r;
    }
    const fa = (famAgg[m.family] ??= { tr: [], dd: [], wr: [], pf: [], nt: [] });
    fa.tr.push(m.total_return_pct); fa.dd.push(m.max_drawdown_pct); fa.wr.push(m.win_rate_pct);
    fa.pf.push(Math.min(m.profit_factor, 10)); fa.nt.push(m.num_trades);
  }
  const slugs = Object.keys(daily);
  for (const sl of slugs) for (const d of Object.keys(daily[sl])) daily[sl][d] /= COINS4Y.length;
  const days = [...new Set(slugs.flatMap((sl) => Object.keys(daily[sl])))].sort();
  const series: Record<string, number[]> = {};
  for (const sl of slugs) series[sl] = days.map((d) => daily[sl][d] ?? 0);
  const mean = (a: number[]) => a.reduce((x, v) => x + v, 0) / a.length;
  let cor = "strategy," + slugs.join(",") + "\n";
  for (const a of slugs) {
    const row = [a];
    for (const bb of slugs) {
      const A = series[a], Bc = series[bb];
      const ma = mean(A), mb = mean(Bc);
      let num = 0, da = 0, db = 0;
      for (let i = 0; i < A.length; i++) { num += (A[i] - ma) * (Bc[i] - mb); da += (A[i] - ma) ** 2; db += (Bc[i] - mb) ** 2; }
      row.push(da > 0 && db > 0 ? (num / Math.sqrt(da * db)).toFixed(3) : "0.000");
    }
    cor += row.join(",") + "\n";
  }
  fs.writeFileSync(`${RES}/strategy_correlation.csv`, cor);
  const fam: Record<string, any> = {};
  for (const [f, v] of Object.entries(famAgg)) {
    const av = (a: number[]) => Math.round((1000 * a.reduce((x, y) => x + y, 0)) / a.length) / 1000;
    fam[f] = { runs: v.tr.length, avg_total_return_pct: av(v.tr), avg_max_drawdown_pct: av(v.dd), avg_win_rate_pct: av(v.wr), avg_profit_factor: av(v.pf), avg_num_trades: av(v.nt) };
  }
  fs.writeFileSync(`${RES}/family_summary.json`, JSON.stringify(fam, null, 1));
  console.log(`finalize: ${files.length} result files, ${slugs.length} strategies, ${days.length} days`);
  process.exit(0);
}

let group = GROUPS[arg("group") ?? "all"] ?? GROUPS.all;
const onlySlugs = (arg("slugs") ?? "").split(",").filter(Boolean);
if (onlySlugs.length) group = group.filter((s: any) => onlySlugs.includes(s.slug));
const coins = (arg("coins") ?? COINS4Y.join(",")).split(",").filter((c) => COINS4Y.includes(c));
if (!coins.length) { console.error("no valid coins"); process.exit(1); }
console.log(`group=${arg("group") ?? "all"} (${group.length} strats) coins=${coins.join(",")}`);

// load + regimes (cache per coin once)
const sliced = coins.map((coin) => ({ coin, b: loadCoin(coin) }));
const REGIMES: Record<string, Regime[]> = {};
for (const { coin, b } of sliced) {
  const rp = `${REG}/${coin}_1h_regimes.csv`;
  if (!fs.existsSync(rp)) {
    const c = buildCache(b);
    const labels = b.t.map((_, i) => classify(b, c, i));
    REGIMES[coin] = labels;
    let csv = "timestamp,regime,adx,atr_ratio\n";
    for (let i = 0; i < b.t.length; i++) {
      let sum = 0, n = 0;
      for (let k = Math.max(0, i - 29); k <= i; k++) { if (Number.isFinite(c.atr14[k])) { sum += c.atr14[k]; n++; } }
      const avg = n ? sum / n : 1;
      csv += `${new Date(b.t[i]).toISOString()},${labels[i]},${Number.isFinite(c.adx[i]) ? c.adx[i].toFixed(1) : ""},${Number.isFinite(c.atr14[i]) ? (c.atr14[i] / avg).toFixed(2) : ""}\n`;
    }
    fs.writeFileSync(rp, csv);
  } else {
    const lines = fs.readFileSync(rp, "utf8").trim().split("\n").slice(1);
    REGIMES[coin] = lines.map((l) => l.split(",")[1] as Regime);
  }
}
console.log("regimes ready");

const t0 = Date.now();
let runs = 0;
for (const s of group) {
  for (const { coin, b } of sliced) {
    const key = `${s.slug}__${coin}`;
    if (RESUME && fs.existsSync(`${RES}/${key}.json`) && fs.existsSync(`${RES}/${key}_regime_breakdown.json`)) continue;
    const res = backtest(b, s, REGIMES[coin], WARMUP);
    const bh = ((b.c[b.c.length - 1] / b.c[WARMUP]) - 1) * 100;
    const m = metrics(res.equity, res.trades, WARMUP, bh);
    fs.writeFileSync(`${RES}/${key}.json`, JSON.stringify({ strategy: s.slug, family: s.family, coin, ...m, exposure_pct: Math.round(res.exposure * 100000) / 1000 }, null, 1));
    if (!NO_CSV) {
      let tc = "entry_time,exit_time,direction,entry_price,exit_price,size,notional,pnl,pnl_pct,exit_reason,regime_at_entry,regime_at_exit,hold_bars\n";
      for (const t of res.trades) tc += `${new Date(t.entryTime).toISOString()},${new Date(t.exitTime).toISOString()},${t.direction},${t.entryPrice},${t.exitPrice},${t.notional / t.entryPrice},${t.notional.toFixed(2)},${t.pnl.toFixed(2)},${t.pnlPct.toFixed(3)},${t.exitReason},${t.regimeIn},${t.regimeOut},${t.holdBars}\n`;
      fs.writeFileSync(`${RES}/${key}_trades.csv`, tc);
      let ec = "timestamp,equity,drawdown_pct\n";
      let peak = 10000;
      for (let i = WARMUP; i < b.t.length; i++) {
        const e = res.equity[i];
        if (e > peak) peak = e;
        ec += `${new Date(b.t[i]).toISOString()},${e.toFixed(2)},${(((peak - e) / peak) * 100).toFixed(3)}\n`;
      }
      fs.writeFileSync(`${RES}/${key}_equity.csv`, ec);
    }
    const regs: Regime[] = ["trend_up", "trend_down", "ranging", "high_vol", "low_vol", "neutral"];
    const bd: Record<string, any> = {};
    for (const rg of regs) {
      const ts = res.trades.filter((t) => t.regimeIn === rg);
      const w = ts.filter((t) => t.pnl > 0);
      const gw = w.reduce((a, t) => a + t.pnl, 0), gl = -ts.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
      const rets = ts.map((t) => t.pnlPct);
      bd[rg] = {
        trades: ts.length, win_rate_pct: ts.length ? Math.round((10000 * w.length) / ts.length) / 100 : 0,
        profit_factor: gl > 0 ? Math.round((1000 * gw) / gl) / 1000 : gw > 0 ? 99 : 0,
        avg_return_pct: ts.length ? Math.round((1000 * rets.reduce((a, v) => a + v, 0)) / ts.length) / 1000 : 0,
        total_return_pct: Math.round(rets.reduce((a, v) => a + v, 0) * 1000) / 1000,
      };
    }
    fs.writeFileSync(`${RES}/${key}_regime_breakdown.json`, JSON.stringify(bd, null, 1));
    runs++;
  }
  console.log(`done ${s.slug} (${((Date.now() - t0) / 1000).toFixed(0)}s, ${runs} runs)`);
}
console.log(`CHUNK DONE runs=${runs} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
