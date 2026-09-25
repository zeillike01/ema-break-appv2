/**
 * Offline replay of the Confluence Gated book.
 *
 * Runs the 15m NVCT + FWMS + Confluence signal engine over the locally cached
 * klines, then replays every closed signal through each shipped Layer 2
 * advisor / entry gate individually and combined. Raw and gated books are kept
 * separate so "did the gates save the book?" stays answerable against "did the
 * base signal have edge?".
 *
 * The sandbox this runs in enforces a hard per-command timeout, so the replay
 * is resumable: each pair is written to its own shard under
 * data/lab/confluence-gate-shards/ as soon as it is finished, and re-running
 * the script picks up exactly where it stopped. The analysis window is pinned
 * once in a manifest so shards from different invocations stay comparable.
 *
 * Nothing here is merged into the Layer 2 or Proxy books; this only reads the
 * same cached data and the same Layer 2 config they use.
 */
import fs from "node:fs";
import path from "node:path";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { computeNvctSeries, NVCT_DEFAULTS } from "./nvct";
import { computeFwmsSeries, FWMS_DEFAULTS } from "./fwms";
import { computeConfluenceSeries, type ConfluencePattern, type ConfluenceSignal } from "./confluence";
import {
  CONFLUENCE_GATE_IDS,
  confluenceGateStats,
  confluenceGateSignificance,
  evaluateConfluenceGates,
  simulateConfluenceGateVariant,
  type ConfluenceGateConfig,
  type ConfluenceGateEvaluation,
  type ConfluenceGateId,
  type ConfluenceGateTrade,
  type L1Snapshot,
  confluenceExecConfig,
  type ConfluenceBaseTf,
  type UniverseBarSeries,
} from "./confluence-gates";
import { resolvePaperConfig } from "./layer2-signal";
import { emaSeeded } from "./proxy-signal";
import type { Kline } from "./mexc/types";
import type { FwmsPoint } from "./fwms";

const CONFIG_PATH = path.join(process.cwd(), "data", "lab", "2sided-config.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "confluence-advisor-gates.json");
const SHARD_ROOT = path.join(process.cwd(), "data", "lab", "confluence-gate-shards");
const WINDOW_DAYS = 183;
const DEFAULT_L1_STALE_MS = 20 * 60_000;
/** Leave headroom under the sandbox hard timeout so a shard is never half-written. */
const BUDGET_MS = Number(process.env.GATE_REPLAY_BUDGET_MS ?? 110_000);
const ADVISOR_GATES: ConfluenceGateId[] = ["advisor_4h_pair", "advisor_4h_btc", "advisor_1h_pair", "advisor_1h_btc"];

type PairSeries = { ts: number[]; rows: L1Snapshot[] };
type Variant = {
  id: string;
  label: string;
  kind: "baseline" | "gate" | "group" | "signal";
  gates: ConfluenceGateId[];
  /** Signal-level pre-filter, applied before any gate runs. */
  signalFilter?: (signal: ConfluenceSignal) => boolean;
};
type PairInput = {
  coin: string;
  k15: Kline[];
  h4: Kline[];
  h1: Kline[];
  d1: Kline[];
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
  blockedWins: number;
  blockedNetR: number;
  blockedGrossR: number;
  blockedFeesR: number;
  unavailableSignals: number;
  reasonCounts: Record<string, number>;
};

type Shard = {
  coin: string;
  signals: number;
  eligibleSignals: number;
  bars: { k15: number; h4: number; h1: number };
  blockedSignalsByVariant: Record<string, number>;
  signalsByVariant: Record<string, number>;
  impacts: GateImpact[];
  tradesByVariant: Record<string, ConfluenceGateTrade[]>;
  /** Raw-book trades tagged with whether the advisor layer vetoed them. */
  rawAdvisorTagged: Array<ConfluenceGateTrade & { advisorVeto: boolean; advisorVetoGates: string[] }>;
};

type VariantSummary = ReturnType<typeof confluenceGateStats> & {
  blockedSignals: number;
  byPattern: Record<string, ReturnType<typeof confluenceGateStats>>;
  byDirection: Record<string, ReturnType<typeof confluenceGateStats>>;
  segments: { tune: ReturnType<typeof confluenceGateStats>; validation: ReturnType<typeof confluenceGateStats> };
};

/** Stable per-signal identity so attribution lookups stay O(1). */
function tradeKey(signal: ConfluenceSignal): string {
  return `${signal.anchorOpenTime}:${signal.pattern}:${signal.direction}`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function loadLayer2Config(): ConfluenceGateConfig {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Record<string, any>;
  const resolved = resolvePaperConfig(raw);
  return {
    ...resolved,
    // resolvePaperConfig pins fundingMode to "off" for the live book; the stored
    // config is the operator's choice and is what the gate A/B should honour.
    fundingMode: raw.fundingMode === "strict" || raw.fundingMode === "bonus" ? raw.fundingMode : "off",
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

/** Most recent L1 snapshot at or before `at`, or null when stale/absent. */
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

function ema50Series(bars: readonly Kline[]): number[] {
  return emaSeeded(bars.map((k) => k.close), 50);
}

async function loadPair(coin: string, endMs: number, baseTf: ConfluenceBaseTf): Promise<PairInput | null> {
  const [k15, h4, h1, d1] = await Promise.all([
    getCachedKlines(coin, baseTf, { localOnly: true, readOnly: true, endMs }),
    getCachedKlines(coin, "4h", { localOnly: true, readOnly: true, endMs }),
    getCachedKlines(coin, "1h", { localOnly: true, readOnly: true, endMs }),
    baseTf === "4h" ? getCachedKlines(coin, "1d", { localOnly: true, readOnly: true, endMs }) : Promise.resolve([] as Kline[]),
  ]);
  if (k15.length < 400 || h4.length < 200 || h1.length < 120) return null;
  if (baseTf === "4h" && d1.length < 90) return null;
  const nvct = computeNvctSeries(k15, NVCT_DEFAULTS);
  const fwms15 = computeFwmsSeries(k15, FWMS_DEFAULTS);
  const fwms4 = computeFwmsSeries(baseTf === "4h" ? d1 : h4, FWMS_DEFAULTS);
  const signals = computeConfluenceSeries(k15, nvct, fwms15, fwms4).filter((s): s is ConfluenceSignal => s != null);
  return { coin, k15, h4, h1, d1, nvct, fwms15, fwms4, signals, l1: { ts: [], rows: [] } };
}

function makeVariants(): Variant[] {
  const variants: Variant[] = [{ id: "raw", label: "Raw confluence (baseline)", kind: "baseline", gates: [] }];
  for (const gate of CONFLUENCE_GATE_IDS) variants.push({ id: gate, label: gate, kind: "gate", gates: [gate] });
  variants.push({ id: "all_advisors", label: "All advisor gates", kind: "group", gates: [...ADVISOR_GATES] });
  variants.push({
    id: "all_entry_gates",
    label: "All non-advisor entry gates",
    kind: "group",
    gates: CONFLUENCE_GATE_IDS.filter((g) => !ADVISOR_GATES.includes(g)),
  });
  variants.push({ id: "combined", label: "All advisors + gates", kind: "group", gates: [...CONFLUENCE_GATE_IDS] });
  // Signal-level variants. These are NOT Layer 2 gates: they change which
  // confluence signals the book is allowed to consider at all, which is the
  // only way to test the Pattern C sweep / conviction-strength hypotheses.
  const notC = (s: ConfluenceSignal) => s.pattern !== "C";
  variants.push({ id: "no_pattern_c", label: "Signal: drop Pattern C", kind: "signal", gates: [], signalFilter: notC });
  variants.push({ id: "highest_conviction", label: "Signal: highest conviction only", kind: "signal", gates: [], signalFilter: (s) => s.conviction === "highest" });
  variants.push({ id: "no_c_gated", label: "Signal: drop C + all gates", kind: "signal", gates: [...CONFLUENCE_GATE_IDS], signalFilter: notC });
  // The one cell both timeframes argue for independently: the advisor layer
  // discriminated, and Pattern C carried the bleed. Kept as its own variant so
  // it is not quietly mixed into the combined rows.
  variants.push({ id: "advisors_no_c", label: "Advisors + drop Pattern C", kind: "signal", gates: [...ADVISOR_GATES], signalFilter: notC });
  return variants;
}

function mergeReasons(map: Record<string, number>, reason: string) {
  const key = reason.replace(/\d+(?:\.\d+)?/g, "N").slice(0, 180);
  map[key] = (map[key] ?? 0) + 1;
}

function emptyImpacts(): Map<ConfluenceGateId, GateImpact> {
  const out = new Map<ConfluenceGateId, GateImpact>();
  for (const gate of CONFLUENCE_GATE_IDS) {
    out.set(gate, {
      gate, signals: 0, blockedSignals: 0, blockedTrades: 0, blockedWins: 0,
      blockedNetR: 0, blockedGrossR: 0, blockedFeesR: 0, unavailableSignals: 0, reasonCounts: {},
    });
  }
  return out;
}

function processPair(pair: PairInput, ctx: {
  cfg: ConfluenceGateConfig;
  btcH4: Kline[];
  btcH1: Kline[];
  universe: UniverseBarSeries[];
  l1: PairSeries;
  baseTf: ConfluenceBaseTf;
}, variants: Variant[]): Shard {
  const { cfg, btcH4, btcH1, universe, l1, baseTf } = ctx;
  const context = {
    coin: pair.coin,
    k15: pair.k15,
    h4: pair.h4,
    // On a 1h base the "1H advisor" role has no separate rung below 4h, so it
    // confirms on the base series itself rather than inventing a new TF.
    h1: baseTf === "1h" ? pair.k15 : pair.h1,
    d1: baseTf === "4h" ? pair.d1 : undefined,
    btcH4,
    btcH1,
    universe,
    l1At: (at: number) => l1At(l1, at),
    baseTf,
    exec: confluenceExecConfig(baseTf),
  };

  // One all-gates evaluation per eligible anchor. Every variant reuses it, so
  // single-gate A/B numbers are exactly comparable and cannot drift per pass.
  const evaluationsByAnchor = new Map<number, ConfluenceGateEvaluation>();
  let eligible = 0;
  for (const signal of pair.signals) {
    if (!signal.tradeEligible || signal.direction === "none") continue;
    eligible++;
    evaluationsByAnchor.set(
      signal.anchorOpenTime,
      evaluateConfluenceGates({ signal, context, cfg, enabled: new Set(CONFLUENCE_GATE_IDS) }),
    );
  }

  const runs = variants.map((variant) => ({
    variant,
    run: simulateConfluenceGateVariant({
      signals: variant.signalFilter ? pair.signals.filter(variant.signalFilter) : pair.signals,
      k15: pair.k15,
      fwms: pair.fwms15,
      context,
      cfg,
      enabled: new Set(variant.gates),
      requireAvailable: false,
      evaluationsByAnchor,
    }),
  }));

  const rawRun = runs[0]!.run;
  const rawByAnchor = new Map<number, ConfluenceGateTrade>();
  for (const t of rawRun.trades) rawByAnchor.set(t.signal.anchorOpenTime, t);

  const tradesByVariant: Record<string, ConfluenceGateTrade[]> = {};
  const blockedSignalsByVariant: Record<string, number> = {};
  const signalsByVariant: Record<string, number> = {};
  for (const { variant, run } of runs) {
    tradesByVariant[variant.id] = run.trades;
    const considered = (variant.signalFilter ? pair.signals.filter(variant.signalFilter) : pair.signals).filter(
      (s) => s.tradeEligible && s.direction !== "none",
    );
    signalsByVariant[variant.id] = considered.length;
    blockedSignalsByVariant[variant.id] = considered.filter((s) => {
      const e = evaluationsByAnchor.get(s.anchorOpenTime);
      return e ? e.blocked.some((id) => variant.gates.includes(id)) : false;
    }).length;
  }

  const rawAdvisorTagged = rawRun.trades.map((t) => {
    const e = evaluationsByAnchor.get(t.signal.anchorOpenTime);
    const vetoes = e ? e.blocked.filter((id) => ADVISOR_GATES.includes(id)) : [];
    return { ...t, advisorVeto: vetoes.length > 0, advisorVetoGates: vetoes };
  });

  const impacts = emptyImpacts();
  for (const [anchor, evaluation] of evaluationsByAnchor) {
    const blockedTrade = rawByAnchor.get(anchor);
    for (const gate of CONFLUENCE_GATE_IDS) {
      const row = impacts.get(gate)!;
      row.signals++;
      const d = evaluation.decisions[gate];
      if (d.state === "unavailable") row.unavailableSignals++;
      if (d.state !== "block") continue;
      row.blockedSignals++;
      mergeReasons(row.reasonCounts, d.reason);
      if (!blockedTrade) continue;
      row.blockedTrades++;
      if (blockedTrade.netR > 0) row.blockedWins++;
      row.blockedNetR += blockedTrade.netR;
      row.blockedGrossR += blockedTrade.grossR;
      row.blockedFeesR += blockedTrade.feesR;
    }
  }

  return {
    coin: pair.coin,
    signals: pair.signals.length,
    eligibleSignals: eligible,
    bars: { k15: pair.k15.length, h4: pair.h4.length, h1: pair.h1.length },
    blockedSignalsByVariant,
    signalsByVariant,
    impacts: [...impacts.values()],
    tradesByVariant,
    rawAdvisorTagged,
  };
}

function summarize(trades: readonly ConfluenceGateTrade[], midMs: number): VariantSummary {
  const byPattern: Record<string, ReturnType<typeof confluenceGateStats>> = {};
  for (const pattern of ["A", "B", "C", "D", "E", "F"] as ConfluencePattern[]) {
    byPattern[pattern] = confluenceGateStats(trades.filter((t) => t.signal.pattern === pattern));
  }
  const byDirection: Record<string, ReturnType<typeof confluenceGateStats>> = {};
  for (const dir of ["long", "short"]) byDirection[dir] = confluenceGateStats(trades.filter((t) => t.signal.direction === dir));
  return {
    ...confluenceGateStats(trades),
    blockedSignals: 0,
    byPattern,
    byDirection,
    segments: {
      tune: confluenceGateStats(trades.filter((t) => t.entryTime < midMs)),
      validation: confluenceGateStats(trades.filter((t) => t.entryTime >= midMs)),
    },
  };
}

function buildReport(shards: Shard[], variants: Variant[], meta: {
  endMs: number;
  startMs: number;
  midMs: number;
  btc: Kline[];
  requested: number;
  l1: Map<string, PairSeries>;
  cfg: ConfluenceGateConfig;
  baseTf: ConfluenceBaseTf;
}) {
  const tradesByVariant = new Map<string, ConfluenceGateTrade[]>(variants.map((v) => [v.id, []]));
  const blocked = new Map<string, number>();
  const considered = new Map<string, number>();
  const rawTagged: Shard["rawAdvisorTagged"] = [];
  const impacts = emptyImpacts();
  let eligibleSignals = 0;

  for (const shard of shards) {
    eligibleSignals += shard.eligibleSignals;
    rawTagged.push(...shard.rawAdvisorTagged);
    for (const variant of variants) {
      tradesByVariant.get(variant.id)!.push(...(shard.tradesByVariant[variant.id] ?? []));
      blocked.set(variant.id, (blocked.get(variant.id) ?? 0) + (shard.blockedSignalsByVariant[variant.id] ?? 0));
      considered.set(variant.id, (considered.get(variant.id) ?? 0) + (shard.signalsByVariant?.[variant.id] ?? 0));
    }
    for (const row of shard.impacts) {
      const out = impacts.get(row.gate)!;
      out.signals += row.signals;
      out.blockedSignals += row.blockedSignals;
      out.blockedTrades += row.blockedTrades;
      out.blockedWins += row.blockedWins;
      out.blockedNetR += row.blockedNetR;
      out.blockedGrossR += row.blockedGrossR;
      out.blockedFeesR += row.blockedFeesR;
      out.unavailableSignals += row.unavailableSignals;
      for (const [reason, count] of Object.entries(row.reasonCounts)) out.reasonCounts[reason] = (out.reasonCounts[reason] ?? 0) + count;
    }
  }

  const raw = tradesByVariant.get("raw")!;
  const rawNet = raw.reduce((s, t) => s + t.netR, 0);
  const variantsOut: Record<string, unknown> = {};
  for (const variant of variants) {
    const trades = tradesByVariant.get(variant.id)!;
    const summary = summarize(trades, meta.midMs);
    summary.blockedSignals = blocked.get(variant.id) ?? 0;
    variantsOut[variant.id] = {
      label: variant.label,
      kind: variant.kind,
      signalsConsidered: considered.get(variant.id) ?? 0,
      trades: summary.trades,
      wins: summary.wins,
      winRate: round(summary.winRate),
      netR: round(summary.netR),
      grossR: round(summary.grossR),
      feesR: round(summary.feesR),
      profitFactor: Number.isFinite(summary.profitFactor) ? round(summary.profitFactor) : null,
      maxDrawdownR: round(summary.maxDrawdownR),
      avgR: summary.trades ? round(summary.netR / summary.trades) : 0,
      deltaVsRawR: round(summary.netR - rawNet),
      deltaVsRawTrades: summary.trades - raw.length,
      blockedSignals: summary.blockedSignals,
      significance: (() => {
        const s = confluenceGateSignificance(trades);
        return {
          n: s.n,
          meanR: round(s.meanR),
          sdR: round(s.sdR),
          tStat: round(s.tStat),
          pValue: Number(s.pValue.toPrecision(3)),
          degenerateSd: s.degenerateSd,
          ci95LowR: round(s.ci95LowR),
          ci95HighR: round(s.ci95HighR),
          separatedFromZero: s.n > 0 && !s.degenerateSd && s.ci95LowR > 0,
        };
      })(),
      byPattern: Object.fromEntries(Object.entries(summary.byPattern).map(([k, v]) => [k, { trades: v.trades, netR: round(v.netR), winRate: round(v.winRate) }])),
      byDirection: Object.fromEntries(Object.entries(summary.byDirection).map(([k, v]) => [k, { trades: v.trades, netR: round(v.netR), winRate: round(v.winRate) }])),
      segments: {
        tune: { trades: summary.segments.tune.trades, netR: round(summary.segments.tune.netR), winRate: round(summary.segments.tune.winRate) },
        validation: { trades: summary.segments.validation.trades, netR: round(summary.segments.validation.netR), winRate: round(summary.segments.validation.winRate) },
      },
    };
  }

  const impactRows = [...impacts.values()].map((row) => ({
    ...row,
    blockedNetR: round(row.blockedNetR),
    blockedGrossR: round(row.blockedGrossR),
    blockedFeesR: round(row.blockedFeesR),
    deltaVsRawR: round(-row.blockedNetR),
    retainedTrades: raw.length - row.blockedTrades,
    retainedNetR: round(rawNet - row.blockedNetR),
    blockRate: row.signals ? round(row.blockedSignals / row.signals) : 0,
    unavailableRate: row.signals ? round(row.unavailableSignals / row.signals) : 0,
  })).sort((a, b) => b.deltaVsRawR - a.deltaVsRawR);

  return {
    generatedAt: new Date().toISOString(),
    mode: "offline-local-cache",
    baseTimeframe: meta.baseTf,
    source: `data/klines (${meta.baseTf} base, 4H HTF) + data/lab/2sided-l1`,
    window: {
      days: WINDOW_DAYS,
      from: new Date(meta.startMs).toISOString(),
      to: new Date(meta.endMs).toISOString(),
      splitAt: new Date(meta.midMs).toISOString(),
    },
    methodology: {
      signalEngine: `NVCT + FWMS + Confluence on closed ${meta.baseTf} bars, with 4H FWMS for HTF context. No Layer 2 involvement in the raw book.`,
      timeframeMap: meta.baseTf === "4h"
        ? "Base 4H, HTF 1D, 1H advisor on the 1H series. On a 4H base the 4H rung of the ladder IS the entry timeframe, so the HTF gates and the confluence bias both move up to 1D."
        : meta.baseTf === "1h"
          ? "Base 1H, HTF 4H. The '1H advisor' rung has no separate TF below 4H on this ladder, so it confirms on the 1H base series itself."
          : "Base 15m, HTF 4H, 1H advisor on the 1H series.",
      horizonScaling: `Entry and hold horizons are rescaled from the 15m defaults (8h to enter, 24h to hold) so the ${meta.baseTf} replay covers the same wall-clock window. Without this a 1H run would silently hold 4x longer.`,
      warmUp: "A pair loads only with >=400 closed 15m, >=200 closed 4H, >=120 closed 1H bars. Every gate reads a series prefix bounded by the anchor close time, so no gate can see a future bar.",
      gateEvaluation: "Each eligible signal is evaluated ONCE with all gates enabled; every variant reuses that evaluation, so single-gate A/B results are exactly comparable.",
      unavailableInputs: "Gates whose live-only inputs (L1 spread/ATR/flow/funding) are missing return state 'unavailable' and are NOT counted as blocks (requireAvailable=false). unavailableRate is reported per gate so silent data loss stays visible.",
      execution: "Identical to the raw baseline: planConfluenceTrade + simulateConfluenceTrade, 1.5% stop, 3% target, 0.06% fee per side, one open position per pair at a time.",
      walkForward: "First half of the window is the tune segment, second half the validation segment. A gate is only credible if it helps in the tune half AND holds in the validation half.",
      caveat: "Single-gate deltas do not sum to the combined variants: the combined rows measure the interaction, not the sum of parts.",
    },
    config: {
      advisorMode: meta.cfg.advisorMode,
      advisor1hMode: meta.cfg.advisor1hMode,
      advisorLongThreshold: meta.cfg.advisorLongThreshold,
      advisorShortThreshold: meta.cfg.advisorShortThreshold,
      advisor1hLongThreshold: meta.cfg.advisor1hLongThreshold,
      advisor1hShortThreshold: meta.cfg.advisor1hShortThreshold,
      emaFast: meta.cfg.emaFast,
      emaSlow: meta.cfg.emaSlow,
      maxEmaStretchPct: meta.cfg.maxEmaStretchPct,
      maxRsiLong: meta.cfg.maxRsiLong,
      rsiPullbackMode: meta.cfg.rsiPullbackMode,
      spreadWide: meta.cfg.spreadWide,
      atrSpikeMult: meta.cfg.atrSpikeMult,
      fundingMode: meta.cfg.fundingMode,
      shortFlowGate: meta.cfg.shortFlowGate,
      btcRegimeEnabled: meta.cfg.btcRegimeEnabled,
      btcRegimeDownBlock: meta.cfg.btcRegimeDownBlock,
      btcRegimeLongSlopeMin: meta.cfg.btcRegimeLongSlopeMin,
      htfGateLong: meta.cfg.htfGateLong,
      htfGateShort: meta.cfg.htfGateShort,
      htfLongEma: meta.cfg.htfLongEma,
      htfShortEma: meta.cfg.htfShortEma,
      htfTf: meta.cfg.htfTf,
      h4VolClimaxBlock: meta.cfg.h4VolClimaxBlock,
      h4PullbackBigBlock: meta.cfg.h4PullbackBigBlock,
      h4PullbackDeadBlock: meta.cfg.h4PullbackDeadBlock,
      rsiHeatMax: meta.cfg.rsiHeatMax,
      chopGateEnabled: meta.cfg.chopGateEnabled,
      ubiGateEnabled: meta.cfg.ubiGateEnabled,
      ubiLongMax: meta.cfg.ubiLongMax,
      blocklist: meta.cfg.blocklist,
      longSessions: meta.cfg.longSessions,
      shortSessions: meta.cfg.shortSessions,
    },
    universe: {
      requested: meta.requested,
      completed: shards.length,
      btc15m: meta.btc.length,
      eligibleSignals,
      totalSignals: shards.reduce((n, s) => n + s.signals, 0),
    },
    dataCoverage: {
      l1Ticks: [...meta.l1.values()].reduce((n, s) => n + s.ts.length, 0),
      l1Pairs: meta.l1.size,
      note: "L1 gates fail open (state 'unavailable', never a block) when no snapshot is within 20 minutes of the closed anchor.",
    },
    variants: variantsOut,
    advisorSplit: {
      advisorApproved: confluenceGateStats(rawTagged.filter((t) => !t.advisorVeto)),
      advisorVetoed: confluenceGateStats(rawTagged.filter((t) => t.advisorVeto)),
      advisorApprovedSignificance: confluenceGateSignificance(rawTagged.filter((t) => !t.advisorVeto)),
      advisorVetoedSignificance: confluenceGateSignificance(rawTagged.filter((t) => t.advisorVeto)),
      vetoGates: ADVISOR_GATES.map((gate) => {
        const blocked = rawTagged.filter((t) => t.advisorVetoGates.includes(gate));
        return { gate, trades: blocked.length, netR: round(blocked.reduce((s, t) => s + t.netR, 0)) };
      }),
    },
    gateImpacts: impactRows,
    perPair: shards
      .map((shard) => ({
        coin: shard.coin,
        signals: shard.signals,
        eligibleSignals: shard.eligibleSignals,
        k15: shard.bars.k15,
        h4: shard.bars.h4,
        h1: shard.bars.h1,
        raw: confluenceGateStats(shard.tradesByVariant.raw ?? []),
        combined: confluenceGateStats(shard.tradesByVariant.combined ?? []),
      }))
      .sort((a, b) => b.raw.netR - a.raw.netR),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const forced = args.filter((a) => !a.startsWith("--")).map((a) => a.toUpperCase());
  const tfArg = args.find((a) => a.startsWith("--tf="))?.slice("--tf=".length);
  const baseTf: ConfluenceBaseTf = tfArg === "1h" ? "1h" : tfArg === "4h" ? "4h" : "15m";
  const shardDir = `${SHARD_ROOT}-${baseTf}`;
  const manifestPath = path.join(shardDir, "manifest.json");
  const outPath = OUT_PATH.replace(/\.json$/, `-${baseTf}.json`);
  const cfg = loadLayer2Config();
  const l1 = loadL1Archive();
  fs.mkdirSync(shardDir, { recursive: true });

  const existing = readJson<{ endMs: number; variantIds: string[] }>(manifestPath);
  // The window is pinned on the first run so shards produced by separate
  // invocations (and separate sandbox sessions) stay comparable.
  const endMs = existing?.endMs ?? Date.now();
  const startMs = endMs - WINDOW_DAYS * 86_400_000;
  const midMs = startMs + Math.floor((WINDOW_DAYS / 2) * 86_400_000);
  const variantIds = makeVariants().map((v) => v.id);
  // Shards record the variants they were built with. A shard set from an older
  // variant list is discarded rather than merged: a missing variant would
  // otherwise merge in as an empty book and read as "that gate trades nothing".
  const stale = !existing || JSON.stringify(existing.variantIds ?? []) !== JSON.stringify(variantIds);
  if (stale) {
    process.stderr.write(`shard set is stale or absent; rebuilding all ${SEP11_25_SNAPSHOT.length} pairs\n`);
    for (const f of fs.existsSync(shardDir) ? fs.readdirSync(shardDir) : []) {
      if (/^p?[A-Z0-9]+\.json$/.test(f)) fs.rmSync(path.join(shardDir, f));
    }
  }
  writeJson(manifestPath, { endMs, windowDays: WINDOW_DAYS, baseTf, variantIds, createdAt: new Date().toISOString() });
  process.stderr.write(`base timeframe ${baseTf}; entry/hold ${JSON.stringify(confluenceExecConfig(baseTf))}\n`);

  const targets = SEP11_25_SNAPSHOT.filter((c) => forced.length === 0 || forced.includes(c));
  const pending = targets.filter((c) => !fs.existsSync(path.join(shardDir, `${c}.json`)));
  if (forced.length > 0) {
    for (const c of targets) {
      const f = path.join(shardDir, `${c}.json`);
      if (fs.existsSync(f)) fs.rmSync(f);
    }
  }
  process.stderr.write(`window ${new Date(startMs).toISOString()} -> ${new Date(endMs).toISOString()}\n`);
  process.stderr.write(`targets=${targets.length} pending=${pending.length}\n`);

  const variants = makeVariants();
  const btcH4 = await getCachedKlines("BTC", "4h", { localOnly: true, readOnly: true, endMs });
  const btcH1 = await getCachedKlines("BTC", "1h", { localOnly: true, readOnly: true, endMs });
  const btcBase = await getCachedKlines("BTC", baseTf, { localOnly: true, readOnly: true, endMs });
  // The UBI / lockstep gates read the whole universe, so the base-TF EMA50
  // picture is built once and shared by every pair instead of rebuilt per pair.
  const universe: UniverseBarSeries[] = (await Promise.all(
    SEP11_25_SNAPSHOT.map((c) => getCachedKlines(c, baseTf, { localOnly: true, readOnly: true, endMs })),
  ))
    .filter((k) => k.length > 0)
    .map((bars) => ({ closeTimes: bars.map((b) => b.closeTime), ema50: ema50Series(bars), closes: bars.map((b) => b.close) }));

  const budgetEnd = Date.now() + BUDGET_MS;
  let done = 0;

  for (const coin of pending) {
    if (done > 0 && Date.now() > budgetEnd) {
      process.stderr.write(`budget reached; ${pending.length - done} pair(s) still pending\n`);
      break;
    }
    const t0 = Date.now();
    const pair = await loadPair(coin, endMs, baseTf);
    if (!pair) {
      process.stderr.write(`${coin}: skipped (insufficient cached history)\n`);
      done++;
      continue;
    }
    const shard = processPair(pair, { cfg, btcH4, btcH1, universe, baseTf, l1: l1.get(coin) ?? { ts: [], rows: [] } }, variants);
    writeJson(path.join(shardDir, `${coin}.json`), shard);
    done++;
    process.stderr.write(`${coin} signals=${shard.signals} eligible=${shard.eligibleSignals} raw=${shard.tradesByVariant.raw!.length} in ${Date.now() - t0}ms\n`);
  }

  const shards = targets
    .map((c) => readJson<Shard>(path.join(shardDir, `${c}.json`)))
    .filter((s): s is Shard => s != null);
  const report = buildReport(shards, variants, {
    endMs, startMs, midMs, cfg, l1, baseTf,
    btc: btcBase,
    requested: SEP11_25_SNAPSHOT.length,
  });
  writeJson(outPath, report);
  process.stderr.write(`merged ${shards.length} shard(s) -> ${outPath}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
