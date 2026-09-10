/**
 * FLOW vs CRITERIA — Sep 5 → now, paper layer2 LONGS.
 *
 * Question: during the drawdown, how much did the 15m flow criterion
 * (flowBias × 22) outweigh/overrule the structural criteria on long entries?
 *
 * The engine's longScore = EMA-momentum(+16 if fast>slow, else −10)
 *   + EMA-gap(+6 if gap > 0.02%) + imbalance×bookWeight(22) + flowBias×flowWeight(22)
 *   + spread(+4 if tight) — long fires when score ≥ minScore(8) and beats
 *   shortScore by minGap(2). So a single unit of buy flow (+22) can carry an
 *   entry structure alone would reject.
 *
 * Method: join each closed LONG to its strategySignals row (entered=true,
 * nearest wall-clock timestamp), decompose the stored longScore into
 * structural / book / flow parts, then bucket:
 *   flow-required  — flow > 0 AND score-without-flow < minScore (flow tipped it over)
 *   flow-backing   — flow > 0 but the entry passed without it
 *   flow-hostile   — flow < 0 (entered against sell flow, carried by book/structure)
 * Also replays the 4H advisor on each entry to see which FLOW lines
 * (OBV/A-D/CMF divergence) were warning and how many votes they carried.
 * Run: bun scripts/flow-vs-criteria.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "../src/lib/htf-advisor";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const WINDOW_START = Date.UTC(2026, 8, 5); // Sep 5 00:00 UTC

const BOOK = 22, FLOW = 22, MIN_SCORE = 8;

const cfg: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const SHORT_TH = typeof cfg?.advisorShortThreshold === "number" ? cfg.advisorShortThreshold : 1;
const LONG_TH = typeof cfg?.advisorLongThreshold === "number" ? cfg.advisorLongThreshold : 2;
const MODE = (cfg?.advisorMode ?? "both") as "pair" | "btc" | "both";

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const longs = all
  .filter((t) => t.book === "layer2" && t.status === "closed" && t.type === "LONG" && t.entryTime >= WINDOW_START)
  .sort((a, b) => a.entryTime - b.entryTime);
const shorts = all.filter((t) => t.book === "layer2" && t.status === "closed" && t.type === "SHORT" && t.entryTime >= WINDOW_START);
console.log(`window: Sep 5 → now · ${longs.length} closed LONGs, ${shorts.length} closed SHORTs`);

// ── signal log rows (joined by pair+side, nearest timestamp) ──
const sigRows: any[] = await client.query((api as any).strategyEngine.getRecentSignals, { limit: 5000 });
const entered = sigRows.filter((s) => s.entered);
const sigByKey = new Map<string, any[]>();
for (const s of entered) {
  const k = `${s.pair}:${s.side}`;
  (sigByKey.get(k) ?? sigByKey.set(k, []).get(k)!).push(s);
}
const joinSignal = (t: any): any | null => {
  const cands = sigByKey.get(`${t.coin}:${t.type}`) ?? [];
  let best: any = null, bestDt = Infinity;
  for (const s of cands) {
    const dt = Math.abs(s.timestamp - t.entryTime);
    if (dt < bestDt && dt <= 15 * 60_000) { best = s; bestDt = dt; }
  }
  return best;
};

// ── score decomposition ──
// longScore = emaMom(±) + gap(0|6) + imb*22 + flow*22 + spread(0|4)  (funding off on paper)
type Parts = { emaMom: number; gap: number; book: number; flow: number; spread: number; total: number; err: number };
function decompose(s: any): Parts {
  const emaMom = s.emaFast > s.emaSlow ? 16 : s.emaFast < s.emaSlow ? -10 : 0;
  const gapPct = s.emaSlow > 0 ? ((s.emaFast - s.emaSlow) / s.emaSlow) * 100 : 0;
  const gap = gapPct > 0.02 ? 6 : 0;
  const book = s.imbalance * BOOK;
  const flow = s.flowBias * FLOW;
  const spread = s.spreadPct < 0.04 ? 4 : 0;
  const total = emaMom + gap + book + flow + spread;
  return { emaMom, gap, book, flow, spread, total, err: s.longScore - total };
}

// ── advisor replay for 4H flow-line flags ──
type Row = ReturnType<typeof evaluateAdvisor> & {};
const toFlat = (s: Row): StoredAdvisorMetrics => ({
  price: s.price, barTime: s.barTime, rsi: s.rsi, cmf: s.cmf, vwapDistPct: s.vwapDistPct,
  rsiBear: s.rsiBear, rsiBull: s.rsiBull, obvBear: s.obvBear, obvBull: s.obvBull,
  adBear: s.adBear, adBull: s.adBull, cmfBear: s.cmfBear, cmfBull: s.cmfBull,
  vwapExhaustLong: s.vwapExhaustLong, vwapExhaustShort: s.vwapExhaustShort,
  thinZoneLong: s.thinZoneLong, thinZoneShort: s.thinZoneShort,
  longStatus: s.long.status, longVotes: s.long.votes,
  shortStatus: s.short.status, shortVotes: s.short.votes,
  longReasons: s.long.reasons, shortReasons: s.short.reasons,
});
const pairs = [...new Set(longs.map((t) => t.coin))];
const advCache = new Map<string, { barTimes: number[]; rows: Row[] }>();
for (const p of [...pairs, "BTC"]) {
  try {
    const k = await fetchKlines(p, "4h", 400);
    const barTimes: number[] = []; const rows: Row[] = [];
    for (let i = 119; i < k.length; i++) {
      const st = evaluateAdvisor(k.slice(0, i + 1), {
        advisorVetoThreshold: 2, advisorLongThreshold: LONG_TH, advisorShortThreshold: SHORT_TH,
        advisorDivergenceAgeBars: 6, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
        advisorStrongWeight: 2, advisorWeakWeight: 0.5,
      } as any);
      if (st) { barTimes.push(k[i].closeTime); rows.push(st); }
    }
    advCache.set(p, { barTimes, rows });
  } catch { /* pair skips */ }
}
const asOfIdx = (c: { barTimes: number[] } | undefined, t: number) => {
  if (!c) return -1;
  let lo = 0, hi = c.barTimes.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c.barTimes[mid] <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return idx;
};
const advisorAt = (t: any): { flat: StoredAdvisorMetrics | null; raw: Row | null; src: string } => {
  const pi = asOfIdx(advCache.get(t.coin), t.signalTime ?? t.entryTime);
  const bi = asOfIdx(advCache.get("BTC"), t.signalTime ?? t.entryTime);
  const pRow = pi >= 0 ? advCache.get(t.coin)!.rows[pi] : null;
  const bRow = bi >= 0 ? advCache.get("BTC")!.rows[bi] : null;
  const v = advisorVetoForMode(pRow ? toFlat(pRow as any) : null, bRow ? toFlat(bRow as any) : null, "LONG", LONG_TH, MODE);
  return { flat: pRow ? toFlat(pRow as any) : null, raw: pRow, src: v.status === "veto" ? (v.source ?? "veto") : "ok" };
};

// ── build the table ──
const rows = longs.map((t) => {
  const s = joinSignal(t);
  const parts = s ? decompose(s) : null;
  const adv = advisorAt(t);
  return { t, s, parts, adv };
}).filter((r) => r.parts) as { t: any; s: any; parts: Parts; adv: { flat: StoredAdvisorMetrics | null; raw: Row | null; src: string } }[];
const joined = rows.length;
const matchOk = rows.filter((r) => Math.abs(r.parts!.err) <= 0.51).length;
console.log(`signal-log join: ${joined}/${longs.length} · decomposition matches stored longScore on ${matchOk}/${joined}\n`);

// ── A) winners vs losers contribution profile ──
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pnl = (t: any) => t.pnlUsd ?? 0;
const prof = (rs: typeof rows) => {
  const w = rs.filter((r) => pnl(r.t) > 0), l = rs.filter((r) => pnl(r.t) <= 0);
  const line = (label: string, get: (r: any) => number) =>
    `  ${label.padEnd(14)} winners ${avg(w.map(get)).toFixed(2).padStart(7)}   losers ${avg(l.map(get)).toFixed(2).padStart(7)}`;
  console.log(`  n=${rs.length}  WR ${(w.length / Math.max(1, rs.length) * 100).toFixed(0)}%  PnL ${pnl2(rs.reduce((a, r) => a + pnl(r.t), 0))}`);
  console.log(line("structural", (r) => r.parts!.emaMom + r.parts!.gap + r.parts!.spread));
  console.log(line("book×22", (r) => r.parts!.book));
  console.log(line("flow×22", (r) => r.parts!.flow));
  console.log(line("flowBias raw", (r) => r.s.flowBias));
  console.log(line("imbalance raw", (r) => r.s.imbalance));
  console.log(line("4H adv votes", (r) => r.adv.flat?.longVotes ?? 0));
};
const pnl2 = (x: number) => `${x >= 0 ? "+" : ""}$${x.toFixed(2)}`;
console.log("=== A) LONG score contributions — winners vs losers ===");
prof(rows);

// ── B) flow-role buckets ──
console.log("\n=== B) What role did flow play in passing minScore(8)? ===");
const bucket = (r: { parts: Parts }) =>
  r.parts.flow > 0
    ? r.parts.total - r.parts.flow < MIN_SCORE ? "flow-required" : "flow-backing"
    : r.parts.flow < 0 ? "flow-hostile" : "flow-neutral";
const buckets = new Map<string, typeof rows>();
for (const r of rows) {
  const b = bucket(r as any);
  (buckets.get(b) ?? buckets.set(b, []).get(b)!).push(r as any);
}
for (const b of ["flow-required", "flow-backing", "flow-hostile", "flow-neutral"]) {
  const rs = buckets.get(b) ?? [];
  if (!rs.length) continue;
  const w = rs.filter((r) => pnl(r.t) > 0).length;
  console.log(`${b.padEnd(14)} ${String(rs.length).padStart(3)} tr  WR ${((w / rs.length) * 100).toFixed(0).padStart(3)}%  PnL ${pnl2(rs.reduce((a, r) => a + pnl(r.t), 0)).padStart(8)}  exp ${(rs.reduce((a, r) => a + pnl(r.t), 0) / rs.length).toFixed(2)}`);
}

// ── C) flow-strength buckets (did strong buy flow correlate with losses?) ──
console.log("\n=== C) By flowBias strength at entry (longs) ===");
const bands: [string, (f: number) => boolean][] = [
  ["flow < −0.10", (f) => f < -0.10],
  ["−0.10..0.10", (f) => f >= -0.10 && f <= 0.10],
  ["0.10..0.30", (f) => f > 0.10 && f <= 0.30],
  ["0.30..0.50", (f) => f > 0.30 && f <= 0.50],
  ["> 0.50", (f) => f > 0.50],
];
for (const [label, test] of bands) {
  const rs = rows.filter((r) => test(r.s.flowBias));
  if (!rs.length) { console.log(`${label.padEnd(14)}    0 tr`); continue; }
  const w = rs.filter((r) => pnl(r.t) > 0).length;
  console.log(`${label.padEnd(14)} ${String(rs.length).padStart(3)} tr  WR ${((w / rs.length) * 100).toFixed(0).padStart(3)}%  PnL ${pnl2(rs.reduce((a, r) => a + pnl(r.t), 0)).padStart(8)}`);
}

// ── D) 4H flow lines on the losers — did they warn? ──
console.log("\n=== D) 4H advisor flow lines (OBV/A-D/CMF bearish div) on LONGs ===");
const countFlags = (rs: typeof rows, f: (r: any) => boolean) => rs.filter(f).length;
const losers = rows.filter((r) => pnl(r.t) <= 0), winners = rows.filter((r) => pnl(r.t) > 0);
for (const [label, rs] of [["losers", losers], ["winners", winners]] as [string, typeof rows][]) {
  const n = rs.length || 1;
  console.log(`  ${label.padEnd(8)} n=${rs.length}  obvBear ${(countFlags(rs, (r) => r.adv.flat?.obvBear ? true : false) / n * 100).toFixed(0)}%  adBear ${(countFlags(rs, (r) => r.adv.flat?.adBear ? true : false) / n * 100).toFixed(0)}%  cmfBear ${(countFlags(rs, (r) => r.adv.flat?.cmfBear ? true : false) / n * 100).toFixed(0)}%  vwapExh ${(countFlags(rs, (r) => r.adv.flat?.vwapExhaustLong ? true : false) / n * 100).toFixed(0)}%  thinHi ${(countFlags(rs, (r) => r.adv.flat?.thinZoneLong ? true : false) / n * 100).toFixed(0)}%  ≥2v ${(countFlags(rs, (r) => (r.adv.flat?.longVotes ?? 0) >= 2) / n * 100).toFixed(0)}%`);
}
// and how many losing longs the CURRENT live advisor would have vetoed (it is on)
const wouldVeto = countFlags(rows, (r) => r.adv.src !== "ok");
const wouldVetoLoss = countFlags(losers, (r) => r.adv.src !== "ok");
console.log(`  → current live config vetoes ${wouldVeto}/${rows.length} of these longs (${wouldVetoLoss} were losers, ${wouldVeto - wouldVetoLoss} winners)`);

// ── E) worst 12 longs with full decomposition ──
console.log("\n=== E) Worst 12 longs — full decomposition ===");
const worst = [...rows].sort((a, b) => pnl(a.t) - pnl(b.t)).slice(0, 12);
for (const r of worst) {
  const d = new Date(r.t.entryTime).toISOString().slice(5, 16).replace("T", " ");
  const p = r.parts!;
  const flags = [
    r.adv.flat?.obvBear ? "OBV↓" : null,
    r.adv.flat?.adBear ? "AD↓" : null,
    r.adv.flat?.cmfBear ? "CMF↓" : null,
    r.adv.flat?.vwapExhaustLong ? "VWAPexh" : null,
    r.adv.flat?.thinZoneLong ? "thinHi" : null,
  ].filter(Boolean).join(",") || "none";
  console.log(
    `${d} ${r.t.coin.padEnd(9)} pnl ${pnl2(pnl(r.t)).padStart(8)} | L=${r.s.longScore.toFixed(1).padStart(6)} = ema ${p.emaMom >= 0 ? "+" : ""}${p.emaMom} gap+${p.gap} book ${(p.book).toFixed(1).padStart(6)} FLOW ${(p.flow).toFixed(1).padStart(6)} (bias ${r.s.flowBias.toFixed(2)}) sprd+${p.spread} | adv ${r.adv.flat?.longVotes?.toFixed(1) ?? "?"}v [${flags}] ${r.adv.src === "ok" ? "ALLOWED" : "veto(" + r.adv.src + ")"}`,
  );
}

// ── F) same lens on shorts (control — flow rule for shorts is a hard gate) ──
console.log("\n=== F) control: SHORTs — flowBias distribution (flow gate requires < 0) ===");
const shortSigs = shorts.map((t) => joinSignal(t)).filter(Boolean);
const sfPos = shortSigs.filter((s) => s.flowBias > 0).length;
console.log(`shorts entered with flowBias > 0 (should be ~0, flow gate): ${sfPos}/${shortSigs.length}`);
