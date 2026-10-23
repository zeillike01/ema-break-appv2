#!/usr/bin/env bun
/**
 * SHORT RSI(7) FLOOR — first lab for the 2026-10-22 hypothesis (record-only).
 *
 * ORIGIN: the 23-hour gate counterfactual (2026-10-22) showed the shorts the
 * gates ALLOWED lost −0.588R/trade while the shorts they refused lost
 * −0.366R. On the real 14-day ledger the split was not the gates at all: it
 * was RSI(7) at the signal bar — shorts entered with RSI7 50-60 earned
 * +0.672R/trade (n=27, 63% WR) while every bucket below 50 earned
 * +0.15…+0.21. Mechanism: the book shorts the exhaustion of a bounce, not
 * price that has already collapsed. 27 trades is a hypothesis, not a result,
 * so this lab prices it on the SAME 92-day harness, engine, and universe the
 * shipped gates had to clear.
 *
 * PRE-REGISTERED HEADLINE ARM (declared before any number prints):
 *   del rsi-below-50-short — delete SHORTs whose RSI(7) on the 15m closes at
 *   the signal-bar close is below 50.
 * BAR (identical to run-ltf5m-92d-lab / run-ltf5m-short-lab):
 *   paired-day t ≥ 2.2 AND beating the 200-seed random-deletion p95, AND
 *   confirmed on both split-halves. Third gate this lab adds, because the
 *   hypothesis was BORN on 2026-10-21: excluding that one UTC day must not
 *   change the verdict (the episode the idea came from cannot be its own
 *   evidence).
 * Nothing arms here — this lab only prices.
 *
 * RSI is computed with the SAME helper the live tag uses (h4-shadow
 * rsi7FromCloses), so "RSI7 ≥ 50" here means the number stamped as
 * `shadowRsi7` on the entry row, not a lookalike.
 *
 * Usage: bun run src/lib/run-short-rsi-lab.ts
 */
import { writeFileSync } from "node:fs";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { rsi7FromCloses } from "./h4-shadow";
import type { Kline } from "./types";

export const BAR_MS = 900_000;
export const WINDOW_DAYS = 92;
export const WINDOW_END = Math.floor(Date.now() / BAR_MS) * BAR_MS;
export const WINDOW_START = WINDOW_END - WINDOW_DAYS * 86_400_000;
/** 1.5% stop × 50× leverage: pnlPercent ÷ this = R, exactly as the other labs. */
export const R_POINTS = 1.5 * 50;
export const EPISODE_DAY = "2026-10-21";

export const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

export type Row = { r: number; day: number; rsi: number; pair: string };
const toK = (bars: CachedKline[]) =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, wr: NaN, net: 0 };
  const net = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: net / n, wr: (100 * rows.filter((x) => x.r > 0).length) / n, net };
};
const show = (label: string, s: ReturnType<typeof st>) =>
  `  ${label.padEnd(26)} n=${String(s.n).padStart(4)}  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1)}R` +
  `  R/t ${Number.isFinite(s.rT) ? s.rT.toFixed(3).padStart(7) : "    — "}  WR ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "—"}%`;

/** Day-paired t of kept-minus-deleted mean R/trade (house convention). */
export function pairedT(kept: Row[], deleted: Row[]): number {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const x of deleted) { const e = A.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; A.set(x.day, e); }
  for (const x of kept) { const e = B.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; B.set(x.day, e); }
  const diffs: number[] = [];
  for (const d of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    diffs.push(b.s / b.n - a.s / a.n);
  }
  const D = diffs.length || 1;
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / Math.max(D - 1, 1));
  return sd > 0 ? mu / (sd / Math.sqrt(D)) : 0;
}
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t ^ (t >>> 16)) >>> 0;
    return t / 4294967296;
  };
}

async function main() {
  const t0 = Date.now();
  console.log("═══ SHORT RSI(7) FLOOR · 92-DAY WINDOW ═══");
  console.log(
    `window ${new Date(WINDOW_START).toISOString().slice(0, 10)} → ${new Date(WINDOW_END).toISOString().slice(0, 10)}` +
      ` · pairs ${LAYER1_PAIRS.length} · engine rlock ${BASE.lockStartR}/${BASE.lockStepR}/${BASE.maxTargetR}\n`,
  );
  const rows: Row[] = [];
  let pairs = 0;
  for (const pair of LAYER1_PAIRS) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 300) { console.error(`${pair}: only ${b15.length} 15m bars, skipped`); continue; }
      const k15 = toK(b15);
      const res = runBacktest(k15, toK(b4h), BASE);
      const shorts = res.trades.filter(
        (t) => t.entryTime >= WINDOW_START && t.entryTime < WINDOW_END && t.entrySignal.type === "SHORT",
      );
      if (!shorts.length) continue;
      pairs++;
      const base0 = k15[0]!.openTime;
      for (const t of shorts) {
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const j = Math.floor((sigTime - base0) / BAR_MS);
        if (j < 20 || j >= k15.length) continue;
        // Decision-time closes: every CLOSED 15m bar up to and including the
        // signal bar — the same slice computeLayer2Signal scored.
        const rsi = rsi7FromCloses(k15.slice(0, j + 1).map((b) => b.close));
        if (rsi == null) continue;
        rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), rsi, pair });
      }
    } catch (e: any) {
      console.error(`${pair}: ${e.message}`);
    }
  }
  const base = st(rows);
  console.log(`pairs ${pairs} · shorts n=${base.n} · net ${base.net.toFixed(1)}R · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}% · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);
  if (base.n < 100) {
    console.log("SAMPLE TOO SMALL — verdict is UNDERPOWERED, not negative.");
  }

  console.log("── RSI(7) at the signal bar (all shorts)");
  const bands: Array<[string, (x: number) => boolean]> = [
    ["<30", (x) => x < 30],
    ["30-40", (x) => x >= 30 && x < 40],
    ["40-50", (x) => x >= 40 && x < 50],
    ["50-60", (x) => x >= 50 && x < 60],
    ["60-70", (x) => x >= 60 && x < 70],
    ["70+", (x) => x >= 70],
  ];
  for (const [lab, f] of bands) console.log(show(lab, st(rows.filter((x) => f(x.rsi)))));

  console.log("\n── deletion arms · bar: t≥2.2 AND beat random p95 AND hold on both halves");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (x: Row) => boolean }> = [
    { name: "HEADLINE del RSI7<50", pred: (x) => x.rsi < 50 },
    { name: "del RSI7<45", pred: (x) => x.rsi < 45 },
    { name: "del RSI7<40", pred: (x) => x.rsi < 40 },
    { name: "del RSI7<55", pred: (x) => x.rsi < 55 },
    { name: "del RSI7>=70", pred: (x) => x.rsi >= 70 },
    { name: "del RSI7>=65", pred: (x) => x.rsi >= 65 },
  ];
  const midDay = Math.floor((WINDOW_START + (WINDOW_END - WINDOW_START) / 2) / 86_400_000);
  const episodeDay = Math.floor(Date.parse(`${EPISODE_DAY}T00:00:00Z`) / 86_400_000);
  const out: any[] = [];
  for (const a of arms) {
    const deleted = rows.filter(a.pred);
    if (!deleted.length || deleted.length === rows.length) { console.log(`  ${a.name.padEnd(26)} — no deletion`); continue; }
    const kept = rows.filter((x) => !a.pred(x));
    const k = st(kept);
    const dRts: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const idx = new Set<number>();
      while (idx.size < deleted.length) idx.add(Math.floor(rng() * rows.length));
      dRts.push(st(rows.filter((_, i) => !idx.has(i))).rT - base.rT);
    }
    dRts.sort((x, y) => x - y);
    const p95 = dRts[Math.floor(0.95 * (dRts.length - 1))]!;
    const t = pairedT(kept, deleted);
    const halves = [
      ["H1", rows.filter((x) => x.day < midDay)],
      ["H2", rows.filter((x) => x.day >= midDay)],
    ].map(([lab, sub]) => {
      const s = sub as Row[];
      const d = s.filter(a.pred), kp = s.filter((x) => !a.pred(x));
      return { lab: lab as string, d, kp, t: d.length && kp.length ? pairedT(kp, d) : NaN };
    });
    const exEpisode = rows.filter((x) => x.day !== episodeDay);
    const dEx = exEpisode.filter(a.pred), kEx = exEpisode.filter((x) => !a.pred(x));
    const tEx = dEx.length && kEx.length ? pairedT(kEx, dEx) : NaN;
    const bothHalves = halves.every((h) => Number.isFinite(h.t) && h.t > 0.5);
    const clears = t >= 2.2 && k.rT - base.rT > p95 && bothHalves;
    console.log(
      `  ${a.name.padEnd(26)} del ${String(deleted.length).padStart(4)} · net ${k.net.toFixed(1)}R · R/t ${r3(base.rT)}→${r3(k.rT)}` +
        ` · t=${r3(t)} · rand p95 +${r3(p95)} · H1 t=${r3(halves[0]!.t)} H2 t=${r3(halves[1]!.t)} · ex-10/21 t=${r3(tEx)}` +
        (clears ? "  ← PROMOTABLE" : ""),
    );
    out.push({
      name: a.name, delN: deleted.length, delR: deleted.reduce((s, x) => s + x.r, 0),
      keptN: k.n, keptNet: k.net, keptRPerTrade: k.rT, pairedT: t, randP95: p95,
      halves: halves.map((h) => ({ lab: h.lab, t: h.t, delN: h.d.length })),
      exEpisodeT: tEx, clears,
    });
  }

  writeFileSync(
    "data/lab/short-rsi-lab.json",
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        window: [new Date(WINDOW_START).toISOString(), new Date(WINDOW_END).toISOString()],
        episode: EPISODE_DAY,
        pairs, base, bands: bands.map(([lab, f]) => ({ lab, ...st(rows.filter((x) => f(x.rsi))) })),
        arms: out,
      },
      null,
      1,
    ),
  );
  console.log(`\nwrote data/lab/short-rsi-lab.json · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

if (import.meta.main) main().catch((e) => { console.error(e); process.exit(1); });
