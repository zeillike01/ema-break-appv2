// TEMP — is 1:2.5 (TP 3.75% vs SL 1.5%) worth it? Sensitivity + partial-TP + cohort splits.
import { getCachedKlines } from "./src/lib/kline-cache";
import type { CachedKline } from "./src/lib/kline-cache";

const all: any[] = JSON.parse(require("fs").readFileSync("/tmp/l2_all.json", "utf8"));
const closed = all.filter((t) => t.book === "layer2" && t.status === "closed").sort((a, b) => a.exitTime - b.exitTime);

async function bars(pair: string, startMs: number, endMs: number): Promise<CachedKline[]> {
  try {
    return await getCachedKlines(pair, "15m", { startMs, endMs, readOnly: true, closedOnly: true });
  } catch {
    return [];
  }
}
const f2 = (x: number) => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "n/a");

type Sim = {
  coin: string; side: "LONG" | "SHORT"; session: string; asRun: number; mfeR: number; timeToMfe: number;
  entry: number; sl: number; tp: number; bars: CachedKline[]; entryTime: number; fwdBars: number;
};
const sims: Sim[] = [];
for (const t of closed) {
  const k = await bars(t.coin, Math.max(0, t.entryTime - 40 * 900_000), t.entryTime + 260 * 900_000);
  const idx0 = k.findIndex((b) => b.openTime >= t.entryTime - 900_000);
  if (idx0 < 20) continue;
  const held = k.slice(idx0);
  sims.push({
    coin: t.coin, side: t.type, session: t.session ?? "?", asRun: t.realizedR,
    mfeR: t.mfeR ?? 0, timeToMfe: t.timeToMfe ?? 0,
    entry: t.entryPrice, sl: t.slPrice, tp: t.tpPrice, bars: held, entryTime: t.entryTime, fwdBars: held.length,
  });
}
console.log(`sims ${sims.length}   as-run full book ${f2(sims.reduce((s, x) => s + x.asRun, 0))}R`);
await Promise.resolve();

type Row = { R: number; asRun: number; reason: string; side: string; coin: string; coin2?: string; bars: number; mfeR: number; timeToMfe: number };
const H = 96;

/** simulate one trade with a given tp/sl multiple of the ORIGINAL distances */
function one(s: Sim, tpMult: number, slMult: number, horizon = H): Row | null {
  const long = s.side === "LONG";
  const slDist = Math.abs(s.entry - s.sl) * slMult;
  const tpDist = Math.abs(s.tp - s.entry) * tpMult;
  const sl = long ? s.entry - slDist : s.entry + slDist;
  const tp = long ? s.entry + tpDist : s.entry - tpDist;
  const toR = (p: number) => (long ? p - s.entry : s.entry - p) / slDist;
  for (let i = 0; i < Math.min(horizon, s.bars.length); i++) {
    const b = s.bars[i];
    const hitTp = long ? b.high >= tp : b.low <= tp;
    const hitSl = long ? b.low <= sl : b.high >= sl;
    if (hitTp && hitSl) return { R: toR(sl), asRun: s.asRun, reason: "stop", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe };
    if (hitTp) return { R: toR(tp), asRun: s.asRun, reason: "tp", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe };
    if (hitSl) return { R: toR(sl), asRun: s.asRun, reason: "stop", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe };
  }
  return { R: toR(s.bars[Math.min(horizon, s.bars.length) - 1].close), asRun: s.asRun, reason: "timeout", side: s.side, coin: s.coin, bars: Math.min(horizon, s.bars.length), mfeR: s.mfeR, timeToMfe: s.timeToMfe };
}

/** partial TP: fraction `p` exits at tpA, remainder runs to tpB with stop moved to BE after tpA hits */
function partial(s: Sim, p: number, tpAMult: number, tpBMult: number, beAfter: boolean, horizon = H) {
  const long = s.side === "LONG";
  const slDist = Math.abs(s.entry - s.sl);
  const tpDist = Math.abs(s.tp - s.entry);
  let sl = long ? s.entry - slDist : s.entry + slDist;
  const tpA = long ? s.entry + tpDist * tpAMult : s.entry - tpDist * tpAMult;
  const tpB = long ? s.entry + tpDist * tpBMult : s.entry - tpDist * tpBMult;
  const toR = (x: number) => (long ? x - s.entry : s.entry - x) / slDist;
  let booked = 0, takenA = false, weight = p;
  for (let i = 0; i < Math.min(horizon, s.bars.length); i++) {
    const b = s.bars[i];
    if (!takenA) {
      const hitA = long ? b.high >= tpA : b.low <= tpA;
      if (hitA) { booked += p * toR(tpA); takenA = true; weight = 1 - p; if (beAfter) sl = s.entry; }
    }
    const hitB = long ? b.high >= tpB : b.low <= tpB;
    const hitSl = long ? b.low <= sl : b.high >= sl;
    if (takenA) {
      if (hitB && hitSl) { booked += weight * toR(sl); return { R: booked, asRun: s.asRun, reason: "stop", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe }; }
      if (hitB) { booked += weight * toR(tpB); return { R: booked, asRun: s.asRun, reason: "tp", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe }; }
      if (hitSl) { booked += weight * toR(sl); return { R: booked, asRun: s.asRun, reason: "stop", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe }; }
    } else {
      if (hitSl && !hitB) { booked += weight * toR(sl); return { R: booked, asRun: s.asRun, reason: "stop", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe }; }
      if (hitSl && hitB) { booked += weight * toR(sl); return { R: booked, asRun: s.asRun, reason: "stop", side: s.side, coin: s.coin, bars: i + 1, mfeR: s.mfeR, timeToMfe: s.timeToMfe }; }
    }
  }
  booked += weight * toR(s.bars[Math.min(horizon, s.bars.length) - 1].close);
  return { R: booked, asRun: s.asRun, reason: "timeout", side: s.side, coin: s.coin, bars: Math.min(horizon, s.bars.length), mfeR: s.mfeR, timeToMfe: s.timeToMfe };
}

function agg(rows: Row[]) {
  const tot = rows.reduce((a, r) => a + r.R, 0);
  const base = rows.reduce((a, r) => a + r.asRun, 0);
  const mix: Record<string, number> = {};
  for (const r of rows) mix[r.reason] = (mix[r.reason] ?? 0) + 1;
  return {
    tot, base, delta: tot - base,
    wr: (100 * rows.filter((r) => r.R > 0).length) / rows.length,
    exp: tot / rows.length,
    mix,
    avgBars: rows.reduce((a, r) => a + r.bars, 0) / rows.length,
  };
}

const sub24 = sims.filter((s) => s.fwdBars >= 96);
const sub48 = sims.filter((s) => s.fwdBars >= 192);

function table(label: string, sub: Sim[]) {
  console.log(`\n=== ${label} (n=${sub.length}, as-run ${f2(sub.reduce((a, s) => a + s.asRun, 0))}R) ===`);
  console.log("  R:R      TP      net        total     per-trade  WR    avg hold   exits");
  for (const rr of [1.667, 2, 2.5, 3, 3.33, 4, 5]) {
    const rows = sub.map((s) => one(s, rr / 1.667, 1)).filter(Boolean) as Row[];
    const a = agg(rows);
    console.log(
      `  1:${rr.toFixed(2).padEnd(5)} ${(1.5 * (rr / 1.667)).toFixed(2).padStart(4)}%  ${f2(a.delta).padStart(7)}R  ${a.tot.toFixed(1).padStart(7)}R  ${f2(a.exp).padStart(8)}R  ${a.wr.toFixed(0)}%  ${Math.round(
        (a.avgBars * 15) / 60,
      )}h      ${Object.entries(a.mix).map(([k, v]) => `${k}:${v}`).join(" ")}`,
    );
  }
}

table("UNBIASED 24h subset", sub24);
table("UNBIASED 48h subset", sub48);

console.log("\n=== PARTIAL TP VARIANTS (unbiased 24h subset) ===");
const variants: [string, (s: Sim) => Row | null][] = [
  ["current 1:1.67 single TP", (s) => one(s, 1, 1)],
  ["1:2.5 single TP", (s) => one(s, 1.5, 1)],
  ["1:3.33 single TP", (s) => one(s, 2, 1)],
  ["50% @1:1.67 + 50% runner to 1:3.33, BE after", (s) => partial(s, 0.5, 1.0, 2.0, true)],
  ["50% @1:2.5 + 50% runner to 1:5, BE after", (s) => partial(s, 0.5, 1.5, 3.0, true)],
  ["50% @1:2 + 50% runner to 1:4, BE after", (s) => partial(s, 0.5, 1.2, 2.4, true)],
  ["33% @1:2 + 67% runner to 1:4, BE after", (s) => partial(s, 1 / 3, 1.2, 2.4, true)],
  ["50% @1:2.5 + 50% runner to 1:5, no BE", (s) => partial(s, 0.5, 1.5, 3.0, false)],
];
for (const [name, fn] of variants) {
  const rows = sub24.map(fn).filter(Boolean) as Row[];
  const a = agg(rows);
  console.log(
    `  ${name.padEnd(48)} net ${f2(a.delta).padStart(7)}R  total ${a.tot.toFixed(1).padStart(6)}R  per-trade ${f2(a.exp).padStart(6)}R  WR ${a.wr.toFixed(0)}%`,
  );
}

console.log("\n=== 1:2.5 — BY SIDE (unbiased 24h) ===");
const r25 = sub24.map((s) => one(s, 1.5, 1)).filter(Boolean) as Row[];
for (const side of ["LONG", "SHORT"]) {
  const g = r25.filter((x) => x.side === side);
  const a = agg(g);
  console.log(`  ${side.padEnd(5)} n=${String(g.length).padStart(2)}  as-run ${f2(a.base).padStart(7)}R  at 1:2.5 ${f2(a.tot).padStart(7)}R  delta ${f2(a.delta).padStart(7)}R`);
}

console.log("\n=== 1:2.5 — DOES IT HELP THE SLOW-BLEED COHORT? ===");
const r1 = sub24.map((s) => one(s, 1, 1)).filter(Boolean) as Row[];
const d = r25.map((r, i) => ({ ...r, delta: r.R - r.asRun, wasSlow: (sub24[i].timeToMfe ?? 0) > 2, gaveBack: (sub24[i].mfeR ?? 0) >= 0.75 }));
console.log(`  improved ${d.filter((x) => x.delta > 0.01).length}/${d.length}, worsened ${d.filter((x) => x.delta < -0.01).length}`);
console.log(`  of trades that were once >=0.75R: ${d.filter((x) => x.gaveBack).length}, net delta ${f2(d.filter((x) => x.gaveBack).reduce((a, x) => a + x.delta, 0))}R`);
console.log(`  of fast-peak (<=2 bars) trades  : ${d.filter((x) => !x.wasSlow).length}, net delta ${f2(d.filter((x) => !x.wasSlow).reduce((a, x) => a + x.delta, 0))}R`);
console.log(`  of slow-peak (>2 bars) trades   : ${d.filter((x) => x.wasSlow).length}, net delta ${f2(d.filter((x) => x.wasSlow).reduce((a, x) => a + x.delta, 0))}R`);

console.log("\n=== 1:2.5 — FULL-BOOK VIEW (n=99, truncated windows caveat) ===");
const full = sims.map((s) => one(s, 1.5, 1)).filter(Boolean) as Row[];
const af = agg(full);
console.log(`  net ${f2(af.delta)}R  total ${af.tot.toFixed(1)}R (as-run full ${f2(af.base)}R)  WR ${af.wr.toFixed(0)}%  per-trade ${f2(af.exp)}R`);
