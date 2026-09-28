/**
 * STRUCTURE BACKTEST — does market structure at entry predict R? (2026-09-28)
 *
 *   bun run lab:structure
 *
 * PREREQUISITE TEST, not a gate. Nothing here changes trading behaviour.
 *
 * WHAT IT DOES: for every CLOSED trade on both books, it rebuilds the
 * structural read at the trade's own entry bar — using ONLY bars that had
 * closed by then (see the causal contract in structure.ts) — and then asks
 * the only question that matters before any weighting or veto exists:
 *
 *   do trades taken at a level / against structure / after a sweep price
 *   differently from the rest?
 *
 * If every cohort prices the same, the idea is dead and we spent nothing.
 *
 * I/O: zero MEXC and zero Convex writes. Klines come from the local cache
 *      (`localOnly: true`); the ledger comes from one convex data dump.
 * MEMORY: one pair's bars at a time, discarded each iteration — deliberately
 *      NOT the `allBars` map that made lab-replay a memory bomb.
 *
 * The promotion bar is the repo's, unchanged: ≥30 priced rows AND a
 * day-paired t ≥ 2.5 (t is on kept − tagged, so a large NEGATIVE t means the
 * cohort a veto would DELETE was the BETTER one).
 */
import { execSync } from "node:child_process";
import { getCachedKlines } from "./kline-cache";
import {
  STRUCT_LOOKBACK,
  STRUCT_ZONE_TOL_ATR,
  atLevel,
  rToNextOpposingLevel,
  structureAt,
  structAgrees,
  type StructBar,
} from "./structure";

type Row = {
  coin?: string;
  pair?: string;
  status: string;
  side?: string;
  entryTime?: number;
  timestamp?: number;
  exitTime?: number;
  entryPrice?: number;
  slPrice?: number;
  exitPrice?: number;
  realizedR?: number;
  r?: number;
};

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "  —  ");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "  —  ");
const pct1 = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function load(table: string, limit = 4000): Row[] {
  const out = execSync(`bunx convex data ${table} --limit ${limit} --format jsonLines`, {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  return out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
}

const rOf = (t: Row) => (typeof t.realizedR === "number" ? t.realizedR : (t.r ?? NaN));
const when = (t: Row) => t.entryTime ?? t.timestamp ?? 0;
const isStop = (t: Row) => {
  const px = t.exitPrice ?? 0;
  const sl = t.slPrice ?? 0;
  return sl > 0 && px > 0 && Math.abs(px - sl) / sl <= 0.005;
};

/** Same convention as lab:shadowcheck — buckets by exitTime ?? entryTime. */
function dayPaired(kept: Row[], tagged: Row[]): { t: number; blocks: number } {
  const by = new Map<string, { a: number[]; b: number[] }>();
  const push = (t: Row, k: "a" | "b") => {
    const d = day(t.exitTime ?? when(t));
    const rec = by.get(d) ?? { a: [], b: [] };
    rec[k].push(rOf(t));
    by.set(d, rec);
  };
  for (const t of kept) push(t, "a");
  for (const t of tagged) push(t, "b");
  const diffs: number[] = [];
  for (const rec of by.values()) if (rec.a.length && rec.b.length) diffs.push(mean(rec.a) - mean(rec.b));
  if (diffs.length < 2) return { t: NaN, blocks: diffs.length };
  const m = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((a, d) => a + (d - m) * (d - m), 0) / (diffs.length - 1));
  const se = sd / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : m / se, blocks: diffs.length };
}

function bookLine(label: string, rows: Row[]) {
  if (!rows.length) {
    console.log(`  ${label.padEnd(26)} n=   0`);
    return;
  }
  const rs = rows.map(rOf);
  const stops = rows.filter(isStop).length;
  const net = rs.reduce((a, b) => a + b, 0);
  console.log(
    `  ${label.padEnd(26)} n=${String(rows.length).padStart(4)}  net ${f2(net).padStart(8)}R  ` +
      `R/t ${f3(mean(rs)).padStart(7)}  WR ${pct1(rs.filter((r) => r > 0).length / rows.length).padStart(6)}  ` +
      `stops ${pct1(stops / rows.length)}`,
  );
}

function verdict(name: string, kept: Row[], tagged: Row[]) {
  const { t, blocks } = dayPaired(kept, tagged);
  const ok = tagged.length >= 30 && Number.isFinite(t) && t >= 2.5;
  console.log(
    `  ${name.padEnd(26)} delete ${String(tagged.length).padStart(3)} rows  ` +
      `day-paired t ${f2(t).padStart(6)} over ${String(blocks).padStart(2)} block(s)  ` +
      `→ ${ok ? "CLEARS the bar" : tagged.length < 30 ? "ROW COUNT NOT MET" : "does NOT clear (needs t ≥ 2.5)"}`,
  );
}

/** EMA helper (local — keeps this lab dependency-free). */
function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0] ?? 0;
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

type Priced = {
  row: Row;
  trend: "up" | "down" | "range";
  agrees: boolean;
  onLevel: boolean;
  touchN: number | null;
  rToLevel: number | null;
  sweep: "high" | "low" | null;
  bos: "up" | "down" | null;
  choch: "up" | "down" | null;
  freshCross: boolean;
};

async function priceBook(name: string, table: string): Promise<Priced[]> {
  const all = load(table);
  const closed = all.filter(
    (t) => t.status === "closed" && Number.isFinite(rOf(t)) && (t.coin ?? t.pair) && when(t) > 0,
  );
  console.log(`\n── ${name} — ${all.length} rows · ${closed.length} closed & scored ──`);

  // Group by pair so only ONE pair's klines is resident at a time.
  const byPair = new Map<string, Row[]>();
  for (const t of closed) {
    const p = (t.coin ?? t.pair)!;
    (byPair.get(p) ?? byPair.set(p, []).get(p)!).push(t);
  }

  const out: Priced[] = [];
  let noCache = 0;
  for (const [pair, trades] of byPair) {
    let bars: StructBar[];
    try {
      bars = (await getCachedKlines(pair, "15m", { localOnly: true })) as StructBar[];
    } catch {
      noCache += trades.length;
      continue;
    }
    if (bars.length < 120) {
      noCache += trades.length;
      continue;
    }
    const idxByClose = new Map<number, number>();
    for (let i = 0; i < bars.length; i++) idxByClose.set(bars[i].closeTime, i);
    const closes = bars.map((b) => b.close);
    const fast = ema(closes, 5);
    const slow = ema(closes, 20);

    for (const row of trades) {
      // Find the bar whose close is the trade's entry reference (fall back to
      // the last bar that had closed at/before entryTime).
      let idx = idxByClose.get(when(row)) ?? -1;
      if (idx < 0) {
        for (let i = bars.length - 1; i >= 0; i--) {
          if (bars[i].closeTime <= when(row)) {
            idx = i;
            break;
          }
        }
      }
      if (idx < 60) continue;

      const st = structureAt(bars, idx);
      const side = (row.side === "SHORT" ? "SHORT" : "LONG") as "LONG" | "SHORT";
      const entry = row.entryPrice ?? bars[idx].close;
      const stop = row.slPrice && row.slPrice > 0 ? row.slPrice : entry * (side === "LONG" ? 0.985 : 1.015);
      const lv = atLevel(st, entry, STRUCT_ZONE_TOL_ATR);
      let freshCross = false;
      for (let k = idx; k > Math.max(0, idx - 3); k--) {
        const up = fast[k - 1] <= slow[k - 1] && fast[k] > slow[k];
        const dn = fast[k - 1] >= slow[k - 1] && fast[k] < slow[k];
        if (up || dn) {
          freshCross = true;
          break;
        }
      }

      out.push({
        row,
        trend: st.trend,
        agrees: structAgrees(st, side),
        onLevel: lv != null,
        touchN: lv ? lv.touches : null,
        rToLevel: rToNextOpposingLevel(st, side, entry, stop),
        sweep: st.sweep,
        bos: st.bos,
        choch: st.choch,
        freshCross,
      });
    }
  }
  if (noCache) console.log(`  (${noCache} trade(s) skipped — no local 15m cache for the pair)`);
  console.log(`  structure priced: ${out.length}/${closed.length}`);
  return out;
}

function report(name: string, priced: Priced[]) {
  if (!priced.length) {
    console.log(`\n${name}: nothing priced.`);
    return;
  }
  const rows = (f: (p: Priced) => boolean) => priced.filter(f).map((p) => p.row);

  console.log(`\n  ── cohorts (${name}) ──`);
  bookLine("all", priced.map((p) => p.row));
  bookLine("structure agrees", rows((p) => p.agrees));
  bookLine("structure against", rows((p) => !p.agrees));
  bookLine("at a level", rows((p) => p.onLevel));
  bookLine("  level, 1st touch", rows((p) => p.onLevel && (p.touchN ?? 1) === 1));
  bookLine("  level, Nth touch", rows((p) => p.onLevel && (p.touchN ?? 1) >= 2));
  bookLine("sweep on entry bar", rows((p) => p.sweep != null));
  bookLine("BOS on entry bar", rows((p) => p.bos != null));
  bookLine("CHoCH on entry bar", rows((p) => p.choch != null));
  bookLine("fresh EMA cross ≤3 bars", rows((p) => p.freshCross));

  console.log(`\n  ── runway: R of room to the nearest opposing level ──`);
  const bands: [string, (r: number | null) => boolean][] = [
    ["< 0.5R (blocked in)", (r) => r != null && r < 0.5],
    ["0.5 – 1R", (r) => r != null && r >= 0.5 && r < 1],
    ["1 – 2R", (r) => r != null && r >= 1 && r < 2],
    ["2 – 3R", (r) => r != null && r >= 2 && r < 3],
    ["≥ 3R", (r) => r != null && r >= 3],
    ["no level above (clear)", (r) => r == null],
  ];
  console.log(`  ${"band".padEnd(26)} ${"n".padStart(4)} ${"R/t".padStart(7)} ${"net R".padStart(8)} ${"WR".padStart(7)} ${"stop%".padStart(7)}`);
  for (const [label, f] of bands) {
    const g = priced.filter((p) => f(p.rToLevel));
    if (!g.length) {
      console.log(`  ${label.padEnd(26)} ${String(0).padStart(4)}`);
      continue;
    }
    const rs = g.map((p) => rOf(p.row));
    const stops = g.filter((p) => isStop(p.row)).length;
    console.log(
      `  ${label.padEnd(26)} ${String(g.length).padStart(4)} ${f3(mean(rs)).padStart(7)} ` +
        `${f2(rs.reduce((a, b) => a + b, 0)).padStart(8)} ${pct1(rs.filter((r) => r > 0).length / g.length).padStart(7)} ` +
        `${pct1(stops / g.length).padStart(7)}`,
    );
  }

  console.log(`\n  ── promotion bar (t ≥ 2.5 on kept − tagged) ──`);
  verdict("delete structure-against", rows((p) => p.agrees), rows((p) => !p.agrees));
  verdict("delete low runway <1R", rows((p) => p.rToLevel == null || p.rToLevel >= 1), rows((p) => p.rToLevel != null && p.rToLevel < 1));
  verdict("delete at-a-level entries", rows((p) => !p.onLevel), rows((p) => p.onLevel));
  verdict("delete non-fresh-cross", rows((p) => p.freshCross), rows((p) => !p.freshCross));
}

async function main() {
  console.log("=".repeat(78));
  console.log("MARKET STRUCTURE BACKTEST — does structure at entry predict R?");
  console.log("=".repeat(78));
  console.log(
    `lookback ${STRUCT_LOOKBACK} bars · zone tolerance ${STRUCT_ZONE_TOL_ATR}× ATR · tags never gate`,
  );

  const paper = await priceBook("PAPER", "paperTrades");
  report("paper", paper);
  const live = await priceBook("LIVE", "liveTrades");
  report("live", live);

  console.log("\n" + "=".repeat(78));
  console.log("HONEST VERDICT");
  console.log("  · A cohort table over a few hundred rows is a hypothesis generator.");
  console.log("  · Structure is priced CAUSALLY (bars ≤ entry only) — see structure.test.ts.");
  console.log("  · Nothing here is armed. No config was changed.");
  console.log("=".repeat(78));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
