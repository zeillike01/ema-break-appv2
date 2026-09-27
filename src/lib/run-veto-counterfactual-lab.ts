#!/usr/bin/env bun
/**
 * VETO COUNTERFACTUAL LAB (2026-09-27).
 * Question: "what if the bot had TAKEN the vetoed signals — what would the
 * outcomes have been, per veto reason?"
 * Source rows: strategySignals rejections journal (last ~36h), deduped per
 * pair+side+4h-bucket (the same setup re-fires every 15m cluster; taking the
 * FIRST occurrence is the faithful counterfactual — the books take the first
 * too). Each deduped veto is simulated as-if-taken on fresh 5m klines:
 *   entry  = signal-bar close (the price the journal row saw)
 *   stop   = 1.5% adverse (live convention)
 *   exit   = R-lock 1.5R/0.25/6R via shared rLockBarStep on 5m bars
 *   costs  = src/lib/costs.ts single source of truth (taker both sides,
 *            entry slip 3bps, stop/trail slip 5bps, funding 0.01%/8h)
 * LONGs only — the books' live side is long-only in practice and the shadow
 * tags are long-scope. R normalized by the 1.5% stop; 1R = 1.5% price move.
 * Output per veto reason: n, R/t (net), win rate, PF, total R saved/cost,
 * plus the aggregate "if the bot took EVERYTHING" total vs what the gates
 * saved. This is a RECORD of what blocking cost/saved, not a gate proposal.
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
const R_POINTS = R_STOP * 50; // % → R at 50x notional, engine convention
const LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 };
// COSTS values are PERCENT of price; R_STOP is a fraction (1.5% = 0.015).
// Round-trip cost in R = (cost% ÷ 100) ÷ stop-frac. Measured: (0.06·2+0.03+0.05)% = 0.20% of price = 0.133R at a 1.5% stop.
const COST_R = ((COSTS.takerFeePct * 2 + COSTS.entrySlipPct + COSTS.exitSlipPct) / 100) / R_STOP;

function simulate(bars: B5[], si: number, entryPx: number, slPx: number, entryTime: number): { r: number; reason: string; bars: number } | null {
  const riskPx = Math.abs(entryPx - slPx) || 1e-12;
  const isLong = true;
  let state = { peakR: 0, lockPrice: 0 };
  for (let i = si; i < bars.length; i++) {
    const b = bars[i]!;
    if (b.t + 300_000 <= entryTime) continue;
    const ls = rLockBarStep({
      side: "LONG", entryPrice: entryPx, slPrice: slPx, riskPx,
      params: { startR: LOCK.startR, stepR: LOCK.stepR, maxR: LOCK.maxR },
      bar: { high: b.h, low: b.l }, state,
    });
    state = { peakR: ls.peakR, lockPrice: ls.lockPrice };
    if (ls.exit) return { r: (ls.exit.rungPrice - entryPx) / riskPx, reason: ls.exit.reason, bars: i - si };
    if (ls.stopBreached) return { r: -1, reason: "Stop Loss", bars: i - si };
  }
  return null; // still open at data end
}

async function main() {
  const t0 = Date.now();
  const url = process.env.CONVEX_URL ?? process.env.VITE_CONVEX_URL;
  if (!url) { console.error("no CONVEX_URL in env"); process.exit(1); }
  const client = new ConvexHttpClient(url);

  const sigs = (await client.query(api.strategyEngine.getRecentSignals, { limit: 1000 })) as unknown as Sig[];
  if (!sigs?.length) { console.log("no rows"); return; }
  const vetoes = sigs.filter((s) => !s.entered && s.side.toUpperCase() === "LONG" && !s.side.includes("VETO"));
  console.log(`journal rows: ${sigs.length} · long veto rows: ${vetoes.length}`);

  // dedupe: pair+side+4h bucket → keep FIRST row
  const dedup = new Map<string, Sig>();
  for (const s of [...vetoes].sort((a, b) => a._creationTime - b._creationTime)) {
    const bucket = Math.floor(s._creationTime / (4 * 3_600_000));
    const key = `${s.pair}|${s.side}|${bucket}`;
    if (!dedup.has(key)) dedup.set(key, s);
  }
  const unique = [...dedup.values()].sort((a, b) => a._creationTime - b._creationTime);
  console.log(`deduped unique vetoed setups (pair+side+4h): ${unique.length}\n`);

  // group 5m fetches per pair
  const byPair = new Map<string, Sig[]>();
  for (const s of unique) { const a = byPair.get(s.pair) ?? []; a.push(s); byPair.set(s.pair, a); }

  type Out = { r: number; reason: string; bars: number };
  type Row = { sig: Sig; out: Out | null };
  const rows: Row[] = [];

  for (const [pair, list] of byPair) {
    try {
      // one fetch per pair, sized to cover the OLDEST signal in its list
      const oldest = Math.min(...list.map((s) => s._creationTime));
      const needBars = Math.min(1000, Math.ceil((Date.now() - oldest) / 300_000) + 40);
      const raw = await fetchKlines(pair, "5m", needBars).catch(() => [] as any[]);
      const bars: B5[] = raw.map((k: any) => ({ t: k.openTime, c: k.close, h: k.high, l: k.low }));
      if (bars.length < 50) { console.error(`${pair}: no 5m data`); continue; }
      const t0ms = bars[0]!.t;
      const idxOf = (ms: number) => Math.floor((ms - t0ms) / 300_000);

      for (const s of list) {
        const si = idxOf(s._creationTime);
        if (si < 0 || si >= bars.length - 2) { rows.push({ sig: s, out: null }); continue; }
        const entryPx = bars[si]!.c; // signal-bar close ≈ decision price
        const slPx = entryPx * (1 - R_STOP);
        const out = simulate(bars, si + 1, entryPx, slPx, bars[si]!.t + 300_000);
        rows.push({ sig: s, out });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }

  const done = rows.filter((r): r is { sig: Sig; out: Out } => r.out != null);
  const open = rows.length - done.length;
  // net R: gross − round-trip costs − funding drift for actual hold time
  const netR = (o: Out) => o.r - COST_R - ((o.bars * 5) / 60 / 8) * (COSTS.fundingPctPer8h / 100 / R_STOP);

  const stats = (rs: Row[]) => {
    const os = rs.filter((r): r is { sig: Sig; out: Out } => r.out != null);
    if (!os.length) return null;
    const gross = os.reduce((s, x) => s + x.out.r, 0);
    const nn = os.reduce((s, x) => s + netR(x.out), 0);
    const wins = os.filter((x) => x.out.r > 0);
    const gp = wins.reduce((s, x) => s + x.out.r, 0);
    const gl = Math.abs(os.filter((x) => x.out.r <= 0).reduce((s, x) => s + x.out.r, 0));
    return {
      n: os.length, gross, net: nn,
      rT: nn / os.length,
      wr: (100 * wins.length) / os.length,
      pf: gl > 0 ? gp / gl : Infinity,
    };
  };

  const line = (name: string, s: ReturnType<typeof stats>) => {
    if (!s) return `  ${name.padEnd(30)} (no closed outcomes)`;
    return `  ${name.padEnd(30)} n=${String(s.n).padStart(3)} · net ${s.net >= 0 ? "+" : ""}${s.net.toFixed(1)}R (gross ${s.gross >= 0 ? "+" : ""}${s.gross.toFixed(1)}) · R/t ${s.rT >= 0 ? "+" : ""}${s.rT.toFixed(3)} · WR ${s.wr.toFixed(0)}% · PF ${Number.isFinite(s.pf) ? s.pf.toFixed(2) : "∞"}`;
  };

  console.log(`── IF THE BOT HAD TAKEN THEM (net of costs, 5m R-lock exits) ──\n`);
  console.log(line("ALL vetoed setups", stats(done)));

  const byReason = new Map<string, Row[]>();
  for (const r of done) {
    const v = (r.sig.veto ?? "").split("(")[0]!.trim() || "(no veto string)";
    const a = byReason.get(v) ?? []; a.push(r); byReason.set(v, a);
  }
  console.log(`\n── BY VETO REASON (what blocking saved: positive R = gate was RIGHT) ──\n`);
  const withStats = [...byReason.entries()].map(([k, rs]) => ({ k, s: stats(rs) })).filter((x) => x.s);
  for (const { k, s } of withStats.sort((a, b) => (b.s!.net) - (a.s!.net))) {
    // net of the counterfactual = what the gates SAVED by blocking
    console.log(line(k, s));
  }

  console.log(`\n(open at data end: ${open} · sim window: signal time → now · ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  console.log(`\nNOTE: outcomes measured from signal time to NOW — long survivors are\nmarked open, not extrapolated. Positive "net" = the vetoed trade WOULD have\nmade money (the gate cost you R). Negative = the gate SAVED you R.`);
}
main().catch((e) => { console.error(e); process.exit(1); });
