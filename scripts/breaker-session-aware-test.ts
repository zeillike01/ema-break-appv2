/**
 * SESSION-AWARE COOLDOWN TEST — should the 12h breaker expiry be extended to
 * the end of a bad session before resuming?
 *
 * Variants (all on the same guard stack + breaker, engine semantics):
 *   A. FIXED 12h          — what's live today
 *   B. AWARE: extend through ldn-ny (13–17) AND london (07–13)
 *   C. AWARE: extend through ldn-ny only
 *
 * Extension cascades: an expiry inside a bad session is pushed to that
 * session's end; if that lands in another bad session, extend again (a
 * london expiry becomes a 17:00 resume, not a 13:00 one).
 *
 * Robustness: run on BOTH windows — Sep 5→now (bad regime, where the
 * bad-session set was measured) and Sep 1→now (includes the good week 1,
 * where london was the BEST session). If B only wins in-sample, don't wire it.
 * Run: bun scripts/breaker-session-aware-test.ts   (WS=<ms> to override start)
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
const sessionEnd = (ms: number) => {
  const d = new Date(ms);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  switch (sessionOf(ms)) {
    case "asia": return Date.UTC(y, m, day, 7, 0, 0);
    case "london": return Date.UTC(y, m, day, 13, 0, 0);
    case "ldn-ny": return Date.UTC(y, m, day, 17, 0, 0);
    case "ny": return Date.UTC(y, m, day, 22, 0, 0);
    default: return Date.UTC(y, m, day + 1, 0, 0, 0); // late ends at midnight
  }
};
const fmt = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");

const cfgRow: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfgRow?.advisorShortThreshold === "number" ? cfgRow.advisorShortThreshold : 1;
const LONG_TH = typeof cfgRow?.advisorLongThreshold === "number" ? cfgRow.advisorLongThreshold : 2;

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.entryTime - b.entryTime);
console.log(`window: ${new Date(WINDOW_START).toISOString().slice(0, 10)} → now · ${rows.length} closed trades\n`);

// ── Guard verdicts (exact stack: RSI Wilder 15m, 1H gates, advisor replay) ──
type V = { rsi: boolean; longGate: boolean; shortGate: boolean; advisor: boolean };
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
      const v = verdicts.get(key(t)) ?? { rsi: false, longGate: false, shortGate: false, advisor: false };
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
    const v = verdicts.get(key(t)) ?? { rsi: false, longGate: false, shortGate: false, advisor: false };
    const pc = adv.get(t.coin);
    const pi = asOf(pc, t.signalTime), bi = asOf(btcC, t.signalTime);
    if (pc && pi >= 0) {
      const av = advisorVetoForMode(
        toFlat(pc.rows[pi]), btcC && bi >= 0 ? toFlat(btcC.rows[bi]) : null,
        t.type, t.type === "SHORT" ? SHORT_TH : LONG_TH, "both",
      );
      v.advisor = av.status === "veto";
    }
    v.longGate = t.type === "LONG" && t.htfTrend1h === "down";
    v.shortGate = t.type === "SHORT" && t.htfTrend1h === "up";
    verdicts.set(key(t), v);
  }
}

// ── Breaker sim with optional session-aware extension ──
interface Res { entered: any[]; blocked: any[]; trips: { at: number; resume: number; streak: number; extended: boolean }[]; pauseH: number }
function simulate(guards: (t: any) => boolean, bad: Set<string> | null): Res {
  let streak = 0, pausedUntil = 0, triggeredAt = 0;
  let pauseH = 0;
  const open: { t: any; exitTime: number }[] = [];
  const entered: any[] = []; const blocked: any[] = [];
  const trips: Res["trips"] = [];
  const drain = (upto: number) => {
    const due = open.filter((o) => o.exitTime <= upto).sort((a, b) => a.exitTime - b.exitTime);
    for (let i = open.length - 1; i >= 0; i--) if (open[i].exitTime <= upto) open.splice(i, 1);
    for (const { t, exitTime } of due) {
      if ((t.pnlUsd ?? 0) > 0) streak = 0; else streak++;
      if (streak >= 3 && exitTime >= pausedUntil && exitTime > triggeredAt) {
        let resume = exitTime + 12 * 3600 * 1000;
        let extended = false;
        if (bad) {
          let g = 0;
          while (bad.has(sessionOf(resume)) && g++ < 5) { resume = sessionEnd(resume); extended = true; }
        }
        pauseH += (resume - exitTime) / 3600000;
        pausedUntil = resume;
        triggeredAt = exitTime;
        trips.push({ at: exitTime, resume, streak, extended });
      }
    }
  };
  for (const t of rows) {
    drain(t.entryTime);
    if (!guards(t)) continue;
    if (t.entryTime < pausedUntil) { blocked.push(t); continue; }
    if (t.exitTime != null) open.push({ t, exitTime: t.exitTime });
    entered.push(t);
  }
  drain(Infinity);
  return { entered, blocked, trips, pauseH };
}

const pnlOf = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const equity = (s: any[]) => {
  const sorted = [...s].sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0));
  let eq = 150, peak = 150, maxDd = 0;
  for (const t of sorted) { eq += t.pnlUsd ?? 0; peak = Math.max(peak, eq); maxDd = Math.max(maxDd, peak - eq); }
  return { final: eq, maxDd };
};

const stackGuards = (t: any) => { const v = verdicts.get(key(t))!; return !v.rsi && !v.shortGate && !v.advisor; };
const all4Guards = (t: any) => { const v = verdicts.get(key(t))!; return !v.rsi && !v.shortGate && !v.advisor && !v.longGate; };

const BAD_LL = new Set(["ldn-ny", "london"]);
const BAD_LN = new Set(["ldn-ny"]);

const run = (label: string, guards: (t: any) => boolean, bad: Set<string> | null) => {
  const r = simulate(guards, bad);
  const e = equity(r.entered);
  const w = r.entered.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  const bbPnl = pnlOf(r.blocked);
  console.log(
    `${label.padEnd(34)} ${String(r.entered.length).padStart(3)} tr  WR ${((w / r.entered.length) * 100).toFixed(0).padStart(3)}%  PnL ${pnlOf(r.entered) >= 0 ? "+" : ""}${pnlOf(r.entered).toFixed(2).padStart(8)}  exp ${(pnlOf(r.entered) / r.entered.length).toFixed(2)}  maxDD $${e.maxDd.toFixed(2).padStart(6)}  eq $${e.final.toFixed(2)}  pause ${r.pauseH.toFixed(0)}h/${r.trips.length} trips  blocked-by-breaker PnL ${bbPnl >= 0 ? "+" : ""}$${bbPnl.toFixed(2)}`
  );
  return r;
};

console.log("=== STACK + BREAKER variants ===");
const a = run("A. FIXED 12h (live today)", stackGuards, null);
const b = run("B. AWARE ldn-ny+london", stackGuards, BAD_LL);
const c = run("C. AWARE ldn-ny only", stackGuards, BAD_LN);
console.log("=== ALL-4 STACK + BREAKER variants ===");
const a4 = run("A. FIXED 12h", all4Guards, null);
const b4 = run("B. AWARE ldn-ny+london", all4Guards, BAD_LL);
const c4 = run("C. AWARE ldn-ny only", all4Guards, BAD_LN);

const tripTable = (label: string, r: Res) => {
  console.log(`\n--- ${label}: trip/resume detail ---`);
  for (const t of r.trips) {
    console.log(
      `trip ${fmt(t.at)} (${sessionOf(t.at)}) after ${t.streak}L → resume ${fmt(t.resume)} (${sessionOf(t.resume)})${t.extended ? "  [EXTENDED]" : ""}`
    );
  }
};
tripTable("STACK A (fixed)", a);
tripTable("STACK B (aware)", b);
