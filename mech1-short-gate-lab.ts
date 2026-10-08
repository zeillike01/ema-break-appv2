/**
 * MECH-1 LAB — SHORT trend-gate cost (single-pass A/B, 2026-10-03).
 *
 * Hypothesis: the SHORT hard trend gate (SHORT requires 15m emaFast < emaSlow,
 * strictly) vetoes shorts that would have been profitable. Prior evidence:
 * +13.7R over 92 vetoed setups.
 *
 * Method: score every (pair, 15m bar) cell ONCE with the shipped paper config
 * except shortTrendGate=false (the OFF arm). The ON arm (gate enforced) is
 * derived post-hoc EXACTLY: the gate is a pure veto applied after side
 * selection (`layer2-signal.ts`: `side==="SHORT" && emaFast>=emaSlow -> null`),
 * with all downstream gates (stretch/RSI/vol-floor) already applied in the OFF
 * pass, so ON-setups = OFF-setups minus (SHORT & bad-trend & passed everything
 * else). FRESH-setup dedup (prevGated continuation) is tracked per arm.
 * Everything else — L1 archive join, closed-candle discipline, 20-min L1
 * staleness bound, 192-bar forward horizon, r-lock exit semantics — is verbatim
 * from run-2sided-score-lab.ts (`backtest:2sided`), the mission's reference
 * harness. Config delta is exactly one flag: shortTrendGate true->false.
 * Blocklist union, 7-position cap, long gate, and all other vetoes untouched
 * (cap/session/cooldown are engine-level and not in this replay harness —
 * same for both arms, so the contrast is clean).
 *
 * Usage: bun mech1-short-gate-lab.ts
 * Output: data/lab/mech1-short-gate.json + console verdict.
 */
import path from "node:path";
import fs from "node:fs";
import { L1_DIR, l1PageFile, type L1Page, type L1PairRow, type L1Tick } from "./src/lib/l1-archive";
import { getCachedKlines, type CachedKline } from "./src/lib/kline-cache";
import { computeAtrPct } from "./src/lib/mexc/indicators";
import {
  computeLayer2Signal,
  resolvePaperConfig,
  resolveFundingRate,
} from "./src/lib/layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
// SINGLE_ARM=1 (Mech-3+): score one arm only — shipped gates with an optional
// MIN_SCORE_ARM override; every FRESH setup lands in both arms identically.
const SINGLE_ARM = process.env.SINGLE_ARM === "1";
const MIN_SCORE_ARM = Number(process.env.MIN_SCORE_ARM ?? "NaN");
// WEIGHT_MULT (Mech-5 score A/B): multiplies bookWeight/flowWeight, e.g. 0.5
// tests whether the EMA term should dominate the L1 terms. NaN = shipped.
const WEIGHT_MULT = Number(process.env.WEIGHT_MULT ?? "NaN");
const OUT_JSON = process.env.MECH_OUT ?? path.join(LAB_DIR, "mech1-short-gate.json");

const EMA_KLINE_BARS = 400;
const MIN_BARS = 60;
const L1_MAX_STALE_MS = 20 * 60_000;
const FWD_BARS = 192;

type PairSeries = { ts: number[]; rows: L1PairRow[] };
function buildSeries(ticks: L1Tick[]): Map<string, PairSeries> {
  const byPair = new Map<string, PairSeries>();
  for (const [ts, pairs] of ticks) {
    for (const row of pairs) {
      let s = byPair.get(row[0]);
      if (!s) { s = { ts: [], rows: [] }; byPair.set(row[0], s); }
      s.ts.push(ts);
      s.rows.push(row);
    }
  }
  return byPair;
}
function l1At(s: PairSeries, t: number): L1PairRow | null {
  let lo = 0, hi = s.ts.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.ts[mid]! <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (best < 0) return null;
  if (t - s.ts[best]! > L1_MAX_STALE_MS) return null;
  return s.rows[best]!;
}

type Exit = { r: number; reason: string; bars: number; peakR: number };
function simulateExit(args: {
  side: "LONG" | "SHORT"; entry: number; sl: number; riskDist: number;
  fwd: CachedKline[]; lockStartR: number; lockStepR: number; lockMaxR: number;
}): Exit {
  const { side, entry, sl, riskDist, fwd, lockStartR, lockStepR, lockMaxR } = args;
  const long = side === "LONG";
  const sign = long ? 1 : -1;
  const maxPrice = entry + sign * riskDist * lockMaxR;
  const done = (price: number, reason: string, bars: number, peakR: number): Exit => ({
    r: ((price - entry) * sign) / riskDist, reason, bars, peakR,
  });
  let peakR = 0;
  let lockPrice = 0;
  const n = Math.min(fwd.length, FWD_BARS);
  for (let k = 0; k < n; k++) {
    const bar = fwd[k]!;
    if (long ? bar.low <= sl : bar.high >= sl) return done(sl, "Stop Loss", k + 1, peakR);
    if (lockPrice !== 0 && (long ? bar.low <= lockPrice : bar.high >= lockPrice))
      return done(lockPrice, "Trail Lock", k + 1, peakR);
    if (long ? bar.high >= maxPrice : bar.low <= maxPrice)
      return done(maxPrice, "Max Target", k + 1, peakR);
    const barPeakR = long ? (bar.high - entry) / riskDist : (entry - bar.low) / riskDist;
    if (barPeakR > peakR) peakR = barPeakR;
    if (peakR >= lockStartR) {
      const lockR = lockStartR + Math.floor((peakR - lockStartR) / lockStepR) * lockStepR;
      const newLock = entry + sign * riskDist * lockR;
      if (lockPrice === 0 || (long ? newLock > lockPrice : newLock < lockPrice)) lockPrice = newLock;
    }
  }
  const last = n > 0 ? fwd[n - 1]! : null;
  return done(last ? last.close : entry, "End of data", n, peakR);
}

type Setup = {
  pair: string; t: number; day: string; side: "LONG" | "SHORT";
  inOff: boolean; inOn: boolean; r: number; reason: string;
  ownScore: number; emaFast: number; emaSlow: number;
};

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

async function main(): Promise<void> {
  const t00 = Date.now();
  const raw = JSON.parse(fs.readFileSync(CONFIG_JSON, "utf8"));
  if (raw.shortTrendGate !== true) throw new Error(`expected shortTrendGate=true in ${CONFIG_JSON}`);
  const scoreOverride = Number.isFinite(MIN_SCORE_ARM) ? { minScore: MIN_SCORE_ARM } : {};
  if (Number.isFinite(MIN_SCORE_ARM)) console.log(`MIN_SCORE override: ${raw.minScore} -> ${MIN_SCORE_ARM}`);
  const weightOverride = Number.isFinite(WEIGHT_MULT)
    ? { bookWeight: raw.bookWeight * WEIGHT_MULT, flowWeight: raw.flowWeight * WEIGHT_MULT }
    : {};
  if (Number.isFinite(WEIGHT_MULT))
    console.log(`WEIGHT override: book/flow ${raw.bookWeight}/${raw.flowWeight} -> ${raw.bookWeight * WEIGHT_MULT}/${raw.flowWeight * WEIGHT_MULT}`);
  const cfgOff = SINGLE_ARM
    ? resolvePaperConfig({ ...raw, ...scoreOverride, ...weightOverride })
    : resolvePaperConfig({ ...raw, shortTrendGate: false });
  const cfg = resolvePaperConfig(raw);
  const pc = SINGLE_ARM ? cfgOff : cfg;
  console.log(`config SCORED: ema ${pc.emaFast}/${pc.emaSlow} w ${pc.bookWeight}/${pc.flowWeight} minScore ${pc.minScore} minGap ${pc.minGap} stretch ${pc.maxEmaStretchPct} rsiLong ${pc.maxRsiLong} lock ${pc.trailLockStartR}/${pc.trailLockStepR}/${pc.trailLockMaxR} — delta: shortTrendGate ON vs OFF`);

  // Disk-only L1 load (Convex tail re-fetch hangs intermittently; on-disk
  // cache holds the refreshed tail — verified 5184-tick identical in Mech-4).
  const diskTicks: L1Tick[] = [];
  for (let page = 0; ; page++) {
    const f = l1PageFile(L1_DIR, page);
    if (!fs.existsSync(f)) break;
    const p = JSON.parse(fs.readFileSync(f, "utf8")) as L1Page;
    for (const row of p.rows) diskTicks.push(row);
    if (p.nextStart == null) break;
  }
  diskTicks.sort((a, b) => a[0] - b[0]);
  const ticks = diskTicks.filter((row, i) => i === 0 || row[0] !== diskTicks[i - 1]![0]);
  if (ticks.length !== 5184) throw new Error(`L1 dataset drift: ${ticks.length} != 5184`);
  const t0 = ticks[0]![0], t1 = ticks[ticks.length - 1]![0];
  const series = buildSeries(ticks);
  console.log(`L1 disk-only: ${ticks.length} ticks ${series.size} pairs [${new Date(t0).toISOString()} -> ${new Date(t1).toISOString()}] (${((Date.now() - t00) / 1000).toFixed(1)}s)`);

  // Streaming per-pair klines (no allBars map): under host memory pressure
  // holding all pairs (~1.3M bars as objects) swap-thrashes; one pair at a
  // time keeps the run in tens of MB. Identical scoring math.
  console.log(`klines stream per-pair (${((Date.now() - t00) / 1000).toFixed(1)}s)`);
  const fwdMs = FWD_BARS * 15 * 60_000;
  const nn = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : NaN);

  const setups: Setup[] = [];
  let cells = 0, stale = 0, warmup = 0;
  let nPairs = 0;
  // Chunked execution (host load): PAIR_FROM/PAIR_TO index into deterministic
  // series order; each chunk writes its own setups file for later stitching.
  const PAIR_FROM = Number(process.env.PAIR_FROM ?? "0");
  const PAIR_TO = Number(process.env.PAIR_TO ?? "1e9");
  const PROG = process.env.MECH_PROG ?? "/tmp/mech-prog.log";
  const pairs = [...series.keys()];
  console.log(`pairs ${pairs.length} chunk [${PAIR_FROM}, ${PAIR_TO})`);
  for (let pi = 0; pi < pairs.length; pi++) {
    if (pi < PAIR_FROM || pi >= PAIR_TO) continue;
    const pair = pairs[pi]!;
    const s = series.get(pair)!;
    const bars = await getCachedKlines(pair, "15m", { localOnly: true });
    if (bars.length < MIN_BARS) continue;
    const winEnd = Math.min(t1, bars[bars.length - 1]!.closeTime - fwdMs);
    let prevOff = false, prevOn = false;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < t0 || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) { stale++; prevOff = prevOn = false; continue; }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const closes = bars.slice(from, i + 1).map((b) => b.close);
      if (closes.length < MIN_BARS) { warmup++; continue; }
      const imb = nn(m[1]), flow = nn(m[2]), spread = nn(m[3]);
      const atr = nn(m[4]), range = nn(m[5]), vol = nn(m[6]);
      if (![imb, flow, spread, atr, range, vol].every(Number.isFinite)) { stale++; prevOff = prevOn = false; continue; }
      const sig = computeLayer2Signal(closes, imb, flow, resolveFundingRate(m[7], m[8] === 1),
        atr, computeAtrPct(bars.slice(from, i + 1), 14), range, spread, vol, cfgOff);
      cells++;
      const offGated = sig.side !== null;
      // ON arm: identical except the SHORT trend veto re-applied post-hoc.
      // SINGLE_ARM: no second arm — both flags track the one pass.
      const trendBadShort = !SINGLE_ARM && sig.side === "SHORT" && sig.emaFast >= sig.emaSlow;
      const onGated = offGated && !trendBadShort;
      const offFresh = offGated && !prevOff;
      const onFresh = onGated && !prevOn;
      prevOff = offGated;
      prevOn = onGated;
      if (!offFresh && !onFresh) continue;
      const side = sig.side!;
      const entry = bar.close;
      const riskDist = entry * (cfg.stopLossPct / 100);
      const exit = simulateExit({
        side, entry,
        sl: side === "LONG" ? entry - riskDist : entry + riskDist,
        riskDist, fwd: bars.slice(i + 1),
        lockStartR: cfg.trailLockStartR, lockStepR: cfg.trailLockStepR, lockMaxR: cfg.trailLockMaxR,
      });
      setups.push({
        pair, t: bar.closeTime, day: new Date(bar.closeTime).toISOString().slice(0, 10),
        side, inOff: offFresh, inOn: onFresh, r: exit.r, reason: exit.reason,
        ownScore: side === "LONG" ? sig.longScore : sig.shortScore,
        emaFast: sig.emaFast, emaSlow: sig.emaSlow,
      });
    }
    nPairs++;
    fs.appendFileSync(PROG, `${new Date().toISOString()} pair ${pi} ${pair} ${(Date.now() - t00) / 1000}s cells=${cells} setups=${setups.length}\n`);
  }
  setups.sort((a, b) => a.t - b.t);
  console.log(`scored ${cells} cells (stale ${stale} warmup ${warmup}) -> ${setups.length} union setups in ${((Date.now() - t00) / 1000).toFixed(1)}s`);

  const summarize = (name: string, obs: Setup[]) => {
    const rs = obs.map((o) => o.r);
    const net = rs.reduce((a, b) => a + b, 0);
    const longs = obs.filter((o) => o.side === "LONG"), shorts = obs.filter((o) => o.side === "SHORT");
    const mid = obs.length > 0 ? obs[Math.floor(obs.length / 2)]!.t : 0;
    const tr = obs.filter((o) => o.t < mid), te = obs.filter((o) => o.t >= mid);
    return {
      name, n: obs.length, netR: net, rPerTrade: mean(rs),
      wr: obs.filter((o) => o.r > 0).length / Math.max(1, obs.length),
      maxDD: maxDD(rs),
      longs: longs.length, shorts: shorts.length,
      longR: longs.reduce((a, o) => a + o.r, 0), shortR: shorts.reduce((a, o) => a + o.r, 0),
      trainRpt: mean(tr.map((o) => o.r)), trainN: tr.length,
      testRpt: mean(te.map((o) => o.r)), testN: te.length,
    };
  };
  const offObs = setups.filter((s) => s.inOff);
  const onObs = setups.filter((s) => s.inOn);
  const A = summarize("OFF (gate relaxed)", offObs);
  const B = summarize("ON (shipped baseline)", onObs);
  console.log(JSON.stringify({ OFF: A, ON: B }, null, 1));

  // Day-paired t on the per-day mean-R contrast (OFF day-mean minus ON day-mean).
  const byDay = new Map<string, { a: number[]; b: number[] }>();
  for (const o of offObs) {
    const e = byDay.get(o.day) ?? { a: [], b: [] };
    e.a.push(o.r); byDay.set(o.day, e);
  }
  for (const o of onObs) {
    const e = byDay.get(o.day) ?? { a: [], b: [] };
    e.b.push(o.r); byDay.set(o.day, e);
  }
  const diffs: number[] = [];
  for (const e of byDay.values()) if (e.a.length > 0 && e.b.length > 0) diffs.push(mean(e.a) - mean(e.b));
  const se = diffs.length > 1 ? sd(diffs) / Math.sqrt(diffs.length) : 0;
  const dayT = se === 0 ? 0 : mean(diffs) / se;
  console.log(`day-paired OFF-ON: days=${diffs.length} meanDiff=${mean(diffs).toFixed(4)} t=${dayT.toFixed(2)}`);

  // The re-admitted set: OFF-only SHORTs (what the gate vetoed).
  const readmit = setups.filter((s) => s.inOff && !s.inOn);
  const onOnly = setups.filter((s) => s.inOn && !s.inOff);
  console.log(`re-admitted (OFF-only): n=${readmit.length} net=${readmit.reduce((a, o) => a + o.r, 0).toFixed(2)}R R/t=${mean(readmit.map((o) => o.r)).toFixed(4)} WR=${(100 * readmit.filter((o) => o.r > 0).length / Math.max(1, readmit.length)).toFixed(1)}%`);
  console.log(`ON-only (dedup-boundary): n=${onOnly.length} net=${onOnly.reduce((a, o) => a + o.r, 0).toFixed(2)}R`);

  fs.writeFileSync(OUT_JSON, JSON.stringify({
    generatedAt: new Date().toISOString(),
    configDelta: "shortTrendGate true->false (all else = data/lab/2sided-config.json @ run time)",
    l1: { ticks: ticks.length, pairs: series.size, from: t0, to: t1 },
    cells, staleSkipped: stale, warmupSkipped: warmup,
    OFF: A, ON: B,
    dayPaired: { blocks: diffs.length, meanDiff: mean(diffs), t: dayT },
    readmitN: readmit.length, onOnlyN: onOnly.length,
    setups,
  }, null, 2));
  console.log(`wrote ${OUT_JSON}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
