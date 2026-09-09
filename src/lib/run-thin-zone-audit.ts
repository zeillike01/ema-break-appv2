/**
 * Thin-volume-high audit (2026-09-09).
 *
 * Validates the "SHORT into thin volume near 4H highs" gate over ~100 days
 * across all advisor pairs — the long-window evidence the 7-day backtest
 * can't provide. For every 4H bar with a full advisor reading we replay the
 * EXACT evaluateAdvisor detector (same config as the advisor tick), record
 * thinZoneLong/thinZoneShort, then measure FORWARD returns (4h / 16h / 24h
 * / 48h) after each bar. If bars flagged thin-volume-near-highs are
 * followed by underperformance vs the baseline, the thin-high short gate
 * has a real statistical foundation; if not, the 7-day result was
 * bleed-window-specific.
 *
 * Usage: bun run src/lib/run-thin-zone-audit.ts
 */
import { fetchKlines } from "./mexc/mexcFetchers";
import { evaluateAdvisor } from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";
import type { Kline } from "./types";

const BARS = 600; // ~100 days of 4H
const ADVISOR_PAIRS = [...LAYER1_PAIRS, "BTC"];
const FWD = [1, 4, 6, 12]; // forward 4H bars: 4h / 16h / 24h / 48h

const cfg = {
  advisorVetoThreshold: 2,
  advisorLongThreshold: 2,
  advisorShortThreshold: 1,
  advisorDivergenceAgeBars: 6,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
} as const;

interface Sample {
  pair: string;
  barTime: number;
  close: number;
  thinLong: boolean;
  thinShort: boolean;
  longVeto: boolean;
  shortVeto: boolean;
  fwd: number[]; // forward returns per FWD bucket, -1 if unavailable
}

async function main(): Promise<void> {
  const samples: Sample[] = [];
  for (const pair of ADVISOR_PAIRS) {
    const k = await fetchKlines(pair, "4h", BARS).catch(() => [] as Kline[]);
    if (k.length < 200) {
      console.log(`${pair}: skipped (only ${k.length} bars)`);
      continue;
    }
    const closes = k.map((b) => b.close);
    let thinLong = 0;
    let thinShort = 0;
    let longVeto = 0;
    let shortVeto = 0;
    let n = 0;
    for (let i = 120; i < k.length - FWD[FWD.length - 1]; i++) {
      const state = evaluateAdvisor(k.slice(0, i + 1), cfg);
      if (!state) continue;
      n++;
      if (state.thinZoneLong) thinLong++;
      if (state.thinZoneShort) thinShort++;
      if (state.long.status === "veto") longVeto++;
      if (state.short.status === "veto") shortVeto++;
      const fwd = FWD.map((h) =>
        i + h < closes.length ? closes[i + h] / closes[i] - 1 : -1,
      );
      samples.push({
        pair,
        barTime: state.barTime,
        close: closes[i],
        thinLong: state.thinZoneLong,
        thinShort: state.thinZoneShort,
        longVeto: state.long.status === "veto",
        shortVeto: state.short.status === "veto",
        fwd,
      });
    }
    console.log(
      `${pair.padEnd(7)} ${String(n).padStart(4)} bars · thin-high ${((thinLong / n) * 100).toFixed(1).padStart(5)}% · thin-low ${((thinShort / n) * 100).toFixed(1).padStart(5)}% · LONG-veto ${((longVeto / n) * 100).toFixed(1).padStart(5)}% · SHORT-veto ${((shortVeto / n) * 100).toFixed(1).padStart(5)}%`,
    );
  }

  console.log(`\n═══════════════════════════════════════════════════════════════`);
  console.log(`  THIN-VOLUME FORWARD-RETURN AUDIT — ${samples.length} pair-bars across ${ADVISOR_PAIRS.length} pairs`);
  console.log(`═══════════════════════════════════════════════════════════════`);

  const stats = (name: string, group: Sample[]) => {
    if (!group.length) return;
    const means: number[] = [];
    const meds: number[] = [];
    const pos: number[] = [];
    for (let bi = 0; bi < FWD.length; bi++) {
      const vals = group.map((s) => s.fwd[bi]).filter((v) => v > -0.999);
      if (!vals.length) continue;
      const sorted = [...vals].sort((a, b) => a - b);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      means.push(mean);
      meds.push(sorted[Math.floor(sorted.length / 2)]);
      pos.push((100 * vals.filter((v) => v > 0).length) / vals.length);
    }
    const horizon = (bi: number) =>
      `${horizonLabel(FWD[bi])}: mean ${(means[bi] * 100).toFixed(2).padStart(7)}%  med ${(meds[bi] * 100).toFixed(2).padStart(7)}%  pos ${pos[bi].toFixed(1).padStart(5)}%`;
    console.log(
      `  ${name.padEnd(38)} ${String(group.length).padStart(5)} bars  | ${horizon(0)} | ${horizon(1)} | ${horizon(2)} | ${horizon(3)}`,
    );
  };

  const all = samples;
  const thinLong = samples.filter((s) => s.thinLong);
  const thinShort = samples.filter((s) => s.thinShort);
  const notThin = samples.filter((s) => !s.thinLong && !s.thinShort);
  stats("ALL bars (baseline)", all);
  stats("thinZoneLong (near 4H highs)", thinLong);
  stats("thinZoneShort (near 4H lows)", thinShort);
  stats("neither thin zone", notThin);
  console.log();
  // Co-occurrence with the advisor's own vetoes.
  stats("thin-high AND LONG-vetoed (combo)", samples.filter((s) => s.thinLong && s.longVeto));
  stats("thin-low AND SHORT-vetoed", samples.filter((s) => s.thinShort && s.shortVeto));
  // Per-horizon edge: thin-high minus baseline.
  console.log();
  console.log("── EDGE: thin-high forward return minus baseline (percentage points) ──");
  const base = all;
  const meansOf = (g: Sample[], bi: number) => {
    const vals = g.map((s) => s.fwd[bi]).filter((v) => v > -0.999);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  };
  for (let bi = 0; bi < FWD.length; bi++) {
    const e = (meansOf(thinLong, bi) - meansOf(base, bi)) * 100;
    console.log(
      `  ${horizonLabel(FWD[bi]).padEnd(7)}: thin-high ${e >= 0 ? "+" : ""}${e.toFixed(2)}pp vs baseline ${e < 0 ? "← underperforms (bearish edge)" : ""}`,
    );
  }
}

function horizonLabel(bars: number): string {
  if (bars === 1) return "4h";
  if (bars === 4) return "16h";
  if (bars === 6) return "24h";
  return "48h";
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});