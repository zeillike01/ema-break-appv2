#!/usr/bin/env bun
/**
 * VETO COUNTERFACTUAL LAB v3 (2026-10-01).
 * Question: "what if the bot had TAKEN the signals the gates vetoed?" — now
 * over the FULL retained signal log and for BOTH sides.
 *
 * v3 changes over v2 (2026-09-27):
 *   - reads the whole log (getRecentSignals, VETO_LIMIT rows, default 20000 —
 *     the current table is ~6k rows ≈ the full 18-day retention), not the
 *     newest 1000;
 *   - simulates vetoed SHORT setups as well as LONG (v2 was LONG-only):
 *     entry = signal-bar close, stop 1.5% the adverse side of entry, the same
 *     R-lock walked with the shared side-aware `rLockBarStep`;
 *   - per-arm bar caps (VETO_BARS_5M / VETO_BARS_1M) with an EXPLICIT coverage
 *     line: a setup whose entry predates the fetched window is counted as
 *     "out of window", never silently dropped or reported as open;
 *   - concurrent pair fetches (VETO_FETCH_POOL, default 6) so the full window
 *     is fetchable inside one terminal run.
 *
 * METHOD (unchanged from v2): ARM 5m — entry at the close of the 5m bar
 * containing the decision. ARM 1m — entry at the close of the 1m bar
 * containing the decision (≤60 s, production-faithful), R-lock walked on 1m
 * bars (finer wicks). Both arms: identical deduped setup set (pair+side+4h
 * bucket, first occurrence), entry = signal-bar close price, stop 1.5%, R-lock
 * 1.5R/0.25/6R via shared rLockBarStep, costs from src/lib/costs.ts
 * (taker both sides + 3 bps entry slip + 5 bps stop/trail slip + funding).
 * Exits are booked at the rung level (backtest parity, both sides). Open
 * survivors are reported, never extrapolated.
 *
 * Usage:
 *   CONVEX_URL=https://<deployment>.convex.cloud bun run src/lib/run-veto-counterfactual-lab.ts
 *   VETO_LIMIT=5000 VETO_BARS_1M=7000 bun run ...   // bound either arm
 */

import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { fetchKlines } from "./mexc/mexcFetchers";
import { rLockBarStep } from "./r-lock";
import { COSTS } from "./costs";

type Side = "LONG" | "SHORT";
interface Sig {
  pair: string;
  side: string;
  entered: boolean;
  veto?: string;
  _creationTime: number;
}
type Setup = Sig & { side: Side };
type B5 = { t: number; c: number; h: number; l: number };

const R_STOP = 0.015;
const LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 };
// COSTS are percent of price; stop is a fraction. Round trip = (0.06·2+0.03+0.05)% = 0.20% ≈ 0.133R.
const COST_R = ((COSTS.takerFeePct * 2 + COSTS.entrySlipPct + COSTS.exitSlipPct) / 100) / R_STOP;
const FUND_R_PER_HOUR = COSTS.fundingPctPer8h / 100 / R_STOP / 8;

const LIMIT = Math.max(1, Number(process.env.VETO_LIMIT ?? 20000));
const MAX_BARS_5M = Math.max(100, Number(process.env.VETO_BARS_5M ?? 8000));
const MAX_BARS_1M = Math.max(100, Number(process.env.VETO_BARS_1M ?? 27000));
const POOL = Math.max(1, Number(process.env.VETO_FETCH_POOL ?? 6));

type Out = { r: number; reason: string; bars: number };
type Status = "resolved" | "open" | "outOfWindow" | "noBars";
type Row = { sig: Setup; out: Out | null; status: Status };

/** Walk closed bars after a signal-bar-close entry; side-aware stop + R-lock. */
function simulate(
  bars: B5[],
  si: number,
  entryPx: number,
  slPx: number,
  side: Side,
  entryTime: number,
  resMs: number,
): Out | null {
  const riskPx = Math.abs(entryPx - slPx) || 1e-12;
  const sideSign = side === "LONG" ? 1 : -1;
  let state = { peakR: 0, lockPrice: 0 };
  for (let i = si; i < bars.length; i++) {
    const b = bars[i]!;
    if (b.t + resMs <= entryTime) continue;
    const ls = rLockBarStep({
      side,
      entryPrice: entryPx,
      slPrice: slPx,
      riskPx,
      params: LOCK,
      bar: { high: b.h, low: b.l },
      state,
    });
    state = { peakR: ls.peakR, lockPrice: ls.lockPrice };
    if (ls.exit) {
      return {
        r: (sideSign * (ls.exit.rungPrice - entryPx)) / riskPx,
        reason: ls.exit.reason,
        bars: i - si,
      };
    }
    if (ls.stopBreached) return { r: -1, reason: "Stop Loss", bars: i - si };
  }
  return null;
}

/** Run `fn` over `items` with a small worker pool; preserves result order. */
async function poolMap<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** First occurrence per pair+side+4h bucket, chronological. */
function dedupe(list: Setup[]): Setup[] {
  const seen = new Map<string, Setup>();
  for (const s of [...list].sort((a, b) => a._creationTime - b._creationTime)) {
    const key = `${s.pair}|${s.side}|${Math.floor(s._creationTime / (4 * 3_600_000))}`;
    if (!seen.has(key)) seen.set(key, s);
  }
  return [...seen.values()].sort((a, b) => a._creationTime - b._creationTime);
}

const reasonOf = (s: Setup): string =>
  ((s.veto ?? "").split("(")[0] ?? "").trim() || "(no veto string)";

async function runArm(resMs: number, iv: "5m" | "1m", maxBars: number, setups: Setup[]): Promise<Row[]> {
  const byPair = new Map<string, Setup[]>();
  for (const s of setups) {
    const a = byPair.get(s.pair) ?? [];
    a.push(s);
    byPair.set(s.pair, a);
  }
  const rows = await poolMap([...byPair.entries()], POOL, async ([pair, list]) => {
    const out: Row[] = [];
    try {
      const oldest = Math.min(...list.map((s) => s._creationTime));
      const needBars = Math.min(maxBars, Math.ceil((Date.now() - oldest) / resMs) + 8);
      const raw = await fetchKlines(pair, iv, needBars).catch(() => [] as any[]);
      const bars: B5[] = raw.map((k: any) => ({ t: k.openTime, c: k.close, h: k.high, l: k.low }));
      if (bars.length < 50) {
        for (const s of list) out.push({ sig: s, out: null, status: "noBars" });
        return out;
      }
      const t0ms = bars[0]!.t;
      for (const s of list) {
        const si = Math.floor((s._creationTime - t0ms) / resMs);
        if (si < 0) {
          out.push({ sig: s, out: null, status: "outOfWindow" });
          continue;
        }
        if (si >= bars.length - 2) {
          out.push({ sig: s, out: null, status: "open" });
          continue;
        }
        const entryPx = bars[si]!.c;
        const slPx = s.side === "LONG" ? entryPx * (1 - R_STOP) : entryPx * (1 + R_STOP);
        const o = simulate(bars, si + 1, entryPx, slPx, s.side, bars[si]!.t + resMs, resMs);
        out.push({ sig: s, out: o, status: o ? "resolved" : "open" });
      }
    } catch (e: any) {
      console.error(`[${iv}] ${pair}: ${e.message}`);
      for (const s of list) out.push({ sig: s, out: null, status: "noBars" });
    }
    return out;
  });
  return rows.flat();
}

type Sum = { n: number; net: number; gross: number; rT: number; wr: number; pf: number };

function summarize(rows: Row[], resMs: number): Sum | null {
  const os = rows.filter((r): r is Row & { out: Out } => r.out != null);
  if (!os.length) return null;
  let net = 0, gross = 0, gp = 0, gl = 0, wins = 0;
  for (const x of os) {
    const nn = x.out.r - COST_R - ((x.out.bars * resMs) / 3_600_000) * FUND_R_PER_HOUR;
    net += nn;
    gross += x.out.r;
    if (x.out.r > 0) {
      wins++;
      gp += x.out.r;
    } else gl += Math.abs(x.out.r);
  }
  return {
    n: os.length,
    net,
    gross,
    rT: net / os.length,
    wr: (100 * wins) / os.length,
    pf: gl > 0 ? gp / gl : Infinity,
  };
}

const count = (rows: Row[], status: Status) => rows.filter((r) => r.status === status).length;
const fmt = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;

async function main() {
  const t0 = Date.now();
  const url = process.env.CONVEX_URL ?? process.env.VITE_CONVEX_URL;
  if (!url) {
    console.error("no CONVEX_URL in env");
    process.exit(1);
  }
  const client = new ConvexHttpClient(url);

  const sigs = (await client.query(api.strategyEngine.getRecentSignals, {
    limit: LIMIT,
  })) as unknown as Sig[];
  if (!sigs?.length) {
    console.log("no rows");
    return;
  }

  const rejectRows = sigs.filter(
    (s) => !s.entered && (s.side === "LONG" || s.side === "SHORT"),
  ) as Setup[];
  const entered = sigs.filter((s) => s.entered).length;
  const batchTicks = sigs.filter((s) => s.side === "VETO").length;
  const bySide: Record<Side, Setup[]> = {
    LONG: dedupe(rejectRows.filter((s) => s.side === "LONG")),
    SHORT: dedupe(rejectRows.filter((s) => s.side === "SHORT")),
  };
  const all = [...bySide.LONG, ...bySide.SHORT];

  console.log(
    `log: rows=${sigs.length} · reject rows=${rejectRows.length} ` +
      `(LONG ${rejectRows.filter((s) => s.side === "LONG").length} · SHORT ${rejectRows.filter((s) => s.side === "SHORT").length}) ` +
      `· entered=${entered} · batched veto ticks=${batchTicks}`,
  );
  console.log(
    `unique setups (pair+side+4h dedup): LONG=${bySide.LONG.length} · SHORT=${bySide.SHORT.length}\n`,
  );

  const arm5 = await runArm(300_000, "5m", MAX_BARS_5M, all);
  const arm1 = await runArm(60_000, "1m", MAX_BARS_1M, all);

  for (const [name, rows, resMs] of [
    ["5m", arm5, 300_000],
    ["1m", arm1, 60_000],
  ] as const) {
    console.log(`── AGGREGATE · ${name} clock (net R after costs) ──`);
    for (const side of ["LONG", "SHORT"] as const) {
      const sr = rows.filter((r) => r.sig.side === side);
      const s = summarize(sr, resMs);
      const cov =
        `| open=${count(sr, "open")} outOfWindow=${count(sr, "outOfWindow")} noBars=${count(sr, "noBars")}`;
      if (!s) {
        console.log(`  ${side.padEnd(6)} (no resolved setups) ${cov}`);
        continue;
      }
      console.log(
        `  ${side.padEnd(6)} n=${String(s.n).padStart(3)} · net ${fmt(s.net).padStart(7)}R · ` +
          `R/t ${fmt(s.rT)} · WR ${s.wr.toFixed(0)}% · PF ${Number.isFinite(s.pf) ? s.pf.toFixed(2) : "∞"} ${cov}`,
      );
    }
  }

  console.log(`\n── PER BLOCKER (5m full window · 1m within its fetch cap) ──`);
  for (const side of ["LONG", "SHORT"] as const) {
    const reasons = [...new Set(all.filter((s) => s.side === side).map(reasonOf))]
      .map((r) => ({
        r,
        n: arm5.filter((x) => x.sig.side === side && reasonOf(x.sig) === r && x.out != null).length,
      }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n);
    console.log(`  ${side}:`);
    console.log(
      `    ${"reason".padEnd(34)} ${"n5".padStart(4)} ${"net5m".padStart(8)}   ${"n1".padStart(4)} ${"net1m".padStart(8)}`,
    );
    for (const { r } of reasons) {
      const s5 = summarize(
        arm5.filter((x) => x.sig.side === side && reasonOf(x.sig) === r),
        300_000,
      );
      const s1 = summarize(
        arm1.filter((x) => x.sig.side === side && reasonOf(x.sig) === r),
        60_000,
      );
      console.log(
        `    ${r.padEnd(34)} ${String(s5?.n ?? 0).padStart(4)} ${(s5 ? fmt(s5.net) : "—").padStart(8)}   ` +
          `${String(s1?.n ?? 0).padStart(4)} ${(s1 ? fmt(s1.net) : "—").padStart(8)}`,
      );
    }
  }

  console.log(
    `\n(coverage: 5m open=${count(arm5, "open")} outOfWindow=${count(arm5, "outOfWindow")} noBars=${count(arm5, "noBars")} · ` +
      `1m open=${count(arm1, "open")} outOfWindow=${count(arm1, "outOfWindow")} noBars=${count(arm1, "noBars")} · ` +
      `${((Date.now() - t0) / 1000).toFixed(0)}s)`,
  );
  console.log(`NOTE: net R < 0 = the gate SAVED you R; net R > 0 = blocking cost you R.`);
  console.log(
    `NOTE: entries and lock exits are booked at the signal-bar close / lock RUNG (no extra slippage beyond the cost model); ` +
      `open survivors are not extrapolated. The 1m arm only resolves setups inside its fetched window (VETO_BARS_1M=${MAX_BARS_1M}).`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
