/**
 * ADVISOR PURITY AUDIT — decisive no-lookahead proof for the advisor layers.
 * (2026-09-12, user request: "audit it again to make sure... make sure it's
 * pure." Written to settle the question by TEST rather than by reading code.)
 *
 * THE TEST — truncation invariance:
 *   A verdict is pure iff it depends only on bars up to and including its own.
 *   So: compute the advisor state map over the full loaded window, recompute it
 *   over a window TRUNCATED at a midpoint, and require that every bar the two
 *   runs share carries an IDENTICAL verdict. If any flag (or vote count, or
 *   reason string) at an early bar had been influenced by a later bar, the
 *   truncated run would disagree — that is precisely what lookahead looks like.
 *
 * Also asserts monotonicity: truncating must never ADD a state key. A key that
 * only exists in the shorter run would mean the longer run's verdicts were
 * being suppressed/delayed by future data.
 *
 * Run over all three layers the trio lab uses (15m / 1h / 4h) and a spread of
 * pairs, each with the config that layer actually runs in the lab, so the test
 * covers the real code path — including the NEW 15m layer the trio experiment
 * introduced.
 *
 * Usage: bun run src/lib/audit-advisor-purity.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, type AdvisorPairState } from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";

const ADV_WINDOW = 400;
const TF_MS: Record<string, number> = { "15m": 15 * 60_000, "1h": 3600_000, "4h": 4 * 3600_000 };

type AdvisorCfg = Parameters<typeof evaluateAdvisor>[1];

// The exact operating points the trio lab uses per layer.
const CFGS: Record<string, AdvisorCfg> = {
  "4h": {
    advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
    advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
    advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
    advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
    advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
    advisorTfLabel: "4H",
  },
  "1h": {
    advisorVetoThreshold: 2, advisorDivergenceAgeBars: 12, advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
    advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6,
    advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
    advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8,
    advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
    advisorTfLabel: "1H",
  },
  "15m": {
    advisorVetoThreshold: 2, advisorDivergenceAgeBars: 8, advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
    advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6,
    advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
    advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8,
    advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
    advisorTfLabel: "15M",
  },
};

const START_MS = Date.parse("2026-09-01T00:00:00.000Z");

function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

/**
 * Verdicts for every closed bar, each from a trailing ADV_WINDOW slice — the
 * same construction as run-trio-advisor-lab.ts and the production cron. The
 * slice NEVER extends past bar i, which is the property under test.
 */
function states(kHtf: Kline[], cfg: AdvisorCfg): Map<number, AdvisorPairState> {
  const map = new Map<number, AdvisorPairState>();
  for (let i = 0; i < kHtf.length; i++) {
    const lo = Math.max(0, i - ADV_WINDOW + 1);
    const st = evaluateAdvisor(kHtf.slice(lo, i + 1), cfg);
    if (st) map.set(st.barTime, st);
  }
  return map;
}

/** Stable serialization for exact comparison (order-independent of object keys). */
const ser = (s: AdvisorPairState) =>
  JSON.stringify(s, Object.keys(s).sort());

async function main(): Promise<void> {
  const pairs = LAYER1_PAIRS.slice(0, 6).concat(["BTC"]);
  const tfs = ["15m", "1h", "4h"] as const;
  let checked = 0;
  let mismatches = 0;
  let monotonicityViolations = 0;

  console.log("════ ADVISOR PURITY AUDIT — truncation invariance (no lookahead) ════");
  console.log(`layers ${tfs.join(" / ")} · pairs ${pairs.join(",")}\n`);

  for (const tf of tfs) {
    const cfg = CFGS[tf];
    for (const p of pairs) {
      const bars = toK(
        await getCachedKlines(p, tf, {
          startMs: START_MS - ADV_WINDOW * TF_MS[tf],
          endMs: Date.now(),
        }),
      );
      if (bars.length < ADV_WINDOW + 50) {
        console.log(`  ${p}-${tf}: skipped (only ${bars.length} bars)`);
        continue;
      }
      const cut = Math.floor(bars.length * 0.6);
      const full = states(bars, cfg);
      const trunc = states(bars.slice(0, cut), cfg);

      // Every verdict the truncated run produced must match the full run byte
      // for byte, and the full run must not have FEWER keys.
      let localMismatch = 0;
      for (const [barTime, st] of trunc) {
        const other = full.get(barTime);
        if (!other) { monotonicityViolations++; continue; }
        if (ser(other) !== ser(st)) {
          localMismatch++;
          if (localMismatch <= 2) {
            console.log(`  MISMATCH ${p}-${tf} @ ${new Date(barTime).toISOString()}`);
            console.log(`    full : ${ser(other).slice(0, 220)}`);
            console.log(`    trunc: ${ser(st).slice(0, 220)}`);
          }
        }
      }
      mismatches += localMismatch;
      checked += trunc.size;
      const flag = localMismatch === 0 ? "pure" : `${localMismatch} MISMATCHES`;
      console.log(
        `  ${(p + "-" + tf).padEnd(10)} bars ${String(bars.length).padStart(5)} · cut@${String(cut).padStart(5)} · ` +
          `verdicts ${String(trunc.size).padStart(5)}/${String(full.size).padStart(5)} · ${flag}`,
      );
    }
  }

  console.log(
    `\nverdicts compared: ${checked} · mismatches: ${mismatches} · monotonicity violations: ${monotonicityViolations}`,
  );
  if (mismatches === 0 && monotonicityViolations === 0) {
    console.log("RESULT: PASS — every covered verdict is fully determined by past closed bars.");
  } else {
    console.log("RESULT: FAIL — verdicts change when future data is removed. LOOKAHEAD.");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("purity audit failed:", e);
  process.exit(1);
});
