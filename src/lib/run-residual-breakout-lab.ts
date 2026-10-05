/** `bun run lab:residual` — DISK ONLY. See RESIDUAL_BREAKOUT_PLAN.md.
 * Reads local config/L1/klines; writes only the named report. Never calls Convex or exchange.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import type { L1Page, L1Tick } from "./l1-archive";
import { buildSeries, l1At } from "./lab-replay";
import { computeLayer2Signal, resolvePaperConfig, resolveFundingRate, streakVetoBlocks, wilderRsi } from "./layer2-signal";
import { volFloorBlocks } from "./vol-floor";
import { computeAtrPct } from "./mexc/indicators";
import { h4GateBlocks, h4ShadowFromKlines, extAtrApprox, rsi7FromCloses, computeUbi, ubiGateBlocks } from "./h4-shadow";
import { ltf5mGateBlocks } from "./ltf5m";
import { chopGateVerdict } from "./chop-gate";
import { btcRegimeFromKlines, padFormingBar, btcRegimeBlocks, btcRegimeDownBlocks, emaSeeded } from "./btc-regime";
import { evaluateAdvisor, type AdvisorPairState } from "./htf-advisor";
import { sessionOf } from "./trade-context";
import type { Kline } from "./types";
import { COSTS } from "./costs";
import { RESIDUAL_SPEC, buildBreakoutPaths, breakoutSide, type Side } from "./residual-breakout";
import { PORTFOLIO_SPEC, priceCandidate, replay, matchedControls, promotion, serializeReplay, type Candidate } from "./residual-lab-replay";

const DAY = 86_400_000;
const asKlines = (bars: CachedKline[]): Kline[] => bars.map((b) => ({ ...b, quoteVolume: 0, trades: 0, isClosed: true }));
function closedAt(bars: CachedKline[], time: number, limit = 400): CachedKline[] {
  let lo = 0, hi = bars.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (bars[mid].closeTime <= time) lo = mid + 1; else hi = mid; }
  return bars.slice(Math.max(0, lo - limit), lo);
}
export function readDiskTicks(dir: string): L1Tick[] {
  if (!fs.existsSync(dir)) throw new Error(`Missing disk L1 archive: ${dir}`);
  const files = fs.readdirSync(dir).filter((f) => /^p\d{3}\.json$/.test(f)).sort();
  if (!files.length) throw new Error(`Empty disk L1 archive: ${dir}`);
  const merged = new Map<number, L1Tick>();
  for (let i = 0; i < files.length; i++) {
    if (files[i] !== `p${String(i).padStart(3, "0")}.json`) throw new Error("Noncontiguous L1 archive pages");
    const page = JSON.parse(fs.readFileSync(path.join(dir, files[i]), "utf8")) as L1Page;
    if (!Array.isArray(page.rows) || page.count !== page.rows.length) throw new Error(`Invalid L1 page ${files[i]}`);
    for (const row of page.rows) { if (!Number.isFinite(row[0]) || !Array.isArray(row[1])) throw new Error(`Invalid L1 tick in ${files[i]}`); merged.set(row[0], row); }
  }
  return [...merged.values()].sort((a, b) => a[0] - b[0]);
}

export async function main(args = process.argv.slice(2)) {
  const allowed = new Set(["pairs", "start", "end", "out", "draws", "seed", "max-open"]);
  const options = new Map<string, string>();
  for (const a of args) {
    const match = /^--([^=]+)=(.+)$/.exec(a);
    if (!match || !allowed.has(match[1])) throw new Error(`Unknown argument ${a}; use --pairs=SOL,ETH --start=ISO --end=ISO --draws=500 --seed=7 --max-open=0 --out=path`);
    options.set(match[1], match[2]);
  }
  const integer = (name: string, fallback: number, min: number) => {
    const n = Number(options.get(name) ?? fallback);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}`); return n;
  };
  const draws = integer("draws", 500, 1), seed = integer("seed", 7, 0);
  const root = process.cwd(), lab = path.join(root, "data/lab"), configFile = path.join(lab, "2sided-config.json");
  if (!fs.existsSync(configFile)) throw new Error(`Missing disk config: ${configFile}`);
  const configText = fs.readFileSync(configFile, "utf8"), stored = JSON.parse(configText) as Record<string, unknown>;
  const cfg = resolvePaperConfig(stored);
  if (cfg.bookWeight !== 22 || cfg.flowWeight !== 22) throw new Error("Disk baseline is not 22/22; provide the correct local snapshot (lab will not modify it)");
  const spec = { ...PORTFOLIO_SPEC, stopLossPct: cfg.stopLossPct, riskPct: cfg.riskPct, maxOpen: integer("max-open", 0, 0) };
  if (!(spec.stopLossPct > 0)) throw new Error("Invalid stop distance");
  const ticks = readDiskTicks(path.join(lab, "2sided-l1"));
  if (!ticks.length) throw new Error("No disk ticks");
  const start = options.has("start") ? Date.parse(options.get("start")!) : Math.ceil(ticks[0][0] / DAY) * DAY;
  const end = options.has("end") ? Date.parse(options.get("end")!) : Math.floor(ticks[ticks.length - 1][0] / DAY) * DAY;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start % DAY || end % DAY || start < ticks[0][0] || end > ticks[ticks.length - 1][0]) throw new Error("Window must be UTC-midnight boundaries inside disk L1 coverage, with end > start");
  const split = start + Math.floor((end - start) / DAY * 2 / 3) * DAY;
  const embargo = spec.horizonBars * 900_000;
  if (split - start <= embargo) throw new Error("Window too short for chronological split and 48h purge");
  const series = buildSeries(ticks);
  const pairs = options.has("pairs") ? [...new Set(options.get("pairs")!.split(","))].sort() : [...series.keys()].filter((p) => p !== "BTC").sort();
  if (pairs.some((p) => !series.has(p) || !/^[A-Z0-9]+$/.test(p))) throw new Error("Unknown or invalid --pairs value");
  const inputHashes: Record<string, string> = {};
  const hashFile = (file: string) => { inputHashes[path.relative(root, file)] = createHash("sha256").update(fs.readFileSync(file)).digest("hex"); };
  hashFile(configFile);
  for (const f of fs.readdirSync(path.join(lab, "2sided-l1")).filter((f) => /^p\d{3}\.json$/.test(f))) hashFile(path.join(lab, "2sided-l1", f));
  const data = new Map<string, CachedKline[]>();
  async function barsFor(pair: string, tf: string) {
    const key = `${pair}-${tf}`;
    if (!data.has(key)) {
      const file = path.join(root, "data/klines", `${key}.json`);
      if (fs.existsSync(file)) hashFile(file);
      const bars = await getCachedKlines(pair, tf, { localOnly: true, readOnly: true });
      if (bars.some((b, i) => !Number.isFinite(b.openTime) || (i > 0 && b.openTime <= bars[i - 1].openTime))) throw new Error(`Unsorted/duplicate klines: ${key}`);
      const tfMs = tf === "15m" ? 900_000 : tf === "5m" ? 300_000 : tf === "1h" ? 3_600_000 : 14_400_000;
      data.set(key, bars.filter((b) => b.closeTime >= start - 420 * tfMs && b.closeTime <= end));
    }
    return data.get(key)!;
  }
  const btc15 = await barsFor("BTC", "15m"), btc4 = await barsFor("BTC", "4h");
  await barsFor("BTC", "1h");
  if (btc15.length < 118) throw new Error("Insufficient disk BTC 15m bars");
  for (const pair of pairs) { await barsFor(pair, "15m"); await barsFor(pair, "4h"); await barsFor(pair, cfg.htfTf === "1h" ? "1h" : "4h"); await barsFor(pair, "5m"); if (stored.advisor1hEnabled) await barsFor(pair, "1h"); }
  const advisorCache = new Map<string, AdvisorPairState | undefined>();
  const advisorAt = (pair: string, tf: "4h" | "1h", time: number) => {
    const bars = closedAt(data.get(`${pair}-${tf}`) ?? [], time);
    const key = `${pair}-${tf}-${bars.length ? bars[bars.length - 1].openTime : "missing"}`;
    if (!advisorCache.has(key)) {
      const advisorCfg = tf === "4h" ? cfg : { ...cfg,
        advisorStochRsiRsiPeriod: Number(stored.advisor1hStochRsiRsiPeriod ?? cfg.advisorStochRsiRsiPeriod),
        advisorStochRsiStochPeriod: Number(stored.advisor1hStochRsiStochPeriod ?? cfg.advisorStochRsiStochPeriod),
        advisorDivergenceAgeBars: Number(stored.advisor1hDivergenceAgeBars ?? cfg.advisorDivergenceAgeBars) };
      advisorCache.set(key, evaluateAdvisor(asKlines(bars), advisorCfg));
    }
    return advisorCache.get(key);
  };
  const ubiSeries = pairs.map((p) => { const bars = data.get(`${p}-15m`)!; return { closeTimes: bars.map((b) => b.closeTime), ema50: emaSeeded(bars.map((b) => b.close), 50) }; });
  const ubiCache = new Map<number, ReturnType<typeof computeUbi>>();
  const btcRegimes = new Map<number, ReturnType<typeof btcRegimeFromKlines>>();
  const candidateSets: Record<string, Candidate[]> = { shipped: [], residual: [], raw: [], pool: [] };
  const diagnostics = { scored: 0, staleL1: 0, invalidL1: 0, incompleteOutcome: 0, purged: 0, missingFiles: [] as string[], unavailable: {} as Record<string, number> };
  for (const pair of pairs) {
    if (cfg.blocklist.includes(pair)) continue;
    const bars = data.get(`${pair}-15m`)!;
    for (const tf of ["15m", "4h", "5m", "1h"]) if (!(data.get(`${pair}-${tf}`)?.length)) diagnostics.missingFiles.push(`${pair}-${tf}`);
    const paths = buildBreakoutPaths(bars, btc15);
    for (const [reason, n] of Object.entries(paths.unavailable)) diagnostics.unavailable[reason] = (diagnostics.unavailable[reason] ?? 0) + n;
    for (let i = 60; i < bars.length; i++) {
      const bar = bars[i], time = bar.closeTime;
      if (time < start || time >= end) continue;
      if ((time < split && time + embargo > split) || time + embargo > end) { diagnostics.purged++; continue; }
      const m = l1At(series.get(pair)!, time);
      if (!m) { diagnostics.staleL1++; continue; }
      if (m.slice(1, 7).some((v) => typeof v !== "number" || !Number.isFinite(v))) { diagnostics.invalidL1++; continue; }
      const window = bars.slice(Math.max(0, i - 399), i + 1), closes = window.map((b) => b.close), atr15 = computeAtrPct(window, 14);
      const funding = resolveFundingRate(m[7], m[8] === 1);
      const shipped = computeLayer2Signal(closes, m[1], m[2], funding, m[4], atr15, m[5], m[3], m[6], cfg);
      const rsi7 = wilderRsi(closes, 7);
      const pullbackRsi = cfg.rsiPullbackMode === "veto" ? wilderRsi(closes, Math.max(2, cfg.rsiPullbackPeriod)) : null;
      const h4 = closedAt(data.get(`${pair}-4h`) ?? [], time), htf = closedAt(data.get(`${pair}-${cfg.htfTf === "1h" ? "1h" : "4h"}`) ?? [], time);
      if (!btcRegimes.has(time)) btcRegimes.set(time, btcRegimeFromKlines(padFormingBar(asKlines(closedAt(btc4, time)))));
      const regime = btcRegimes.get(time);
      if (cfg.ubiGateEnabled && !ubiCache.has(time)) ubiCache.set(time, computeUbi(ubiSeries, time));
      const allowed = (side: Side) => {
        // Replace score selection ONLY. Retain score-independent core blockers and side guards.
        const long = side === "LONG";
        if (shipped.blockers.length || (long ? shipped.longFundingBlocked : shipped.shortFundingBlocked) ||
          (long ? !cfg.allowLong : !cfg.allowShort) || streakVetoBlocks(closes, side)) return false;
        if ((long ? cfg.longTrendGate : cfg.shortTrendGate) && (long ? shipped.emaFast <= shipped.emaSlow : shipped.emaFast >= shipped.emaSlow)) return false;
        const stretch = shipped.emaFast > 0 ? (long ? bar.close - shipped.emaFast : shipped.emaFast - bar.close) / shipped.emaFast * 100 : 0;
        if (cfg.maxEmaStretchPct > 0 && stretch > cfg.maxEmaStretchPct) return false;
        if (long && cfg.rsiLongGuard && cfg.maxRsiLong > 0 && rsi7 != null && rsi7 > cfg.maxRsiLong) return false;
        if (pullbackRsi != null && (long ? pullbackRsi < cfg.rsiPullbackLongMin || pullbackRsi > cfg.rsiPullbackLongMax : pullbackRsi < cfg.rsiPullbackShortMin || pullbackRsi > cfg.rsiPullbackShortMax)) return false;
        if (volFloorBlocks(atr15, cfg, side).blocked) return false;
        const sessions = side === "LONG" ? cfg.longSessions : cfg.shortSessions;
        if (sessions.length && !sessions.includes(sessionOf(time))) return false;
        if (side === "SHORT" && cfg.shortFlowGate && m[2] >= 0) return false;
        if (h4GateBlocks({ h4: h4ShadowFromKlines(h4, time), extAtr: extAtrApprox(side, bar.close, shipped.emaSlow, m[4]), rsi7: rsi7FromCloses(closes), side, cfg })) return false;
        if (ltf5mGateBlocks({ closes5m: closedAt(data.get(`${pair}-5m`) ?? [], time).map((b) => b.close), side, cfg })) return false;
        if (ubiGateBlocks({ ubi: ubiCache.get(time) ?? null, side, cfg })) return false;
        // Engine parity: the downstream knobs live on the raw config row, not the typed StrategyConfig.
        // Side gate defaults ON (`!== false`, strategyEngine:1967); long-slope minimum is off at 0/undefined.
        const longSlopeMin = Number(stored.btcRegimeLongSlopeMin ?? 0);
        if (regime && ((stored.btcRegimeEnabled !== false && btcRegimeBlocks(regime.regime, side)) || (stored.btcRegimeDownBlock && btcRegimeDownBlocks(regime.regime)) ||
          (side === "LONG" && longSlopeMin > 0 && longSlopeMin > regime.slopePct))) return false;
        const period = side === "LONG" ? cfg.htfLongEma : cfg.htfShortEma;
        const htfCloses = htf.map((b) => b.close);
        const htfEma = cfg.htfTf === "1h" ? undefined : emaSeeded(htfCloses, period)[htfCloses.length - 1];
        // 1h uses the engine's 60-bar first-value EMA; 4h uses the deep SMA seed.
        let emaValue = htfEma;
        if (cfg.htfTf === "1h" && htf.length >= 20) { const cs = htfCloses.slice(-60); emaValue = cs[0]; for (const c of cs.slice(1)) emaValue = c * 2 / (period + 1) + emaValue * (1 - 2 / (period + 1)); }
        if ((side === "LONG" ? cfg.htfGateLong : cfg.htfGateShort) && emaValue != null && Number.isFinite(emaValue) && htf.length >= period + (cfg.htfTf === "1h" ? 0 : 65) &&
          (side === "LONG" ? htfCloses[htfCloses.length - 1] < emaValue : htfCloses[htfCloses.length - 1] > emaValue)) return false;
        if (chopGateVerdict(h4.map((b) => b.close), cfg, side).blocked) return false;
        for (const tf of ["4h", "1h"] as const) {
          if (tf === "4h" ? !cfg.advisorEnabled : !stored.advisor1hEnabled) continue;
          const mode = String(tf === "4h" ? cfg.advisorMode : stored.advisor1hMode ?? cfg.advisorMode);
          const threshold = Number(tf === "4h" ? (side === "LONG" ? cfg.advisorLongThreshold : cfg.advisorShortThreshold) : stored[side === "LONG" ? "advisor1hLongThreshold" : "advisor1hShortThreshold"] ?? (side === "LONG" ? cfg.advisorLongThreshold : cfg.advisorShortThreshold));
          for (const source of mode === "both" ? [pair, "BTC"] : [mode === "btc" ? "BTC" : pair]) {
            const verdict = advisorAt(source, tf, time)?.[side === "LONG" ? "long" : "short"];
            if (verdict?.status === "veto" && verdict.votes >= threshold) return false;
          }
        }
        return true;
      };
      diagnostics.scored++;
      const residual = breakoutSide(paths.residualPath, paths.residualReturns, i), raw = breakoutSide(paths.rawPath, paths.rawReturns, i);
      const fit = paths.fits[i], beta = fit.available ? fit.beta : null;
      for (const side of ["LONG", "SHORT"] as const) {
        if (!allowed(side)) continue;
        const candidate = priceCandidate(pair, side, bars, i, beta, spec);
        if (!candidate) { diagnostics.incompleteOutcome++; continue; }
        candidateSets.pool.push(candidate);
        if (shipped.side === side) candidateSets.shipped.push(candidate);
        if (residual === side) candidateSets.residual.push(candidate);
        if (raw === side) candidateSets.raw.push(candidate);
      }
    }
    console.log(`${pair}: scored; residual candidates total ${candidateSets.residual.length}`);
  }
  const arms = Object.fromEntries(["shipped", "residual", "raw"].map((name) => [name, replay(candidateSets[name], spec)]));
  const control = matchedControls(candidateSets.pool, arms.residual, spec, draws, seed);
  const periods = { IS: [start, split] as const, OOS: [split, end] as const };
  const comparisons: Record<string, unknown> = {};
  let clearsBoth = true;
  for (const [period, [lo, hi]] of Object.entries(periods)) {
    const half = Object.fromEntries(["shipped", "residual", "raw"].map((name) => [name, replay(candidateSets[name].filter((c) => c.entryTime >= lo && c.entryTime < hi), spec)]));
    const placebo = control.controls.map((r) => replay(r.trades.filter((c) => c.entryTime >= lo && c.entryTime < hi), spec));
    const complete = control.exactMatched && draws >= 500;
    const vsShipped = promotion(half.residual, half.shipped, placebo, lo, hi, complete);
    const vsRaw = promotion(half.residual, half.raw, placebo, lo, hi, complete);
    clearsBoth &&= vsShipped.pass && vsRaw.pass;
    comparisons[period] = { start: lo, end: hi, vsShipped, vsRaw, sides: Object.fromEntries((["LONG", "SHORT"] as const).map((side) => [side, Object.fromEntries(Object.entries(half).map(([name, r]) => [name, { n: r.trades.filter((c) => c.side === side).length, netR: r.trades.filter((c) => c.side === side).reduce((sum, c) => sum + c.r, 0) }]))])) };
  }
  const out = path.resolve(options.get("out") ?? path.join(lab, "residual-breakout.json"));
  // Do not let a report path overwrite source, snapshots, credentials or input caches.
  if (!out.startsWith(`${path.resolve(lab)}${path.sep}`) || path.extname(out) !== ".json" || inputHashes[path.relative(root, out)]) throw new Error("--out must be a new report JSON path under data/lab, not an input file");
  const report = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), diskOnly: true,
    spec: { signal: RESIDUAL_SPEC, portfolio: spec, costs: COSTS, lock: { startR: 1.5, stepR: 0.25, maxR: 6 }, draws, seed, config: cfg },
    provenance: { inputHashes, pairs, ticks: ticks.length, start, end, split, purgeMs: embargo, observedHistory: true }, diagnostics,
    candidates: Object.fromEntries(Object.entries(candidateSets).map(([name, cs]) => [name, cs.length])),
    arms: Object.fromEntries(Object.entries(arms).map(([name, r]) => [name, serializeReplay(r)])),
    randomControl: { requested: draws, matched: control.controls.length, attempts: control.attempts, exactMatched: control.exactMatched,
      summaries: control.controls.map((r) => ({ n: r.trades.length, netR: r.netR, rPerTrade: r.rPerTrade, maxDrawdownR: r.maxDrawdownR })) },
    comparisons, verdict: clearsBoth ? "HISTORICAL_SCREEN_PASS_REQUIRES_FRESH_FORWARD_CONFIRMATION" : "NOT_PROMOTED",
    limitations: ["Cached configuration is a historical snapshot, not a query of current production settings.", "Advisor/regime states reconstructed causally from bars, not archived cron decisions; no claim of exact live parity.", "Fixed 1R per entry at snapshot riskPct of starting equity; no compounding or leverage/margin liquidation simulation.", "Bar-close marked-to-market drawdown; intrabar portfolio troughs are not observable from OHLC.", "Same-day/side random controls are offline placebos; only exact admitted counts are accepted, shortfalls block promotion.", "Previously inspected historical data cannot establish fresh forward OOS performance; nothing auto-promotes.", "Missing optional gate data follows existing gate fail-open behavior and is reported."] };
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ out, verdict: report.verdict, candidates: report.candidates, matchedControls: report.randomControl.matched,
    arms: Object.fromEntries(Object.entries(arms).map(([name, r]) => [name, { n: r.trades.length, netR: r.netR, rPerTrade: r.rPerTrade, maxDrawdownR: r.maxDrawdownR }])) }, null, 2));
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch((e) => { console.error(e); process.exitCode = 1; });
