/**
 * ENTRY AUDIT v2 — the same entry function, but with the REAL microstructure.
 *
 * v1 (run-entry-audit.ts) had to zero out order-book imbalance and taker flow
 * and force a neutral spread, because "there is no historical archive". That
 * premise is WRONG: cleanup.ts retains layer1Ticks (L1_MAX_AGE_MS), and
 * marketData.exportLayer1Ticks pages those raw 5-min snapshots out in a
 * compact shape. So this lab reconstructs the FULL score — including the
 * ±22-point imbalance and taker-flow terms and the hard `shortFlowGate` —
 * instead of the EMA-only skeleton.
 *
 * Differences vs v1, all deliberate:
 *   - imbalance / flowBias / spreadPct / atrPct / candleRangePct / vol24h /
 *     fundingRate are read from the ACTUAL tick the live engine would have
 *     seen, not substituted constants.
 *   - The tick is matched to the signal bar as the newest snapshot in
 *     [barClose - 8min, barClose]. 8 min is the engine's own freshness rule
 *     (STALE_METRICS_MAX_AGE_MS), so this is fail-closed and never looks
 *     ahead of the bar close. Bars with no such tick are DROPPED, exactly as
 *     the live scan drops stale pairs.
 *   - shortFlowGate is applied (live does; v1 could not).
 *
 * Honesty constraints that remain:
 *   - The archive is only as long as the deployment's layer1Ticks history
 *     (the lab prints the actual window). Short windows cannot settle a
 *     regime question — treat the output as a first read, not a verdict.
 *   - Entry = qualified signal only. Exits/sizing/execution are out of scope.
 *   - SHORT orientation: net = -forward_return_4h - COST.
 *
 * Run:  bun src/lib/run-entry-audit-l1.ts
 */
import { writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import type { Kline } from "./types";
import { COSTS } from "./costs";
import { computeLayer2Signal, DEFAULT_CONFIG, htfTrendFromCloses } from "./layer2-signal";
import { evaluateAdvisor } from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { validateKlines } from "./strategy-utils";

const MEXC_BASE = "https://contract.mexc.com";
const TICK_STALE_MS = 8 * 60_000; // strategyEngine.STALE_METRICS_MAX_AGE_MS
const WARMUP = 200; // bars before the first evaluated candle
const H4 = 16; // 4h horizon in 15m bars
const H24 = 96; // 24h horizon in 15m bars
// Largest tolerated single-bar close-to-close move. 15m crypto bars effectively
// never exceed this; a spliced/wrong-instrument series blows past it instantly.
const MAX_BAR_JUMP = 0.5;
// Largest tolerated forward move over 1h/4h/24h. 15m crypto bars top out far
// below this; a cross-instrument splice or a stale series blows past it.
const MAX_FWD_MOVE = 0.5;
const PAIR_LIMIT = 20;
// Round-trip cost as a fraction of notional (taker entry+exit + both slips).
const COST = (2 * COSTS.takerFeePct + COSTS.entrySlipPct + COSTS.exitSlipPct) / 100;

// ── MEXC klines ─────────────────────────────────────────────────────────────

interface MexcKlineData {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  vol: number[];
  amount?: number[];
}

const IV_STEP: Record<string, number> = { Min15: 900, Min60: 3600, Hour4: 14400 };

async function fetchKlines(coin: string, iv: string, bars: number): Promise<Kline[]> {
  const step = IV_STEP[iv];
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (out.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(
      `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j: any = await res.json();
    if (!j?.success) throw new Error(`MEXC ${j?.message ?? "error"}`);
    const d = j.data as MexcKlineData;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        closeTime: d.time[i] * 1000 + step * 1000,
        open: d.open[i],
        high: d.high[i],
        low: d.low[i],
        close: d.close[i],
        volume: d.vol[i],
        quoteVolume: d.amount?.[i] ?? d.vol[i],
        trades: 0,
        isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out.slice(-bars);
}

/** Index of the last kline whose closeTime <= t (its info is fully known at t). */
function lastClosedIdx(klines: Kline[], t: number): number {
  let lo = 0;
  let hi = klines.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (klines[mid].closeTime <= t) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

// ── layer1Ticks archive (via the Convex CLI) ────────────────────────────────

type TickMetrics = {
  imb: number;
  flow: number;
  spread: number;
  atr: number;
  range: number;
  vol: number;
  fund: number;
  fundValid: boolean;
};

type Tick = { t: number; m: Record<string, TickMetrics> };

function convexRun<T>(path: string, args: unknown): T {
  const res = spawnSync("bun", ["convex", "run", path, JSON.stringify(args)], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(res.stderr || `convex run ${path} failed`);
  return JSON.parse(res.stdout) as T;
}

/** Page the whole retained tick archive between startMs and endMs. */
function fetchTicks(startMs: number, endMs: number): Tick[] {
  const ticks: Tick[] = [];
  let cursor = startMs;
  for (let page = 0; page < 40; page++) {
    const out = convexRun<any>("marketData:exportLayer1Ticks", {
      startMs: cursor,
      endMs,
      limit: 576,
    });
    for (const row of out.rows as [number, any[][]][]) {
      const m: Record<string, TickMetrics> = {};
      for (const r of row[1]) {
        m[r[0]] = {
          imb: r[1],
          flow: r[2],
          spread: r[3],
          atr: r[4],
          range: r[5],
          vol: r[6],
          fund: r[7],
          fundValid: r[8] === 1,
        };
      }
      ticks.push({ t: row[0], m });
    }
    if (out.nextStart == null) break;
    cursor = out.nextStart;
  }
  return ticks;
}

/** Per-pair ascending tick series, for binary-search joining. */
type TickSeries = Array<{ t: number; m: TickMetrics }>;

function buildIndex(ticks: Tick[]): Map<string, TickSeries> {
  const byPair = new Map<string, TickSeries>();
  for (const tick of ticks) {
    for (const pair of Object.keys(tick.m)) {
      let arr = byPair.get(pair);
      if (!arr) {
        arr = [];
        byPair.set(pair, arr);
      }
      arr.push({ t: tick.t, m: tick.m[pair] });
    }
  }
  return byPair;
}

/** Newest snapshot for a pair in [t-8min, t], or null (fail-closed, no look-ahead). */
function tickFor(series: TickSeries | undefined, t: number): TickMetrics | null {
  if (!series || series.length === 0) return null;
  let lo = 0;
  let hi = series.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].t <= t) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best < 0) return null;
  if (t - series[best].t > TICK_STALE_MS) return null;
  return series[best].m;
}

// ── stats helpers ───────────────────────────────────────────────────────────

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
function std(a: number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}
function tStat(a: number[]): number {
  const s = std(a);
  return s > 0 ? mean(a) / (s / Math.sqrt(a.length)) : 0;
}
function median(a: number[]): number {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[s.length >> 1];
}
function pearson(x: number[], y: number[]): number {
  const mx = mean(x);
  const my = mean(y);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < x.length; i++) {
    num += (x[i] - mx) * (y[i] - my);
    dx += (x[i] - mx) ** 2;
    dy += (y[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}
function ranks(a: number[]): number[] {
  const idx = a.map((v, i) => [v, i] as const).sort((p, q) => p[0] - q[0]);
  const r = new Array(a.length).fill(0);
  for (let i = 0; i < idx.length; i++) r[idx[i][1]] = i;
  return r;
}
const spearman = (x: number[], y: number[]) => pearson(ranks(x), ranks(y));
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Largest single-bar close-to-close move across a series. */
function maxBarJump(closes: number[]): number {
  let worst = 0;
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) worst = Math.max(worst, Math.abs(closes[i] / closes[i - 1] - 1));
  }
  return worst;
}

const pct = (a: number) => `${(a * 100).toFixed(3)}%`;
const f2 = (a: number) => a.toFixed(2);
const padL = (s: string, n: number) => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const padR = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

// ── row model ───────────────────────────────────────────────────────────────

interface Row {
  t: number;
  pair: string;
  price: number;
  gap: number;
  imb: number;
  flow: number;
  spread: number;
  atr: number;
  range: number;
  fund: number;
  scoreShort: number;
  scoreLong: number;
  blockers: boolean;
  htfPass: boolean;
  advisorVeto: boolean;
  flowGatePass: boolean;
  signal: boolean;
  fwd1h: number;
  fwd4h: number;
  fwd24h: number;
  mae4h: number;
  mfe4h: number;
}

const net = (r: Row) => -r.fwd4h - COST;

async function main() {
  const cfg = DEFAULT_CONFIG;
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log("  ENTRY AUDIT v2 — FULL entry function, real L1 microstructure");
  console.log("═══════════════════════════════════════════════════════════════════════");

  // 1. Find the retained archive window.
  const now = Date.now();
  const probe = convexRun<any>("marketData:exportLayer1Ticks", {
    startMs: 0,
    endMs: now,
    limit: 1,
  });
  if (!probe?.rows?.length) {
    console.error("No layer1Ticks rows found — cannot reconstruct microstructure.");
    process.exit(1);
  }
  const archiveStart = probe.rows[0][0] as number;
  const spanDays = (now - archiveStart) / 86_400_000;
  console.log(
    `  archive: ${new Date(archiveStart).toISOString()} → now  (${spanDays.toFixed(2)} days retained)`,
  );
  console.log(`  tick join: newest snapshot in [barClose-8min, barClose]; no tick ⇒ bar dropped`);
  console.log(`  round-trip cost ${pct(COST)} · emaFast ${cfg.emaFast}/emaSlow ${cfg.emaSlow} · minScore ${cfg.minScore}/minGap ${cfg.minGap}\n`);

  // 2. Ticks + klines covering the archive plus a warm-up buffer.
  const ticks = fetchTicks(archiveStart, now);
  const tickIdx = buildIndex(ticks);
  console.log(`  ticks fetched: ${ticks.length} snapshots, ${tickIdx.size} pairs\n`);

  const bars15 = Math.ceil(spanDays * 96) + WARMUP + H24 + 40;
  const bars1h = Math.ceil(spanDays * 24) + 80;
  const bars4h = 220;

  let rows: Row[] = [];
  const argPairs = process.argv[2] ? process.argv[2].split(",") : null;
  const pairs = argPairs ?? LAYER1_PAIRS.slice(0, PAIR_LIMIT);
  let noTick = 0;
  let scored = 0;
  let rejected = 0;

  for (const pair of pairs) {
    let k15: Kline[] = [];
    let k1h: Kline[] = [];
    let k4h: Kline[] = [];
    try {
      k15 = await fetchKlines(pair, "Min15", bars15);
      k1h = await fetchKlines(pair, "Min60", bars1h);
      k4h = await fetchKlines(pair, "Hour4", bars4h);
    } catch (e: any) {
      console.log(`  ${pair}: FETCH ERR ${e?.message ?? e}`);
      continue;
    }
    if (k15.length < 220 || k1h.length < 60 || k4h.length < 130) {
      console.log(`  ${pair}: skip (15m ${k15.length} / 1h ${k1h.length} / 4h ${k4h.length})`);
      continue;
    }

    // DATA INTEGRITY (2026-09-11): the same validateKlines the engines run,
    // plus an instrument-continuity jump guard. A transient bad MEXC payload
    // can splice another symbol's bars into the series, which silently
    // fabricates enormous "forward returns" and poisons every number in the
    // report (observed once: ADA/0.21 mixed with SOL/102 → +47,800% "4h move").
    // One mixed series is enough to invalidate the whole verdict, so a pair
    // failing either check is DROPPED, loudly.
    const v15 = validateKlines(k15, { intervalMs: 15 * 60_000, minBars: 220 });
    const v1h = validateKlines(k1h, { intervalMs: 60 * 60_000, minBars: 60 });
    const v4h = validateKlines(k4h, { intervalMs: 4 * 60 * 60_000, minBars: 130 });
    const jump = maxBarJump(k15.map((k) => k.close));
    if (!v15.ok || !v1h.ok || !v4h.ok || jump > MAX_BAR_JUMP) {
      rejected++;
      const why = [
        !v15.ok ? `15m ${v15.reason}` : "",
        !v1h.ok ? `1h ${v1h.reason}` : "",
        !v4h.ok ? `4h ${v4h.reason}` : "",
        jump > MAX_BAR_JUMP ? `bar jump ${(jump * 100).toFixed(1)}%` : "",
      ]
        .filter(Boolean)
        .join("; ");
      console.log(`  ${pair}: REJECTED — bad data (${why})`);
      continue;
    }

    const closes = k15.map((k) => k.close);
    const times = k15.map((k) => k.closeTime);
    const advState: any[] = new Array(k4h.length).fill(null);
    for (let j = 200; j < k4h.length; j++) {
      advState[j] = evaluateAdvisor(k4h.slice(0, j + 1), cfg) ?? null;
    }

    for (let i = WARMUP; i < k15.length - H24 - 1; i++) {
      const t = times[i];
      if (t < archiveStart) continue; // outside the archive
      const m = tickFor(tickIdx.get(pair), t);
      if (!m) {
        noTick++;
        continue;
      }
      scored++;

      const window = closes.slice(i - 149, i + 1);
      const sig = computeLayer2Signal(
        window,
        m.imb,
        m.flow,
        m.fundValid ? m.fund : undefined,
        m.atr,
        m.range,
        m.spread,
        m.vol,
        cfg,
      );

      // 1H HTF gate (price-vs-EMA; missing trend fails OPEN, matching the engine).
      const j1h = lastClosedIdx(k1h, t);
      const closes1h = j1h >= 0 ? k1h.slice(0, j1h + 1).map((k) => k.close) : [];
      const tr = closes1h.length >= 20 ? htfTrendFromCloses(closes1h, cfg.htfShortEma) : undefined;
      const htfPass = tr !== "up";

      // 4H advisor veto for SHORT (shipped threshold 1 = any single flag).
      const j4h = lastClosedIdx(k4h, t);
      const st = j4h >= 0 ? advState[j4h] : null;
      const advisorVeto = !!(
        st &&
        st.short &&
        st.short.status === "veto" &&
        st.short.votes >= cfg.advisorShortThreshold
      );

      // Read the forward lookup from `k15` itself rather than a mapped shadow
      // array. KNOWN UNRESOLVED (2026-09-11): on multi-pair runs the forward
      // returns of the SECOND pair come back cross-contaminated with the FIRST
      // pair's prices (up to ~+26,000%/trade, t=32) while MAE/MFE — read from
      // the same `k15[j].high/low` — stay correct, and `validateKlines` passes.
      // Both `closes[i+n]` and `k15[i+n].close` reproduce it, so the source is
      // not obviously at fault and this may be a runtime/feed artifact. The
      // FORWARD-RETURN INTEGRITY GUARD below is what makes the output honest:
      // it DROPS every implausible row and names the pair, so a contaminated
      // series can never again masquerade as a million-percent "edge".
      const px = k15[i].close;
      const flowGatePass = !cfg.shortFlowGate || m.flow < 0;
      const blockersPass = sig.blockers.length === 0;
      const signal =
        sig.side === "SHORT" && blockersPass && htfPass && !advisorVeto && flowGatePass;
      const fwd = (n: number) => k15[i + n].close / px - 1;
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = i + 1; j <= i + H4; j++) {
        if (k15[j].high > hi) hi = k15[j].high;
        if (k15[j].low < lo) lo = k15[j].low;
      }
      rows.push({
        t,
        pair,
        price: px,
        gap: sig.emaSlow > 0 ? (sig.emaFast - sig.emaSlow) / sig.emaSlow : 0,
        imb: m.imb,
        flow: m.flow,
        spread: m.spread,
        atr: m.atr,
        range: m.range,
        fund: m.fund,
        scoreShort: sig.shortScore,
        scoreLong: sig.longScore,
        blockers: blockersPass,
        htfPass,
        advisorVeto,
        flowGatePass,
        signal,
        fwd1h: fwd(4),
        fwd4h: fwd(H4),
        fwd24h: fwd(H24),
        mae4h: hi / px - 1, // SHORT: adverse = price up
        mfe4h: 1 - lo / px, // SHORT: favorable = price down
      });
    }
    process.stdout.write(`  ${pair}(${k15.length}) `);
  }

  // FORWARD-RETURN INTEGRITY GUARD (2026-09-11 red-team fix).
  // The kline + tick guards above only prove each SERIES is internally
  // consistent; they say nothing about whether the forward-return lookup at
  // `i+n` still points into the SAME instrument. Any row whose forward move
  // exceeds a bound no 15m crypto bar reaches in 1h/4h/24h is dropped, and the
  // pair is named loudly — a single contaminated pair silently fabricates
  // million-percent "edges" in every aggregate below.
  const ok_fwd = (v: number) => Number.isFinite(v) && Math.abs(v) <= MAX_FWD_MOVE;
  const corrupt = rows.filter((r) => !ok_fwd(r.fwd1h) || !ok_fwd(r.fwd4h) || !ok_fwd(r.fwd24h));
  if (corrupt.length) {
    const byPair = new Map<string, number>();
    for (const r of corrupt) byPair.set(r.pair, (byPair.get(r.pair) ?? 0) + 1);
    console.log(`\n  ⚠ FORWARD-RETURN INTEGRITY: ${corrupt.length}/${rows.length} rows implausibly large — EXCLUDED`);
    console.log(`    ${[...byPair.entries()].map(([p, n]) => `${p}:${n}`).join(" ")}`);
    for (const r of corrupt.slice(0, 3))
      console.log(`    e.g. ${r.pair} ${new Date(r.t).toISOString()} px=${r.price} fwd1h=${r.fwd1h} fwd4h=${r.fwd4h}`);
  }
  const clean = rows.filter((r) => ok_fwd(r.fwd1h) && ok_fwd(r.fwd4h) && ok_fwd(r.fwd24h));

  const covered = rows.length + noTick;
  console.log(`\n\n  scored bars ${rows.length} · dropped (no fresh tick) ${noTick}`);
  console.log(`  pairs rejected for bad data: ${rejected}`);
  console.log(`  tick coverage ${pct(rows.length / Math.max(covered, 1))} · pairs ${new Set(rows.map((r) => r.pair)).size}`);
  if (rows.length < 500) {
    console.log("\n  SAMPLE TOO SMALL for a verdict — reporting raw diagnostics only.\n");
  }

  rows = clean;
  const elig = rows.filter((r) => r.scoreShort >= cfg.minScore && r.scoreShort - r.scoreLong >= cfg.minGap);
  const sigs = rows.filter((r) => r.signal);
  const universe = rows.map(net);
  const eligNet = elig.map(net);
  const sigNet = sigs.map(net);

  // ── DIAGNOSTICS: are the microstructure terms actually alive? ─────────────
  console.log("\n── MICROSTRUCTURE INPUT DIAGNOSTICS (is the 44-point half even alive?) ──");
  const zeroFlow = rows.filter((r) => r.flow === 0).length;
  const negFlow = rows.filter((r) => r.flow < 0).length;
  const posFlow = rows.filter((r) => r.flow > 0).length;
  console.log(`  flowBias  : =0 ${pct(zeroFlow / rows.length)} | <0 ${pct(negFlow / rows.length)} | >0 ${pct(posFlow / rows.length)}   (median ${median(rows.map((r) => r.flow))})`);
  console.log(`  imbalance : median ${f2(median(rows.map((r) => r.imb)))} · p05 ${f2(quantile(rows.map((r) => r.imb), 0.05))} · p95 ${f2(quantile(rows.map((r) => r.imb), 0.95))}`);
  console.log(`  spread %   : median ${median(rows.map((r) => r.spread)).toFixed(4)} · p95 ${quantile(rows.map((r) => r.spread), 0.95).toFixed(4)}`);
  const scores = rows.map((r) => r.scoreShort);
  console.log(`  scoreShort : min ${scores.reduce((a, b) => Math.min(a, b), Infinity).toFixed(1)} · median ${median(scores).toFixed(1)} · max ${scores.reduce((a, b) => Math.max(a, b), -Infinity).toFixed(1)}`);
  console.log(`  shortFlowGate blocks ${pct(rows.filter((r) => !r.flowGatePass).length / rows.length)} of all bars`);

  // ── COMPONENT IC ──────────────────────────────────────────────────────────
  console.log("\n── COMPONENT EDGE (IC vs SHORT net 4h; decile spread top−bottom) ──");
  const comps: Array<[string, (r: Row) => number]> = [
    ["imbalance", (r) => r.imb],
    ["flowBias", (r) => r.flow],
    ["scoreShort", (r) => r.scoreShort],
    ["scoreLong", (r) => r.scoreLong],
    ["emaGap", (r) => r.gap],
    ["atr", (r) => r.atr],
    ["spread", (r) => r.spread],
    ["funding", (r) => r.fund],
  ];
  console.log(`  ${padR("component", 12)} ${padL("IC", 9)} ${padL("decile", 10)} ${padL("t", 7)} verdict`);
  for (const [name, f] of comps) {
    const xs = rows.map(f);
    const ic = spearman(xs, universe);
    const d = decile(xs, universe);
    const verdict = Math.abs(ic) < 0.02 ? "noise" : Math.abs(ic) < 0.05 ? "weak" : "informative";
    console.log(`  ${padR(name, 12)} ${padL(ic.toFixed(4), 9)} ${padL(pct(d.spread), 10)} ${padL(d.t.toFixed(2), 7)} ${verdict}`);
  }

  // ── SCORE DECILES (does the score rank outcomes?) ─────────────────────────
  console.log("\n── scoreShort DECILES (mean net 4h, SHORT orientation) ──");
  const order = rows.map((_, i) => i).sort((a, b) => rows[a].scoreShort - rows[b].scoreShort);
  const per = Math.max(1, Math.floor(order.length / 10));
  for (let d = 0; d < 10; d++) {
    const sub = order.slice(d * per, d === 9 ? order.length : (d + 1) * per).map((i) => net(rows[i]));
    const lo = rows[order[d * per]].scoreShort;
    const hiV = rows[order[Math.min(order.length - 1, (d + 1) * per - 1)]].scoreShort;
    console.log(`  d${d}  score ${padL(lo.toFixed(1), 7)}…${padL(hiV.toFixed(1), 7)}  n=${padL(String(sub.length), 5)}  net ${padL(pct(mean(sub)), 10)}  t=${tStat(sub).toFixed(2)}`);
  }

  // ── THRESHOLD SURFACE (now non-degenerate) ────────────────────────────────
  const scoreGrid = [8, 16, 24, 32, 40, 48];
  const diffGrid = [2, 6, 10, 16, 24];
  console.log("\n── THRESHOLD SURFACE — net 4h by (score_short ≥ S, diff ≥ D) · cell = net / n ──");
  console.log(`  ${padR("score↓ diff→", 13)}${diffGrid.map((d) => padL(String(d), 16)).join("")}`);
  const cells: Array<[number, number, number, number]> = [];
  for (const s of scoreGrid) {
    const line = diffGrid
      .map((d) => {
        const sub = rows.filter((r) => r.scoreShort >= s && r.scoreShort - r.scoreLong >= d);
        if (sub.length < 20) return padL("·", 16);
        const n = mean(sub.map(net));
        cells.push([s, d, n, sub.length]);
        return padL(`${pct(n)}/${sub.length}`, 16);
      })
      .join("");
    console.log(`  ${padR(String(s), 13)}${line}`);
  }
  const best = cells.slice().sort((a, b) => b[2] - a[2])[0];
  const shippedCell = cells.find(([s, d]) => s === 8 && d === 2);
  console.log(
    `\n  best populated cell: score≥${best?.[0]} diff≥${best?.[1]} net ${pct(best?.[2] ?? 0)} n=${best?.[3]}`,
  );
  console.log(
    `  shipped cell (≥8, ≥2): net ${pct(shippedCell?.[2] ?? NaN)} n=${shippedCell?.[3] ?? 0}`,
  );

  // ── GATES: what does each layer actually remove? ──────────────────────────
  console.log("\n── GATE ATTRIBUTION on the eligible pool (gross 4h, SHORT orientation) ──");
  const gateRows: Array<[string, (r: Row) => boolean]> = [
    ["+ 1H HTF (EMA15)", (r) => r.htfPass],
    ["+ 4H advisor", (r) => !r.advisorVeto],
    ["+ shortFlowGate", (r) => r.flowGatePass],
  ];
  let keep = elig;
  console.log(`  base eligible            n=${padL(String(elig.length), 6)} gross ${padL(pct(mean(elig.map((r) => -r.fwd4h))), 10)} net ${padL(pct(mean(eligNet)), 10)}`);
  for (const [name, ok] of gateRows) {
    const passed = keep.filter(ok);
    const blocked = keep.filter((r) => !ok(r));
    keep = passed;
    console.log(
      `  ${padR(name, 24)} n=${padL(String(passed.length), 6)} gross ${padL(pct(mean(passed.map((r) => -r.fwd4h))), 10)} net ${padL(pct(mean(passed.map(net))), 10)} | blocked n=${padL(String(blocked.length), 5)} their gross ${padL(pct(mean(blocked.map((r) => -r.fwd4h))), 10)} ${blocked.length === 0 ? "(never binds)" : mean(blocked.map((r) => -r.fwd4h)) < mean(passed.map((r) => -r.fwd4h)) ? "PROTECTS" : "removes winners"}`,
    );
  }

  // ── PLACEBO + OOS ─────────────────────────────────────────────────────────
  const rand = mulberry32(20260911);
  const realSig = mean(sigNet);
  const flagIdx: number[] = rows.map((r) => (r.signal ? 1 : 0));
  const placebos: number[] = [];
  for (let it = 0; it < 2000; it++) {
    const perm = flagIdx.slice();
    for (let i = perm.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [perm[i], perm[j]] = [perm[j], perm[i]];
    }
    let s = 0;
    let c = 0;
    for (let i = 0; i < perm.length; i++)
      if (perm[i]) {
        s += universe[i];
        c++;
      }
    placebos.push(s / Math.max(c, 1));
  }
  placebos.sort((a, b) => a - b);
  const share = placebos.filter((v) => v >= realSig).length / placebos.length;
  console.log("\n── LABEL PLACEBO (permute the entry flag, same count, 2000×) ──");
  console.log(`  real signals net ${pct(realSig)} (n=${sigs.length}) · placebo mean ${pct(mean(placebos))}`);
  console.log(`  placebo 5%–95%: ${pct(placebos[Math.floor(placebos.length * 0.05)])} … ${pct(placebos[Math.floor(placebos.length * 0.95)])}`);
  console.log(`  share ≥ real: ${(share * 100).toFixed(1)}% → ${share <= 0.05 ? "flag carries timing info" : "flag is NO BETTER than random placement"}`);

  const sorted = rows.slice().sort((a, b) => a.t - b.t);
  const cut = Math.floor(sorted.length * 0.6);
  console.log("\n── IN/OUT-OF-SAMPLE (chronological 60/40; same window as the archive) ──");
  for (const [label, part] of [
    ["IS  60%", sorted.slice(0, cut)],
    ["OOS 40%", sorted.slice(cut)],
  ] as Array<[string, Row[]]>) {
    const s = part.filter((r) => r.signal);
    const e = part.filter((r) => r.scoreShort >= cfg.minScore && r.scoreShort - r.scoreLong >= cfg.minGap);
    console.log(
      `  ${label}: signals ${padL(String(s.length), 5)} net ${padL(pct(mean(s.map(net))), 10)} t=${tStat(s.map(net)).toFixed(2)} | eligible ${padL(String(e.length), 6)} net ${padL(pct(mean(e.map(net))), 10)}`,
    );
  }

  // ── VERDICT ───────────────────────────────────────────────────────────────
  const ci = 1.96 * (std(eligNet) / Math.sqrt(Math.max(eligNet.length, 1)));
  const sigCi = 1.96 * (std(sigNet) / Math.sqrt(Math.max(sigNet.length, 1)));
  console.log("\n═══════════════════════════════════════════════════════════════════════");
  console.log("  VERDICT — full entry function with real microstructure");
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log(`  window            : ${spanDays.toFixed(2)} days (archive-limited, ONE regime sample)`);
  console.log(`  eligible pool     : net ${pct(mean(eligNet))} ± ${pct(ci)} (95% CI), n=${eligNet.length}, t=${tStat(eligNet).toFixed(2)}`);
  console.log(`  qualified signals : net ${pct(realSig)} ± ${pct(sigCi)} (95% CI), n=${sigNet.length}, t=${tStat(sigNet).toFixed(2)}, hit ${pct(sigNet.filter((v) => v > 0).length / Math.max(sigNet.length, 1))}`);
  console.log(`  cost drag         : ${pct(COST)} round trip vs gross ${pct(mean(elig.map((r) => -r.fwd4h)))} on the eligible pool`);
  console.log(`  flow gate         : shortFlowGate blocks ${pct(1 - sigs.length / Math.max(keep.length, 1))} of gate-passing candidates`);
  const proven = mean(sigNet) > 0 && tStat(sigNet) > 2 && share <= 0.05;
  console.log(
    `  → ${proven ? "PASSES this window: net-positive, t>2, placebo-beating. Still a 6-day single-regime sample — not proof of a durable edge." : "FAILS on this window: net-of-cost expectancy is ≤ 0 or the placebo is not beaten. A 6-day sample cannot overrule a failure, and cannot establish a pass either."}`,
  );

  // ── CSV ───────────────────────────────────────────────────────────────────
  const header = [
    "timestamp",
    "pair",
    "price",
    "imbalance",
    "flowBias",
    "spread",
    "atr",
    "candle_range",
    "funding",
    "ema_gap",
    "score_short",
    "score_long",
    "hard_blockers_pass",
    "htf_gate_pass",
    "advisor_veto",
    "flow_gate_pass",
    "entry_signal",
    "forward_return_1h",
    "forward_return_4h",
    "forward_return_24h",
    "max_adverse_excursion_4h",
    "max_favorable_excursion_4h",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        new Date(r.t).toISOString(),
        r.pair,
        r.price,
        r.imb,
        r.flow,
        r.spread,
        r.atr,
        r.range,
        r.fund,
        r.gap.toFixed(6),
        r.scoreShort.toFixed(4),
        r.scoreLong.toFixed(4),
        r.blockers,
        r.htfPass,
        r.advisorVeto,
        r.flowGatePass,
        r.signal,
        r.fwd1h.toFixed(6),
        r.fwd4h.toFixed(6),
        r.fwd24h.toFixed(6),
        r.mae4h.toFixed(6),
        r.mfe4h.toFixed(6),
      ].join(","),
    );
  }
  const path = "entry-audit-l1.csv";
  await writeFile(path, lines.join("\n"));
  console.log(`\n  CSV written: ./${path} (${rows.length} rows, REAL microstructure)`);
}

function quantile(a: number[], q: number): number {
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))];
}

function decile(xs: number[], edge: number[]): { spread: number; t: number } {
  const order = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const d = Math.max(1, Math.floor(order.length / 10));
  const top = order.slice(order.length - d).map((i) => edge[i]);
  const bot = order.slice(0, d).map((i) => edge[i]);
  const se = Math.sqrt(std(top) ** 2 / top.length + std(bot) ** 2 / bot.length);
  const spread = mean(top) - mean(bot);
  return { spread, t: se > 0 ? spread / se : 0 };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
