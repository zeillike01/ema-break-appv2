/**
 * 1H EMA FILTER SWEEP — find the sweet spot for the "block SHORT when 1H trend
 * is UP" rule by recomputing the 1H trend at each trade's entry under many
 * (EMA period, slope window, deadband) definitions.
 *
 * Trend label: 1H EMA(P); slope = ema[last] - ema[last-L]; pctSlope =
 * |slope|/ema*100 → up if > deadband, down if < -deadband, else flat.
 * Rule: SHORT blocked when label ∈ {up} (or {up, flat} for the strict variant).
 * Ex-post evaluation: shorts that WOULD have been blocked are removed from the
 * closed book (their realized R never happens).
 *
 * Run:  bun tmp-htf-sweep.ts
 */
import * as fs from "fs";

const ALL: any[] = JSON.parse(fs.readFileSync("/tmp/l2trades.json", "utf-8"));
const closed = ALL.filter((t) => t.book === "layer2" && t.status === "closed" && typeof t.realizedR === "number");
const longs = closed.filter((t) => t.type === "LONG");
const shorts = closed.filter((t) => t.type === "SHORT");
console.log(`closed=${closed.length}  longs=${longs.length}  shorts=${shorts.length}`);
const baseSumR = closed.reduce((s, t) => s + t.realizedR, 0);
const sum = (arr: any[]) => arr.reduce((s, t) => s + t.realizedR, 0);
const wr = (arr: any[]) => arr.length ? +((arr.filter((t) => t.realizedR > 0).length / arr.length) * 100).toFixed(1) : 0;
console.log(`baseline (no filter): sumR=${baseSumR.toFixed(2)} avgR=${(baseSumR / closed.length).toFixed(3)} WR=${wr(closed)}`);

const MIN_ENTRY = Math.min(...closed.map((t) => t.entryTime));

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
interface K { openTime: number; closeTime: number; close: number }
async function fetch1h(coin: string): Promise<K[]> {
  const cache = `/tmp/htf1h-${coin}.json`;
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, "utf-8"));
  const out: K[] = [];
  const step = 3600;
  const end = Math.floor(Date.now() / 1000);
  const start = Math.floor((MIN_ENTRY - 7 * 86400_000) / 1000);
  const url = `https://contract.mexc.com/api/v1/contract/kline/${coin}_USDT?interval=Min60&start=${start}&end=${end}`;
  const res = await fetch(url);
  const j = (await res.json()) as any;
  if (j.success && j.data?.time?.length) {
    const d = j.data;
    for (let i = 0; i < d.time.length; i++) out.push({ openTime: d.time[i] * 1000, closeTime: d.time[i] * 1000 + step * 1000, close: d.close[i] });
  }
  out.sort((a, b) => a.openTime - b.openTime);
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}

// Label for a single entryTime given closes strictly <= entryTime
function labelAt(closes: number[], P: number, L: number, deadbandPct: number): string {
  if (closes.length < P + L + 2) return "unknown";
  const k = 2 / (P + 1);
  // seed with SMA of first P closes
  let ema = closes.slice(0, P).reduce((a, b) => a + b, 0) / P;
  for (let i = P; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  const prev = closes.slice(0, closes.length - L);
  if (prev.length < P) return "unknown";
  let emaPrev = prev.slice(0, P).reduce((a, b) => a + b, 0) / P;
  for (let i = P; i < prev.length; i++) emaPrev = prev[i] * k + emaPrev * (1 - k);
  const pct = (Math.abs(ema - emaPrev) / ema) * 100;
  if (pct < deadbandPct) return "flat";
  return ema > emaPrev ? "up" : "down";
}

async function main() {
  const coins = [...new Set(shorts.map((t) => t.coin))];
  const bars: Record<string, K[]> = {};
  for (let b = 0; b < coins.length; b += 4) {
    await Promise.all(coins.slice(b, b + 4).map(async (c) => { try { bars[c] = await fetch1h(c); } catch {} }));
    await sleep(300);
  }
  const missing = coins.filter((c) => !bars[c]?.length);
  if (missing.length) console.log(`no 1h bars: ${missing.join(", ")}`);

  const candidates: { P: number; L: number; D: number; mode: "up" | "upflat" }[] = [];
  for (const P of [10, 15, 20, 30, 50, 75, 100]) {
    for (const L of [1, 2, 4]) {
      for (const D of [0, 0.02, 0.05]) candidates.push({ P, L, D, mode: "up" });
    }
  }
  for (const P of [20, 30]) for (const L of [1, 2, 4]) candidates.push({ P, L, D: 0.05, mode: "upflat" });

  // The filter is PROSPECTIVE: it only governs shorts entered under the
  // current config era. Old-era shorts (0.3% SL / 4R TP, no enrichment) were
  // profitable and would never be entered under today's engine — including
  // them dilutes the sweep. Restrict to shorts that carry htfTrend1h
  // (enrichment era = the era the live filter governs).
  const governed = shorts.filter((t) => typeof t.htfTrend1h === "string");
  console.log(`governed (enrichment-era) shorts = ${governed.length}; excluded old-era = ${shorts.length - governed.length}`);
  const baseBook = [...longs, ...governed];
  console.log(`governed-book baseline (no filter): sumR=${sum(baseBook).toFixed(2)} avgR=${(sum(baseBook) / baseBook.length).toFixed(3)} WR=${wr(baseBook)}`);
  const curBlocked = governed.filter((t) => t.htfTrend1h === "up");
  const curKept = [...longs, ...governed.filter((t) => t.htfTrend1h !== "up")];
  console.log(`CURRENT rule (stored label): blocks ${curBlocked.length} shorts / ${sum(curBlocked).toFixed(2)}R → book ${sum(curKept).toFixed(2)}R avg ${(sum(curKept) / curKept.length).toFixed(3)} WR ${wr(curKept)}`);

  const rows = candidates.map((c) => {
    const kept: any[] = [];
    const removed: any[] = [];
    for (const s of governed) {
      const k1h = bars[s.coin];
      const closes = k1h ? k1h.filter((k) => k.closeTime <= s.entryTime).map((k) => k.close) : [];
      const lbl = labelAt(closes, c.P, c.L, c.D);
      const blocked = c.mode === "up" ? lbl === "up" : lbl === "up" || lbl === "flat";
      if (blocked) removed.push(s); else kept.push(s);
    }
    const book = [...longs, ...kept];
    const sR = sum(book);
    return {
      label: `${c.mode === "upflat" ? "noShort-unlessDown" : "noShort-onUp"}`,
      P: c.P, L: c.L, D: c.D,
      keptShort: kept.length, removedShort: removed.length,
      removedSumR: +sum(removed).toFixed(2),
      bookN: book.length,
      bookSumR: +sR.toFixed(2),
      bookAvgR: +(sR / book.length).toFixed(3),
      bookWR: wr(book),
    };
  });

  const rank = rows.slice().sort((a, b) => b.bookSumR - a.bookSumR);
  console.log(`\n${"rule".padEnd(20)} ${"P".padStart(4)} ${"L".padStart(3)} ${"D%".padStart(5)} ${"remShort".padStart(9)} ${"removedR".padStart(9)} ${"n".padStart(5)} ${"bookSumR".padStart(9)} ${"avgR".padStart(8)} ${"WR".padStart(5)}`);
  for (const r of rank.slice(0, 16)) {
    console.log(`${r.label.padEnd(20)} ${String(r.P).padStart(4)} ${String(r.L).padStart(3)} ${r.D.toFixed(2).padStart(5)} ${String(r.removedShort).padStart(9)} ${r.removedSumR.toFixed(2).padStart(9)} ${String(r.bookN).padStart(5)} ${r.bookSumR.toFixed(2).padStart(9)} ${r.bookAvgR.toFixed(3).padStart(8)} ${String(r.bookWR).padStart(5)}`);
  }
  console.log(`\nWorst-3 for contrast:`);
  for (const r of rank.slice(-3)) console.log(`  ${r.label} P${r.P} L${r.L} D${r.D}: book ${r.bookSumR}R avg ${r.bookAvgR} (removed ${r.removedShort} shorts / ${r.removedSumR}R)`);

  // Sweep with flat treated as BLOCK too (strictest), and per-P best
  console.log(`\nShorts-only: n=${shorts.length} sumR=${sum(shorts).toFixed(2)} avgR=${(sum(shorts) / shorts.length).toFixed(3)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
