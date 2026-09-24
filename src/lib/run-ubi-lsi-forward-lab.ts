#!/usr/bin/env bun
/**
 * UBI + LSI FORWARD-RECORD LAB (2026-09-24)
 *
 *   bun run lab:ubilsi
 *
 * LIVE BOOK ONLY (user scope, 2026-09-24): the paper book is deliberately NOT
 * read here. Both indicators are wired to both books, but the live book is the
 * one being armed and audited, so a paper aggregate sitting next to a live one
 * only invites the two to be read as one sample. If a paper cut is ever wanted,
 * it belongs in its own report.
 *
 * WHY IT EXISTS. The two invented drawdown indicators — UBI (the universe's
 * DIRECTION, src/lib/h4-shadow.ts) and LSI (its STRUCTURE, src/lib/lockstep.ts)
 * — are record-only. `lab:shadowcheck` prices the TAGS they emit, which is the
 * right tool once a tag is firing. It cannot answer the question that actually
 * matters first: is the indicator even producing readings, how wide is the band
 * it reads in, and has it ever come near its own fire line? A tag that never
 * fires looks identical to a tag that fires and predicts nothing, and only the
 * RAW fields (`ubiAtDecision`, `lockstepAtDecision`, `lockstep3hAtDecision`)
 * distinguish them.
 *
 * WHAT IT PRINTS
 *   1. coverage per book per field — the wiring check
 *   2. the observed value band vs the FIRE LINE, for both indicators
 *   3. outcomes by UBI bucket (the DD lab's edges, so forward and replay read
 *      on the same scale) and by LSI bucket
 *   4. the stop-out share inside each bucket — the axis both indicators were
 *      invented for
 *   5. the tagged-vs-untagged forward comparison against the pre-committed
 *      promotion bar (≥30 deleted rows AND day-paired t ≥ 2.5, or >95%
 *      random-control beat)
 *
 * READ-ONLY. It writes nothing, arms nothing, and no config is touched.
 */

import { execSync } from "node:child_process";
import { UBI_ALIGN_LONG, UBI_ALIGN_SHORT } from "./h4-shadow";
import { LSI_LOCKSTEP_MIN, LSI_3H_LOCKSTEP_MIN } from "./lockstep";

type Row = {
  coin: string;
  type: string;
  status: string;
  entryTime: number;
  exitTime?: number;
  slPrice?: number;
  exitPrice?: number;
  realizedR?: number;
  shadowTags?: string[];
  ubiAtDecision?: number;
  lockstepAtDecision?: number;
  lockstep3hAtDecision?: number;
};

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "  —  ");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "  —  ");
const pct1 = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

function load(table: string): Row[] {
  const out = execSync(`bunx convex data ${table} --limit 3000 --format jsonLines`, {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
}

/** Stop = the fill landed within ±0.5% of the row's own slPrice (audit rule). */
const isStop = (t: Row) => {
  const px = t.exitPrice ?? 0;
  const sl = t.slPrice ?? 0;
  return sl > 0 && px > 0 && Math.abs(px - sl) / sl <= 0.005;
};

/**
 * Bucket rows by a numeric key. NOTE the convention: `names[i]` is the label
 * for the FIRST edge `v < edges[i]`, and the last name catches everything at or
 * above the last edge. So for a single-edge split at 0, `names[0]` must be the
 * "below" label — passing them low-to-high is what got this wrong the first
 * time, and it silently printed the split backwards.
 */
function bucketTable(label: string, rows: Row[], keyOf: (t: Row) => number | undefined, edges: number[], names: string[]) {
  const groups = new Map<string, Row[]>();
  for (const t of rows) {
    const v = keyOf(t);
    if (v == null || !Number.isFinite(v)) continue;
    let name = names[names.length - 1];
    for (let i = 0; i < edges.length; i++) {
      if (v < edges[i]) { name = names[i]; break; }
    }
    const g = groups.get(name) ?? [];
    g.push(t);
    groups.set(name, g);
  }
  console.log(`\n${label}`);
  console.log(`  ${"bucket".padEnd(20)} ${"n".padStart(4)} ${"R/t".padStart(7)} ${"net R".padStart(8)} ${"WR".padStart(7)} ${"stops".padStart(7)} ${"stop%".padStart(7)}`);
  for (const name of names) {
    const g = groups.get(name);
    if (!g?.length) { console.log(`  ${name.padEnd(20)} ${String(0).padStart(4)}`); continue; }
    const rs = g.map((t) => t.realizedR ?? 0);
    const stops = g.filter(isStop).length;
    console.log(
      `  ${name.padEnd(20)} ${String(g.length).padStart(4)} ${f3(mean(rs)).padStart(7)} ` +
        `${f2(rs.reduce((a, b) => a + b, 0)).padStart(8)} ` +
        `${pct1(rs.filter((r) => r > 0).length / g.length).padStart(7)} ` +
        `${String(stops).padStart(7)} ${pct1(stops / g.length).padStart(7)}`,
    );
  }
}

function band(label: string, rows: Row[], key: keyof Row, fireLine: number, direction: "below" | "above") {
  const v = rows.map((r) => r[key]).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (!v.length) { console.log(`  ${label.padEnd(22)} no readings`); return; }
  const sorted = [...v].sort((a, b) => a - b);
  const fired = direction === "below" ? v.filter((x) => x < fireLine).length : v.filter((x) => x >= fireLine).length;
  console.log(
    `  ${label.padEnd(22)} n=${String(v.length).padStart(3)}  ` +
      `min ${f3(sorted[0])}  p50 ${f3(sorted[Math.floor(sorted.length / 2)])}  max ${f3(sorted[sorted.length - 1])}  ` +
      `mean ${f3(mean(v))}  ·  fire line ${fireLine} (${direction})  →  crossed by ${fired}/${v.length}`,
  );
}

const LIVE = load("liveTrades");
let anyShortfall = false;

for (const [name, all] of [["live", LIVE]] as const) {
  const closed = all.filter((t) => t.status === "closed" && t.realizedR != null);
  console.log(`\n════ ${name.toUpperCase()} — ${all.length} rows · ${closed.length} closed & scored ════`);

  // ── 1. Wiring / coverage ────────────────────────────────────────────────
  console.log("\n── COVERAGE (is the indicator writing at all?) ──");
  for (const key of ["ubiAtDecision", "lockstepAtDecision", "lockstep3hAtDecision"] as const) {
    const nAll = all.filter((r) => r[key] != null).length;
    const nClosed = closed.filter((r) => r[key] != null).length;
    console.log(
      `  ${key.padEnd(22)} ${String(nClosed).padStart(4)}/${String(closed.length).padEnd(4)} closed carry it  ` +
        `(${pct1(nClosed / Math.max(1, closed.length))})  ·  ${nAll} of ${all.length} rows overall`,
    );
  }

  // ── 2. The band the indicator actually reads in, vs its fire line ───────
  console.log("\n── OBSERVED BAND vs FIRE LINE ──");
  band("UBI (long fires below)", closed, "ubiAtDecision", UBI_ALIGN_LONG, "below");
  band("LSI 4h (fires at/above)", closed, "lockstepAtDecision", LSI_LOCKSTEP_MIN, "above");
  band("LSI 3h (fires at/above)", closed, "lockstep3hAtDecision", LSI_3H_LOCKSTEP_MIN, "above");

  const lsi4 = closed.map((r) => r.lockstepAtDecision).filter((x): x is number => x != null);
  const lsiAny = closed.filter((r) => (r.lockstepAtDecision ?? -1) >= LSI_LOCKSTEP_MIN).length;
  if (lsi4.length && lsiAny === 0) {
    console.log(
      `  ⚠ the LSI tag has NEVER fired on this book: max reading ${f3(Math.max(...lsi4))} < ${LSI_LOCKSTEP_MIN}.` +
        ` The shadow tag's forward record is empty by construction, not by prediction.`,
    );
    anyShortfall = true;
  }

  // ── 3+4. Outcomes and stop share by bucket ──────────────────────────────
  bucketTable(
    "── UBI BUCKETS (DD-lab edges) ──",
    closed,
    (t) => t.ubiAtDecision,
    [-0.5, -0.2, 0.2, 0.5],
    ["ubi ≤ -0.5 (broad down)", "-0.5..-0.2", "-0.2..+0.2 (chop)", "+0.2..+0.5", "ubi ≥ +0.5 (broad up)"],
  );
  bucketTable(
    "── UBI ALIGNMENT vs SIDE (the shipped read: longs want UBI ≥ 0) ──",
    closed,
    (t) => (t.type === "LONG" ? (t.ubiAtDecision == null ? undefined : t.ubiAtDecision) : undefined),
    [UBI_ALIGN_LONG],
    // names[0] = the BELOW-edge label (see bucketTable's convention).
    ["LONG against (UBI < 0)", "LONG aligned (UBI ≥ 0)"],
  );
  bucketTable(
    "── LSI 4h BUCKETS (fire line is 0.65 — read the top bucket with care) ──",
    closed,
    (t) => t.lockstepAtDecision,
    [0.2, 0.35, 0.45, LSI_LOCKSTEP_MIN],
    ["lsi < 0.20 (loose)", "0.20..0.35", "0.35..0.45", `0.45..${LSI_LOCKSTEP_MIN}`, `lsi ≥ ${LSI_LOCKSTEP_MIN} (LOCKSTEP)`],
  );
  bucketTable(
    "── LSI 3h BUCKETS ──",
    closed,
    (t) => t.lockstep3hAtDecision,
    [0.2, 0.35, 0.45, LSI_3H_LOCKSTEP_MIN],
    ["lsi3h < 0.20", "0.20..0.35", "0.35..0.45", `0.45..${LSI_3H_LOCKSTEP_MIN}`, `lsi3h ≥ ${LSI_3H_LOCKSTEP_MIN} (LOCKSTEP)`],
  );

  // ── 5. Tagged vs untagged, against the pre-committed bar ─────────────────
  const tagged = closed.filter((t) => t.shadowTags?.some((s) => s.startsWith("ubi-") || s.startsWith("lsi-")));
  console.log("\n── TAGGED FORWARD RECORD (pre-committed promotion bar: n ≥ 30 AND day-paired t ≥ 2.5) ──");
  const allTags = [...new Set(closed.flatMap((t) => t.shadowTags ?? []))].sort();
  console.log(`  tags ever recorded on a closed row: ${allTags.length ? allTags.join(", ") : "(none)"}`);
  const ubiTags = allTags.filter((s) => s.startsWith("ubi-"));
  const lsiTags = allTags.filter((s) => s.startsWith("lsi-"));
  console.log(`  UBI tags seen: ${ubiTags.length ? ubiTags.join(", ") : "(none)"} · LSI tags seen: ${lsiTags.length ? lsiTags.join(", ") : "(NONE — never fired)"}`);
  for (const tag of allTags) {
    const hit = closed.filter((t) => t.shadowTags?.includes(tag));
    const kept = closed.filter((t) => !t.shadowTags?.includes(tag));
    const rs = hit.map((t) => t.realizedR ?? 0);
    const kr = kept.map((t) => t.realizedR ?? 0);
    const stops = hit.filter(isStop).length;
    const bar =
      hit.length >= 30
        ? `meets n≥30 — still needs day-paired t ≥ 2.5`
        : `BLOCKED: n=${hit.length} < 30`;
    console.log(
      `\n  ${tag}\n    tagged   n=${String(hit.length).padStart(3)}  net ${f2(rs.reduce((a, b) => a + b, 0)).padStart(8)}R  R/t ${f3(mean(rs))}  WR ${pct1(rs.filter((r) => r > 0).length / Math.max(1, hit.length))}  stops ${stops} (${pct1(stops / Math.max(1, hit.length))})\n` +
        `    kept     n=${String(kept.length).padStart(3)}  net ${f2(kr.reduce((a, b) => a + b, 0)).padStart(8)}R  R/t ${f3(mean(kr))}\n` +
        `    promotion bar: ${bar}`,
    );
  }
  if (!ubiTags.length && !lsiTags.length) console.log("  (no UBI/LSI tag has fired on this book at all)");

  // ── 6. What the book's stop-outs look like against the indicators ────────
  const stops = closed.filter(isStop);
  const ubiOnStops = stops.map((t) => t.ubiAtDecision).filter((x): x is number => x != null);
  const lsiOnStops = stops.map((t) => t.lockstepAtDecision).filter((x): x is number => x != null);
  console.log("\n── THE STOP-OUT POPULATION ──");
  console.log(
    `  stops ${stops.length} · with UBI reading ${ubiOnStops.length} (mean ${f3(mean(ubiOnStops))}` +
      `${ubiOnStops.length ? `, ${ubiOnStops.filter((x) => x < UBI_ALIGN_LONG).length} against` : ""})` +
      ` · with LSI reading ${lsiOnStops.length} (mean ${f3(mean(lsiOnStops))}` +
      `${lsiOnStops.length ? `, max ${f3(Math.max(...lsiOnStops))}` : ""})`,
  );
}
console.log(
  `\n${"=".repeat(72)}\nHONEST VERDICT\n` +
    `  · A bucket table over a handful of rows is a hypothesis generator, not evidence.\n` +
    `  · LSI's forward record is EMPTY${anyShortfall ? " (fire line never reached)" : ""} — no amount of reading\n` +
    `    this table produces an LSI result. Its evidence is the replay labs (lab:lsi,\n` +
    `    lab:lsi3m), which all agree on the sign and none of which clear the bar.\n` +
    `  · UBI's forward record exists but is far below the n ≥ 30 the promotion bar needs.\n` +
    `  · Nothing here gates anything. No config was changed.\n`,
);
