import fs from "node:fs";
import path from "node:path";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { computeNvctSeries, NVCT_DEFAULTS } from "./nvct";
import { computeFwmsSeries, FWMS_DEFAULTS } from "./fwms";
import { computeConfluenceSeries, type ConfluenceSignal } from "./confluence";
import {
  CONFLUENCE_GATE_IDS,
  confluenceGateStats,
  evaluateConfluenceGates,
  simulateConfluenceGateVariant,
  type ConfluenceGateConfig,
  type ConfluenceGateId,
  type ConfluenceGateTrade,
  type L1Snapshot,
  type UniverseBarSeries,
} from "./confluence-gates";
import { resolvePaperConfig } from "./layer2-signal";
import { emaSeeded } from "./proxy-signal";
import type { Kline } from "./mexc/types";
import type { FwmsPoint } from "./fwms";

const CONFIG_PATH = path.join(process.cwd(), "data", "lab", "2sided-config.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "confluence-advisor-gates.json");
const WINDOW_DAYS = 183;
const DEFAULT_L1_STALE_MS = 20 * 60_000;

type PairSeries = { ts: number[]; rows: L1Snapshot[] };
type Variant = { id: string; label: string; gates: ConfluenceGateId[] };
type PairInput = {
  coin: string;
  k15: Kline[];
  h4: Kline[];
  h1: Kline[];
  nvct: ReturnType<typeof computeNvctSeries>;
  fwms15: FwmsPoint[];
  fwms4: FwmsPoint[];
  signals: ConfluenceSignal[];
  l1: PairSeries;
};

type GateImpact = {
  gate: ConfluenceGateId;
  signals: number;
  blockedSignals: number;
  blockedTrades: number;
  blockedNetR: number;
  retainedTrades: number;
  retainedNetR: number;
  unavailableSignals: number;
  reasonCounts: Record<string, number>;
};

function loadLayer2Config(): ConfluenceGateConfig {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Record<string, any>;
  const resolved = resolvePaperConfig(raw);
  return {
    ...resolved,
    advisorMode: raw.advisorMode ?? "both",
    advisor1hMode: raw.advisor1hMode ?? raw.advisorMode ?? "both",
    advisor1hLongThreshold: raw.advisor1hLongThreshold ?? raw.advisorLongThreshold ?? 2,
    advisor1hShortThreshold: raw.advisor1hShortThreshold ?? raw.advisorShortThreshold ?? 1,
    advisor1hDivergenceAgeBars: raw.advisor1hDivergenceAgeBars ?? raw.advisorDivergenceAgeBars ?? 4,
    advisor1hMacdWeight: raw.advisor1hMacdWeight ?? raw.advisorMacdWeight ?? 1,
    advisor1hStochRsiRsiPeriod: raw.advisor1hStochRsiRsiPeriod ?? raw.advisorStochRsiRsiPeriod ?? 8,
    advisor1hStochRsiStochPeriod: raw.advisor1hStochRsiStochPeriod ?? raw.advisorStochRsiStochPeriod ?? 8,
    advisorSmartVolEnabled: raw.advisorSmartVolEnabled === true,
    advisorSmartVolWeight: raw.advisorSmartVolWeight ?? 0,
    advisorSmartVolFast: raw.advisorSmartVolFast ?? 12,
    advisorSmartVolSlow: raw.advisorSmartVolSlow ?? 26,
    advisorSmartVolSignal: raw.advisorSmartVolSignal ?? 9,
    advisor1hSmartVolWeight: raw.advisor1hSmartVolWeight ?? 0,
    advisorRsiDivEnabled: raw.advisorRsiDivEnabled === true,
    advisorRsiDivWeight: raw.advisorRsiDivWeight ?? 0,
    advisorRsiDivFast: raw.advisorRsiDivFast ?? 5,
    advisorRsiDivSlow: raw.advisorRsiDivSlow ?? 14,
    advisorRsiDivSource: raw.advisorRsiDivSource ?? "open",
    advisor1hRsiDivWeight: raw.advisor1hRsiDivWeight ?? 0,
    btcRegimeEnabled: raw.btcRegimeEnabled !== false,
    btcRegimeDownBlock: raw.btcRegimeDownBlock === true,
    btcRegimeLongSlopeMin: raw.btcRegimeLongSlopeMin ?? 0,
    htfTf: raw.htfTf === "1h" ? "1h" : "4h",
  } as ConfluenceGateConfig;
}

function loadL1Archive(): Map<string, PairSeries> {
  const out = new Map<string, PairSeries>();
  const dir = path.join(process.cwd(), "data", "lab", "2sided-l1");
  if (!fs.existsSync(dir)) return out;
  for (const file of fs.readdirSync(dir).filter((f) => /^p\d+\.json$/.test(f)).sort()) {
    const page = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as {
      rows?: Array<[number, Array<[string, number, number, number, number, number, number, number, number]>]>;
    };
    for (const [ts, rows] of page.rows ?? []) {
      for (const row of rows) {
        const [coin, imbalance, flowBias, spreadPct, atrPct, candleRangePct, vol24h, fundingRate, fundingValid] = row;
        const series = out.get(coin) ?? { ts: [], rows: [] };
        series.ts.push(ts);
        series.rows.push({ imbalance, flowBias, spreadPct, atrPct, candleRangePct, vol24h, fundingRate, fundingValid });
        out.set(coin, series);
      }
    }
  }
  for (const series of out.values()) {
    const rows = series.ts.map((ts, i) => ({ ts, row: series.rows[i]! })).sort((a, b) => a.ts - b.ts);
    series.ts = rows.map((r) => r.ts);
    series.rows = rows.map((r) => r.row);
  }
  return out;
}

function l1At(series: PairSeries | undefined, at: number): L1Snapshot | null {
  if (!series || series.ts.length === 0) return null;
  let lo = 0;
  let hi = series.ts.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series.ts[mid]! <= at) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best < 0 || at - series.ts[best]! > DEFAULT_L1_STALE_MS) return null;
  return series.rows[best]!;
}

function barCloseTime(k: Kline): number {
  return k.closeTime;
}

function ema50Series(bars: readonly Kline[]): number[] {
  return emaSeeded(bars.map((k) => k.close), 50);
}

async function loadPair(coin: string, endMs: number): Promise<PairInput | null> {
  const [k15, h4, h1] = await Promise.all([
    getCachedKlines(coin, "15m", { localOnly: true, readOnly: true, endMs }),
    getCachedKlines(coin, "4h", { localOnly: true, readOnly: true, endMs }),
    getCachedKlines(coin, "1h", { localOnly: true, readOnly: true, endMs }),
  ]);
  if (k15.length < 400 || h4.length < 200 || h1.length < 120) return null;
  const nvct = computeNvctSeries(k15, NVCT_DEFAULTS);
  const fwms15 = computeFwmsSeries(k15, FWMS_DEFAULTS);
  const fwms4 = computeFwmsSeries(h4, FWMS_DEFAULTS);
  const signals = computeConfluenceSeries(k15, nvct, fwms15, fwms4).filter((s): s is ConfluenceSignal => s != null);
  return { coin, k15, h4, h1, nvct, fwms15, fwms4, signals, l1: { ts: [], rows: [] } };
}

function makeVariants(): Variant[] {
  const variants: Variant[] = [{ id: "raw", label: "Raw confluence (baseline)", gates: [] }];
  for (const gate of CONFLUENCE_GATE_IDS) variants.push({ id: gate, label: gate, gates: [gate] });
  variants.push({ id: "all_advisors", label: "All advisor gates", gates: ["advisor_4h_pair", "advisor_4h_btc", "advisor_1h_pair", "advisor_1h_btc"] });
  variants.push({ id: "all_entry_gates", label: "All non-advisor entry gates", gates: CONFLUENCE_GATE_IDS.filter((g) => !g.startsWith("advisor_")) });
  variants.push({ id: "combined", label: "All advisors + gates", gates: [...CONFLUENCE_GATE_IDS] });
  return variants;
}

function mergeReasons(map: Record<string, number>, reason: string) {
  const key = reason.replace(/\d+(?:\.\d+)?/g, "N").slice(0, 180);
  map[key] = (map[key] ?? 0) + 1;
}

function impactFor(input: PairInput, cfg: ConfluenceGateConfig, universe: UniverseBarSeries[]): GateImpact[] {
  const impacts = new Map<ConfluenceGateId, GateImpact>();
  for (const gate of CONFLUENCE_GATE_IDS) impacts.set(gate, { gate, signals: 0, blockedSignals: 0, blockedTrades: 0, blockedNetR: 0, retainedTrades: 0, retainedNetR: 0, unavailableSignals: 0, reasonCounts: {} });
  const raw = simulateConfluenceGateVariant({ signals: input.signals, k15: input.k15, fwms: input.fwms15, context: { coin: input.coin, k15: input.k15, h4: input.h4, h1: input.h1, btcH4: [], l1: l1At(input.l1, input.k15[0]!.closeTime) }, cfg, enabled: new Set(), requireAvailable: false });
  const rawTrades = new Set(raw.trades.map((t) => `${t.signal.anchorOpenTime}:${t.signal.pattern}:${t.signal.direction}`));
  for (const signal of input.signals) {
    if (!signal.tradeEligible || signal.direction === "none") continue;
    const context = {
      coin: input.coin,
      k15: input.k15,
      h4: input.h4,
      h1: input.h1,
      btcH4: [],
      l1: l1At(input.l1, signal.anchorCloseTime),
      universe,
    };
    const evaluation = evaluateConfluenceGates({ signal, context, cfg, enabled: new Set(CONFLUENCE_GATE_IDS) });
    for (const gate of CONFLUENCE_GATE_IDS) {
      const row = impacts.get(gate)!;
      row.signals++;
      const d = evaluation.decisions[gate];
      if (d.state === "unavailable") row.unavailableSignals++;
      if (d.state === "block") {
        row.blockedSignals++;
        mergeReasons(row.reasonCounts, d.reason);
        const key = `${signal.anchorOpenTime}:${signal.pattern}:${signal.direction}`;
        if (rawTrades.has(key)) {
          const trade = raw.trades.find((t) => `${t.signal.anchorOpenTime}:${t.signal.pattern}:${t.signal.direction}` === key)!;
          row.blockedTrades++;
          row.blockedNetR += trade.netR;
        }
      }
    }
  }
  const rawNet = raw.trades.reduce((sum, t) => sum + t.netR, 0);
  for (const row of impacts.values()) {
    row.retainedTrades = raw.trades.length - row.blockedTrades;
    row.retainedNetR = rawNet - row.blockedNetR;
  }
  return [...impacts.values()];
}

async function main() {
  const cfg = loadLayer2Config();
  const l1 = loadL1Archive();
  const endMs = Date.now();
  const startMs = endMs - WINDOW_DAYS * 86_400_000;
  const loaded = (await Promise.all(SEP11_25_SNAPSHOT.map((coin) => loadPair(coin, endMs)))).filter((x): x is PairInput => x != null);
  const btc = await getCachedKlines("BTC", "15m", { localOnly: true, readOnly: true, endMs });
  const btcH4 = await getCachedKlines("BTC", "4h", { localOnly: true, readOnly: true, endMs });
  const btcH1 = await getCachedKlines("BTC", "1h", { localOnly: true, readOnly: true, endMs });
  const universeSeries = loaded.map((p) => ({ closeTimes: p.k15.map(barCloseTime), ema50: ema50Series(p.k15), closes: p.k15.map((k) => k.close) }));
  const variants = makeVariants();
  const results: Record<string, { stats: ReturnType<typeof confluenceGateStats>; trades: ConfluenceGateTrade[] }> = {};
  const impacts: GateImpact[] = [];
  for (const pair of loaded) {
    pair.l1 = l1.get(pair.coin) ?? { ts: [], rows: [] };
    impacts.push(...impactFor(pair, cfg, universeSeries));
    const context = { coin: pair.coin, k15: pair.k15, h4: pair.h4, h1: pair.h1, btcH4, btcH1, universe: universeSeries };
    for (const variant of variants) {
      const run = simulateConfluenceGateVariant({ signals: pair.signals, k15: pair.k15, fwms: pair.fwms15, context: { ...context, l1: l1At(pair.l1, pair.k15[0]!.closeTime) }, cfg, enabled: new Set(variant.gates), requireAvailable: false });
      const bucket = results[variant.id] ?? { stats: confluenceGateStats([]), trades: [] };
      bucket.trades.push(...run.trades);
      bucket.stats = confluenceGateStats(bucket.trades);
      results[variant.id] = bucket;
    }
  }
  // Re-run combined variants with the correct per-anchor L1 snapshot and the
  // shared BTC/universe context. The first pass above intentionally remains
  // cheap and deterministic; this pass is the actual book replay.
  for (const variant of variants) {
    const trades: ConfluenceGateTrade[] = [];
    for (const pair of loaded) {
      const context = { coin: pair.coin, k15: pair.k15, h4: pair.h4, h1: pair.h1, btcH4, btcH1, universe: universeSeries, l1: l1At(pair.l1, pair.k15[0]!.closeTime) };
      const run = simulateConfluenceGateVariant({ signals: pair.signals, k15: pair.k15, fwms: pair.fwms15, context, cfg, enabled: new Set(variant.gates), requireAvailable: false });
      trades.push(...run.trades);
    }
    results[variant.id] = { trades, stats: confluenceGateStats(trades) };
  }
  const aggregateImpacts = new Map<ConfluenceGateId, GateImpact>();
  for (const row of impacts) {
    const out = aggregateImpacts.get(row.gate) ?? { ...row, signals: 0, blockedSignals: 0, blockedTrades: 0, blockedNetR: 0, retainedTrades: 0, retainedNetR: 0, unavailableSignals: 0, reasonCounts: {} };
    for (const key of ["signals", "blockedSignals", "blockedTrades", "unavailableSignals"] as const) out[key] += row[key];
    out.blockedNetR += row.blockedNetR;
    out.retainedNetR += row.retainedNetR;
    for (const [reason, count] of Object.entries(row.reasonCounts)) mergeReasons(out.reasonCounts, `${reason} [${count}]`);
    aggregateImpacts.set(row.gate, out);
  }
  const report = {
    generatedAt: new Date().toISOString(),
    mode: "offline-local-cache",
    source: "data/klines + data/lab/2sided-l1",
    window: { days: WINDOW_DAYS, from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString() },
    config: { advisorMode: cfg.advisorMode, advisor1hMode: cfg.advisor1hMode, emaFast: cfg.emaFast, emaSlow: cfg.emaSlow, btcRegimeEnabled: cfg.btcRegimeEnabled, btcRegimeDownBlock: cfg.btcRegimeDownBlock, btcRegimeLongSlopeMin: cfg.btcRegimeLongSlopeMin, ubiGateEnabled: cfg.ubiGateEnabled, chopGateEnabled: cfg.chopGateEnabled },
    universe: { requested: SEP11_25_SNAPSHOT.length, completed: loaded.length, btc15m: btc.length, btc4h: btcH4.length, btc1h: btcH1.length },
    dataCoverage: { l1Ticks: [...l1.values()].reduce((n, s) => n + s.ts.length, 0), l1Pairs: l1.size, note: "L1 gates fail open when no snapshot is within 20 minutes of the closed anchor." },
    variants: Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { ...result.stats, trades: undefined }])),
    gateImpacts: [...aggregateImpacts.values()].sort((a, b) => b.blockedNetR - a.blockedNetR),
    perPair: loaded.map((pair) => ({ coin: pair.coin, signals: pair.signals.length, k15: pair.k15.length, h4: pair.h4.length, h1: pair.h1.length })),
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
