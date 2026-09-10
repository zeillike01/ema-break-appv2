/**
 * SESSION BLOCKS vs CIRCUIT BREAKER — and the persistence question.
 *
 * The user's idea: drop the breaker, block the unprofitable sessions instead.
 * This tests that on two windows (Sep 5→now = the in-sample bad regime;
 * Sep 1→now = includes the good week where LONDON was the best session) and
 * prints a week-by-week session table — the honest persistence check.
 *
 * Variants (all on the guard stack: RSI + 1H short gate + advisor):
 *   STACK            — guards only
 *   STACK+BRK        — guards + fixed 12h breaker (live today)
 *   STACK+BLOCK(l+l) — guards + block ldn-ny AND london (this window's losers)
 *   STACK+BLOCK(l)   — guards + block ldn-ny only (bad in BOTH weeks)
 *   STACK+BLOCK(L)   — guards + ldn-ny LONG-only block (the −$93 bucket)
 *   STACK+BLOCK(L)+BRK — both protections together
 * Run: bun scripts/session-block-vs-breaker.ts   (WS=<ms> to override start)
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "../src/lib/htf-advisor";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const WINDOW_START = process.env.WS ? Number(process.env.WS) : Date.UTC(2026, 8, 5);
const BAR_MS = 15 * 60 * 1000;
const sessionOf = (ms: number) => {
  const h = new Date(ms).getUTCHours();
  return h < 7 ? "asia" : h < 13 ? "london" : h < 17 ? "ldn-ny" : h < 22 ? "ny" : "late";
};

const cfgRow: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfgRow?.advisorShortThreshold === "number" ? cfgRow.advisorShortThreshold : 1;
const LONG_TH = typeof cfgRow?.advisorLongThreshold === "number" ? cfgRow.advisorLongThreshold : 2;

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.entryTime - b.entryTime);
console.log(`window: ${new Date(WINDOW_START).toISOString().slice(0, 10)} → now · ${rows.length} closed trades\n`);

// ── Guard verdicts (same stack as live) ──
type V = { rsi: boolean; shortGate: boolean; advisor: boolean };
const verdicts = new Map<string, V>();
const key = (t: any) => `${t.coin}:${t.signalTime}`;
const pairs = [...new Set(rows.map((t) => t.coin))];
await Promise.all(pairs.map(async (p) => {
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
    const idxBy = new Map<number, number>();
    k.forEach((b: any, i: number) => idxBy.set(b.closeTime, i));
    for (const t of rows.filter((x) => x.coin === p)) {
      const boundary = Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      let idx = idxBy.get(boundary);
      if (idx === undefined) for (const dt of [0, -BAR_MS, BAR_MS, -2 * BAR_MS]) {
        idx = idxBy.get(boundary + dt); if (idx !== undefined) break;
      }
      if (idx === undefined) continue;
      const v = verdicts.get(key(t)) ?? { rsi: false, shortGate: false, advisor: false };
      v.rsi = t.type === "LONG" && (rsi7[idx] ?? 0) > 78;
      verdicts.set(key(t), v);
    }
  } catch { /* skip */ }
}));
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
const adv = new Map<string, { barTimes: number[]; rows: Row[] }>();
for (const p of pairs) {
  try {
    const k = await fetchKlines(p, "4h", 400);
    const bt: number[] = []; const rr: Row[] = [];
    for (let i = 119; i < k.length; i++) {
      const st = evaluateAdvisor(k.slice(0, i + 1), {
        advisorVetoThreshold: 2, advisorLongThreshold: LONG_TH, advisorShortThreshold: SHORT_TH,
        advisorDivergenceAgeBars: 6, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
        advisorStrongWeight: 2, advisorWeakWeight: 0.5,
      } as any);
      if (st) { bt.push(k[i].closeTime); rr.push(st); }
    }
    adv.set(p, { barTimes: bt, rows: rr });
  } catch { /* skip */ }
}
const asOf = (c: { barTimes: number[] } | undefined, t: number) => {
  if (!c) return -1;
  let lo = 0, hi = c.barTimes.length - 1, idx = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (c.barTimes[m] <= t) { idx = m; lo = m + 1; } else hi = m - 1; }
  return idx;
};
{
  const btcC = adv.get("BTC");
  for (const t of rows) {
    const v = verdicts.get(key(t)) ?? { rsi: false, shortGate: false, advisor: false };
    const pc = adv.get(t.coin);
    const pi = asOf(pc, t.signalTime), bi = asOf(btcC, t.signalTime);
    if (pc && pi >= 0) {
      const av = advisorVetoForMode(
        toFlat(pc.rows[pi]), btcC && bi >= 0 ? toFlat(btcC.rows[bi]) : null,
        t.type, t.type === "SHORT" ? SHORT_TH : LONG_TH, "both",
      );
      v.advisor = av.status === "veto";
    }
    v.shortGate = t.type === "SHORT" && t.htfTrend1h === "up";
    verdicts.set(key(t), v);
  }
}

// ── Week-by-week session table (persistence view) ──
const weekOf = (ms: number) => {
  const d = new Date(ms);
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  mon.setUTCDate(mon.getUTCDate() - ((mon.getUTCDay() + 6) % 7));
  return mon.toISOString().slice(0, 10);
};
console.log("=== SESSION PnL BY WEEK (baseline, persistence check) ===");
const weeks = [...new Set(rows.map((t) => weekOf(t.entryTime)))].sort();
console.log(`${"session".padEnd(10)} ${weeks.map((w) => w.slice(5)).map((w) => w.padStart(12)).join("")}`);
for (const ses of ["asia", "london", "ldn-ny", "ny", "late"]) {
  const cells = weeks.map((w) => {
    const s = rows.filter((t) => weekOf(t.entryTime) === w && (t.session ?? sessionOf(t.entryTime)) === ses);
    const p = s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
    return `${p >= 0 ? "+" : ""}${p.toFixed(1)} (${s.length})`.padStart(12);
  });
  console.log(`${ses.padEnd(10)} ${cells.join("")}`);
}

// ── Sim: guards (static) + optional breaker (sequential) ──
function simulate(guards: (t: any) => boolean, breakerOn: boolean) {
  let streak = 0, pausedUntil = 0, triggeredAt = 0;
  const open: { t: any; exitTime: number }[] = [];
  const entered: any[] = [];
  const drain = (upto: number) => {
    const due = open.filter((o) => o.exitTime <= upto).sort((a, b) => a.exitTime - b.exitTime);
    for (let i = open.length - 1; i >= 0; i--) if (open[i].exitTime <= upto) open.splice(i, 1);
    for (const { t, exitTime } of due) {
      if ((t.pnlUsd ?? 0) > 0) streak = 0; else streak++;
      if (breakerOn && streak >= 3 && exitTime >= pausedUntil && exitTime > triggeredAt) {
        pausedUntil = exitTime + 12 * 3600 * 1000;
        triggeredAt = exitTime;
      }
    }
  };
  for (const t of rows) {
    drain(t.entryTime);
    if (!guards(t)) continue;
    if (breakerOn && t.entryTime < pausedUntil) continue;
    if (t.exitTime != null) open.push({ t, exitTime: t.exitTime });
    entered.push(t);
  }
  drain(Infinity);
  return entered;
}
const pnlOf = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const equity = (s: any[]) => {
  const sorted = [...s].sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0));
  let eq = 150, peak = 150, maxDd = 0;
  for (const t of sorted) { eq += t.pnlUsd ?? 0; peak = Math.max(peak, eq); maxDd = Math.max(maxDd, peak - eq); }
  return { final: eq, maxDd };
};
const stack = (t: any) => { const v = verdicts.get(key(t))!; return !v.rsi && !v.shortGate && !v.advisor; };
const inSes = (t: any, ...ses: string[]) => ses.includes(t.session ?? sessionOf(t.entryTime));

const configs: [string, (t: any) => boolean, boolean][] = [
  ["STACK (guards only)", stack, false],
  ["STACK + BREAKER (live)", stack, true],
  ["STACK + BLOCK ldn-ny+london", (t) => stack(t) && !inSes(t, "ldn-ny", "london"), false],
  ["STACK + BLOCK ldn-ny", (t) => stack(t) && !inSes(t, "ldn-ny"), false],
  ["STACK + BLOCK ldn-ny LONGs", (t) => stack(t) && !(inSes(t, "ldn-ny") && t.type === "LONG"), false],
  ["STACK + BLOCK(lL) + BREAKER", (t) => stack(t) && !(inSes(t, "ldn-ny") && t.type === "LONG"), true],
];
console.log("\n=== CONFIG COMPARISON ===");
for (const [label, g, brk] of configs) {
  const s = simulate(g, brk);
  const e = equity(s);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  console.log(
    `${label.padEnd(30)} ${String(s.length).padStart(3)} tr  WR ${((w / s.length) * 100).toFixed(0).padStart(3)}%  PnL ${pnlOf(s) >= 0 ? "+" : ""}${pnlOf(s).toFixed(2).padStart(8)}  exp ${(pnlOf(s) / s.length).toFixed(2)}  maxDD $${e.maxDd.toFixed(2).padStart(6)}  eq $${e.final.toFixed(2)}`
  );
}
