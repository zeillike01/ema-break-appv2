/**
 * Breaker trip/resume session mapping + baseline session profitability.
 * Window: Sep 5 00:00 UTC → now (matches scripts/sep5-breaker-backtest.ts).
 * Run: bun scripts/breaker-sessions.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const WINDOW_START = Date.UTC(2026, 8, 5);
const sessionOf = (ms: number) => {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
};

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.entryTime - b.entryTime);

// ── 1) Sequential breaker sim (same semantics as sep5-breaker-backtest) ──
let streak = 0, pausedUntil = 0, triggeredAt = 0;
const open: { t: any; exitTime: number }[] = [];
const recentCloses: { coin: string; pnl: number; at: number }[] = [];
const trips: { at: number; resume: number; streak: number; losses: string[] }[] = [];
const drain = (upto: number) => {
  const due = open.filter((o) => o.exitTime <= upto).sort((a, b) => a.exitTime - b.exitTime);
  // Remove ONLY the due closes — later-exiting trades must survive for the
  // next drain (open.length = 0 dropped them and broke the streak).
  for (let i = open.length - 1; i >= 0; i--) if (open[i].exitTime <= upto) open.splice(i, 1);
  for (const { t, exitTime } of due) {
    if ((t.pnlUsd ?? 0) > 0) streak = 0;
    else streak++;
    recentCloses.push({ coin: t.coin, pnl: t.pnlUsd ?? 0, at: exitTime });
    if (streak >= 3 && exitTime >= pausedUntil && exitTime > triggeredAt) {
      pausedUntil = exitTime + 12 * 3600 * 1000;
      triggeredAt = exitTime;
      trips.push({
        at: exitTime,
        resume: pausedUntil,
        streak,
        losses: recentCloses.slice(-streak).map((x) => `${x.coin} ${x.pnl >= 0 ? "+" : ""}${x.pnl.toFixed(2)}`),
      });
    }
  }
};
for (const t of rows) {
  drain(t.entryTime);
  if (t.exitTime != null) open.push({ t, exitTime: t.exitTime });
}
drain(Infinity);

console.log("=== BREAKER EPISODES → SESSION MAP (Sep 5 → now) ===\n");
for (const trip of trips) {
  const fmt = (ms: number) => {
    const d = new Date(ms);
    return `${d.toISOString().slice(5, 16).replace("T", " ")} UTC (${sessionOf(ms)})`;
  };
  console.log(`TRIPPED  ${fmt(trip.at)} — after ${trip.streak} consecutive losses`);
  console.log(`         ${trip.losses.join(" · ")}`);
  console.log(`RESUMED  ${fmt(trip.resume)}`);
  console.log(`         pause spans: ${sessionOf(trip.at)} → ${sessionOf(trip.resume)}\n`);
}

// ── 2) Baseline session profitability (Sep 5 → now) ──
const stats = (label: string, s: any[]) => {
  if (!s.length) return console.log(`${label.padEnd(12)}    0 tr`);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  const p = s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  const pf = (() => {
    const gp = s.filter((t) => (t.pnlUsd ?? 0) > 0).reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
    const gl = Math.abs(s.filter((t) => (t.pnlUsd ?? 0) < 0).reduce((a, t) => a + (t.pnlUsd ?? 0), 0));
    return gl > 0 ? (gp / gl).toFixed(2) : "∞";
  })();
  console.log(
    `${label.padEnd(12)} ${String(s.length).padStart(3)} tr  WR ${((w / s.length) * 100).toFixed(0).padStart(3)}%  PnL ${p >= 0 ? "+" : ""}${p.toFixed(2).padStart(8)}  exp ${(p / s.length).toFixed(2).padStart(6)}  PF ${pf}`
  );
};
console.log("=== BASELINE SESSION PROFITABILITY (Sep 5 → now, no guards) ===");
for (const ses of ["asia", "london", "ldn-ny", "ny", "late"]) {
  stats(ses, rows.filter((t) => t.session === ses || sessionOf(t.entryTime) === ses));
}
console.log("\n--- By side within each session ---");
for (const ses of ["asia", "london", "ldn-ny", "ny", "late"]) {
  for (const side of ["LONG", "SHORT"]) {
    stats(`${ses} ${side.padEnd(5)}`, rows.filter((t) => (t.session === ses || sessionOf(t.entryTime) === ses) && t.type === side));
  }
}
