#!/usr/bin/env bun
/**
 * LIVE BOOK — PER-TRADE JOURNAL (2026-09-24)
 *
 * Reads `liveTrades` as JSONL on stdin:
 *
 *   bun convex data liveTrades --limit 1000 --format jsonLines | bun run journal:live
 *
 * WHY IT EXISTS. `audit-live-book.ts` answers "where does the money go?" with
 * COHORTS. This answers the other question — "what did the book actually do,
 * trade by trade, and which of those trades were engineering mistakes rather
 * than market outcomes?" — with one row per trade and a flagged defect list.
 *
 * The split matters. A losing stop is not a bug. A row that closed with no
 * exchange bracket, a row whose exit the engine could not name, a row whose
 * realized R exceeds the peak it recorded, a row that reached +1R and handed
 * the whole thing back because the lock never armed — those are defects, and
 * each one below is printed with the evidence on the row itself.
 *
 * Exit labels are re-derived here with the SAME rules as audit-live-book.ts
 * (fill within ±0.5% of a bracket level is that level), so the label counts
 * printed at the end must equal that audit's exit table. If they diverge, this
 * script is wrong, not the audit.
 *
 * REPORT ONLY — it edits nothing and is not imported by any engine.
 */

import * as fs from "node:fs";
// The real safety limit. 20x is only the DEFAULT seed — the entry path clamps
// leverage to maxSafeLeverage(stopPct), so a row is only wrong if its leverage
// beats that cap (liquidation would precede the stop). Comparing against the
// 20x default instead would flag every row in the book as a defect.
import { maxSafeLeverage } from "./live-math";

interface LiveRow {
  _id: string;
  coin: string;
  type: string;
  status: string;
  entryTime: number;
  exitTime?: number;
  entryPrice?: number;
  slPrice: number;
  tpPrice: number;
  riskPx?: number;
  leverage?: number;
  notionalUsd?: number;
  trailStartR?: number;
  trailPeakR?: number;
  trailLockPrice?: number;
  exitPrice?: number;
  exitOrderId?: string;
  reason?: string;
  pnlUsd?: number;
  realizedR?: number;
  feesUsd?: number;
  session?: string;
  spreadPct?: number;
  btcTrendAtEntry?: string;
  htfTrend1h?: string;
  exchangeStop?: boolean;
  attributionAnomaly?: string;
}

type ExitLabel = "Stop" | "TP" | "Trail" | "ABOVE RUNG" | "Max" | "Other";

const r2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—");
const r4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "—");
const utc = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");
const hrs = (ms: number) => (Number.isFinite(ms) ? (ms / 3_600_000).toFixed(1) : "—");
const pct3 = (x?: number) => (x != null && Number.isFinite(x) ? `${(x * 100).toFixed(3)}%` : "—");

/** Same rules as audit-live-book.ts's reconcile(). */
function reconcile(t: LiveRow): { label: ExitLabel; anomaly: boolean } {
  const px = t.exitPrice ?? 0;
  const r = t.realizedR ?? 0;
  const peak = t.trailPeakR ?? 0;
  const near = (level: number) => level > 0 && px > 0 && Math.abs(px - level) / level <= 0.005;
  const anomaly = !!t.attributionAnomaly || (peak > 0 && r > peak + 0.05 && !t.exitOrderId);
  if (near(t.slPrice)) return { label: "Stop", anomaly };
  if (near(t.tpPrice)) return { label: "TP", anomaly };
  if (r > 0 && peak > 0 && r > peak + 0.05 && !t.exitOrderId) return { label: "ABOVE RUNG", anomaly };
  if (t.trailLockPrice && t.trailLockPrice > 0 && r > 0) return { label: "Trail", anomaly };
  if (t.reason === "R-Lock Max") return { label: "Max", anomaly };
  return { label: "Other", anomaly };
}

/** Stop distance in PERCENT, as the leverage guard measures it. */
function stopPctOf(t: LiveRow): number {
  const entry = t.entryPrice ?? 0;
  if (!(entry > 0) || !(t.slPrice > 0)) return 0;
  return (Math.abs(entry - t.slPrice) / entry) * 100;
}

/**
 * Defects, in the order they cost money. Every one is a property of the row —
 * nothing here is inferred from a mood, and none of them is "the trade lost".
 */
function defects(t: LiveRow, label: ExitLabel): string[] {
  const out: string[] = [];
  const r = t.realizedR ?? 0;
  const peak = t.trailPeakR ?? 0;
  if (t.attributionAnomaly) out.push("attr-anomaly");
  if (r < 0 && peak >= 1) out.push(`gave back ${r2(peak)}R`);
  if (t.exchangeStop !== true) out.push("no exchange stop");
  if (t.riskPx == null) out.push("pre-ruler");
  if (String(t.reason ?? "").toLowerCase().includes("off-engine")) out.push("off-engine close");
  if (label === "Other") out.push("unlabelled exit");
  if (stopPctOf(t) > 0 && (t.leverage ?? 0) > maxSafeLeverage(stopPctOf(t))) {
    out.push(`liq before stop (${t.leverage}x > ${maxSafeLeverage(stopPctOf(t))}x)`);
  }
  return out;
}

const raw = fs.readFileSync(0, "utf8");
const all: LiveRow[] = raw
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => JSON.parse(l) as LiveRow);

if (all.length === 0) {
  console.error("no rows on stdin — pipe `bun convex data liveTrades --format jsonLines` in");
  process.exit(1);
}

const closed = all.filter((t) => t.status === "closed" && t.realizedR != null);
const open = all.filter((t) => t.status === "open");
closed.sort((a, b) => a.entryTime - b.entryTime);

console.log(`rows ${all.length} · closed ${closed.length} · open ${open.length}`);
console.log(
  `window ${utc(all.reduce((m, t) => Math.min(m, t.entryTime), Infinity))} → ` +
    `${utc(all.reduce((m, t) => Math.max(m, t.exitTime ?? t.entryTime), -Infinity))} UTC`,
);

// ── Per-trade ledger ────────────────────────────────────────────────────────
console.log("\n| # | Entry (UTC) | Coin | R | $ | Hold | Peak | Exit | BTC/1h | Spread | Flags |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
closed.forEach((t, i) => {
  const { label } = reconcile(t);
  const peak = t.trailPeakR ?? 0;
  console.log(
    `| ${i + 1} | ${utc(t.entryTime)} | ${t.coin} | ${r2(t.realizedR!)} | ${r4(t.pnlUsd ?? 0)} | ` +
      `${hrs((t.exitTime ?? 0) - t.entryTime)}h | ${peak ? r2(peak) : "—"} | ${label} | ` +
      `${t.btcTrendAtEntry ?? "—"}/${t.htfTrend1h ?? "—"} | ${pct3(t.spreadPct)} | ` +
      `${defects(t, label).join(" · ")} |`,
  );
});

if (open.length) {
  console.log("\n| Open | Entry (UTC) | Coin | Entry | SL | TP | Peak |");
  console.log("|---|---|---|---|---|---|---|");
  for (const t of open) {
    console.log(
      `| Open | ${utc(t.entryTime)} | ${t.coin} | ${t.entryPrice ?? "—"} | ${t.slPrice} | ${t.tpPrice} | ${r2(t.trailPeakR ?? 0)} |`,
    );
  }
}

// ── Exit label totals — MUST equal audit-live-book.ts's exit table ──────────
console.log("\n## Exit labels (must match audit:live)");
const buckets = new Map<ExitLabel, { n: number; net: number; usd: number }>();
for (const t of closed) {
  const { label } = reconcile(t);
  const b = buckets.get(label) ?? { n: 0, net: 0, usd: 0 };
  b.n++;
  b.net += t.realizedR ?? 0;
  b.usd += t.pnlUsd ?? 0;
  buckets.set(label, b);
}
let tn = 0, tnet = 0, tusd = 0;
for (const [k, v] of [...buckets.entries()].sort((a, b) => b[1].net - a[1].net)) {
  console.log(`  ${k.padEnd(11)} n=${String(v.n).padStart(3)} net ${v.net.toFixed(2).padStart(7)}R  $${v.usd.toFixed(4)}`);
  tn += v.n; tnet += v.net; tusd += v.usd;
}
console.log(`  ${"TOTAL".padEnd(11)} n=${String(tn).padStart(3)} net ${tnet.toFixed(2).padStart(7)}R  $${tusd.toFixed(4)}`);

// ── Defect register, priced ─────────────────────────────────────────────────
console.log("\n## Defect register");
const kinds: Array<[string, (t: LiveRow, l: ExitLabel) => boolean]> = [
  ["no exchange stop", (t) => t.exchangeStop !== true],
  ["pre-ruler (riskPx missing)", (t) => t.riskPx == null],
  ["exit the engine did not name", (t, l) => l === "Other" || String(t.reason ?? "").toLowerCase().includes("off-engine")],
  ["attribution anomaly", (t) => !!t.attributionAnomaly],
  ["reached +1R, never locked", (t) => (t.realizedR ?? 0) < 0 && (t.trailPeakR ?? 0) >= 1],
  ["leverage past the liquidation guard", (t) => stopPctOf(t) > 0 && (t.leverage ?? 0) > maxSafeLeverage(stopPctOf(t))],
];
for (const [name, test] of kinds) {
  const hit = closed.filter((t) => test(t, reconcile(t).label));
  const net = hit.reduce((s, t) => s + (t.realizedR ?? 0), 0);
  console.log(
    `  ${name.padEnd(32)} n=${String(hit.length).padStart(3)}/${closed.length}  net ${net.toFixed(2).padStart(7)}R  ` +
      `[${hit.map((t) => t.coin).join(", ") || "—"}]`,
  );
}

// ── Stop population, split the way the paper stop journal splits it ─────────
const stops = closed.filter((t) => reconcile(t).label === "Stop");
const neverRan = stops.filter((t) => (t.trailPeakR ?? 0) < 1);
const gaveBack = stops.filter((t) => (t.trailPeakR ?? 0) >= 1);
console.log("\n## Stop population");
console.log(`  stops ${stops.length} · net ${stops.reduce((s, t) => s + (t.realizedR ?? 0), 0).toFixed(2)}R`);
console.log(`  A never reached +1R : ${neverRan.length} · net ${neverRan.reduce((s, t) => s + (t.realizedR ?? 0), 0).toFixed(2)}R`);
console.log(`  B reached +1R       : ${gaveBack.length} · net ${gaveBack.reduce((s, t) => s + (t.realizedR ?? 0), 0).toFixed(2)}R`);
if (gaveBack.length) {
  for (const t of gaveBack) {
    console.log(
      `      ${utc(t.entryTime)} ${t.coin.padEnd(5)} peak ${r2(t.trailPeakR!)}R → ${r2(t.realizedR!)}R  ` +
        `hold ${hrs((t.exitTime ?? 0) - t.entryTime)}h  ${t.session ?? "—"}`,
    );
  }
}
