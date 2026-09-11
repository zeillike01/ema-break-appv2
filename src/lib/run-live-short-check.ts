/**
 * One-off diagnostic (2026-09-11): "No current signal for short?"
 * Recomputes the paper/live stack scores on the latest CLOSED 15m bar for
 * every tracked pair using real L1 metrics from the deployment, and prints
 * which hard gate (trend / stretch / score) blocks the short side.
 * Run: bun run src/lib/run-live-short-check.ts
 */
import { fetchKlines } from "./mexc/mexcFetchers";
import { computeLayer2Signal, resolveConfig } from "./layer2-signal";
import { LAYER1_PAIRS } from "./tracked-pairs";

interface KlineLike {
  close: number;
  openTime: number;
  closeTime: number;
}

interface L1State {
  pair: string;
  imbalance?: number;
  flowBias?: number;
  fundingRate?: number;
  fundingValid?: boolean;
  atrPct?: number;
  candleRangePct?: number;
  spreadPct?: number;
  vol24h?: number;
  fetchedAt?: number;
}

const CONFIG_JSON = process.argv[2] ?? "{}";

async function main() {
  const cfg = resolveConfig(JSON.parse(CONFIG_JSON));
  const out = await fetch("https://contract.mexc.com/api/v1/contract/ticker", { method: "POST" }).catch(() => null);

  // Pull real L1 metrics from the deployment (same data the ticks use).
  // Same pinned deployment as src/main.tsx (see the comment there).
  const { ConvexHttpClient } = await import("convex/browser");
  const url = "https://tacit-cow-15.convex.cloud";
  let l1: L1State[] = [];
  try {
    const client = new ConvexHttpClient(url);
    l1 = (await client.query("strategyEngine:getAllStrategyStates" as any, {})) as unknown as L1State[];
  } catch (e) {
    console.error("L1 metrics fetch failed (scores will use flow-less defaults):", String(e).slice(0, 120));
  }
  const byPair = new Map(l1.map((m) => [m.pair, m]));

  const now = Date.now();
  const rows: string[] = [];
  for (const pair of LAYER1_PAIRS) {
    const m = byPair.get(pair);
    const stale = !m?.fetchedAt || now - m.fetchedAt > 10 * 60_000;
    const klines = (await fetchKlines(pair, "15m", 400)) as KlineLike[];
    if (!klines || klines.length < 60) {
      rows.push(`${pair.padEnd(9)} — no klines`);
      continue;
    }
    const closesAll = klines.map((k: KlineLike) => k.close);
    // Engine evaluates CLOSED bars only — drop the forming bar.
    const nowMs = Date.now();
    const last = klines[klines.length - 1];
    const closedCount = (last.closeTime ?? 0) > nowMs ? klines.length - 1 : klines.length;
    const closes = closesAll.slice(0, closedCount);
    if (pair === LAYER1_PAIRS[0]) {
      const lb = klines[closedCount - 1];
      console.log(
        `engine-view bar: open=${new Date(lb.openTime).toISOString()} close=${new Date(lb.closeTime ?? 0).toISOString()} (fetched ${new Date(nowMs).toISOString()})`,
      );
    }
    const sig = computeLayer2Signal(
      closes,
      stale ? 0 : (m!.imbalance ?? 0),
      stale ? 0 : (m!.flowBias ?? 0),
      m!.fundingValid ? (m!.fundingRate ?? 0) : undefined,
      m!.atrPct ?? 0,
      m!.candleRangePct ?? 0,
      m!.spreadPct ?? 0,
      m!.vol24h ?? 0,
      cfg,
    );
    const crossed = sig.shortScore >= cfg.minScore + cfg.minGap;
    const shortCross = sig.shortScore >= cfg.minScore;
    const vetoes: string[] = [];
    if (sig.trendBlocked) vetoes.push("trend-gate");
    if (sig.stretchBlocked) vetoes.push("stretch");
    const gap = sig.longScore - sig.shortScore;
    rows.push(
      `${pair.padEnd(9)} L=${sig.longScore.toFixed(1).padStart(6)} S=${sig.shortScore.toFixed(1).padStart(6)} ` +
        `gap=${(gap >= 0 ? "+" : "") + gap.toFixed(1).padStart(6)} ` +
        `${crossed ? "SHORT-CROSSED" : shortCross ? "short>=min(no gap)" : "below-min"}${vetoes.length ? " · veto: " + vetoes.join("+") : ""}`,
    );
  }
  console.log(`15m short check — ${LAYER1_PAIRS.length} pairs, config minScore=${cfg.minScore} minGap=${cfg.minGap}\n`);
  console.log(rows.join("\n"));
}

main();
