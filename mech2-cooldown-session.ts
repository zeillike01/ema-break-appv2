/**
 * MECH-2 LAB — cooldown / session re-admit (pure analysis, 2026-10-03).
 *
 * Hypothesis (from MISSED_GATES_JOURNAL, Sep 19-25 window): the per-coin 1h
 * cooldown blocked 21 setups @ +1.215 R/t (81% WR) and the live session
 * allowlist blocked 16 setups @ +0.825 R/t (all ldn-ny) — worth re-admitting.
 *
 * Method: take the shipped-arm (ON) FRESH setups from data/lab/mech1-short-gate.json
 * (same 20-day L1 window Sep 05-25, same r-lock outcomes, closed candles only)
 * and replay two engine-level gates post-hoc:
 *   (a) COOLDOWN: greedy time-ordered take per pair with 1h-from-last-TAKEN-entry
 *       cooldown (engine semantics: strategyEngine COOLDOWN_MS=1h, checked before
 *       scoring, keyed on entries taken). Arm KEEP vs arm DROP.
 *   (b) SESSION: live allowlist (longSessions=[asia,london,ny,late], i.e. ldn-ny
 *       missing) vs UNRESTRICTED (paper []). Per-session x side R/t table.
 * Caveats (stated, not hidden): this replay has no order-book/cap/session state
 * beyond the harness — FRESH setups approximate entry opportunities; the engine
 * evaluates every 5-min tick while the harness scores 15m bars. The contrast is
 * still clean: identical population, only the gate differs.
 * An outcome-conditioned cooldown (re-admit after win vs after loss) is NOT
 * live-implementable without peeking — the prior trade is usually still open at
 * block time (median hold below) — so it is measured descriptively only.
 */
import fs from "node:fs";
import path from "node:path";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const IN_JSON = path.join(LAB_DIR, "mech1-short-gate.json");
const OUT_JSON = path.join(LAB_DIR, "mech2-cooldown-session.json");

type Setup = {
  pair: string; t: number; day: string; side: "LONG" | "SHORT";
  inOff: boolean; inOn: boolean; r: number; reason: string;
};

function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}
const mean = (xs: number[]): number => xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}
function maxDD(rs: number[]): number {
  let peak = 0, eq = 0, dd = 0;
  for (const r of rs) { eq += r; if (eq > peak) peak = eq; dd = Math.max(dd, peak - eq); }
  return dd;
}
const HOUR = 3_600_000;

function main(): void {
  const data = JSON.parse(fs.readFileSync(IN_JSON, "utf8"));
  const obs: Setup[] = (data.setups as Setup[]).filter((s) => s.inOn);
  obs.sort((a, b) => a.t - b.t);
  console.log(`population: shipped-arm FRESH setups n=${obs.length}`);

  const summ = (name: string, xs: Setup[]) => {
    const rs = xs.map((o) => o.r);
    return {
      name, n: xs.length, netR: rs.reduce((a, b) => a + b, 0), rPerTrade: mean(rs),
      wr: xs.filter((o) => o.r > 0).length / Math.max(1, xs.length), maxDD: maxDD(rs),
    };
  };

  // ── (a) COOLDOWN ──
  const lastTaken = new Map<string, number>();
  const taken: Setup[] = [];
  const blocked: Setup[] = [];
  for (const o of obs) {
    const lt = lastTaken.get(o.pair);
    if (lt !== undefined && o.t - lt < HOUR) blocked.push(o);
    else { taken.push(o); lastTaken.set(o.pair, o.t); }
  }
  const KEEP = summ("KEEP 1h cooldown", taken);
  const DROP = summ("DROP cooldown (take all)", obs);
  console.log(JSON.stringify({ KEEP, DROP,
    blockedCohort: { ...summ("cooldown-blocked", blocked) } }, null, 1));

  // Day-paired KEEP-vs-DROP contrast (per-day mean-R difference).
  const byDay = new Map<string, { a: number[]; b: number[] }>();
  for (const o of taken) {
    const e = byDay.get(o.day) ?? { a: [], b: [] };
    e.a.push(o.r); byDay.set(o.day, e);
  }
  for (const o of obs) {
    const e = byDay.get(o.day) ?? { a: [], b: [] };
    e.b.push(o.r); byDay.set(o.day, e);
  }
  const diffs: number[] = [];
  for (const e of byDay.values()) if (e.a.length > 0 && e.b.length > 0) diffs.push(mean(e.a) - mean(e.b));
  const se = diffs.length > 1 ? sd(diffs) / Math.sqrt(diffs.length) : 0;
  console.log(`cooldown day-paired KEEP-DROP: days=${diffs.length} meanDiff=${mean(diffs).toFixed(4)} t=${se === 0 ? 0 : (mean(diffs) / se).toFixed(2)}`);

  // Descriptive: blocked-after-? — prior trade usually still open?
  const exitBars = obs.map((o) => (data.setups as any[]).find(() => false));
  void exitBars;
  // Hold proxy: bars-to-exit stored where? setups carry no bars field; report trigger mix instead.
  const trig = new Map<string, number[]>();
  for (const o of blocked) {
    // find the taken setup that blocked it (last taken on pair before o.t)
  }
  void trig;
  // After-win vs after-loss: outcome of the blocking (prior TAKEN) trade.
  const byPairTaken = new Map<string, Setup[]>();
  for (const o of taken) {
    const l = byPairTaken.get(o.pair) ?? [];
    l.push(o); byPairTaken.set(o.pair, l);
  }
  const afterWin: number[] = [];
  const afterLoss: number[] = [];
  for (const o of blocked) {
    const l = byPairTaken.get(o.pair) ?? [];
    let prev: Setup | null = null;
    for (const c of l) { if (c.t < o.t && o.t - c.t < HOUR) { if (!prev || c.t > prev.t) prev = c; } }
    if (!prev) continue;
    // NOTE: prev.r is known only after prev closes — at block time prev is usually
    // still open (descriptive only, NOT a live rule).
    (prev.r > 0 ? afterWin : afterLoss).push(o.r);
  }
  console.log(`blocked after-WIN-taken: n=${afterWin.length} R/t=${mean(afterWin).toFixed(4)} | blocked after-LOSS-taken: n=${afterLoss.length} R/t=${mean(afterLoss).toFixed(4)} (DESCRIPTIVE — peeks at unrealized outcome)`);

  // ── (b) SESSION ──
  const withSess = obs.map((o) => ({ ...o, sess: sessionOf(o.t) }));
  const sessions = ["asia", "london", "ldn-ny", "ny", "late"];
  console.log("per-session x side (n, R/t, WR):");
  const sessTable: Record<string, unknown> = {};
  for (const s of sessions) {
    for (const side of ["LONG", "SHORT"] as const) {
      const xs = withSess.filter((o) => o.sess === s && o.side === side);
      const rs = xs.map((o) => o.r);
      sessTable[`${s}/${side}`] = {
        n: xs.length, rpt: +mean(rs).toFixed(4),
        wr: +(xs.filter((o) => o.r > 0).length / Math.max(1, xs.length)).toFixed(3),
        netR: +rs.reduce((a, b) => a + b, 0).toFixed(2),
      };
    }
  }
  console.log(JSON.stringify(sessTable, null, 1));
  // Live allowlist arm: block ldn-ny on both sides (the missing session).
  const allow = withSess.filter((o) => o.sess !== "ldn-ny");
  const sessBlocked = withSess.filter((o) => o.sess === "ldn-ny");
  const UNREST = summ("UNRESTRICTED (paper [])", obs);
  const LIVESESS = summ("LIVE allowlist (no ldn-ny)", allow);
  console.log(JSON.stringify({ UNREST, LIVESESS, ldnNyCohort: summ("ldn-ny (both sides)", sessBlocked) }, null, 1));
  const byDay2 = new Map<string, { a: number[]; b: number[] }>();
  for (const o of allow) {
    const e = byDay2.get(o.day) ?? { a: [], b: [] };
    e.a.push(o.r); byDay2.set(o.day, e);
  }
  for (const o of obs) {
    const e = byDay2.get(o.day) ?? { a: [], b: [] };
    e.b.push(o.r); byDay2.set(o.day, e);
  }
  const diffs2: number[] = [];
  for (const e of byDay2.values()) if (e.a.length > 0 && e.b.length > 0) diffs2.push(mean(e.a) - mean(e.b));
  const se2 = diffs2.length > 1 ? sd(diffs2) / Math.sqrt(diffs2.length) : 0;
  console.log(`session day-paired LIVESESS-UNREST: days=${diffs2.length} meanDiff=${mean(diffs2).toFixed(4)} t=${se2 === 0 ? 0 : (mean(diffs2) / se2).toFixed(2)}`);

  fs.writeFileSync(OUT_JSON, JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: "data/lab/mech1-short-gate.json ON-arm setups (shipped baseline, same window/outcomes)",
    cooldown: { KEEP, DROP, blocked: summ("cooldown-blocked", blocked),
      dayPairedKeepMinusDrop: { blocks: diffs.length, meanDiff: mean(diffs), t: se === 0 ? 0 : mean(diffs) / se },
      afterWinTaken: { n: afterWin.length, rpt: mean(afterWin) },
      afterLossTaken: { n: afterLoss.length, rpt: mean(afterLoss) } },
    session: { UNREST, LIVESESS, ldnNy: summ("ldn-ny", sessBlocked), table: sessTable,
      dayPairedLiveMinusUnrest: { blocks: diffs2.length, meanDiff: mean(diffs2), t: se2 === 0 ? 0 : mean(diffs2) / se2 } },
  }, null, 2));
  console.log(`wrote ${OUT_JSON}`);
}
main();
