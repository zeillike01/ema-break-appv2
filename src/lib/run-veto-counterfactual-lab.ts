#!/usr/bin/env bun
/**
 * VETO COUNTERFACTUAL LAB v2 (2026-09-27).
 * Question: "what if the bot had TAKEN the vetoed signals — outcomes per
 * veto reason?" + "does simulating entries on the 5m clock (≤5 min after
 * the decision) distort the verdicts vs the books' real ~30–60 s fill?"
 * ARM 5m — entry at the close of the 5m bar containing the decision.
 * ARM 1m — entry at the close of the 1m bar containing the decision (≤60 s,
 *          production-faithful), R-lock walked on 1m bars (finer wicks).
 * Both arms: identical deduped setup set (pair+side+4h bucket, first
 * occurrence), entry = signal-bar close price, stop 1.5%, R-lock
 * 1.5R/0.25/6R via shared rLockBarStep, costs from src/lib/costs.ts
 * (taker both sides + 3bps entry slip + 5bps stop/trail slip + funding).
 * LONG-only. Open survivors reported, never extrapolated.
 * Usage: bun run src/lib/run-veto-counterfactual-lab.ts
 */

import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { fetchKlines } from "./mexc/mexcFetchers";
import { rLockBarStep } from "./r-lock";
import { COSTS } from "./costs";

interface Sig {
  pair: string; side: string; entered: boolean; veto?: string;
  _creationTime: number; longScore: number; shortScore: number;
}
type B5 = { t: number; c: number; h: number; l: number };

const R_STOP = 0.015;
const LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 };
// COSTS are percent of price; stop is a fraction. Round trip = (0.06·2+0.03+0.05)% = 0.20% ≈ 0.133R.
const COST_R = ((COSTS.takerFeePct * 2 + COSTS.entrySlipPct + COSTS.exitSlipPct) / 100) / R_STOP;
const FUND_R_PER_HOUR = COSTS.fundingPctPer8h / 100 / R_STOP / 8;

function simulate(bars: B5[], si: number, entryPx: number, slPx: number, entryTime: number, resMs: number): { r: number; reason: string; bars: number } | null {
  const riskPx = Math.abs(entryPx - slPx) || 1e-12;
  let state = { peakR: 0, lockPrice: 0 };
  for (let i = si; i < bars.length; i++) {
    const b = bars[i]!;
    if (b.t + resMs <= entryTime) continue;
    const ls = rLockBarStep({
      side: "LONG", entryPrice: entryPx, slPrice: slPx, riskPx,
      params: { startR: LOCK.startR, stepR: LOCK.stepR, maxR: LOCK.maxR },
      bar: { high: b.h, low: b.l }, state,
    });
    state = { peakR: ls.peakR, lockPrice: ls.lockPrice };
    if (ls.exit) return { r: (ls.exit.rungPrice - entryPx) / riskPx, reason: ls.exit.reason, bars: i - si };
    if (ls.stopBreached) return { r: -1, reason: "Stop Loss", bars: i - si };
  }
  return null;
}

type Out = { r: number; reason: string; bars: number };
type Row = { sig: Sig; out: Out | null };

async function main() {
  const t0 = Date.now();
  const url = process.env.CONVEX_URL ?? process.env.VITE_CONVEX_URL;
  if (!url) { console.error("no CONVEX_URL in env"); process.exit(1); }
  const client = new ConvexHttpClient(url);

  const sigs = (await client.query(api.strategyEngine.getRecentSignals, { limit: 1000 })) as unknown as Sig[];
  if (!sigs?.length) { console.log("no rows"); return; }
  const vetoes = sigs.filter((s) => !s.entered && s.side.toUpperCase() === "LONG" && !s.side.includes("VETO"));
  const dedup = new Map<string, Sig>();
  for (const s of [...vetoes].sort((a, b) => a._creationTime - b._creationTime)) {
    const key = `${s.pair}|${s.side}|${Math.floor(s._creationTime / (4 * 3_600_000))}`;
    if (!dedup.has(key)) dedup.set(key, s);
  }
  const unique = [...dedup.values()].sort((a, b) => a._creationTime - b._creationTime);
  const byPair = new Map<string, Sig[]>();
  for (const s of unique) { const a = byPair.get(s.pair) ?? []; a.push(s); byPair.set(s.pair, a); }
  console.log(`journal rows: ${sigs.length} · long veto rows: ${vetoes.length} · unique setups: ${unique.length}\n`);

  const runArm = async (resMs: number, iv: "5m" | "1m"): Promise<Row[]> => {
    const rows: Row[] = [];
    for (const [pair, list] of byPair) {
      try {
        const oldest = Math.min(...list.map((s) => s._creationTime));
        const needBars = Math.min(3200, Math.ceil((Date.now() - oldest) / resMs) + 8);
        const raw = await fetchKlines(pair, iv, needBars).catch(() => [] as any[]);
        const bars: B5[] = raw.map((k: any) => ({ t: k.openTime, c: k.close, h: k.high, l: k.low }));
        if (bars.length < 50) continue;
        const t0ms = bars[0]!.t;
        for (const s of list) {
          const si = Math.floor((s._creationTime - t0ms) / resMs);
          if (si < 0 || si >= bars.length - 2) { rows.push({ sig: s, out: null }); continue; }
          const entryPx = bars[si]!.c;
          const slPx = entryPx * (1 - R_STOP);
          rows.push({ sig: s, out: simulate(bars, si + 1, entryPx, slPx, bars[si]!.t + resMs, resMs) });
        }
      } catch (e: any) { console.error(`[${iv}] ${pair}: ${e.message}`); }
    }
    return rows;
  };

  const summarize = (rs: Row[], resMs: number) => {
    const os = rs.filter((r): r is { sig: Sig; out: Out } => r.out != null);
    if (!os.length) return null;
    let net = 0, gross = 0, gp = 0, gl = 0, wins = 0;
    for (const x of os) {
      const nn = x.out.r - COST_R - ((x.out.bars * resMs) / 3_600_000) * FUND_R_PER_HOUR;
      net += nn; gross += x.out.r;
      if (x.out.r > 0) { wins++; gp += x.out.r; } else gl += Math.abs(x.out.r);
    }
    return {
      n: os.length, gross, net, rT: net / os.length,
      wr: (100 * wins) / os.length, pf: gl > 0 ? gp / gl : Infinity,
    };
  };

  const arm5 = await runArm(300_000, "5m");
  const arm1 = await runArm(60_000, "1m");

  const line = (name: string, s: ReturnType<typeof summarize>) =>
    !s ? `  ${name.padEnd(24)} (none)`
      : `  ${name.padEnd(24)} n=${String(s.n).padStart(3)} · net ${s.net >= 0 ? "+" : ""}${s.net.toFixed(1)}R · R/t ${s.rT >= 0 ? "+" : ""}${s.rT.toFixed(3)} · WR ${s.wr.toFixed(0)}% · PF ${Number.isFinite(s.pf) ? s.pf.toFixed(2) : "∞"}`;

  console.log(`── AGGREGATE: 5m clock vs 1m clock ──`);
  console.log(line("ALL · 5m entries", summarize(arm5, 300_000)));
  console.log(line("ALL · 1m entries", summarize(arm1, 60_000)));

  const reasonOf = (s: Sig) => (s.veto ?? "").split("(")[0]!.trim() || "(no veto string)";
  const reasons = [...new Set([...arm5, ...arm1].map((r) => reasonOf(r.sig)))];
  console.log(`\n── PER VETO REASON: 5m clock vs 1m clock (net R) ──`);
  console.log(`  ${"reason".padEnd(24)} ${"5m".padStart(9)} ${"1m".padStart(9)} ${"Δ".padStart(7)}`);
  for (const re of reasons) {
    const s5 = summarize(arm5.filter((r) => reasonOf(r.sig) === re), 300_000);
    const s1 = summarize(arm1.filter((r) => reasonOf(r.sig) === re), 60_000);
    const d = s5 && s1 ? s1.net - s5.net : NaN;
    console.log(`  ${re.padEnd(24)} ${(s5 ? s5.net.toFixed(1) : "—").padStart(9)} ${(s1 ? s1.net.toFixed(1) : "—").padStart(9)} ${(Number.isFinite(d) ? (d >= 0 ? "+" : "") + d.toFixed(1) : "—").padStart(7)}`);
  }

  const open5 = arm5.filter((r) => r.out == null).length;
  const open1 = arm1.filter((r) => r.out == null).length;
  console.log(`\n(open: 5m arm ${open5} · 1m arm ${open1} · ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  console.log(`NOTE: net R < 0 = the gate SAVED you R; net R > 0 = blocking cost you R.`);
}
main().catch((e) => { console.error(e); process.exit(1); });
