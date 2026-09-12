/**
 * RATCHET REPLAY — settle "issue #1" bar by bar.
 *
 * Issue #1 (2026-09-11): the layer2 engine's exit is a bare fixed SL/TP
 * (`strategyEngine.ts`: `price <= slPrice || price >= tpPrice`). 167 of the
 * 375 production-stop losers reached >= +0.5R before reversing to a full
 * -1.02R stop (53 of them reached >= +1R), and 56% of longs captured <= 20%
 * of their favorable excursion. Hypothesis: a breakeven / trailing lock armed
 * at A R would defend that profit.
 *
 * Why aggregates alone cannot decide it: an MFE/MAE summary says nothing
 * about whether a winner's dip came BEFORE or AFTER it crossed the arm level.
 * A lock that arms at +0.5R kills any trade that pokes +0.5R, dips, then runs
 * to TP. Only the bar path separates those. So this replays every recorded
 * trade over its OWN 15m bars, with the trade's recorded entry/sl/tp.
 *
 * Conventions (reused from backtest.ts, don't diverge):
 *   · within a bar, ADVERSE exits are checked before FAVOURABLE ones
 *   · TP is a limit fill (exact), SL/lock fills are exact at their level
 *   · entry bar is EXCLUDED: the trade entered at its close, so its high/low
 *     happened before we were in the market. Replay starts on the next bar.
 *
 * Two intrabar assumptions are reported for every variant, because a lock is
 * exactly the case where they disagree:
 *   · conservative — a bar can only stop us at a level armed on a PRIOR bar.
 *     A bar that spikes past the arm level and collapses still exits at the
 *     original stop.
 *   · optimistic   — the bar's favourable extreme arms the lock first, so the
 *     same bar can arm and then stop us at the new level.
 * The truth is unknowable at 15m; the spread between them is the honest error
 * bar on any ratchet result.
 *
 * Validation gate: the "baseline" variant replays the SAME fixed SL/TP the
 * engine ran. If it does not reproduce the recorded realizedR closely, this
 * replay is wrong and no variant result below may be believed.
 *
 * Usage: bun run src/lib/run-ratchet-replay.ts /tmp/trades-export.json
 *
 * ── VERDICT (2026-09-12): settled. Two answers, one of them negative. ──
 *
 * 1. BREAKEVEN LOCKS: dead. Every BE variant ties or loses to the fixed SL/TP
 *    net of costs, at every stop distance, in both intrabar columns. A lock at
 *    0R stops you out at your entry price on the bar that armed it: win rate
 *    collapses to 11-20% while the R saved is zero. Do not revisit.
 *
 * 2. POSITIVE-LOCK TRAIL: real, and the only change worth making. At the
 *    unchanged 1.5% stop it moves the production-stop book from ~-49R to ~-5R
 *    net (365 trades, both intrabar assumptions), cutting max drawdown from
 *    ~-49R to ~-12/-19R. But it does NOT make the book profitable: the gross
 *    edge is ~0 and costs are ~-38R, so the trail is a DRAWDOWN fix, not a
 *    profit source. Any claim that it creates an edge is wrong.
 *
 * 3. STOP DISTANCE: do NOT widen it. This is the negative result the grid
 *    exists to produce. Widening the stop (same RRR) does cut drag in R —
 *    measured 0.095R/trade at 1.5% -> 0.052R at 3%, worth ~-16R over 365
 *    trades — and it improves the BASELINE from -49R to -23R. But it is a
 *    SUBSTITUTE for the trail, not a complement: with the trail on, the net is
 *    flat-to-worse as the stop widens (+1R at 2%, -5R at 3%), while mean hold
 *    time TRIPLES (7.4 bars at 1.5% -> 24.9 bars at 3%). Equal R for 3.4x the
 *    capital tied up is a worse strategy, and R cannot see it.
 *
 *    The one genuinely useful thing the grid shows about distance: a 1.0% stop
 *    makes the result a COIN FLIP on the intrabar guess (28R spread between the
 *    conservative and optimistic columns for the trail). At 1.5-2% the spread
 *    collapses to 0-7R. That is an argument for NOT going tighter, not for
 *    going wider.
 *
 * 4. SETTLED CONFIG: keep stopLossPct 1.5% (and each trade's recorded RRR),
 *    arm the trail at +0.5R, lock +0.5R, step 0.25R. Chosen over the equally
 *    scoring `arm 0.3 / lock 0.3 / step 0.5` (78.4% WR, maxDD -12.1R) because
 *    its worst-case is better (-4.8R vs -5.5R) and its typical win (+0.5R+
 *    locked) is large relative to exit slippage, whereas the 0.3R variant locks
 *    a win so small that the taker exit slip is ~11% of it — a real fill risk
 *    the replay prices only crudely.
 *
 * IMPLEMENTATION NOTE: the schema already has `trailPeakR` / `trailLockPrice`
 * on `paperTrades` ("tpMode rlock"), and `backtest.ts` already implements the
 * exact rung maths (`lockStartR + floor((peakR-start)/step)*step`). But BOTH
 * live engines ignore the fields — `paperTrading.ts` and `liveBroker.ts` exit on
 * a bare `price <= sl || price >= tp`, so this is an engine change, not a knob.
 * Live places exchange bracket orders, so it needs its own pass.
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { COSTS } from "./costs";

type K = Awaited<ReturnType<typeof fetchKlines>>[number];

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";
const K15M_CACHE = "/tmp/k15m-cache.json";
const K15M_BARS = 1500; // ~15.6 days of 15m — covers 09-02 → 09-11 with slack
const MAX_BARS = 600; // 150h cap per trade (150 bars was the observed max)
const PROD_STOP_BPS = 100; // exclude the 0.30%-stop cohort entirely. Every
// surviving trade runs a 1.5% stop; only the TP varies (RRR 1.33/1.5/1.67/2/2.67
// across five date windows), which is why the stop grid keeps each trade's own
// recorded RRR instead of imposing one.

interface Trade {
  coin: string;
  type: string;
  status?: string;
  entryPrice?: number;
  slPrice?: number;
  tpPrice?: number;
  entryTime?: number;
  exitTime?: number;
  realizedR?: number;
  mfeR?: number;
  reason?: string;
  pnlUsd?: number;
  sizeCoin?: number;
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function maxDrawdownR(rs: number[]): number {
  let peak = 0;
  let cum = 0;
  let dd = 0;
  for (const r of rs) {
    cum += r;
    if (cum > peak) peak = cum;
    if (cum - peak < dd) dd = cum - peak;
  }
  return dd;
}

interface Variant {
  key: string;
  label: string;
  /** Peak R at which the lock first arms. Infinity = never (fixed SL/TP). */
  armR: number;
  /** R level locked to once armed (0 = breakeven at entry price). */
  lockR: number;
  /** After arming, lock trails in this R step off the running peak. 0 = off. */
  trailStepR: number;
}

const VARIANTS: Variant[] = [
  { key: "baseline", label: "baseline (fixed SL/TP)", armR: Infinity, lockR: 0, trailStepR: 0 },
  { key: "be0.3", label: "BE  arm>=0.3R  lock 0R", armR: 0.3, lockR: 0, trailStepR: 0 },
  { key: "be0.5", label: "BE  arm>=0.5R  lock 0R", armR: 0.5, lockR: 0, trailStepR: 0 },
  { key: "be0.6", label: "BE  arm>=0.6R  lock 0R", armR: 0.6, lockR: 0, trailStepR: 0 },
  { key: "be0.8", label: "BE  arm>=0.8R  lock 0R", armR: 0.8, lockR: 0, trailStepR: 0 },
  { key: "be1.0", label: "BE  arm>=1.0R  lock 0R", armR: 1.0, lockR: 0, trailStepR: 0 },
  { key: "lock0.5@1.0", label: "LOCK +0.5R once peak>=1.0R", armR: 1.0, lockR: 0.5, trailStepR: 0 },
  { key: "trail0.5@0.5", label: "TRAIL 0.5R steps from 0.5R", armR: 0.5, lockR: 0.5, trailStepR: 0.5 },
  // Neighbourhood of the above — is the result a plateau or a single cell?
  { key: "trail0.25@0.5", label: "TRAIL 0.25R steps from 0.5R", armR: 0.5, lockR: 0.5, trailStepR: 0.25 },
  { key: "trail1.0@0.5", label: "TRAIL 1.0R steps from 0.5R", armR: 0.5, lockR: 0.5, trailStepR: 1.0 },
  { key: "trail0.5@1.0", label: "TRAIL 0.5R steps from 1.0R", armR: 1.0, lockR: 1.0, trailStepR: 0.5 },
  { key: "trail1.0@1.0", label: "TRAIL 1.0R steps from 1.0R", armR: 1.0, lockR: 1.0, trailStepR: 1.0 },
  { key: "trail0.5@0.3", label: "TRAIL 0.5R steps from 0.3R", armR: 0.3, lockR: 0.3, trailStepR: 0.5 },
];

type Mode = "conservative" | "optimistic";

interface ReplayResult {
  /** Gross R — pure price move, which is what the DB's realizedR stores. */
  r: number;
  /** Net R — gross minus the project's canonical round-trip cost. */
  netR: number;
  reason: string;
  bars: number;
}

/** Exit geometry for one replay. Entry is always the recorded fill. */
interface Geo {
  sl: number;
  tp: number;
  riskDist: number;
}

type RrrMode = "sameRRR" | "sameTP";

/**
 * Synthesise exit geometry for a stop-distance variant.
 *
 *   sameRRR — the TP scales with the stop, so the trade keeps its own recorded
 *             reward:risk. Both engine knobs move together.
 *   sameTP  — the TP stays at the recorded price, so RRR shrinks as the stop
 *             widens. This is what you get if you turn `stopLossPct` up alone.
 *
 * Under the engine's fixed-fractional-risk sizing (1% risk per trade) the dollar
 * PnL of a trade is `risk$ x R` at ANY stop distance, so R stays the comparable
 * unit across cells in both modes — no normalisation needed.
 */
function geoFor(t: Trade, stopPct: number, rrrMode: RrrMode): Geo | null {
  const entry = t.entryPrice!;
  const recRisk = Math.abs(entry - t.slPrice!);
  if (!(recRisk > 0)) return null;
  const recRrr = Math.abs(t.tpPrice! - entry) / recRisk;
  if (!(recRrr > 0)) return null;
  const dir = t.type === "LONG" ? 1 : -1;
  const riskDist = (stopPct / 100) * entry;
  if (!(riskDist > 0)) return null;
  return {
    sl: entry - dir * riskDist,
    tp: rrrMode === "sameRRR" ? entry + dir * riskDist * recRrr : t.tpPrice!,
    riskDist,
  };
}

/**
 * Replay one trade over its own bars. Returns null when the bars do not
 * resolve the trade inside MAX_BARS (a data problem, counted and reported).
 */
function replay(t: Trade, bars: K[], v: Variant, mode: Mode, geo: Geo): ReplayResult | null {
  const entry = t.entryPrice!;
  const sl = geo.sl;
  const tp = geo.tp;
  const long = t.type === "LONG";
  const dir = long ? 1 : -1;
  const riskDist = geo.riskDist;
  if (!(riskDist > 0) || !(tp > 0)) return null;

  let peakR = 0;
  let lockPrice = 0; // 0 = not armed

  // `hold` counts bars SINCE ENTRY — MAX_BARS must not be compared against the
  // absolute kline index, or only trades early in the fetched window resolve.
  let hold = 0;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!(bar.closeTime > t.entryTime!)) continue; // entry bar excluded
    if (hold >= MAX_BARS) break;
    hold++;

    // Optimistic: this bar's favourable extreme arms the lock BEFORE we test
    // the stop, so one bar can both arm and stop us. Conservative: the lock
    // this bar can be stopped at was armed on a prior bar only.
    if (mode === "optimistic" && v.armR !== Infinity) {
      const peakPx = long ? bar.high : bar.low;
      const barPeakR = (dir * (peakPx - entry)) / riskDist;
      if (barPeakR > peakR) peakR = barPeakR;
      lockPrice = lockLevelFor(v, peakR, entry, riskDist, long, lockPrice);
    }

    // Effective stop = the recorded SL, overridden by the lock once armed.
    const effStop = lockPrice > 0 ? (long ? Math.max(sl, lockPrice) : Math.min(sl, lockPrice)) : sl;

    // 1. ADVERSE FIRST (backtest.ts convention). A stop/lock is a MARKET exit,
    //    so it pays taker + exit slippage.
    if (long ? bar.low <= effStop : bar.high >= effStop) {
      const reason = lockPrice > 0 && effStop === lockPrice ? "Trail Lock" : "Stop Loss";
      const r = (dir * (effStop - entry)) / riskDist;
      return { r, netR: r - costR(entry, riskDist, reason, hold), reason, bars: hold };
    }
    // 2. FAVOURABLE SECOND. TP is a resting limit fill → maker fee, no slippage.
    if (long ? bar.high >= tp : bar.low <= tp) {
      const r = (dir * (tp - entry)) / riskDist;
      return { r, netR: r - costR(entry, riskDist, "Take Profit", hold), reason: "Take Profit", bars: hold };
    }

    // 3. Conservative: arm off this bar's extreme only AFTER the tests.
    if (mode === "conservative" && v.armR !== Infinity) {
      const peakPx = long ? bar.high : bar.low;
      const barPeakR = (dir * (peakPx - entry)) / riskDist;
      if (barPeakR > peakR) peakR = barPeakR;
      lockPrice = lockLevelFor(v, peakR, entry, riskDist, long, lockPrice);
    }
  }
  return null; // unresolved inside MAX_BARS
}

/**
 * Round-trip cost of ONE trade expressed in R, from the canonical COSTS model.
 *
 * Dimension check: COSTS are % of notional (slippage % of price), and the stop
 * distance is `slPct` % of price, so costR = costPct / slPct — the same
 * identity `roundTripCostR()` uses. Costs in R therefore SHRINK as the stop
 * widens: the 0.30%-stop cohort pays ~5x the drag of the 1.5% cohort, which is
 * the mechanical reason the short book read +17.43R while losing $9.38.
 *
 * This is the whole reason the comparison matters: the baseline exits 140 times
 * on a MAKER TP fill (no slippage), while a trailing lock converts those into
 * MARKET exits. That difference is invisible to a gross-R replay.
 */
function costR(entry: number, riskDist: number, reason: string, holdBars: number): number {
  const slPct = (riskDist / entry) * 100;
  if (!(slPct > 0)) return 0;
  const market = reason !== "Take Profit";
  const feePct = COSTS.takerFeePct + (market ? COSTS.takerFeePct : COSTS.makerFeePct);
  // NO entry slippage: the paper engine records the entry AT the fill price and
  // charges none (verified below — its implied cost is exactly two fees). Only
  // the exit slips, and only on a market exit; the TP is a resting limit fill.
  const slipPct = market ? COSTS.exitSlipPct : 0;
  const held8h = Math.floor((holdBars * 15 * 60_000) / (8 * 3_600_000));
  return (feePct + slipPct + held8h * COSTS.fundingPctPer8h) / slPct;
}

function lockLevelFor(
  v: Variant,
  peakR: number,
  entry: number,
  riskDist: number,
  long: boolean,
  current: number,
): number {
  if (peakR < v.armR) return current;
  let lockR = v.lockR;
  if (v.trailStepR > 0) {
    lockR = v.lockR + Math.floor((peakR - v.armR) / v.trailStepR) * v.trailStepR;
  }
  const px = long ? entry + riskDist * lockR : entry - riskDist * lockR;
  // Ratchet: never loosen.
  return long ? Math.max(current, px) : current === 0 ? px : Math.min(current, px);
}

async function main() {
  const all = readJson<Trade[]>(TRADES_FILE, []);
  const trades = all.filter((t) => {
    if (t.status !== "closed") return false;
    if (!t.entryPrice || !t.slPrice || !t.tpPrice || t.entryTime == null) return false;
    const bps = (Math.abs(t.slPrice - t.entryPrice) / t.entryPrice) * 10_000;
    return bps >= PROD_STOP_BPS; // production stops only
  });
  if (trades.length < 50) {
    console.error(`Only ${trades.length} usable trades. Export first.`);
    process.exit(1);
  }

  const coins = [...new Set(trades.map((t) => t.coin))];
  const lastExit = Math.max(...trades.map((t) => t.exitTime ?? t.entryTime!));
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  RATCHET REPLAY — bar-by-bar on recorded paper trades");
  console.log(`  ${trades.length} production-stop trades · ${coins.length} coins`);
  console.log(`  bars: 15m · entry bar excluded · adverse-before-favourable`);
  console.log("═══════════════════════════════════════════════════════════════════");

  // ── 15m klines (cached) ──
  const cache = readJson<Record<string, K[]>>(K15M_CACHE, {});
  // SEQUENTIAL with a per-coin cache flush. A parallel burst of 34 requests
  // trips MEXC's rate limiter and every retry then fails too. Fetching one at
  // a time and persisting after each means a timeout only costs the remainder,
  // not the whole warm-up — re-run to continue.
  const missing = coins.filter((c) => !(Array.isArray(cache[c]) && cache[c].length > 200));
  if (missing.length) {
    console.log(`  fetching 15m klines for ${missing.length} coins (sequential)…`);
    for (const c of missing) {
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          const k = await fetchKlines(c, "15m", K15M_BARS, lastExit + 6 * 3_600_000);
          if (k && k.length > 200) {
            cache[c] = k;
            ok = true;
            fs.writeFileSync(K15M_CACHE, JSON.stringify(cache));
          }
        } catch {
          await sleepMs(1_200 * (attempt + 1));
        }
      }
      if (!ok) console.log(`  ${c}: FAILED after retries (re-run to retry)`);
      await sleepMs(400);
    }
  } else {
    console.log(`  (15m klines from cache: ${K15M_CACHE})`);
  }

  const modes: Mode[] = ["conservative", "optimistic"];
  const out = new Map<string, Map<Mode, ReplayResult[]>>();
  let unresolved = 0;
  const used: Trade[] = [];

  for (const t of trades) {
    const k = cache[t.coin];
    if (!k) continue;
    // Every variant must resolve, or the trade is dropped from ALL of them —
    // comparing variants over different trade sets would be meaningless.
    const runs = new Map<string, Map<Mode, ReplayResult>>();
    let ok = true;
    // Baseline geometry = the recorded fill untouched.
    const recGeo: Geo = {
      sl: t.slPrice!,
      tp: t.tpPrice!,
      riskDist: Math.abs(t.entryPrice! - t.slPrice!),
    };
    for (const v of VARIANTS) {
      const per = new Map<Mode, ReplayResult>();
      for (const m of modes) {
        const res = replay(t, k, v, m, recGeo);
        if (!res) {
          ok = false;
          break;
        }
        per.set(m, res);
      }
      if (!ok) break;
      runs.set(v.key, per);
    }
    if (!ok) {
      unresolved++;
      continue;
    }
    used.push(t);
    for (const [vk, per] of runs) {
      if (!out.has(vk)) out.set(vk, new Map(modes.map((m) => [m, [] as ReplayResult[]])));
      for (const [m, res] of per) out.get(vk)!.get(m)!.push(res);
    }
  }

  console.log(`  replayed: ${used.length}   unresolved/insufficient bars: ${unresolved}`);
  console.log("");

  // ── VALIDATION GATE: does the replay reproduce the recorded book? ──
  const baseByMode = out.get("baseline")!;
  for (const m of modes) {
    const res = baseByMode.get(m)!;
    let exact = 0;
    let sumAbs = 0;
    let sR = 0;
    for (let i = 0; i < res.length; i++) {
      const rec = used[i].realizedR ?? 0;
      const diff = Math.abs(res[i].r - rec);
      sumAbs += diff;
      if (diff <= 0.05) exact++;
      sR += res[i].r;
    }
    console.log(
      `  VALIDATION [${m}]  replay sumR ${sR.toFixed(1)}R  vs recorded ${used
        .reduce((s, t) => s + (t.realizedR ?? 0), 0)
        .toFixed(1)}R   within 0.05R: ${exact}/${res.length} (${(
        (exact / res.length) *
        100
      ).toFixed(0)}%)  meanAbsDiff ${(sumAbs / res.length).toFixed(3)}R`,
    );
  }

  // ── COST-MODEL VALIDATION ──
  // The replay must charge what the engine charged. The engine's per-trade
  // charge is recoverable from the rows themselves:
  //   impliedCostR = realizedR − pnlUsd / (|entry − sl| · sizeCoin)
  // It comes out at exactly two fees and NOTHING else — the per-coin exit
  // slippage is already baked into the recorded exit price. The replay fills at
  // the RAW level, so it adds that slippage back explicitly, but it must not
  // charge the entry slippage a paper entry never paid.
  console.log("");
  console.log("  COST-MODEL VALIDATION");
  const implied = new Map<string, { n: number; sum: number }>();
  for (const t of used) {
    if (!t.sizeCoin) continue;
    const risk = Math.abs(t.entryPrice! - t.slPrice!) * t.sizeCoin;
    if (!(risk > 0)) continue;
    const k = t.reason ?? "?";
    const e = implied.get(k) ?? { n: 0, sum: 0 };
    e.n++;
    e.sum += (t.realizedR ?? 0) - (t.pnlUsd ?? 0) / risk;
    implied.set(k, e);
  }
  const modelled = new Map<string, { n: number; sum: number }>();
  for (const x of out.get("baseline")!.get("conservative")!) {
    const e = modelled.get(x.reason) ?? { n: 0, sum: 0 };
    e.n++;
    e.sum += x.r - x.netR;
    modelled.set(x.reason, e);
  }
  for (const [k, e] of implied) {
    const m = modelled.get(k);
    console.log(
      `    ${k.padEnd(14)} n=${String(e.n).padStart(3)}  engine ${(e.sum / e.n).toFixed(4)}R` +
        (m ? `  ·  replay ${(m.sum / m.n).toFixed(4)}R  (adds the exit slippage the engine bakes into its price)` : ""),
    );
  }

  // ── RESULTS ──
  console.log("");
  const baseR = new Map<Mode, number>();
  for (const m of modes) {
    baseR.set(
      m,
      baseByMode.get(m)!.reduce((s, x) => s + x.r, 0),
    );
  }

  console.log(
    "  variant".padEnd(32) +
      modes.map((m) => `${m.slice(0, 4).toUpperCase()}`.padStart(26)).join(""),
  );
  console.log(
    "".padEnd(32) + modes.map(() => `${"sumR".padStart(9)}${"WR".padStart(7)}${"DD".padStart(9)}`).join(""),
  );
  for (const v of VARIANTS) {
    const bucket = out.get(v.key);
    if (!bucket) continue;
    let line = "  " + v.label.padEnd(30);
    for (const m of modes) {
      const res = bucket.get(m)!;
      const rs = res.map((x) => x.r);
      const sumR = rs.reduce((s, x) => s + x, 0);
      const wr = (rs.filter((x) => x > 0).length / rs.length) * 100;
      const dd = maxDrawdownR(byExitOrder(used, res));
      line += `${sumR.toFixed(1).padStart(9)}${wr.toFixed(1).padStart(7)}${dd.toFixed(1).padStart(9)}`;
    }
    console.log(line);
  }

  // ── VALIDATION-CLEAN SUBSET ──
  // The replay's baseline is ~24R worse than the recorded book on a handful of
  // trades — bars that spanned BOTH the SL and the TP, where the recorded
  // engine (polling prices) took the TP and the replay (adverse-first) took the
  // SL. Those are exactly the trades where a lock can look good for the wrong
  // reason, so every variant is re-run on the trades the simulator reproduced
  // EXACTLY. A variant that wins only on the ambiguous trades is an artefact.
  const rec = baseByMode.get("conservative")!;
  const clean: number[] = [];
  for (let i = 0; i < used.length; i++) {
    if (Math.abs(rec[i].r - (used[i].realizedR ?? 0)) <= 0.05) clean.push(i);
  }
  console.log("");
  console.log(`  VALIDATION-CLEAN SUBSET (replay == recorded): ${clean.length}/${used.length} trades`);
  console.log(
    "  " +
      "variant".padEnd(30) +
      "gross".padStart(9) +
      "NET".padStart(9) +
      "drag/trade".padStart(11) +
      "WR".padStart(7) +
      "maxDD net".padStart(10) +
      "  | NET opti".padStart(13),
  );
  const cleanBy = (key: string, m: Mode) => clean.map((i) => out.get(key)!.get(m)![i].netR);
  for (const v of VARIANTS) {
    const bucket = out.get(v.key)!;
    let line = "  " + v.label.padEnd(30);
    const grossC = clean.reduce((s, i) => s + bucket.get("conservative")![i].r, 0);
    const netC = clean.reduce((s, i) => s + bucket.get("conservative")![i].netR, 0);
    const netO = clean.reduce((s, i) => s + bucket.get("optimistic")![i].netR, 0);
    const netRs = cleanBy(v.key, "conservative");
    const wr = (netRs.filter((x) => x > 0).length / Math.max(1, netRs.length)) * 100;
    const dd = maxDrawdownR(
      clean
        .slice()
        .sort((a, b) => (used[a].exitTime ?? 0) - (used[b].exitTime ?? 0))
        .map((i) => bucket.get("conservative")![i].netR),
    );
    line +=
      `${grossC.toFixed(1).padStart(9)}${netC.toFixed(1).padStart(9)}` +
      `${((netC - grossC) / Math.max(1, clean.length)).toFixed(3).padStart(11)}` +
      `${wr.toFixed(1).padStart(7)}${dd.toFixed(1).padStart(10)}${netO.toFixed(1).padStart(13)}`;
    console.log(line);
  }

  // ── WHERE the gain comes from: per-baseline-MFE-bucket decomposition ──
  console.log("");
  console.log("  DECOMPOSITION of the trail variant vs baseline — NET R (conservative, all)");
  const be = out.get("trail0.5@0.5")!;
  const beRes = be.get("conservative")!;
  const buckets: Record<string, { n: number; saved: number; cost: number; savedN: number; costN: number }> = {
    "A MFE<0.25R": { n: 0, saved: 0, cost: 0, savedN: 0, costN: 0 },
    "B 0.25-0.5R": { n: 0, saved: 0, cost: 0, savedN: 0, costN: 0 },
    "C 0.5-1R": { n: 0, saved: 0, cost: 0, savedN: 0, costN: 0 },
    "D >=1R": { n: 0, saved: 0, cost: 0, savedN: 0, costN: 0 },
    "E winners": { n: 0, saved: 0, cost: 0, savedN: 0, costN: 0 },
  };
  for (let i = 0; i < used.length; i++) {
    const t = used[i];
    const mfe = t.mfeR ?? 0;
    let key: string;
    if ((t.realizedR ?? 0) > 0) key = "E winners";
    else if (mfe < 0.25) key = "A MFE<0.25R";
    else if (mfe < 0.5) key = "B 0.25-0.5R";
    else if (mfe < 1.0) key = "C 0.5-1R";
    else key = "D >=1R";
    const delta = beRes[i].netR - rec[i].netR;
    const b = buckets[key];
    b.n++;
    if (delta > 0) {
      b.saved += delta;
      b.savedN++;
    } else if (delta < 0) {
      b.cost += delta;
      b.costN++;
    }
  }
  console.log(
    "  " + "bucket".padEnd(14) + "n".padStart(5) + "helped".padStart(8) + "gained".padStart(10) +
      "hurt".padStart(7) + "given back".padStart(12) + "net".padStart(9),
  );
  for (const [k, b] of Object.entries(buckets)) {
    console.log(
      "  " + k.padEnd(14) + String(b.n).padStart(5) + String(b.savedN).padStart(8) +
        b.saved.toFixed(1).padStart(10) + String(b.costN).padStart(7) +
        b.cost.toFixed(1).padStart(12) + (b.saved + b.cost).toFixed(1).padStart(9),
    );
  }
  console.log("");
  console.log("  Read the two intrabar columns as a range, not a number: the");
  console.log("  optimistic column is the ceiling a lock could achieve, the");
  console.log("  conservative one the floor. A variant that wins in only one");
  console.log("  column is an artefact of the intrabar guess.");

  // ── STOP-DISTANCE x TRAIL GRID ──
  // Issue #1's corrected exit is a positive-lock trail. Issue #3 says the 1.5%
  // stop sits INSIDE the adverse noise of our own winners. They are not
  // separable: cost in R is costPct / slPct, so widening the stop cuts the drag
  // that the trail's taker lock exits have to overcome. One grid, both axes.
  //
  // Every cell is NET of the validated cost model. Cells only count trades that
  // resolve in EVERY cell — otherwise a cell could be flattered by an easier
  // trade set rather than by better exit geometry.
  const GRID_STOPS = [1.0, 1.5, 2.0, 2.5, 3.0];
  const SHORT: Record<string, string> = {
    baseline: "baseline",
    "be0.5": "BE .5",
    "trail0.25@0.5": "T.25@.5",
    "trail0.5@0.5": "T.50@.5",
    "trail0.5@0.3": "T.50@.3",
    "trail1.0@0.5": "T1.0@.5",
  };
  const GRID_VARIANTS = Object.keys(SHORT).map((k) => VARIANTS.find((v) => v.key === k)!);
  const rrrModes: RrrMode[] = ["sameRRR", "sameTP"];

  interface Combo {
    rrrMode: RrrMode;
    stopPct: number;
    vk: string;
    m: Mode;
    res: (ReplayResult | null)[];
  }
  const combos: Combo[] = [];
  for (const rrrMode of rrrModes)
    for (const stopPct of GRID_STOPS)
      for (const v of GRID_VARIANTS)
        for (const m of modes)
          combos.push({
            rrrMode,
            stopPct,
            vk: v.key,
            m,
            res: used.map((t) => {
              const g = geoFor(t, stopPct, rrrMode);
              return g ? replay(t, cache[t.coin], v, m, g) : null;
            }),
          });
  const common = used
    .map((_, i) => i)
    .filter((i) => combos.every((c) => c.res[i] !== null));
  const chrono = common
    .slice()
    .sort((a, b) => (used[a].exitTime ?? 0) - (used[b].exitTime ?? 0));
  const cell = (rrrMode: RrrMode, stopPct: number, vk: string, m: Mode) =>
    combos.find((x) => x.rrrMode === rrrMode && x.stopPct === stopPct && x.vk === vk && x.m === m)!;

  console.log("");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  STOP DISTANCE x TRAIL — the two must be decided together");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  entry = recorded fill in every cell; only the stop (and target) moves");
  console.log("  each cell: NET sumR + win rate · common trade set");
  console.log(`  common trade set: ${common.length}/${used.length} resolve in every cell`);

  for (const rrrMode of rrrModes) {
    for (const m of modes) {
      console.log("");
      console.log(
        `  ${rrrMode === "sameRRR" ? "TP SCALES with stop (recorded RRR kept)" : "TP FIXED at recorded price (RRR shrinks)"}  ·  ${m}  ·  NET R`,
      );
      console.log("  stop".padEnd(9) + GRID_VARIANTS.map((v) => SHORT[v.key].padStart(15)).join(""));
      for (const stopPct of GRID_STOPS) {
        let line = `  ${`${stopPct}%`.padEnd(7)}`;
        for (const v of GRID_VARIANTS) {
          const c = cell(rrrMode, stopPct, v.key, m);
          const net = common.map((i) => c.res[i]!.netR);
          const sum = net.reduce((s, x) => s + x, 0);
          const wr = (net.filter((x) => x > 0).length / net.length) * 100;
          line += `${`${sum >= 0 ? "+" : ""}${sum.toFixed(0)} ${wr.toFixed(0)}%`.padStart(15)}`;
        }
        console.log(line);
      }
      let dragLine = "  drag/R".padEnd(9);
      for (const stopPct of GRID_STOPS) {
        const c = cell(rrrMode, stopPct, "baseline", m);
        const drag = common.reduce((s, i) => s + (c.res[i]!.r - c.res[i]!.netR), 0) / common.length;
        dragLine += drag.toFixed(3).padStart(15);
      }
      console.log(dragLine);
    }
  }

  // Where the R comes from: exit mix at each stop for the leading trail.
  console.log("");
  console.log("  exit mix — TRAIL 0.5R from 0.5R (conservative, sameRRR)");
  console.log("  " + "stop".padEnd(7) + "TP".padStart(8) + "lock".padStart(8) + "SL".padStart(8) + "NET".padStart(9));
  for (const stopPct of GRID_STOPS) {
    const c = cell("sameRRR", stopPct, "trail0.5@0.5", "conservative");
    let tp = 0;
    let lk = 0;
    let sl = 0;
    let net = 0;
    for (const i of common) {
      const r = c.res[i]!;
      if (r.reason === "Take Profit") tp++;
      else if (r.reason === "Trail Lock") lk++;
      else sl++;
      net += r.netR;
    }
    const held = common.reduce((s, i) => s + c.res[i]!.bars, 0) / common.length;
    console.log(
      "  " + `${stopPct}%`.padEnd(7) + String(tp).padStart(8) + String(lk).padStart(8) +
        String(sl).padStart(8) + net.toFixed(1).padStart(9) + `   ${held.toFixed(1)} bars held`,
    );
  }

  // Best cell under each intrabar assumption — a winner must top BOTH lists.
  console.log("");
  console.log("  best cell per intrabar assumption (NET R on the common set)");
  for (const m of modes) {
    let best = { net: -Infinity, label: "", dd: 0, wr: 0 };
    for (const rrrMode of rrrModes)
      for (const stopPct of GRID_STOPS)
        for (const v of GRID_VARIANTS) {
          const c = cell(rrrMode, stopPct, v.key, m);
          const rs = chrono.map((i) => c.res[i]!.netR);
          const net = rs.reduce((s, x) => s + x, 0);
          if (net > best.net)
            best = {
              net,
              label: `${rrrMode} ${stopPct}% ${v.key}`,
              dd: maxDrawdownR(rs),
              wr: (rs.filter((x) => x > 0).length / rs.length) * 100,
            };
        }
    console.log(
      `    ${m.padEnd(11)} ${best.label.padEnd(30)} net ${best.net.toFixed(1)}R  WR ${best.wr.toFixed(1)}%  maxDD ${best.dd.toFixed(1)}R`,
    );
  }

  // ── ROBUSTNESS LEADERBOARD ──
  // The two intrabar columns disagree about the winner, so the ranking that
  // matters is on the WORST case, not the best. `min` = the fill you get if
  // every ambiguous bar resolves against you; `spread` = optimistic minus
  // conservative, i.e. how much of the result rests on a guess about the
  // inside of a 15m bar. A cell with a big positive `min` and a small `spread`
  // is a cell that survives not knowing the answer. A cell with a large spread
  // is a coin flip dressed as a point estimate.
  interface Ranked {
    rrrMode: RrrMode;
    stopPct: number;
    vk: string;
    cons: number;
    opti: number;
    min: number;
    spread: number;
    wr: number;
    dd: number;
  }
  const ranked: Ranked[] = [];
  for (const rrrMode of rrrModes)
    for (const stopPct of GRID_STOPS)
      for (const v of GRID_VARIANTS) {
        const sum = (m: Mode) => chrono.reduce((s, i) => s + cell(rrrMode, stopPct, v.key, m).res[i]!.netR, 0);
        const cons = sum("conservative");
        const opti = sum("optimistic");
        const rs = chrono.map((i) => cell(rrrMode, stopPct, v.key, "conservative").res[i]!.netR);
        ranked.push({
          rrrMode,
          stopPct,
          vk: v.key,
          cons,
          opti,
          min: Math.min(cons, opti),
          spread: opti - cons,
          wr: (rs.filter((x) => x > 0).length / rs.length) * 100,
          dd: maxDrawdownR(rs),
        });
      }
  ranked.sort((a, b) => b.min - a.min);

  console.log("");
  console.log("  ROBUSTNESS LEADERBOARD — ranked on the WORST intrabar assumption");
  console.log(
    "  " + "stop".padEnd(6) + "variant".padEnd(14) + "rrr".padEnd(9) + "cons".padStart(8) +
      "opti".padStart(8) + "MIN".padStart(8) + "spread".padStart(8) + "WR".padStart(7) + "maxDD".padStart(8),
  );
  for (const r of ranked.slice(0, 12)) {
    console.log(
      "  " + `${r.stopPct}%`.padEnd(6) + SHORT[r.vk].padEnd(14) +
        (r.rrrMode === "sameRRR" ? "same RRR" : "fixed TP").padEnd(9) +
        r.cons.toFixed(1).padStart(8) + r.opti.toFixed(1).padStart(8) +
        r.min.toFixed(1).padStart(8) + r.spread.toFixed(1).padStart(8) +
        r.wr.toFixed(1).padStart(7) + r.dd.toFixed(1).padStart(8),
    );
  }
  console.log("");
  console.log("  the same cells by `spread` — how much of the answer is a 15m-bar guess");
  const bySpread = ranked.slice().sort((a, b) => Math.abs(a.spread) - Math.abs(b.spread));
  for (const r of bySpread.slice(0, 6)) {
    console.log(
      "  " + `${r.stopPct}%`.padEnd(6) + SHORT[r.vk].padEnd(14) +
        (r.rrrMode === "sameRRR" ? "same RRR" : "fixed TP").padEnd(9) +
        `spread ${r.spread.toFixed(1)}R   MIN ${r.min.toFixed(1)}R   cons ${r.cons.toFixed(1)}R`,
    );
  }
}

function byExitOrder(trades: Trade[], res: ReplayResult[]): number[] {
  const idx = trades.map((_, i) => i);
  idx.sort((a, b) => (trades[a].exitTime ?? 0) - (trades[b].exitTime ?? 0));
  return idx.map((i) => res[i].r);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
