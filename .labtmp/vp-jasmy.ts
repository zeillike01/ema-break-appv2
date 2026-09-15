import { getCachedKlines } from "../src/lib/kline-cache";

type K = { openTime: number; open: number; high: number; low: number; close: number; volume: number };

const ENTRY = 0.003856, SL = 0.00391384, TP = 0.00374032;
const entryT = 1789368523021;           // 2026-09-14 06:48:43Z
const stopT = 1789399800000;            // 2026-09-14 15:30Z (journal: 35 bars × 15m)
const MFE_LOW = 0.003790;               // journal: +1.14R favorable

function profile(kl: K[], t0: number, t1: number, bins = 90) {
  const win = kl.filter(b => b.openTime >= t0 && b.openTime < t1);
  const lo = Math.min(...win.map(b => b.low)), hi = Math.max(...win.map(b => b.high));
  const step = (hi - lo) / bins;
  const tot = new Float64Array(bins), buy = new Float64Array(bins);
  for (const b of win) {
    const i0 = Math.max(0, Math.floor((b.low - lo) / step));
    const i1 = Math.min(bins - 1, Math.floor((b.high - lo) / step));
    const n = i1 - i0 + 1, v = b.volume / n;
    const isBuy = b.close >= (b.high + b.low) / 2;
    for (let i = i0; i <= i1; i++) { tot[i] += v; if (isBuy) buy[i] += v; }
  }
  const pocIdx = Array.from(tot).indexOf(Math.max(...tot));
  let vaL = pocIdx, vaH = pocIdx, acc = tot[pocIdx];
  const total = Array.from(tot).reduce((a, b) => a + b, 0);
  while (acc / total < 0.70) {
    const dn = vaL > 0 ? tot[vaL - 1] : -1, up = vaH < bins - 1 ? tot[vaH + 1] : -1;
    if (up >= dn) { vaH++; acc += tot[vaH]; } else { vaL--; acc += tot[vaL]; }
  }
  const px = (i: number) => lo + (i + 0.5) * step;
  return { win, lo, hi, step, tot, buy, poc: px(pocIdx), vaL: px(vaL), vaH: px(vaH), total };
}

const pct = (x: number) => ((x / ENTRY - 1) * 100).toFixed(2) + "%";

const kl = (await getCachedKlines("JASMY", "15m", {})) as K[];
console.log(`cache: ${kl.length} bars, last ${new Date(kl[kl.length - 1].openTime).toISOString()}`);
const H = 3600_000;

// ── the two profiles that matter
const pre = profile(kl, entryT - 48 * H, entryT);   // build-up the entry traded against
const ctx = profile(kl, entryT - 72 * H, stopT);    // full context incl. trade
for (const [tag, p] of [["PRE-ENTRY 48h (the build-up)", pre], ["72h context → stop", ctx]] as const) {
  const zone = (x: number) => x >= p.vaH ? "above VAH" : x >= p.vaL ? "INSIDE value" : "below VAL";
  console.log(`\n═══ ${tag} ═══ bars ${p.win.length} · vol ${(p.total / 1e6).toFixed(1)}M`);
  console.log(`POC ${p.poc.toFixed(6)} (${pct(p.poc)}) · VA ${p.vaL.toFixed(6)} → ${p.vaH.toFixed(6)} (${pct(p.vaL)} → ${pct(p.vaH)})`);
  for (const [name, x] of [["ENTRY", ENTRY], ["STOP", SL], ["MFE low", MFE_LOW], ["TP", TP]] as const)
    console.log(`  ${name} ${x.toFixed(6)} (${pct(x)}) → ${zone(x)} · ${((x / p.poc - 1) * 100).toFixed(2)}% from POC`);
  // mass of the shelf between STOP and POC (or around POC if stop below it)
  const shelf = Array.from(p.tot).map((v, i) => ({ x: p.lo + (i + .5) * p.step, v, b: p.buy[i] }));
  const inPath = shelf.filter(d => d.x > Math.min(SL, p.poc) && d.x < Math.max(SL, p.poc));
  if (inPath.length) {
    const tv = inPath.reduce((s, d) => s + d.v, 0), bv = inPath.reduce((s, d) => s + d.b, 0);
    console.log(`  volume between STOP and POC: ${(tv / p.total * 100).toFixed(1)}% of all volume · buy-initiated ${(bv / tv * 100).toFixed(0)}%`);
  }
  const band = shelf.filter(d => Math.abs(d.x - p.poc) < 0.003 * ENTRY);
  const bv2 = band.reduce((s, d) => s + d.b, 0), tv2 = band.reduce((s, d) => s + d.v, 0);
  console.log(`  POC ±0.3% band: ${(tv2 / p.total * 100).toFixed(1)}% of volume · buy-initiated ${(bv2 / tv2 * 100).toFixed(0)}%`);
}

// ── the actual stop bar
const tw = kl.filter(b => b.openTime >= entryT && b.openTime < stopT + H);
const stopBar = tw.find(b => b.high >= SL);
if (stopBar) {
  console.log(`\n═══ stop bar ${new Date(stopBar.openTime).toISOString().slice(5, 16)}Z ═══`);
  console.log(`high ${stopBar.high.toFixed(6)} (${pct(stopBar.high)}) · range ${((stopBar.high - stopBar.low) / stopBar.close * 100).toFixed(2)}% · vol ${(stopBar.volume / 1e3).toFixed(0)}K vs trade-window avg ${(tw.reduce((s, b) => s + b.volume, 0) / tw.length / 1e3).toFixed(0)}K`);
  console.log(`stop 0.003914 sits ${((0.003928 - SL) / ENTRY * 100).toFixed(2)}% in front of the 72h POC shelf (shelf starts ~0.003924)`);
}

// ── MFE vs the pre-entry LVN: did the profit run end at the low-volume edge?
const preLvns: string[] = [];
{ let a = -1;
  for (let i = 0; i < pre.tot.length; i++) {
    if (pre.tot[i] < 0.25 * Math.max(...pre.tot)) { if (a < 0) a = i; }
    else if (a >= 0) { preLvns.push(`${(pre.lo + a * pre.step).toFixed(6)}–${(pre.lo + i * pre.step).toFixed(6)}`); a = -1; }
  }
}
console.log(`\npre-entry LVNs (<25% POC): ${preLvns.join(" · ")}`);
console.log(`MFE low 0.003790 landed ${MFE_LOW >= 0.003786 && MFE_LOW <= 0.003833 ? "INSIDE" : "outside"} the pre-entry LVN band 0.003786–0.003833`);
console.log(`TP 0.003740 was BELOW the entire 72h profile low (0.003786) — unmapped territory, no recent volume there`);

// ── after the stop: acceptance or rotation?
const after = kl.filter(b => b.openTime >= stopT && b.openTime < stopT + 24 * H);
const hi = Math.max(...after.map(b => b.high)), lo2 = Math.min(...after.map(b => b.low));
console.log(`\n24h post-stop: high ${hi.toFixed(6)} (${pct(hi)}) · low ${lo2.toFixed(6)} (${pct(lo2)})`);
console.log(`bars closing above pre-POC 0.003934: ${after.filter(b => b.close > pre.poc).length}/${after.length} · above 72h POC 0.003928: ${after.filter(b => b.close > ctx.poc).length}/${after.length}`);
console.log(`lowest low post-stop ${lo2.toFixed(6)} vs MFE low 0.003790 → ${lo2 <= MFE_LOW ? "TP side eventually extended" : "the MFE low held as the floor — TP never got closer"}`);
