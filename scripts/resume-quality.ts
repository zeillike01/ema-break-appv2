/**
 * RESUME QUALITY — does the fixed 12h cooldown expire into a profitable
 * session, or is it luck? For every breaker trip (baseline sim, and the live
 * stack+breaker sim), report: resume session + that session's baseline
 * expectancy, what the baseline actually printed in the first 3h after
 * resume, and how long until the next trip.
 * Window: Sep 5 00:00 UTC → now. Run: bun scripts/resume-quality.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "../src/lib/htf-advisor";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const WINDOW_START = Date.UTC(2026, 8, 5);

const sessionOf = (ms: number) => {
  const h = new Date(ms).getUTCHours();
  return h < 7 ? "asia" : h < 13 ? "london" : h < 17 ? "ldn-ny" : h < 22 ? "ny" : "late";
};
const fmt = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");

const cfgRow: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfgRow?.advisorShortThreshold === "number" ? cfgRow.advisorShortThreshold : 1;
const LONG_TH = typeof cfgRow?.advisorLongThreshold === "number" ? cfgRow.advisorLongThreshold : 2;

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.entryTime - b.entryTime);

// Session expectancy reference (baseline, this window)
const sesExp = new Map<string, { pnl: number; n: number }>();
for (const t of rows) {
  const s = t.session ?? "?";
  const e = sesExp.get(s) ?? { pnl: 0, n: 0 };
  e.pnl += t.pnlUsd ?? 0;
  e.n++;
  sesExp.set(s, e);
}
const sesRef = (s: string) => {
  const e = sesExp.get(s);
  if (!e) return `${s} (no baseline trades)`;
  return `${s} (baseline exp ${e.pnl / e.n >= 0 ? "+" : ""}${(e.pnl / e.n).toFixed(2)})`;
};

// Guard verdicts (advisor replay + RSI + 1H gates)
const BAR_MS = 15 * 60 * 1000;
const pairs = [...new Set(rows.map((t) => t.coin))];
const verdicts = new Map<string, { rsi: boolean; shortGate: boolean }>();
const key = (t: any) => `${t.coin}:${t.signalTime}`;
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
      verdicts.set(key(t), { rsi: t.type === "LONG" && (rsi7[idx] ?? 0) > 78, shortGate: false });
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
const btcC = adv.get("BTC");
for (const t of rows) {
  const v = verdicts.get(key(t)) ?? { rsi: false, shortGate: false };
  const pc = adv.get(t.coin);
  const pi = asOf(pc, t.signalTime), bi = asOf(btcC, t.signalTime);
  if (pc && pi >= 0) {
    const av = advisorVetoForMode(
      toFlat(pc.rows[pi]), btcC && bi >= 0 ? toFlat(btcC.rows[bi]) : null,
      t.type, t.type === "SHORT" ? SHORT_TH : LONG_TH, "both",
    );
    if (av.status === "veto" && t.type === "SHORT") v.shortGate = true; // advisor short veto ≈ short-side blocker for the sim
  }
  v.shortGate = v.shortGate || (t.type === "SHORT" && t.htfTrend1h === "up");
  verdicts.set(key(t), v);
}

// Sequential breaker sim (engine semantics)
type Trip = { at: number; resume: number; streak: number };
function simulate(guarded: boolean): Trip[] {
  let streak = 0, pausedUntil = 0, triggeredAt = 0;
  const open: { t: any; exitTime: number }[] = [];
  const trips: Trip[] = [];
  const drain = (upto: number) => {
    const due = open.filter((o) => o.exitTime <= upto).sort((a, b) => a.exitTime - b.exitTime);
    for (let i = open.length - 1; i >= 0; i--) if (open[i].exitTime <= upto) open.splice(i, 1);
    for (const { t, exitTime } of due) {
      if ((t.pnlUsd ?? 0) > 0) streak = 0; else streak++;
      if (streak >= 3 && exitTime >= pausedUntil && exitTime > triggeredAt) {
        pausedUntil = exitTime + 12 * 3600 * 1000;
        triggeredAt = exitTime;
        trips.push({ at: exitTime, resume: pausedUntil, streak });
      }
    }
  };
  for (const t of rows) {
    drain(t.entryTime);
    if (guarded) {
      const v = verdicts.get(key(t))!;
      if (v.rsi || v.shortGate) continue;
    }
    if (t.exitTime != null) open.push({ t, exitTime: t.exitTime });
  }
  drain(Infinity);
  return trips;
}
const pnlOf = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);

const report = (label: string, trips: Trip[]) => {
  console.log(`\n=== ${label} ===`);
  let good = 0;
  for (let i = 0; i < trips.length; i++) {
    const trip = trips[i];
    const s = sessionOf(trip.resume);
    const e = sesExp.get(s);
    const exp = e ? e.pnl / e.n : 0;
    const goodResume = exp > 0;
    if (goodResume) good++;
    const next = trips[i + 1];
    const gap = next ? `${((next.at - trip.resume) / 3600000).toFixed(1)}h` : "window end";
    const after = rows.filter((t) => t.entryTime >= trip.resume && t.entryTime < trip.resume + 3 * 3600000);
    const afterPnl = pnlOf(after);
    const afterW = after.filter((t) => (t.pnlUsd ?? 0) > 0).length;
    console.log(
      `resume ${fmt(trip.resume)} : ${sesRef(s).padEnd(30)} | first 3h baseline: ${String(after.length).padStart(2)} tr ${afterW}W/${after.length - afterW}L ${afterPnl >= 0 ? "+" : ""}$${afterPnl.toFixed(2)} | next trip in ${gap}`
    );
  }
  console.log(`→ ${good}/${trips.length} resumes landed in a net-positive session`);
};

report("BASELINE breaker (unguarded)", simulate(false));
report("LIVE config (stack + breaker)", simulate(true));
