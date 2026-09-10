/**
 * One-shot live config deploy (2026-09-10): per the Sep-6+ backtest verdict —
 * arm ALL guards on live EXCEPT the long gate (regime-roulette, −$35 in the
 * latest window), and enable the new loss-streak circuit breaker (3 losses →
 * 12h cooldown). Also prints the resulting row for verification.
 * Run: bun scripts/deploy-live-guards.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

await client.mutation((api as any).strategyEngine.updateConfig, {
  book: "live",
  htfGateShort: true,          // 1H short gate — saves in every window tested
  htfGateLong: false,          // long gate — regime-roulette, blocked +$35 of winners Sep 6+
  rsiLongGuard: true,          // RSI(7) > 78 long veto
  maxRsiLong: 78,
  maxEmaStretchPct: 1.5,       // chase guard (already set — re-asserted)
  advisorEnabled: true,        // the Sep-6+ MVP: +$66 salvage
  advisorMode: "both",
  advisorShortThreshold: 1,
  advisorLongThreshold: 2,
  liveBreakerEnabled: true,    // NEW: 3 consecutive losses → 12h cooldown
  liveBreakerMaxLossStreak: 3,
  liveBreakerCooldownMin: 720,
});

const cfg: any = await client.query((api as any).strategyEngine.getConfig, { book: "live" });
console.log("=== live config after deploy ===");
console.log(JSON.stringify({
  htfGateShort: cfg.htfGateShort,
  htfGateLong: cfg.htfGateLong,
  rsiLongGuard: cfg.rsiLongGuard,
  maxRsiLong: cfg.maxRsiLong,
  maxEmaStretchPct: cfg.maxEmaStretchPct,
  advisorEnabled: cfg.advisorEnabled,
  advisorMode: cfg.advisorMode,
  advisorShortThreshold: cfg.advisorShortThreshold,
  advisorLongThreshold: cfg.advisorLongThreshold,
  liveBreakerEnabled: cfg.liveBreakerEnabled,
  liveBreakerMaxLossStreak: cfg.liveBreakerMaxLossStreak,
  liveBreakerCooldownMin: cfg.liveBreakerCooldownMin,
  shortFlowGate: cfg.shortFlowGate,
  blocklist: cfg.blocklist,
}, null, 2));
