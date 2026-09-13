/**
 * LAYER2 HTF GATE SWAP ANALYZER — 1H EMA15 (current) vs 4H EMA75 (proposed). (2026-09-13)
 *
 * User ask: "In the layer 2 book change the 1h gate into 4h 75 EMA gate."
 * This measures that swap on the layer2 book's own closed-trade sample
 * (dump via `bun convex run paperTrading:getAllTradesRaw`), classifying each
 * trade's entry EXACTLY the way each gate reads it live:
 *
 *   · 1h arm (current gate): htfTrendFromCloses(last ≤60 closed 1h closes, P)
 *     — EMA(P) seeded on win[0]; SHORT vetoed while "up", LONG while "down",
 *     fail-open on undefined/flat. (strategyEngine.ts + mexcFetchers.ts path)
 *   · 4h arm (proposed): proxy-style deep EMA — emaSeeded(≥240 4h closes, P),
 *     last CLOSED 4h close vs EMA (proxyEngine.ts path; period 75 inside the
 *     60-bar 1h window would be pure seed lag, so the 4h arm gets its own
 *     deep series).
 *
 * Validation: the live gate (1h, both sides since 2026-09-11) was ON for the
 * whole sample span (09-12→09-13) — so the 1h-EMA15 replica MUST block ~zero
 * executed trades. If it blocks many, the replica is wrong, not the gate.
 *
 * Honesty: n=48 trades over ~19h (33 closed, opens marked at current price).
 * Directional feasibility test, NOT a promotion verdict.
 *
 * Usage: bun convex run paperTrading:getAllTradesRaw '{}' > /tmp/trades.json
 *        bun run src/lib/run-layer2-htf-swap.ts
 */

import { readFileSync } from "node:fs";
import { emaSeeded } from "./proxy-signal";

const MEXC_BASE = "https://contract.mexc.com";
const HOUR = 3_600_000;

interface T { coin: string; type: string; entryTime: number; entryPrice: number; realizedR: number | null; status: string }

async function getPage(coin: string, interval: string, startSec: number, endSec: number): Promise<any> {
  const url = `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${interval}&start=${startSec}&end=${endSec}`;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} (${coin})`);
      const json = (await res.json()) as any;
      if (!json.success) throw new Error(`MEXC: ${json.message} (${coin})`);
      return json.data;
    } catch (e) { lastErr = e; if (attempt < 2) await new Promise((r) => setTimeout(r, 400)); }
  }
  throw lastErr;
}

async function fetchRange(coin: string, interval: string, barMs: number, startMs: number, endMs: number) {
  const collected: { t: number; o: number; h: number; l: number; c: number }[] = [];
  let end = endMs;
  for (let page = 0; page < 4; page++) {
    const start = end - 999 * barMs;
    if (start > startMs) { await new Promise((r) => setTimeout(r, 250)); end = start; continue; }
    const d = await getPage(coin, interval, Math.floor(start / 1000), Math.floor(end / 1000));
    const n = d?.time?.length ?? 0;
    for (let i = 0; i < n; i++) collected.push({ t: d.time[i] * 1000, o: d.open[i], h: d.high[i], l: d.low[i], c: d.close[i] });
    break;
  }
  return collected.sort((a, b) => a.t - b.t);
}

/** 1h gate replica: last ≤60 CLOSED bars strictly before entryTime. */
function trend1h(bars: { t: number; c: number }[], entryTime: number, period: number): "up" | "down" | "flat" | undefined {
  const win = bars.filter((b) => b.t + HOUR <= entryTime).slice(-60).map((b) => b.c);
  if (win.length < 20) return undefined;
  const k = 2 / (period + 1);
  let v = win[0];
  for (let i = 1; i < win.length; i++) v = win[i] * k + v * (1 - k);
  const last = win[win.length - 1];
  return v > last ? "down" : v < last ? "up" : "flat";
}

/** 4h gate replica (proxy-style deep EMA on the last CLOSED 4h bar). */
function trend4hDeep(bars: { t: number; c: number }[], entryTime: number, period: number): "up" | "down" | "flat" | undefined {
  const pre = bars.filter((b) => b.t + 4 * HOUR <= entryTime);
  if (pre.length < period + 5) return undefined;
  const closes = pre.slice(-240).map((b) => b.c);
  const ema = emaSeeded(closes, period);
  const last = closes[closes.length - 1], e = ema[ema.length - 1];
  if (!Number.isFinite(e)) return undefined;
  return e > last ? "down" : e < last ? "up" : "flat";
}

function blockedBy(trend: "up" | "down" | "flat" | undefined, side: string): boolean {
  if (trend !== "up" && trend !== "down") return false; // flat/missing = fail-open
  return side === "SHORT" ? trend === "up" : trend === "down";
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const raw = JSON.parse(readFileSync("/tmp/trades.json", "utf8")) as any[];
  const l2 = raw.filter((x) => x.book === "layer2") as any[];
  if (!l2.length) { console.error("no layer2 trades in dump"); return; }

  // Mark open trades at current price (one batch ticker call).
  const openCoins = [...new Set(l2.filter((x) => x.status !== "closed").map((x) => x.coin))];
  const px = new Map<string, number>();
  try {
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/ticker`);
    const j = (await res.json()) as any;
    for (const d of j.data ?? []) px.set(String(d.symbol ?? "").replace("_USDT", ""), Number(d.lastPrice));
  } catch { /* opens stay excluded if the call fails */ }

  const trades: T[] = l2.map((x) => {
    const closed = x.status === "closed";
    const exitPx = closed ? Number(x.exitPrice) : (px.get(x.coin) ?? NaN);
    const entry = Number(x.entryPrice);
    let r: number | null = closed ? Number(x.realizedR ?? 0) : null;
    if (r === null && Number.isFinite(exitPx) && entry > 0) {
      const dir = x.type === "LONG" ? 1 : -1;
      const sl = Number(x.slPrice);
      const slDist = Number.isFinite(sl) && sl > 0 ? Math.abs(entry - sl) : entry * 0.01;
      r = ((exitPx - entry) * dir) / slDist;
    }
    return { coin: x.coin, type: x.type as string, entryTime: Number(x.entryTime), entryPrice: entry, realizedR: r, status: x.status };
  });

  const withR = trades.filter((t) => t.realizedR !== null);
  const span0 = new Date(Math.min(...trades.map((t) => t.entryTime))).toISOString().slice(0, 16);
  const span1 = new Date(Math.max(...trades.map((t) => t.entryTime))).toISOString().slice(0, 16);
  console.log(`════════ LAYER2 HTF GATE SWAP — ${trades.length} trades (${span0} → ${span1} UTC) ════════`);
  console.log(`R-scored: ${withR.length} (closed ${trades.filter((t) => t.status === "closed").length} + opens marked at current px: ${trades.filter((t) => t.status !== "closed" && t.realizedR !== null).length}) · total ${withR.reduce((a, t) => a + (t.realizedR ?? 0), 0).toFixed(2)}R`);

  const coins = [...new Set(trades.map((t) => t.coin))];
  const minT = Math.min(...trades.map((t) => t.entryTime));
  const maxT = Math.max(...trades.map((t) => t.entryTime));
  const k1h = new Map<string, { t: number; c: number }[]>(), k4h = new Map<string, { t: number; c: number }[]>();
  for (const c of coins) {
    try { k1h.set(c, await fetchRange(c, "Min60", HOUR, minT - 62 * HOUR, maxT + HOUR)); } catch (e) { console.error(`1h fetch failed ${c}: ${e}`); }
    await new Promise((r) => setTimeout(r, 250));
    try { k4h.set(c, await fetchRange(c, "Hour4", 4 * HOUR, minT - 245 * 4 * HOUR, maxT + 4 * HOUR)); } catch (e) { console.error(`4h fetch failed ${c}: ${e}`); }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`fetched ${k1h.size}×1h + ${k4h.size}×4h series in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const arms: { label: string; classify: (t: T) => "up" | "down" | "flat" | undefined }[] = [
    { label: "1h EMA15 (CURRENT)", classify: (t) => { const b = k1h.get(t.coin); return b ? trend1h(b, t.entryTime, 15) : undefined; } },
    { label: "1h EMA30", classify: (t) => { const b = k1h.get(t.coin); return b ? trend1h(b, t.entryTime, 30) : undefined; } },
    { label: "1h EMA50", classify: (t) => { const b = k1h.get(t.coin); return b ? trend1h(b, t.entryTime, 50) : undefined; } },
    { label: "4h EMA50", classify: (t) => { const b = k4h.get(t.coin); return b ? trend4hDeep(b, t.entryTime, 50) : undefined; } },
    { label: "4h EMA60", classify: (t) => { const b = k4h.get(t.coin); return b ? trend4hDeep(b, t.entryTime, 60) : undefined; } },
    { label: "4h EMA75 (PROPOSED)", classify: (t) => { const b = k4h.get(t.coin); return b ? trend4hDeep(b, t.entryTime, 75) : undefined; } },
    { label: "4h EMA90", classify: (t) => { const b = k4h.get(t.coin); return b ? trend4hDeep(b, t.entryTime, 90) : undefined; } },
  ];

  const totalR = withR.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  console.log(`book as-executed: ${withR.length} scored · ${totalR >= 0 ? "+" : "−"}${Math.abs(totalR).toFixed(2)}R\n`);
  console.log(`arm                    | blocked | blk R   | blk WR | kept | kept R   | kept WR | ΔR vs as-run`);
  for (const a of arms) {
    const blocked = trades.filter((t) => blockedBy(a.classify(t), t.type));
    const blkScored = blocked.filter((t) => t.realizedR !== null);
    const kept = trades.filter((t) => !blocked.includes(t));
    const keptScored = kept.filter((t) => t.realizedR !== null);
    const blkR = blkScored.reduce((s, t) => s + (t.realizedR ?? 0), 0);
    const keptR = keptScored.reduce((s, t) => s + (t.realizedR ?? 0), 0);
    const wr = (xs: typeof withR) => (xs.length ? (100 * xs.filter((t) => (t.realizedR ?? 0) > 0).length / xs.length).toFixed(0) + "%" : "—");
    console.log(`${a.label.padEnd(22)} | ${String(blocked.length).padStart(7)} | ${blkR >= 0 ? "+" : "−"}${Math.abs(blkR).toFixed(2).padStart(6)} | ${wr(blkScored).padStart(5)} | ${String(kept.length).padStart(4)} | ${keptR >= 0 ? "+" : "−"}${Math.abs(keptR).toFixed(2).padStart(7)} | ${wr(keptScored).padStart(5)} | ${(keptR - totalR >= 0 ? "+" : "−")}${Math.abs(keptR - totalR).toFixed(2)}`);
  }

  // Detail: which trades would the 4h EMA75 gate have blocked (validation aid)
  const proposed = arms[5];
  const bl = trades.filter((t) => blockedBy(proposed.classify(t), t.type));
  if (bl.length) {
    console.log(`\n── 4h EMA75 would have blocked (${bl.length}) ──`);
    for (const t of bl) console.log(`  ${t.coin.padEnd(9)} ${t.type.padEnd(5)} ${new Date(t.entryTime).toISOString().slice(5, 16)} R ${t.realizedR !== null ? (t.realizedR >= 0 ? "+" : "−") + Math.abs(t.realizedR).toFixed(2) : "  open?"}`);
  }
  const cur = arms[0];
  const blc = trades.filter((t) => blockedBy(cur.classify(t), t.type));
  console.log(`\nVALIDATION — current 1h EMA15 replica blocks ${blc.length} executed trade(s): ${blc.length === 0 ? "✓ replica consistent with live gate (gate was on both sides all sample)" : "⚠ inspect above"}`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
