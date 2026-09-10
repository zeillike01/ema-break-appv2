/**
 * CANDIDATE ENTRY BACKTEST — proposed hard-filter LONG formula vs current engine.
 *
 * Candidate (long-only overlay on the realized book — same exits/sizing by
 * construction since PnL is the book's realized pnlUsd):
 *   trendOK     = emaFast(7) > emaSlow(30)          (from the logged signal row)
 *   spreadOK    = spreadPct < spreadMax             (logged spreadPct)
 *   extensionOK = (close − EMA7) / ATR14 <= extMax  (15m klines replay, decision-time)
 *   flowOK      = imb > 0 AND flowBias > 0
 *                 AND 100 × (0.5·imb + 0.5·flowBias) >= threshold
 *   longSignal  = all four (enterLong = signal AND noExistingPosition — the book's
 *                 open-position lock already enforces that)
 *
 * Benchmarks/ablations: extension-only, flow-only, full; sweeps extMax
 * (1.0/1.5/2.0 ATR), threshold (10/20/30), spreadMax (0.04/0.12). Windows:
 * Sep 1 → now and Sep 5 → now, plus weekly split. EMA-gap-bonus removal is
 * checked by recomputing side selection without the +6 gap points.
 * Run: bun scripts/candidate-entry-backtest.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { computeATR, ema } from "../src/lib/mexc/metrics";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const BAR_MS = 15 * 60 * 1000;
const SEP1 = Date.UTC(2026, 8, 1);
const SEP5 = Date.UTC(2026, 8, 5);
const BOOK_W = 22, FLOW_W = 22, MIN_SCORE = 8, MIN_GAP = 2;

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const closed = all
  .filter((t) => t.book === "layer2" && t.status === "closed")
  .sort((a, b) => a.entryTime - b.entryTime);
const longs = closed.filter((t) => t.type === "LONG");
const shorts = closed.filter((t) => t.type === "SHORT");
console.log(`closed book: ${closed.length} trades (${longs.length} long / ${shorts.length} short)`);

// ── signal-log join (same method as flow-vs-criteria, 122/122 verified there) ──
const sigRows: any[] = await client.query((api as any).strategyEngine.getRecentSignals, { limit: 5000 });
const sigByKey = new Map<string, any[]>();
for (const s of sigRows.filter((s) => s.entered)) {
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

// ── 15m kline replay: EMA7 / ATR14 at each long's signal bar (decision-time) ──
const pairs = [...new Set(longs.map((t) => t.coin))];
const klCache = new Map<string, Map<number, number>>(); // pair → (closeTime → array index)
const klArr = new Map<string, any[]>();
await Promise.all(pairs.map(async (p) => {
  try {
    const k = await fetchKlines(p, "15m", 1000);
    klArr.set(p, k);
    klCache.set(p, new Map(k.map((b: any, i: number) => [b.closeTime, i])));
  } catch { /* pair skips */ }
}));
const idxAt = (t: any): number => {
  const boundary = Math.floor(t.entryTime / BAR_MS) * BAR_MS;
  const m = klCache.get(t.coin);
  if (!m) return -1;
  for (const dt of [0, -BAR_MS, BAR_MS, -2 * BAR_MS]) {
    const i = m.get(boundary + dt);
    if (i !== undefined) return i;
  }
  return -1;
};
const extensionOf = (t: any): number | null => {
  const k = klArr.get(t.coin);
  const i = idxAt(t);
  if (!k || i < 15) return null;
  const slice = k.slice(0, i + 1);
  const closes = slice.map((b: any) => b.close);
  const e7 = ema(closes, 7);
  const atr = computeATR(slice, 14);
  const close = closes[closes.length - 1];
  const emaV = e7[e7.length - 1], atrV = atr[atr.length - 1];
  if (!Number.isFinite(emaV) || !Number.isFinite(atrV) || atrV <= 0) return null;
  return (close - emaV) / atrV;
};

// ── assemble rows ──
type Row = { t: any; s: any; ext: number | null; imb: number; fb: number; spread: number; trend: boolean };
const rows: Row[] = [];
let joined = 0, extComputed = 0;
for (const t of longs) {
  const s = joinSignal(t);
  if (!s) continue;
  joined++;
  const ext = extensionOf(t);
  if (ext != null) extComputed++;
  rows.push({ t, s, ext, imb: s.imbalance ?? 0, fb: s.flowBias ?? 0, spread: s.spreadPct ?? 0, trend: s.emaFast > s.emaSlow });
}
console.log(`longs joined to signal log: ${joined}/${longs.length} · extension computed: ${extComputed}/${joined}\n`);

// flowScore from the proposal (inputs already in [-1, +1])
const flowScore = (r: Row) => 100 * (0.5 * r.imb + 0.5 * r.fb);
const flowOK = (r: Row, thr: number) => r.imb > 0 && r.fb > 0 && flowScore(r) >= thr;

const pnl = (t: any) => t.pnlUsd ?? 0;
const pnl2 = (x: number) => `${x >= 0 ? "+" : ""}$${x.toFixed(2)}`;

// ── config evaluation: filter overlay on longs; shorts always pass ──
const equityDD = (ts: any[]) => {
  const sorted = [...ts].sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0));
  let eq = 150, peak = 150, maxDd = 0;
  for (const t of sorted) { eq += pnl(t); peak = Math.max(peak, eq); maxDd = Math.max(maxDd, peak - eq); }
  return maxDd;
};
const evalCfg = (label: string, keepLong: (r: Row) => boolean, from: number, to: number) => {
  const L = rows.filter((r) => r.t.entryTime >= from && r.t.entryTime < to && keepLong(r));
  const S = shorts.filter((t) => t.entryTime >= from && t.entryTime < to);
  const kept = [...L.map((r) => r.t), ...S];
  const lp = L.reduce((a, r) => a + pnl(r.t), 0);
  const w = L.filter((r) => pnl(r.t) > 0).length;
  const base = [...rows.filter((r) => r.t.entryTime >= from && r.t.entryTime < to).map((r) => r.t), ...S];
  const basePnl = base.reduce((a, t) => a + pnl(t), 0);
  const bookPnl = kept.reduce((a, t) => a + pnl(t), 0);
  const blocked = base.length - kept.length;
  const blockedPnl = basePnl - bookPnl;
  console.log(
    `${label.padEnd(44)} L:${String(L.length).padStart(3)}/${String(base.length - S.length).padStart(3)}  LWR ${((w / Math.max(1, L.length)) * 100).toFixed(0).padStart(3)}%  LONG ${pnl2(lp).padStart(8)}  BOOK ${pnl2(bookPnl).padStart(8)}  (blocked ${blocked} tr worth ${pnl2(blockedPnl)})  maxDD $${equityDD(kept).toFixed(0)}`,
  );
  return { L, kept, bookPnl };
};

for (const [label, from, to] of [["Sep 1 → now", SEP1, Infinity], ["Sep 5 → now", SEP5, Infinity]] as [string, number, number][]) {
  console.log(`\n======== ${label} ========`);
  console.log(`(baseline BOOK line = all current longs + all shorts; shorts untouched in every row)\n`);
  evalCfg("BASELINE (current engine)", () => true, from, to);
  console.log("");
  evalCfg("C: extension only  (<=1.0 ATR)", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0), from, to);
  evalCfg("C: flow only       (thr 20)", (r) => r.trend && r.spread < 0.12 && flowOK(r, 20), from, to);
  evalCfg("C: FULL  (ext 1.0, thr 20, spr .12)", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && flowOK(r, 20), from, to);
  console.log("");
  evalCfg("C: FULL @ ext 1.5", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.5) && flowOK(r, 20), from, to);
  evalCfg("C: FULL @ ext 2.0", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 2.0) && flowOK(r, 20), from, to);
  evalCfg("C: FULL @ thr 10", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && flowOK(r, 10), from, to);
  evalCfg("C: FULL @ thr 30", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && flowOK(r, 30), from, to);
  evalCfg("C: FULL @ spreadMax 0.04", (r) => r.trend && r.spread < 0.04 && (r.ext != null && r.ext <= 1.0) && flowOK(r, 20), from, to);
  console.log("");
  // single-input flow ablations (proposal: "if they measure the same activity, test one")
  evalCfg("C: imb>0 only (no flowBias)", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && r.imb > 0, from, to);
  evalCfg("C: flowBias>0 only (no imb)", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && r.fb > 0, from, to);
  // flow with tolerance for silent tape (dataOK reinterpretation): silent = neutral
  evalCfg("C: FULL but 0-tape treated neutral", (r) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && (r.imb >= 0 && r.fb >= 0 && (r.imb > 0 || r.fb > 0)), from, to);
}

// ── weekly split for FULL @ illustrative settings ──
const weekOf = (ms: number) => {
  const d = new Date(ms);
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  mon.setUTCDate(mon.getUTCDate() - ((mon.getUTCDay() + 6) % 7));
  return mon.toISOString().slice(0, 10);
};
const FULL = (r: Row) => r.trend && r.spread < 0.12 && (r.ext != null && r.ext <= 1.0) && flowOK(r, 20);
console.log("\n=== weekly: baseline vs C:FULL longs ===");
for (const wk of [...new Set(rows.map((r) => weekOf(r.t.entryTime)))].sort()) {
  const bl = rows.filter((r) => weekOf(r.t.entryTime) === wk);
  const fl = bl.filter(FULL);
  const p = (rs: Row[]) => rs.reduce((a, r) => a + pnl(r.t), 0);
  const w = (rs: Row[]) => rs.filter((r) => pnl(r.t) > 0).length;
  console.log(`wk ${wk}  baseline ${String(bl.length).padStart(3)} tr ${pnl2(p(bl)).padStart(8)}  →  FULL ${String(fl.length).padStart(3)} tr ${pnl2(p(fl)).padStart(8)}  (WR ${(w(fl) / Math.max(1, fl.length) * 100).toFixed(0)}%)`);
}

// ── the trades C:FULL keeps vs kills (worst/best) ──
console.log("\n=== what C:FULL removes vs keeps (Sep 5 → now) ===");
const sep5rows = rows.filter((r) => r.t.entryTime >= SEP5);
const kept5 = sep5rows.filter(FULL), killed5 = sep5rows.filter((r) => !FULL(r));
const p2 = (ts: any[]) => ts.reduce((a, t) => a + pnl(t), 0);
const w2 = (ts: any[]) => ts.filter((t) => pnl(t) > 0).length;
console.log(`kept   ${kept5.length} tr  PnL ${pnl2(p2(kept5.map(r => r.t)))}  WR ${(w2(kept5.map(r => r.t)) / Math.max(1, kept5.length) * 100).toFixed(0)}%`);
console.log(`killed ${killed5.length} tr  PnL ${pnl2(p2(killed5.map(r => r.t)))}  WR ${(w2(killed5.map(r => r.t)) / Math.max(1, killed5.length) * 100).toFixed(0)}%  (${killed5.filter(r => pnl(r.t) > 0).length} were winners)`);
console.log("\nkept trades detail:");
for (const r of [...kept5].sort((a, b) => pnl(b.t) - pnl(a.t))) {
  const d = new Date(r.t.entryTime).toISOString().slice(5, 16).replace("T", " ");
  console.log(`  ${d} ${r.t.coin.padEnd(9)} pnl ${pnl2(pnl(r.t)).padStart(8)}  ext ${(r.ext ?? 0).toFixed(2)} ATR  imb ${r.imb.toFixed(2)} fb ${r.fb.toFixed(2)} fS ${flowScore(r).toFixed(0)}`);
}

// ── EMA-gap bonus removal check: would any historical long NOT fire without it? ──
console.log("\n=== EMA-gap-bonus removal check (recompute side w/o the +6) ===");
let changed = 0;
for (const r of rows) {
  const s = r.s;
  const emaMom = s.emaFast > s.emaSlow ? 16 : s.emaFast < s.emaSlow ? -10 : 0;
  const gapPct = s.emaSlow > 0 ? ((s.emaFast - s.emaSlow) / s.emaSlow) * 100 : 0;
  const gap = gapPct > 0.02 ? 6 : 0;
  const book = r.imb * BOOK_W, flow = r.fb * FLOW_W, spread = s.spreadPct < 0.04 ? 4 : 0;
  const withGap = s.longScore; // stored
  const noGap = withGap - gap;
  // side re-selection: LONG needed score>=8, >= short+2; shortScore not stored per row —
  // approximate with stored shortScore==0 check via longScore dominance (all these rows fired LONG)
  const stillLong = noGap >= MIN_SCORE; // shortScore ≤ 0 in bull EMAs; minGap satisfied
  if (!stillLong) changed++;
}
console.log(`longs that would stop firing without the +6 gap bonus: ${changed}/${rows.length}`);

// ── correlation between the two flow inputs (same-activity test) ──
const n = rows.length;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / n;
const mi = mean(rows.map(r => r.imb)), mf = mean(rows.map(r => r.fb));
const cov = rows.reduce((a, r) => a + (r.imb - mi) * (r.fb - mf), 0) / n;
const si = Math.sqrt(rows.reduce((a, r) => a + (r.imb - mi) ** 2, 0) / n);
const sf = Math.sqrt(rows.reduce((a, r) => a + (r.fb - mf) ** 2, 0) / n);
console.log(`\nPearson corr(imbalance, flowBias) on long entries: ${(cov / (si * sf)).toFixed(3)} (n=${n})`);
const bothPos = rows.filter(r => r.imb > 0 && r.fb > 0).length;
const eitherPos = rows.filter(r => r.imb > 0 || r.fb > 0).length;
console.log(`both positive: ${bothPos}/${n} · either positive: ${eitherPos}/${n} · imb>0 alone: ${rows.filter(r => r.imb > 0).length}/${n} · fb>0 alone: ${rows.filter(r => r.fb > 0).length}/${n}`);
console.log(`flowScore>=20 among baseline longs: ${rows.filter(r => flowScore(r) >= 20).length}/${n}`);
