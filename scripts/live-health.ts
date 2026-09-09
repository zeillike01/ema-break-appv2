/**
 * LIVE BOOK HEALTH CHECK — verifies every protective layer and subsystem is
 * actually working on the live book right now:
 *   1. Account + balance + sizing feasibility
 *   2. Scan heartbeat (is the cron ticking, any entry errors?)
 *   3. Config: which gates are armed
 *   4. Advisor: fresh tick, is it vetoing
 *   5. Flow gate: is flowBias being captured
 *   6. Positions + open risk
 *   7. strategySignals audit log — recent blocks/entries
 * Run: bun scripts/live-health.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

// ── 1. Account ──
const acc: any = await client.query((api as any).liveEngine.getLiveAccount, {});
console.log("=== 1. LIVE ACCOUNT ===");
console.log(`exchange equity: $${acc?.balanceUsd?.toFixed?.(2) ?? acc?.balanceUsd ?? "—"}  wallet: $${acc?.walletBalanceUsd?.toFixed?.(2) ?? "—"}  enabled: ${acc?.enabled}`);
console.log(`lastScan: ${acc?.lastScanAt ? new Date(acc.lastScanAt).toISOString() : "—"}  (${acc?.lastScanAt ? Math.round((Date.now() - acc.lastScanAt) / 60000) : "?"} min ago)`);
console.log(`lastScanResult: ${acc?.lastScanResult ?? "—"}`);
console.log(`lastProbe: ${acc?.lastProbeOk === true ? "OK" : acc?.lastProbeOk === false ? "FAILED" : "—"} ${acc?.lastProbeAt ? new Date(acc.lastProbeAt).toISOString().slice(5, 16) : ""}  ${acc?.lastProbeDetail ?? ""}`);
console.log(`entryErrors: ${acc?.totalEntryErrors ?? 0}`);

// ── 2. Gates config ──
const cfg: any = await client.query((api as any).strategyEngine.getConfig, { book: "live" });
console.log("\n=== 2. GATE CONFIG (live) ===");
console.log(`htfGateShort: ${cfg?.htfGateShort} (EMA${cfg?.htfShortEma})   htfGateLong: ${cfg?.htfGateLong} (EMA${cfg?.htfLongEma})`);
console.log(`advisor: ${cfg?.advisorEnabled} mode=${cfg?.advisorMode} short@${cfg?.advisorShortThreshold}v long@${cfg?.advisorLongThreshold}v`);
console.log(`shortFlowGate: ${cfg?.shortFlowGate}`);
console.log(`maxEmaStretchPct: ${cfg?.maxEmaStretchPct}  allowShort: ${cfg?.allowShort}  maxOpenPositions: ${cfg?.maxOpenPositions ?? "?"}`);
console.log(`blocklist: ${(cfg?.blocklist ?? []).join(", ") || "none"}`);

// ── 3. Advisor freshness ──
const adv: any = await client.query((api as any).advisor.getAdvisorState, {});
console.log("\n=== 3. HTF ADVISOR ===");
if (!adv) {
  console.log("NO ADVISOR DOC — vetoes fail open (layer OFF)");
} else {
  const ageMin = Math.round((Date.now() - adv.timestamp) / 60000);
  console.log(`last tick: ${new Date(adv.timestamp).toISOString()} (${ageMin} min ago)  pairs: ${adv.pairs}`);
  console.log(`current vetoes: LONG ${adv.vetoLong} · SHORT ${adv.vetoShort}`);
  const top = (adv.vetoed ?? []).slice(0, 5).map((v: any) => `${v.pair}(L${v.longVotes}/S${v.shortVotes})`).join(" ");
  console.log(`top vetoed pairs: ${top || "none"}`);
  if (ageMin > 8 * 60) console.log("⚠️ advisor tick is STALE (>8h) — check advisor cron");
}

// ── 4. Flow gate activity ──
const signals: any[] = await client.query((api as any).strategyEngine.getRecentSignals, {}).catch(() => []);
const recent = signals.slice(0, 40);
const flowBlocked = recent.filter((s: any) => (s.reasons?.[0] ?? "").includes("flow") || (s.blockers ?? []).some((b: string) => b.includes("flow")));
const advisorBlocked = recent.filter((s: any) => (s.reasons?.[0] ?? "").includes("advisor") || (s.blockers ?? []).some((b: string) => b.includes("advisor")));
const sessionBlocked = recent.filter((s: any) => (s.reasons?.[0] ?? "").includes("session"));
const entered = recent.filter((s: any) => s.entered);
console.log("\n=== 4. SIGNAL AUDIT (last 40 strategySignals rows) ===");
console.log(`entered: ${entered.length} · advisor-blocked: ${advisorBlocked.length} · flow-blocked: ${flowBlocked.length} · session-blocked: ${sessionBlocked.length}`);
for (const s of recent.slice(0, 8)) {
  const d = new Date(s.timestamp).toISOString().slice(5, 16).replace("T", " ");
  console.log(`${d}  ${s.pair?.padEnd(9)} ${s.side?.padEnd(5)} ${s.entered ? "ENTERED" : "blocked: " + ((s.reasons?.[0] ?? s.blockers?.[0] ?? "?").slice(0, 70))}`);
}

// ── 5. Positions ──
const trades: any[] = await client.query((api as any).liveEngine.getLiveTradesRaw, {});
const open = trades.filter((t) => t.status === "open");
const closed = trades.filter((t) => t.status === "closed");
console.log("\n=== 5. POSITIONS ===");
console.log(`open: ${open.length}  closed(all-time live ledger): ${closed.length}`);
for (const t of open) {
  console.log(`${t.coin.padEnd(9)} ${t.type.padEnd(5)} entry=${t.entryPrice} lev=${t.leverage}x opened=${new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ")}`);
}
const last5 = closed.slice(-5).reverse();
for (const t of last5) {
  console.log(`closed: ${t.coin.padEnd(9)} ${t.type.padEnd(5)} pnl=$${(t.pnlUsd ?? 0).toFixed(2)} ${t.reason ?? ""} @ ${new Date(t.exitTime ?? 0).toISOString().slice(5, 16).replace("T", " ")}`);
}

// ── 6. Sizing feasibility ──
console.log("\n=== 6. SIZING (risk 1% of equity) ===");
const bal = acc?.balanceUsd ?? 0;
const risk = bal * 0.01;
console.log(`balance $${bal.toFixed(2)} → risk $${risk.toFixed(2)} → at 60x ≈ $${(risk * 60).toFixed(2)} notional (exchange minimums ~$9-13 for many pairs)`);
if (risk * 60 < 12) console.log("⚠️ balance too low to size most MEXC contracts — entries will fail sizing checks");
