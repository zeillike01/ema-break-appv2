/**
 * RATCHET @ 1.5R REPLAY — same 153 real layer-2 entries, four exit policies.
 *
 * Uses the exact bar engine semantics from src/lib/backtest.ts (rlock):
 * SL-first conservative within-bar ordering, lock ratchets at
 * lockStart + floor((peakR - lockStart)/step)*step, max-target cap, fees.
 *
 * Policies:
 *   A  live now       SL @ slPrice + TP @ tpPrice (maker)          [baseline]
 *   B  lock 1.5 step 1.0, max target 8R
 *   C  lock 1.5 step 0.5, max target 8R
 *   D  lock 1.5 step 1.0, NO max target
 *
 * Run:  bun tmp-ratchet-15.ts
 */
import * as fs from "fs";

// ── Load actual layer-2 entries ──
const ALL: any[] = JSON.parse(fs.readFileSync("/tmp/l2trades.json", "utf-8"));
const trades = ALL.filter((t) => t.book === "layer2");
console.log(`Replaying ${trades.length} layer-2 entries (${trades.filter((t) => t.status === "open").length} still open live)`);

const COINS = [...new Set(trades.map((t) => t.coin))];
const MIN_ENTRY = Math.min(...trades.map((t) => t.entryTime));

// ── Fetch 15m bars (cache per coin) ──
interface K { openTime: number; open: number; high: number; low: number; close: number; closeTime: number }

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchKlines(coin: string): Promise<K[]> {
  const cache = `/tmp/ratchet-${coin}-15m.json`;
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, "utf-8"));
  const out: K[] = [];
  const step = 900;
  let end = Math.floor(Date.now() / 1000);
  const start = Math.floor((MIN_ENTRY - 86400_000) / 1000); // 1 day buffer
  let cursor = end;
  while (cursor > start) {
    const s = Math.max(start, cursor - 999 * step);
    const url = `https://contract.mexc.com/api/v1/contract/kline/${coin}_USDT?interval=Min15&start=${s}&end=${cursor}`;
    const res = await fetch(url);
    const j = (await res.json()) as any;
    if (!j.success || !j.data?.time?.length) break;
    const d = j.data;
    for (let i = 0; i < d.time.length; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], closeTime: d.time[i] * 1000 + step * 1000 });
    }
    cursor = s - 1;
    if (d.time.length < 900) break;
    await sleep(250);
  }
  out.sort((a, b) => a.openTime - b.openTime);
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}

// ── Cost model (mirrors strategyEngine.resolveLayer2Exits) ──
const TAKER = 0.0006;
const MAKER = 0.0002;
const SLIP = 3 / 10_000;

interface Policy {
  name: string;
  mode: "fixed" | "rlock" | "hybrid" | "giveback";
  lockStart?: number;
  lockStep?: number;
  maxTarget?: number;
  giveback?: number; // giveback trail: exit at peakR*(1-giveback) once peak >= lockStart
}

const POLICIES: Policy[] = [
  { name: "A live (SL+TP)", mode: "fixed" },
  { name: "K hybrid TP->ratch@2.5 step1", mode: "hybrid", lockStart: 2.5, lockStep: 1.0, maxTarget: 8 },
  { name: "L giveback30% peak>=2.5 cap8", mode: "giveback", lockStart: 2.5, giveback: 0.3, maxTarget: 8 },
  { name: "M pure-rlock@2.5 step1 cap8", mode: "rlock", lockStart: 2.5, lockStep: 1.0, maxTarget: 8 },
  { name: "N hybrid TP->ratch@2.5 step0.5", mode: "hybrid", lockStart: 2.5, lockStep: 0.5, maxTarget: 8 },
];

interface Result { reason: string; r: number }

function simulate(t: any, k15: K[], p: Policy): Result {
  const isLong = t.type === "LONG";
  const entry = t.entryPrice;
  const sl = t.slPrice;
  const risk = Math.abs(entry - sl);
  const dir = isLong ? 1 : -1;
  const size = t.sizeCoin;
  const bars = k15.filter((b) => b.closeTime > t.entryTime);
  const last = k15[k15.length - 1];

  let peakR = 0;
  let lockPrice = 0; // absolute price (0 = none)

  const closeAt = (price: number, reason: string, maker: boolean): Result => {
    const slip = !maker ? (isLong ? price * (1 - SLIP) : price * (1 + SLIP)) : price;
    const grossR = (dir * (slip - entry)) / risk;
    const feeR = (entry * TAKER + Math.abs(slip) * (maker ? MAKER : TAKER)) / risk;
    return { reason, r: grossR - feeR };
  };

  const maxPrice = isLong
    ? entry + risk * (p.maxTarget ?? 8)
    : entry - risk * (p.maxTarget ?? 8);
  const tpPrice = t.tpPrice;
  const lockStart = p.lockStart ?? 2.0;
  const isTrail = p.mode === "rlock" || p.mode === "hybrid" || p.mode === "giveback";
  const isRlock = p.mode === "rlock" || p.mode === "hybrid";
  const isGiveback = p.mode === "giveback";

  for (const bar of bars) {
    const engaged = lockPrice > 0;
    if (isLong) {
      // 1. Stop loss first (conservative)
      if (bar.low <= sl) return closeAt(sl, "SL", false);
      // 2. Engaged trail + max target
      if (isTrail) {
        if (engaged && bar.low <= lockPrice) return closeAt(lockPrice, "TRAIL", false);
        if (bar.high >= maxPrice) return closeAt(maxPrice, "MAXTGT", true);
      }
      // 3. Fixed TP — always (fixed), or until the trail engages (hybrid)
      if (p.mode === "fixed" || (p.mode === "hybrid" && !engaged && peakR < lockStart)) {
        if (bar.high >= tpPrice) return closeAt(tpPrice, "TP", true);
      }
      // 4. Update peak, engage the trail
      const barPeak = (bar.high - entry) / risk;
      if (barPeak > peakR) peakR = barPeak;
      if (peakR >= lockStart && isTrail) {
        const lockR = isGiveback
          ? peakR * (1 - (p.giveback ?? 0.3))
          : lockStart + Math.floor((peakR - lockStart) / (p.lockStep ?? 1)) * (p.lockStep ?? 1);
        const nl = entry + risk * lockR;
        if (nl > lockPrice) lockPrice = nl;
      }
    } else {
      if (bar.high >= sl) return closeAt(sl, "SL", false);
      if (isTrail) {
        if (engaged && bar.high >= lockPrice) return closeAt(lockPrice, "TRAIL", false);
        if (bar.low <= maxPrice) return closeAt(maxPrice, "MAXTGT", true);
      }
      if (p.mode === "fixed" || (p.mode === "hybrid" && !engaged && peakR < lockStart)) {
        if (bar.low <= tpPrice) return closeAt(tpPrice, "TP", true);
      }
      const barPeak = (entry - bar.low) / risk;
      if (barPeak > peakR) peakR = barPeak;
      if (peakR >= lockStart && isTrail) {
        const lockR = isGiveback
          ? peakR * (1 - (p.giveback ?? 0.3))
          : lockStart + Math.floor((peakR - lockStart) / (p.lockStep ?? 1)) * (p.lockStep ?? 1);
        const nl = entry - risk * lockR;
        if (lockPrice === 0 || nl < lockPrice) lockPrice = nl;
      }
    }
  }
  // Still open at end of data
  const grossR = (dir * (last.close - entry)) / risk;
  const feeR = (entry * TAKER + Math.abs(last.close) * TAKER) / risk;
  return { reason: "OPEN@EOD", r: grossR - feeR };
}

function stats(results: Result[]) {
  const closed = results.filter((r) => r.reason !== "OPEN@EOD");
  const wins = results.filter((r) => r.r > 0);
  const losses = results.filter((r) => r.r <= 0);
  const sumR = results.reduce((s, r) => s + r.r, 0);
  const gw = wins.reduce((s, r) => s + r.r, 0);
  const gl = Math.abs(losses.reduce((s, r) => s + r.r, 0));
  const reasonTally: Record<string, number> = {};
  for (const r of results) reasonTally[r.reason] = (reasonTally[r.reason] ?? 0) + 1;
  const sorted = results.map((r) => r.r).sort((a, b) => a - b);
  const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  return {
    n: results.length,
    closed: closed.length,
    winRate: +((wins.length / results.length) * 100).toFixed(1),
    sumR: +sumR.toFixed(2),
    avgR: +(sumR / results.length).toFixed(3),
    medianR: +med.toFixed(2),
    profitFactor: gl > 0 ? +(gw / gl).toFixed(2) : gw > 0 ? Infinity : 0,
    best: +Math.max(...sorted).toFixed(2),
    worst: +Math.min(...sorted).toFixed(2),
    exits: reasonTally,
  };
}

async function main() {
  // Fetch all bars first (batched 4, 300ms between batches)
  const bars: Record<string, K[]> = {};
  const keys = [...COINS];
  for (let b = 0; b < keys.length; b += 4) {
    await Promise.all(keys.slice(b, b + 4).map(async (c) => {
      try { bars[c] = await fetchKlines(c); } catch { /* keep missing */ }
    }));
    await sleep(300);
  }
  const missing = COINS.filter((c) => !bars[c]?.length);
  if (missing.length) console.log(`⚠ no bars for: ${missing.join(", ")}`);
  const usable = trades.filter((t) => bars[t.coin]?.length);

  for (const p of POLICIES) {
    const results = usable.map((t) => simulate(t, bars[t.coin], p));
    const s = stats(results);
    console.log(`\n── ${p.name} ──`);
    console.log(`  n=${s.n} closed=${s.closed}/${s.n}  WR=${s.winRate}%  sumR=${s.sumR}  avgR=${s.avgR}  med=${s.medianR}R  PF=${s.profitFactor}`);
    console.log(`  best=${s.best}R worst=${s.worst}R  exits=${JSON.stringify(s.exits)}`);
  }

  // Debug: dump K's TRAIL exits
  const kRes = usable.map((t) => ({ coin: t.coin, type: t.type, r: simulate(t, bars[t.coin], POLICIES[1]).r, reason: simulate(t, bars[t.coin], POLICIES[1]).reason }));
  const kTrails = kRes.filter((x) => x.reason === "TRAIL").sort((a, b) => b.r - a.r);
  console.log(`\nK TRAIL exits (${kTrails.length}): ${kTrails.map((x) => `${x.coin}:${x.r.toFixed(2)}R`).join("  ")}`);

  // Per-pair deltas H (hybrid TP->ratchet@2R) vs A
  const rows = [...new Set(usable.map((t) => t.coin))].map((coin) => {
    const ts = usable.filter((t) => t.coin === coin);
    const run = (p: Policy) => ts.map((t) => simulate(t, bars[coin], p)).reduce((s, r) => s + r.r, 0);
    return { coin, n: ts.length, A: +run(POLICIES[0]).toFixed(2), H: +run(POLICIES[1]).toFixed(2) };
  }).sort((a, b) => (b.H - b.A) - (a.H - a.A));
  console.log(`\n── H (hybrid) minus A by pair (sorted by gain) ──`);
  console.log(`  ${"pair".padEnd(9)} ${"n".padStart(4)} ${"A sumR".padStart(8)} ${"H sumR".padStart(8)} ${"Δ".padStart(8)}`);
  for (const r of rows) console.log(`  ${r.coin.padEnd(9)} ${String(r.n).padStart(4)} ${r.A.toFixed(2).padStart(8)} ${r.H.toFixed(2).padStart(8)} ${(r.H - r.A).toFixed(2).padStart(8)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
