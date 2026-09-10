/**
 * SEP 5 → NOW BACKTEST — all guards + the loss-streak circuit breaker.
 *
 * Layers replayed on the paper layer2 ledger (each trade's own verdict):
 *   RSI(7) long guard  — Wilder RSI on the signal bar, block LONG > 78
 *   1H short gate      — block SHORT when the pair's 1H read was "up"
 *   1H long gate       — block LONG  when the pair's 1H read was "down"
 *   HTF advisor        — exact detector replay (SHORT@1v, LONG@2v, mode both)
 *   LOSS-STREAK BREAKER— sequential sim: 3 consecutive losses (of ENTERED
 *                        trades) pause all entries for 12h, then resume.
 *
 * The breaker needs an EVENT-DRIVEN sim (not static filtering): entries and
 * closes interleave, a pause blocks entries that had already passed the
 * other guards, and closes during a pause still update the streak. The sim
 * mirrors src/lib/live-breaker.ts semantics: pnl > 0 resets the streak,
 * pnl <= 0 extends it; a trip only fires while NOT already paused (no pause
 * extension mid-cooldown); no entries → no closes → stale streaks can't
 * chain pauses.
 *
 * Run: bun scripts/sep5-breaker-backtest.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "../src/lib/htf-advisor";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const WINDOW_START = process.env.WS ? Number(process.env.WS) : Date.UTC(2026, 8, 5);
const BAR_MS = 15 * 60 * 1000;

const cfgRow: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfgRow?.advisorShortThreshold === "number" ? cfgRow.advisorShortThreshold : 1;
const LONG_TH = typeof cfgRow?.advisorLongThreshold === "number" ? cfgRow.advisorLongThreshold : 2;
const MODE = (cfgRow?.advisorMode ?? "both") as "pair" | "btc" | "both";

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.entryTime - b.entryTime);
const openCount = all.filter((t) => t.book === "layer2" && t.status === "open" && t.entryTime >= WINDOW_START).length;
console.log(`window: ${new Date(WINDOW_START).toISOString().slice(0, 10)} → now · ${rows.length} closed trades (${openCount} open excluded) · breaker spec 3 losses → 12h\n`);

// ── Verdicts: RSI (Wilder 15m), 1H gates (logged read), advisor (4h replay) ──
type V = { rsi: boolean; longGate: boolean; shortGate: boolean; advisor: boolean };
const verdicts = new Map<string, V>();
const pairs = [...new Set(rows.map((t) => t.coin))];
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
    const closeToIdx = new Map<number, number>();
    k.forEach((b: any, i: number) => closeToIdx.set(b.closeTime, i));
    for (const t of rows.filter((x) => x.coin === p)) {
      const boundary = Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      let idx = closeToIdx.get(boundary);
      if (idx === undefined) {
        for (const dt of [0, -BAR_MS, BAR_MS, -2 * BAR_MS]) {
          idx = closeToIdx.get(boundary + dt);
          if (idx !== undefined) break;
        }
      }
      if (idx === undefined) continue;
      const v = verdicts.get(key(t)) ?? { rsi: false, longGate: false, shortGate: false, advisor: false };
      v.rsi = t.type === "LONG" && (rsi7[idx] ?? 0) > 78;
      verdicts.set(key(t), v);
    }
  } catch { /* pair without 15m history keeps false verdicts */ }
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
const advCache = new Map<string, { barTimes: number[]; rows: Row[] }>();
for (const p of pairs) {
  try {
    const k = await fetchKlines(p, "4h", 400);
    const barTimes: number[] = [];
    const rowsA: Row[] = [];
    for (let i = 119; i < k.length; i++) {
      const st = evaluateAdvisor(k.slice(0, i + 1), {
        advisorVetoThreshold: 2, advisorLongThreshold: LONG_TH, advisorShortThreshold: SHORT_TH,
        advisorDivergenceAgeBars: 6, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
        advisorStrongWeight: 2, advisorWeakWeight: 0.5,
      } as any);
      if (st) { barTimes.push(k[i].closeTime); rowsA.push(st); }
    }
    advCache.set(p, { barTimes, rows: rowsA });
  } catch { /* skip */ }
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
{
  const btc = advCache.get("BTC");
  for (const t of rows) {
    const pc = advCache.get(t.coin);
    const pi = asOfIdx(pc, t.signalTime), bi = asOfIdx(btc, t.signalTime);
    let advisor = false;
    if (pc && pi >= 0) {
      const v = advisorVetoForMode(
        toFlat(pc.rows[pi]),
        btc && bi >= 0 ? toFlat(btc.rows[bi]) : null,
        t.type,
        t.type === "SHORT" ? SHORT_TH : LONG_TH,
        MODE,
      );
      advisor = v.status === "veto";
    }
    const vd = verdicts.get(key(t)) ?? { rsi: false, longGate: false, shortGate: false, advisor: false };
    vd.advisor = advisor;
    vd.longGate = t.type === "LONG" && t.htfTrend1h === "down";
    vd.shortGate = t.type === "SHORT" && t.htfTrend1h === "up";
    verdicts.set(key(t), vd);
  }
}

// ── Sequential breaker sim (mirrors live-breaker semantics) ──
interface SimResult {
  entered: any[];
  breakerBlocked: any[];
  trips: { at: number; streak: number; resume: number }[];
}
function simulate(guards: (t: any) => boolean, breakerOn: boolean): SimResult {
  let streak = 0;
  let pausedUntil = 0;
  let triggeredAt = 0;
  const entered: any[] = [];
  const breakerBlocked: any[] = [];
  const trips: { at: number; streak: number; resume: number }[] = [];
  // Open trades awaiting close, processed in exitTime order.
  let open: { t: any; exitTime: number }[] = [];

  const drainCloses = (upto: number) => {
    const due = open.filter((o) => o.exitTime <= upto).sort((a, b) => a.exitTime - b.exitTime);
    open = open.filter((o) => o.exitTime > upto);
    for (const { t, exitTime } of due) {
      if ((t.pnlUsd ?? 0) > 0) streak = 0;
      else streak++;
      if (
        breakerOn &&
        streak >= 3 &&
        exitTime >= pausedUntil && // not currently paused → a trip may fire
        exitTime > triggeredAt
      ) {
        pausedUntil = exitTime + 12 * 3600 * 1000;
        triggeredAt = exitTime;
        trips.push({ at: exitTime, streak, resume: pausedUntil });
      }
    }
  };

  for (const t of rows) {
    drainCloses(t.entryTime);
    if (!guards(t)) continue; // blocked by a guard layer — never enters
    if (breakerOn && t.entryTime < pausedUntil) {
      breakerBlocked.push(t); // passed guards but the breaker pause vetoed entry
      continue;
    }
    if (t.exitTime != null) open.push({ t, exitTime: t.exitTime });
    entered.push(t);
  }
  drainCloses(Infinity);
  return { entered, breakerBlocked, trips };
}

// ── Stats ──
const pnlOf = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const stats = (label: string, s: any[]) => {
  if (!s.length) return console.log(`${label.padEnd(44)}    0 tr`);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  console.log(
    `${label.padEnd(44)} ${String(s.length).padStart(3)} tr  WR ${((w / s.length) * 100).toFixed(0).padStart(3)}%  PnL ${pnlOf(s).toFixed(2).padStart(8)}  exp ${(pnlOf(s) / s.length).toFixed(2)}`
  );
};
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

const passAll = () => true;
const stackGuards = (t: any) => {
  const v = verdicts.get(key(t))!;
  return !v.rsi && !v.shortGate && !v.advisor;
};
const stackAllFour = (t: any) => {
  const v = verdicts.get(key(t))!;
  return !v.rsi && !v.shortGate && !v.advisor && !v.longGate;
};

console.log("=== CONFIG COMPARISON (Sep 5 → now) ===");
stats("BASELINE (no guards)", rows);
{
  const vOnly = rows.filter((t) => { const v = verdicts.get(key(t))!; return !v.rsi; });
  stats("RSI long guard only", vOnly);
  const sgOnly = rows.filter((t) => { const v = verdicts.get(key(t))!; return !v.shortGate; });
  stats("1H short gate only", sgOnly);
  const advOnly = rows.filter((t) => { const v = verdicts.get(key(t))!; return !v.advisor; });
  stats("Advisor only", advOnly);
  const lgOnly = rows.filter((t) => { const v = verdicts.get(key(t))!; return !v.longGate; });
  stats("1H long gate only", lgOnly);
  const brkOnly = simulate(passAll, true);
  stats("BREAKER only (3L → 12h)", brkOnly.entered);
}
const stack = simulate(stackGuards, false);
const stackBrk = simulate(stackGuards, true);
const allFour = simulate(stackAllFour, false);
const allFourBrk = simulate(stackAllFour, true);
const baselineSim = simulate(passAll, true);

stats("STACK (rsi+short gate+advisor)", stack.entered);
stats("STACK + BREAKER", stackBrk.entered);
stats("ALL-4 STACK (+long gate)", allFour.entered);
stats("ALL-4 STACK + BREAKER", allFourBrk.entered);

for (const [label, r] of [["BASELINE", { entered: rows, breakerBlocked: [] as any[] }], ["STACK + BREAKER", stackBrk], ["ALL-4 + BREAKER", allFourBrk]] as const) {
  const e = equity(r.entered);
  console.log(`equity ${label.padEnd(16)}: $150 → $${e.final.toFixed(2)}  (maxDD $${e.maxDd.toFixed(2)})`);
}

// ── Breaker episodes in the headline config ──
console.log("\n=== BREAKER EPISODES (STACK + BREAKER) ===");
for (const trip of stackBrk.trips) {
  console.log(
    `tripped ${new Date(trip.at).toISOString().slice(5, 16).replace("T", " ")} UTC after ${trip.streak} losses → paused until ${new Date(trip.resume).toISOString().slice(5, 16).replace("T", " ")}`
  );
}
const bbPnl = pnlOf(stackBrk.breakerBlocked);
const bbWins = stackBrk.breakerBlocked.filter((t) => (t.pnlUsd ?? 0) > 0).length;
console.log(
  `breaker vetoed ${stackBrk.breakerBlocked.length} guard-passing entries · their real outcome: ${bbWins}W/${stackBrk.breakerBlocked.length - bbWins}L, PnL ${bbPnl >= 0 ? "+" : ""}$${bbPnl.toFixed(2)} (${bbPnl < 0 ? "saved" : "given up"})`
);
console.log(`pause coverage: ${stackBrk.trips.reduce((a, x) => a + 12, 0)}h of pause across ${stackBrk.trips.length} trip(s)`);

// ── Resume quality: does the 12h expiry land in a profitable session? ──
// Session reference = baseline exp per session (this window). For every trip
// in a config, report the resume session + its baseline expectancy, and what
// the baseline actually did in the first 3h after resume + gap to next trip.
console.log("\n=== RESUME QUALITY: where does the 12h expiry land? ===");
const sessionExp = new Map<string, { pnl: number; n: number }>();
for (const t of rows) {
  const s = t.session ?? "?";
  const e = sessionExp.get(s) ?? { pnl: 0, n: 0 };
  e.pnl += t.pnlUsd ?? 0;
  e.n++;
  sessionExp.set(s, e);
}
const sesName = (ms: number) => {
  const h = new Date(ms).getUTCHours();
  return h < 7 ? "asia" : h < 13 ? "london" : h < 17 ? "ldn-ny" : h < 22 ? "ny" : "late";
};
const sesRef = (s: string) => {
  const e = sessionExp.get(s);
  return e ? `${s} (baseline exp ${((e.pnl / e.n) >= 0 ? "+" : "")}${(e.pnl / e.n).toFixed(2)})` : s;
};
const report = (label: string, trips: { at: number; resume: number }[]) => {
  console.log(`\n--- ${label} ---");
  for (let i = 0; i < trips.length; i++) {
    const trip = trips[i];
    const resumeSes = sesName(trip.resume);
    const next = trips[i + 1];
    const gapH = next ? ((next.at - trip.resume) / 3600000).toFixed(1) : "end";
    const after = rows.filter((t) => t.entryTime >= trip.resume && t.entryTime < trip.resume + 3 * 3600000);
    const afterPnl = pnlOf(after);
    const afterW = after.filter((t) => (t.pnlUsd ?? 0) > 0).length;
    console.log(
      `resume ${new Date(trip.resume).toISOString().slice(5, 16).replace("T", " ")} : ${sesRef(resumeSes).padEnd(34)} | next 3h baseline: ${String(after.length).padStart(2)} tr ${afterW}W/${after.length - afterW}L ${afterPnl >= 0 ? "+" : ""}$${afterPnl.toFixed(2)} | re-trip after ${gapH}h`
    );
  }
};
report("BASELINE breaker (no guards)", baselineSim.trips);
report("LIVE config (STACK + BREAKER)", stackBrk.trips);
