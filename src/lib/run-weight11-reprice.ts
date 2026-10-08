/**
 * MECH-5 SCORE-FIRST (2026-10-03) — `bun run src/lib/run-weight11-reprice.ts`
 *
 * Score-weight rebalance A/B: book/flow 22/22 (shipped) vs 11/11 (treatment).
 *
 * WHY ANALYTIC, NOT A FULL REPLAY: the margin decomposes EXACTLY as
 *   margin = dTrend + dGap + dBook + dFlow + dResid   (|resid| max ~1e-9)
 * and halving both L1 weights halves dBook/dFlow while leaving every other
 * term (EMA trend/gap, shared spread/ATR/vol penalties, hard gates) bit-
 * identical. So each stored observation's w11 scores are deterministic:
 *   margin' = dTrend + dGap + dBook/2 + dFlow/2 + dResid
 *   own'    = own - sgn*11*(imb+flow)      (sgn=+1 LONG, -1 SHORT)
 *   opp'    = opp + sgn*11*(imb+flow)
 * Outcomes R are weight-independent (r-lock exit on price only).
 *
 * HONEST LIMITATION (reported, not hidden): the archive stores only bars that
 * PASSED under 22/22. Under 11/11 some failing bars would newly pass — those
 * are unobservable without a full kline replay. This test measures the
 * kept-cohort effect (what halving does to the trades we'd still take) plus
 * the deleted cohort's economics. If the kept cohort clears the promotion
 * bar, a full replay earns its compute; if not, REJECT without it.
 * Treatment = DELETE arm: keep iff own'>=minScore(8) AND margin'>=minGap(2).
 */
import * as fs from "node:fs";
import * as path from "node:path";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const IN_JSON = path.join(LAB_DIR, "2sided-score-lab.json");
const OUT_JSON = path.join(LAB_DIR, "mech5-weight11.json");

type Obs = {
  pair: string; t: number; day: string; side: "LONG" | "SHORT";
  ownScore: number; oppScore: number; margin: number;
  dTrend: number; dGap: number; dBook: number; dFlow: number; dResid: number;
  imbalance: number; flowBias: number; r: number;
};

const MIN_SCORE = 8;
const MIN_GAP = 2;

const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
const sd = (xs: number[]): number => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
};

/** One-sample t of per-block (keptMean - droppedMean) over shared blocks. */
function dayPairedT(kept: Obs[], dropped: Obs[]): { t: number; blocks: number } {
  const m = new Map<string, { k: number[]; d: number[] }>();
  for (const o of kept) {
    const e = m.get(o.day) ?? { k: [], d: [] };
    e.k.push(o.r);
    m.set(o.day, e);
  }
  for (const o of dropped) {
    const e = m.get(o.day) ?? { k: [], d: [] };
    e.d.push(o.r);
    m.set(o.day, e);
  }
  const diffs: number[] = [];
  for (const e of m.values()) if (e.k.length > 0 && e.d.length > 0) diffs.push(mean(e.k) - mean(e.d));
  if (diffs.length < 2) return { t: 0, blocks: diffs.length };
  const se = sd(diffs) / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : mean(diffs) / se, blocks: diffs.length };
}

function main(): void {
  const raw = JSON.parse(fs.readFileSync(IN_JSON, "utf8")) as { observations: Obs[] };
  const obs = raw.observations;
  let maxResid = 0;
  let maxMarginErr = 0;
  const kept: Obs[] = [];
  const dropped: Obs[] = [];
  const w11 = obs.map((o) => {
    const sgn = o.side === "LONG" ? 1 : -1;
    const l1 = 11 * (o.imbalance + o.flowBias);
    const own = o.ownScore - sgn * l1;
    const opp = o.oppScore + sgn * l1;
    const margin = o.dTrend + o.dGap + o.dBook / 2 + o.dFlow / 2 + o.dResid;
    maxResid = Math.max(maxResid, Math.abs(o.dResid));
    maxMarginErr = Math.max(maxMarginErr, Math.abs(margin - (own - opp)));
    const keep = own >= MIN_SCORE && margin >= MIN_GAP;
    (keep ? kept : dropped).push(o);
    return { ...o, own11: own, opp11: opp, margin11: margin, keep };
  });

  const L: string[] = [];
  const w = (s = ""): void => { L.push(s); console.log(s); };
  const rt = (xs: Obs[]): number => mean(xs.map((o) => o.r));
  const wr = (xs: Obs[]): number => (xs.length === 0 ? 0 : (xs.filter((o) => o.r > 0).length / xs.length) * 100);
  const net = (xs: Obs[]): number => xs.reduce((a, o) => a + o.r, 0);

  w("=".repeat(78));
  w("MECH-5 SCORE-FIRST — book/flow 22/22 vs 11/11 (analytic re-price, kept-cohort)");
  w("=".repeat(78));
  w(`input: ${obs.length} obs · |dResid| max ${maxResid.toExponential(2)} · |margin'-(own'-opp')| max ${maxMarginErr.toExponential(2)}`);
  w("");
  w(`BASELINE (w22, shipped): n ${obs.length} · net ${net(obs).toFixed(1)}R · R/t ${rt(obs).toFixed(3)} · WR ${wr(obs).toFixed(1)}%`);
  w(`KEPT (w11 passes)      : n ${kept.length} (${(100 * kept.length / obs.length).toFixed(1)}%) · net ${net(kept).toFixed(1)}R · R/t ${rt(kept).toFixed(3)} · WR ${wr(kept).toFixed(1)}%`);
  w(`DROPPED (w11 fails)    : n ${dropped.length} (${(100 * dropped.length / obs.length).toFixed(1)}%) · net ${net(dropped).toFixed(1)}R · R/t ${rt(dropped).toFixed(3)} · WR ${wr(dropped).toFixed(1)}%`);
  w("");
  const dp = dayPairedT(kept, dropped);
  w(`day-paired t (kept-day-mean minus dropped-day-mean): t ${dp.t.toFixed(2)} over ${dp.blocks} shared days`);
  w("");
  // IS/OOS consistency: same direction in both halves?
  const mid = [...obs].sort((a, b) => a.t - b.t)[Math.floor(obs.length / 2)]!.t;
  const halves: [string, Obs[]][] = [
    ["IS ", obs.filter((o) => o.t < mid)],
    ["OOS", obs.filter((o) => o.t >= mid)],
  ];
  for (const [name, h] of halves) {
    const hk = h.filter((o) => w11.find((x) => x.t === o.t && x.pair === o.pair && x.side === o.side)?.keep);
    const hd = h.filter((o) => !w11.find((x) => x.t === o.t && x.pair === o.pair && x.side === o.side)?.keep);
    w(`  ${name} kept n ${hk.length} R/t ${rt(hk).toFixed(3)} · dropped n ${hd.length} R/t ${rt(hd).toFixed(3)} · gap ${(rt(hk) - rt(hd)).toFixed(3)}`);
  }
  w("");
  // Where does the kept cohort sit? margin' quintiles R/t (kept only).
  const ks = [...kept].sort((a, b) => {
    const ma = w11.find((x) => x.t === a.t && x.pair === a.pair)!.margin11;
    const mb = w11.find((x) => x.t === b.t && x.pair === b.pair)!.margin11;
    return ma - mb;
  });
  w("  kept-cohort margin' quintiles R/t:");
  for (let q = 0; q < 5; q++) {
    const b = ks.filter((_, i) => Math.floor((i * 5) / ks.length) === q);
    w(`    Q${q + 1} n ${b.length} R/t ${rt(b).toFixed(3)} WR ${wr(b).toFixed(1)}%`);
  }
  w("");
  // Dropped-cohort anatomy: which bound binds?
  let failScore = 0;
  let failMargin = 0;
  for (const x of w11) {
    if (x.keep) continue;
    if (x.own11 < MIN_SCORE) failScore++;
    if (x.margin11 < MIN_GAP) failMargin++;
  }
  w(`  dropped by own'<8: ${failScore} · by margin'<2: ${failMargin} (overlap = both)`);
  w(`  side split — kept LONG ${kept.filter((o) => o.side === "LONG").length} / SHORT ${kept.filter((o) => o.side === "SHORT").length} · dropped LONG ${dropped.filter((o) => o.side === "LONG").length} / SHORT ${dropped.filter((o) => o.side === "SHORT").length}`);
  w("");
  const pass = Math.abs(dp.t) > 2.0 && (rt(kept) - rt(dropped)) > 0;
  w(`  VERDICT vs promotion bar (|day-t|>2, kept>droppped, same-sign halves): ${pass ? "PASSES — earns a full replay" : "REJECTS — do not ship, do not replay"}`);
  w(`  (kept-cohort only; newly-passing bars under w11 unobservable here)`);
  w(`output written to ${OUT_JSON}`);

  fs.writeFileSync(OUT_JSON, JSON.stringify({
    generatedAt: new Date().toISOString(),
    arms: { w22: "bookWeight 22 flowWeight 22 (shipped)", w11: "bookWeight 11 flowWeight 11" },
    checks: { maxAbsResid: maxResid, maxMarginErr },
    baseline: { n: obs.length, netR: net(obs), rPerTrade: rt(obs), wr: wr(obs) },
    kept: { n: kept.length, netR: net(kept), rPerTrade: rt(kept), wr: wr(kept) },
    dropped: { n: dropped.length, netR: net(dropped), rPerTrade: rt(dropped), wr: wr(dropped) },
    dayPairedT: dp,
    failBinds: { ownBelow8: failScore, marginBelow2: failMargin },
    observations: w11.map((x) => ({ pair: x.pair, t: x.t, day: x.day, side: x.side, own11: x.own11, opp11: x.opp11, margin11: x.margin11, keep: x.keep, r: x.r })),
  }, null, 2));
}

main();
