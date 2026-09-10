/**
 * GUARD STACK BACKTEST — Sep 1 → now, paper layer2 closed trades.
 *
 * Baseline  : no guards, no advisor (raw signal engine outcomes)
 * Guards    : 1) RSI(7) long guard  (block LONG when RSI7 > 78 on signal bar)
 *             2) 1H short gate      (block SHORT when pair 1H EMA read = up)
 *             3) 1H long gate       (block LONG  when pair 1H EMA read = down)
 *             4) HTF advisor        (exact detector replay, SHORT@1v LONG@2v both)
 *
 * Stacked run = a trade passes only if NO layer blocks it. Also reports each
 * guard solo (marginal cost/value vs baseline) and the stack WITHOUT the
 * advisor (to isolate the advisor's marginal effect), plus equity-curve
 * drawdown for baseline vs full stack. 1H gate proxy = htfTrend1h logged at
 * entry (EMA20 read; live's short gate uses EMA15 — close but not identical).
 * Run: bun scripts/guard-stack-backtest.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "../src/lib/htf-advisor";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const WINDOW_START = Date.UTC(2026, 8, 1); // Sep 1 00:00 UTC
const BAR_MS = 15 * 60 * 1000;

const cfg: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfg?.advisorShortThreshold === "number" ? cfg.advisorShortThreshold : 1;
const LONG_TH = typeof cfg?.advisorLongThreshold === "number" ? cfg.advisorLongThreshold : 2;
const MODE = (cfg?.advisorMode ?? "both") as "pair" | "btc" | "both";

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.signalTime - b.signalTime);
const openCount = all.filter((t) => t.book === "layer2" && t.status === "open" && t.entryTime >= WINDOW_START).length;
console.log(`window: ${new Date(WINDOW_START).toISOString().slice(0, 10)} → now · ${rows.length} closed trades (${openCount} open excluded)\n`);

// ── 1) RSI(7) at the signal bar (15m klines) ──
type Enr = { rsi: number | null };
const enr = new Map<string, Enr>();
const pairs = [...new Set(rows.map((t) => t.coin))];

async function rsiSeries(p: string) {
  try {
    const k = await fetchKlines(p, "15m", 1000);
    const n = k.length;
    const rsi7: (number | null)[] = new Array(n).fill(null);
    let avgG = 0, avgL = 0;
    for (let i = 1; i <= 7 && i < n; i++) {
      const ch = k[i].close - k[i - 1].close;
      if (ch >= 0) avgG += ch; else avgL -= ch;
    }
    avgG /= 7; avgL /= 7;
    for (let i = 8; i < n; i++) {
      const ch = k[i].close - k[i - 1].close;
      avgG = (avgG * 6 + Math.max(ch, 0)) / 7;
      avgL = (avgL * 6 + Math.max(-ch, 0)) / 7;
      rsi7[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
    }
    const closeToIdx = new Map<number, number>();
    k.forEach((b: any, i: number) => closeToIdx.set(b.closeTime, i));
    return { rsi7, closeToIdx };
  } catch {
    return null;
  }
}

await Promise.all(pairs.map(async (p) => {
  const s = await rsiSeries(p);
  if (!s) return;
  for (const t of rows.filter((x) => x.coin === p)) {
    const boundary = Math.floor(t.entryTime / BAR_MS) * BAR_MS;
    let idx = s.closeToIdx.get(boundary);
    if (idx === undefined) {
      for (const dt of [0, -BAR_MS, BAR_MS, -2 * BAR_MS]) {
        idx = s.closeToIdx.get(boundary + dt);
        if (idx !== undefined) break;
      }
    }
    if (idx === undefined) continue;
    enr.set(`${t.coin}:${t.signalTime}`, { rsi: s.rsi7[idx] });
  }
}));

// ── 2) Advisor replay (4H klines, exact detector) ──
type Row = ReturnType<typeof evaluateAdvisor> & {};
const toFlat = (s: Row): StoredAdvisorMetrics => ({
  price: s.price, barTime: s.barTime, rsi: s.rsi, cmf: s.cmf, vwapDistPct: s.vwapDistPct,
  rsiBear: s.rsiBear, rsiBull: s.rsiBull, obvBear: s.obvBear, obvBull: s.obvBull,
  adBear: s.adBear, adBull: s.adBull, cmfBear: s.cmfBear, cmfBull: s.cmfBull,
  vwapExhaustLong: s.vwapExhaustLong, vwapExhaustShort: s.vwapExhaustShort,
  thinZoneLong: s.thinZoneLong, thinZoneShort: s.thinZoneShort,
  longStatus: s.long.status, longVotes: s.long.votes,
  shortStatus: s.short.status, shortVotes: s.short.votes,
  longReasons: s.long.reasons, shortReasons: s.short.reasons,
});
const advCache = new Map<string, { barTimes: number[]; rows: Row[] }>();

for (const p of pairs) {
  try {
    const k = await fetchKlines(p, "4h", 400);
    const barTimes: number[] = [];
    const rowsA: Row[] = [];
    for (let i = 119; i < k.length; i++) {
      const st = evaluateAdvisor(k.slice(0, i + 1), {
        advisorVetoThreshold: 2,
        advisorLongThreshold: LONG_TH,
        advisorShortThreshold: SHORT_TH,
        advisorDivergenceAgeBars: 6,
        advisorVwapExtremePct: 3,
        advisorRsiExtreme: 70,
        advisorStrongWeight: 2,
        advisorWeakWeight: 0.5,
      } as any);
      if (st) { barTimes.push(k[i].closeTime); rowsA.push(st); }
    }
    advCache.set(p, { barTimes, rows: rowsA });
  } catch { /* pair skips advisor */ }
}
const asOfIdx = (c: { barTimes: number[] } | undefined, t: number) => {
  if (!c) return -1;
  let lo = 0, hi = c.barTimes.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c.barTimes[mid] <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return idx;
};

// ── 3) Per-trade veto verdicts ──
type V = { rsi: boolean; longGate: boolean; shortGate: boolean; advisor: boolean; advSrc?: string };
const verdicts = new Map<string, V>();
for (const t of rows) {
  const key = `${t.coin}:${t.signalTime}`;
  const rsi = t.type === "LONG" && (enr.get(key)?.rsi ?? 0) > 78;
  const longGate = t.type === "LONG" && t.htfTrend1h === "down";
  const shortGate = t.type === "SHORT" && t.htfTrend1h === "up";
  let advisor = false, advSrc: string | undefined;
  const pc = advCache.get(t.coin), bc = advCache.get("BTC");
  const pi = asOfIdx(pc, t.signalTime), bi = asOfIdx(bc, t.signalTime);
  if (pc && pi >= 0) {
    const v = advisorVetoForMode(
      toFlat(pc.rows[pi]),
      bc && bi >= 0 ? toFlat(bc.rows[bi]) : null,
      t.type,
      t.type === "SHORT" ? SHORT_TH : LONG_TH,
      MODE
    );
    if (v.status === "veto") { advisor = true; advSrc = v.source; }
  }
  verdicts.set(key, { rsi, longGate, shortGate, advisor, advSrc });
}
const getV = (t: any) => verdicts.get(`${t.coin}:${t.signalTime}`)!;

// ── 4) Evaluate configurations ──
const pnl = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const stats = (label: string, s: any[]) => {
  if (!s.length) return console.log(`${label.padEnd(46)}    0 tr`);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  console.log(
    `${label.padEnd(46)} ${String(s.length).padStart(3)} tr  WR ${((w / s.length) * 100).toFixed(0).padStart(3)}%  PnL ${pnl(s).toFixed(2).padStart(8)}  exp ${(pnl(s) / s.length).toFixed(2)}`
  );
};
const run = (keep: (t: any) => boolean) => rows.filter(keep);
const blockedBy = (t: any) => {
  const v = getV(t);
  return [v.rsi && "rsi", v.longGate && "longGate", v.shortGate && "shortGate", v.advisor && `advisor${v.advSrc ? `(${v.advSrc})` : ""}`].filter(Boolean).join("+");
};

const configs: [string, (t: any) => boolean][] = [
  ["BASELINE (no guards, no advisor)", () => true],
  ["RSI long guard only", (t) => !getV(t).rsi],
  ["1H long gate only", (t) => !getV(t).longGate],
  ["1H short gate only", (t) => !getV(t).shortGate],
  ["Advisor only", (t) => !getV(t).advisor],
  ["1H gates + RSI (no advisor)", (t) => !getV(t).rsi && !getV(t).longGate && !getV(t).shortGate],
  ["FULL STACK (all 4)", (t) => { const v = getV(t); return !v.rsi && !v.longGate && !v.shortGate && !v.advisor; }],
  ["STACK w/o LONG GATE (rsi+short+advisor)", (t) => { const v = getV(t); return !v.rsi && !v.shortGate && !v.advisor; }],
];

console.log("=== CONFIG COMPARISON (Sep 1 → now) ===");
for (const [label, f] of configs) stats(label, run(f));

// equity curve drawdown, baseline vs stack
const equity = (s: any[]) => {
  const sorted = [...s].sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0));
  let eq = 150, peak = 150, maxDd = 0;
  for (const t of sorted) {
    eq += t.pnlUsd ?? 0;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak - eq);
  }
  return { final: eq, maxDd };
};
const base = run(configs[0][1]);
const full = run(configs[6][1]);
const alt = run(configs[7][1]);
const bE = equity(base), fE = equity(full), aE = equity(alt);
console.log(`\nequity (from $150 seed): baseline $${bE.final.toFixed(2)} (maxDD $${bE.maxDd.toFixed(2)}) → stack $${fE.final.toFixed(2)} (maxDD $${fE.maxDd.toFixed(2)}) → noLongGate $${aE.final.toFixed(2)} (maxDD $${aE.maxDd.toFixed(2)})`);

// per-week + side for the stack
console.log("\n=== STACK by week & side ===");
const weekOf = (ms: number) => {
  const d = new Date(ms);
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  mon.setUTCDate(mon.getUTCDate() - ((mon.getUTCDay() + 6) % 7));
  return mon.toISOString().slice(0, 10);
};
for (const wk of [...new Set(rows.map((t) => weekOf(t.entryTime)))].sort()) {
  stats(`wk ${wk} baseline`, rows.filter((t) => weekOf(t.entryTime) === wk));
  stats(`wk ${wk} STACK   `, full.filter((t) => weekOf(t.entryTime) === wk));
}
stats("LONG baseline", base.filter((t) => t.type === "LONG"));
stats("LONG stack   ", full.filter((t) => t.type === "LONG"));
stats("SHORT baseline", base.filter((t) => t.type === "SHORT"));
stats("SHORT stack   ", full.filter((t) => t.type === "SHORT"));

// veto attribution in the stack — which layer killed what
console.log("\n=== WHO blocked what (stack-removed trades, PnL they had) ===");
const removed = base.filter((t) => !full.includes(t));
const byLayer = new Map<string, { n: number; pnl: number; wins: number }>();
for (const t of removed) {
  for (const layer of blockedBy(t).split("+")) {
    const e = byLayer.get(layer) ?? { n: 0, pnl: 0, wins: 0 };
    e.n++; e.pnl += t.pnlUsd ?? 0;
    if ((t.pnlUsd ?? 0) > 0) e.wins++;
    byLayer.set(layer, e);
  }
}
for (const [layer, e] of [...byLayer.entries()].sort((a, b) => b[1].n - a[1].n)) {
  console.log(`${layer.padEnd(22)} ${String(e.n).padStart(3)} trades  PnL removed ${e.pnl >= 0 ? "+" : ""}${e.pnl.toFixed(2)}  (${e.wins} were winners)`);
}
