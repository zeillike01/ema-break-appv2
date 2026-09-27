#!/usr/bin/env bun
/**
 * UBI FORWARD RECORD — both books + the gate's firing history (2026-09-27)
 *
 *   bun run lab:ubi
 *
 * WHY THIS EXISTS. `lab:ubilsi` is deliberately LIVE-BOOK-ONLY (2026-09-24
 * user scope: the live book is the one being armed, so a paper aggregate
 * sitting beside a live one invites reading them as one sample). It also
 * predates the 2026-09-25 arming of UBI as a real gate, so it still prints UBI
 * as a record-only tag. Both are now wrong for the question "how is UBI
 * doing": the gate is armed on both books, and the paper book has become the
 * only place UBI-tagged rows accumulate at any rate. Per that file's own note,
 * the paper cut belongs in its own report. This is it.
 *
 * WHAT IT PRINTS
 *   A. retention + coverage per book (the wiring check, and how much history
 *      the numbers are even drawn from)
 *   B. THE GATE: is it armed, how often has it actually blocked a LONG, on
 *      which days and pairs — from the decision record, not from config
 *   C. the tagged forward record (`ubi-long-against`) vs kept, per book, WITH
 *      the day-cluster table — because both books' tagged rows arrive in
 *      bursts and a burst is one observation, not n
 *   D. outcomes + stop share by UBI band (the axis the indicator was invented
 *      for), on the DD-lab edges so forward and replay share a scale
 *   E. the GATE-CONSISTENT cut: UBI < −0.2 (what the armed gate actually
 *      deletes) vs UBI ≥ −0.2 — a different split from the tag's UBI < 0
 *   F. honest verdict, including the pre-committed promotion bar's sign
 *
 * READ-ONLY. Nothing is armed, no config is touched, nothing is written.
 */

import { execSync } from "node:child_process";
import { UBI_ALIGN_LONG, UBI_GATE_LONG_MAX } from "./h4-shadow";

type Row = {
  coin?: string;
  pair?: string;
  type?: string;
  side?: string;
  status: string;
  entryTime?: number;
  timestamp?: number;
  exitTime?: number;
  slPrice?: number;
  exitPrice?: number;
  realizedR?: number;
  r?: number;
  entered?: boolean;
  veto?: string;
  shadowTags?: string[];
  ubiAtDecision?: number;
};

const TAG_LONG_AGAINST = "ubi-long-against";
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
/** Stop = the fill landed within ±0.5% of the row's own slPrice (audit rule). */
const isStop = (t: Row) => {
  const px = t.exitPrice ?? 0;
  const sl = t.slPrice ?? 0;
  return sl > 0 && px > 0 && Math.abs(px - sl) / sl <= 0.005;
};
const tagsOf = (t: Row) => t.shadowTags ?? [];

/**
 * Day-paired test, same convention as lab:shadowcheck so the two are
 * comparable: rows are bucketed by `exitTime ?? entryTime`, and a "block" is a
 * day carrying BOTH populations. Returns t on (kept − tagged), which is the
 * direction the promotion bar is written in: t ≥ 2.5 means deleting the tagged
 * rows HELPED. A large NEGATIVE t means the tagged cohort was the better one.
 */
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
  const rs = rows.map(rOf);
  const stops = rows.filter(isStop).length;
  const net = rs.reduce((a, b) => a + b, 0);
  console.log(
    `  ${label.padEnd(24)} n=${String(rows.length).padStart(4)}  net ${f2(net).padStart(9)}R  ` +
      `R/t ${f3(mean(rs)).padStart(7)}  WR ${pct1(rs.filter((r) => r > 0).length / Math.max(1, rows.length)).padStart(7)}  ` +
      `stops ${String(stops).padStart(3)} (${pct1(stops / Math.max(1, rows.length))})`,
  );
}

function dayProfile(label: string, rows: Row[]) {
  const by = new Map<string, number>();
  for (const t of rows) {
    const d = day(when(t));
    by.set(d, (by.get(d) ?? 0) + 1);
  }
  const parts = [...by.entries()].sort().map(([d, n]) => `${d.slice(5)}×${n}`);
  console.log(
    `  ${label.padEnd(24)} distinct days ${String(by.size).padStart(3)}  ·  ${parts.join("  ") || "(none)"}`,
  );
}

function bucketTable(label: string, rows: Row[], edges: number[], names: string[]) {
  console.log(`\n${label}`);
  console.log(`  ${"band".padEnd(24)} ${"n".padStart(4)} ${"R/t".padStart(7)} ${"net R".padStart(8)} ${"WR".padStart(7)} ${"stop%".padStart(7)}`);
  for (let i = 0; i < names.length; i++) {
    const lo = i === 0 ? -Infinity : edges[i - 1];
    const hi = i === names.length - 1 ? Infinity : edges[i];
    const g = rows.filter((t) => {
      const v = t.ubiAtDecision;
      return v != null && Number.isFinite(v) && v >= lo && v < hi;
    });
    if (!g.length) {
      console.log(`  ${names[i].padEnd(24)} ${String(0).padStart(4)}`);
      continue;
    }
    const rs = g.map(rOf);
    const stops = g.filter(isStop).length;
    console.log(
      `  ${names[i].padEnd(24)} ${String(g.length).padStart(4)} ${f3(mean(rs)).padStart(7)} ` +
        `${f2(rs.reduce((a, b) => a + b, 0)).padStart(8)} ` +
        `${pct1(rs.filter((r) => r > 0).length / g.length).padStart(7)} ${pct1(stops / g.length).padStart(7)}`,
    );
  }
}

const BANDS = [-0.5, -0.2, 0.2, 0.5];
const BAND_NAMES = ["≤ -0.5 (broad down)", "-0.5 .. -0.2", "-0.2 .. +0.2 (chop)", "+0.2 .. +0.5", "≥ +0.5 (broad up)"];

console.log("=".repeat(78));
console.log("UBI FORWARD RECORD — both books + the armed gate's firing history");
console.log("=".repeat(78));

// ── B. THE GATE, from the decision record ───────────────────────────────────
const sig = load("strategySignals");
console.log("\n── B · THE GATE (from strategySignals — what actually happened) ──");
if (!sig.length) {
  console.log("  no decision rows readable.");
} else {
  const ts = sig.map((r) => r.timestamp ?? 0).sort((a, b) => a - b);
  const vetoes = sig.filter((r) => (r.veto ?? "").includes("UBI gate"));
  const byDay = new Map<string, number>();
  for (const r of vetoes) byDay.set(day(r.timestamp ?? 0), (byDay.get(day(r.timestamp ?? 0)) ?? 0) + 1);
  console.log(`  table retention        ${sig.length} rows · ${day(ts[0])} → ${day(ts[ts.length - 1])}`);
  console.log(`  gate line (config)     blocks LONGs while UBI < ${UBI_GATE_LONG_MAX} · the tag's own line is ${UBI_ALIGN_LONG}`);
  console.log(`  LONGs BLOCKED          ${vetoes.length} of ${sig.filter((r) => r.side === "LONG").length} LONG decision rows`);
  console.log(`  on days                ${[...byDay.entries()].sort().map(([d, n]) => `${d.slice(5)}×${n}`).join("  ") || "(never)"}`);
  console.log(`  pairs affected         ${[...new Set(vetoes.map((r) => r.pair ?? r.coin ?? "?"))].sort().join(", ") || "(none)"}`);
  const vals = vetoes.map((r) => r.ubiAtDecision).filter((v): v is number => typeof v === "number");
  if (vals.length) {
    const s = [...vals].sort((a, b) => a - b);
    console.log(`  UBI at block time      min ${f3(s[0])}  p50 ${f3(s[s.length >> 1])}  max ${f3(s[s.length - 1])}`);
  }
  console.log(`  sample veto            ${vetoes[0]?.veto ?? "(none)"}`);
}

// ── A/C/D/E per book ────────────────────────────────────────────────────────
for (const [name, table] of [["PAPER", "paperTrades"], ["LIVE", "liveTrades"]] as const) {
  const all = load(table);
  const closed = all.filter((t) => t.status === "closed" && rOf(t) != null && Number.isFinite(rOf(t)));
  const withUbi = closed.filter((t) => typeof t.ubiAtDecision === "number");
  console.log(`\n${"═".repeat(78)}\n════ ${name} — ${all.length} rows · ${closed.length} closed & scored ════`);

  console.log("\n── A · COVERAGE (is the indicator writing at all?) ──");
  const ts = all.map(when).filter(Boolean).sort((a, b) => a - b);
  console.log(`  book history           ${day(ts[0] ?? 0)} → ${day(ts[ts.length - 1] ?? 0)}`);
  console.log(
    `  ubiAtDecision          ${withUbi.length}/${closed.length} closed rows carry it ` +
      `(${pct1(withUbi.length / Math.max(1, closed.length))})`,
  );
  const med = withUbi.length
    ? [...withUbi.map((t) => t.ubiAtDecision!)].sort((a, b) => a - b)[withUbi.length >> 1]
    : NaN;
  console.log(`  median reading         ${f3(med)} · fire line for the tag ${UBI_ALIGN_LONG}`);
  if (!withUbi.length) {
    console.log("  → no UBI readings on this book at all. Nothing below means anything.");
    continue;
  }

  // ── C. tagged record ───────────────────────────────────────────────────
  const tagged = withUbi.filter((t) => tagsOf(t).includes(TAG_LONG_AGAINST));
  const kept = withUbi.filter((t) => !tagsOf(t).includes(TAG_LONG_AGAINST));
  console.log("\n── C · THE TAGGED FORWARD RECORD (LONG entered while UBI < 0) ──");
  bookLine(`${TAG_LONG_AGAINST}`, tagged);
  bookLine("kept (everything else)", kept);
  dayProfile("tagged rows", tagged);
  dayProfile("kept rows", kept);
  const dp = dayPaired(kept, tagged);
  console.log(
    `  day-paired t(kept − tagged) ${f3(dp.t)} over ${dp.blocks} block(s)` +
      `  →  ${Number.isFinite(dp.t) && dp.t >= 2.5 ? "CLEARS the bar: deleting the tagged rows helped" : "does NOT clear the bar (needs t ≥ 2.5 on ≥ 30 rows)"}`,
  );
  console.log(
    `  promotion bar          n=${tagged.length} tagged vs required ≥ 30  →  ${tagged.length >= 30 ? "row count met" : "ROW COUNT NOT MET"}`,
  );

  // ── D. bands ───────────────────────────────────────────────────────────
  bucketTable("── D · UBI BANDS (DD-lab edges) ──", withUbi, BANDS, BAND_NAMES);

  // ── E. what the ARMED gate deletes (a different line from the tag) ──────
  console.log(`\n── E · THE GATE-CONSISTENT CUT (what the armed gate deletes: UBI < ${UBI_GATE_LONG_MAX}) ──`);
  const longs = withUbi.filter((t) => t.type === "LONG");
  const blockedLongs = longs.filter((t) => (t.ubiAtDecision ?? 0) < UBI_GATE_LONG_MAX);
  const okLongs = longs.filter((t) => (t.ubiAtDecision ?? 0) >= UBI_GATE_LONG_MAX);
  bookLine("LONGs the gate deletes", blockedLongs);
  bookLine("LONGs the gate allows", okLongs);
  dayProfile("gate-deleted longs", blockedLongs);
  const dpGate = dayPaired(okLongs, blockedLongs);
  console.log(
    `  day-paired t(kept − deleted) ${f3(dpGate.t)} over ${dpGate.blocks} block(s)` +
      `  →  ${Number.isFinite(dpGate.t) && dpGate.t >= 2.5 ? "the gate's deletion HELPS" : Number.isFinite(dpGate.t) && dpGate.t <= -2.5 ? "the gate's deletion HURTS (significant, wrong sign)" : "inconclusive"}`,
  );
  const shorts = withUbi.filter((t) => t.type === "SHORT");
  if (shorts.length) bookLine("SHORTs (never gated)", shorts);
}

// ── F. verdict ──────────────────────────────────────────────────────────────
console.log(
  `\n${"=".repeat(78)}\nHONEST VERDICT\n` +
    `  · A bucket table over a few dozen rows is a hypothesis generator, not evidence.\n` +
    `  · The tag's sign is checked on the SAME statistic the promotion bar uses, so a\n` +
    `    negative t is evidence AGAINST the tag, not just "no result".\n` +
    `  · Both books' tagged rows arrive in bursts; read the day profile, not n alone.\n` +
    `  · Nothing here is armed or disarmed by this script. No config was changed.\n`,
);
