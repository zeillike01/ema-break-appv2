/**
 * SHIPPED-STACK REPLAY (2026-09-10) — re-decide every closed layer2 trade
 * with the CURRENT code path and report what the updated stack would have
 * done to the Sep 2–10 book.
 *
 * Replay layers:
 *   0. noMacdVeto — the shipped advisor with advisorMacdEnabled:false
 *      (the pre-MACD stack). Regression proof: MACD can only ADD vetoes,
 *      so any trade vetoed without MACD must still be vetoed with it.
 *   1. shippedVeto — the shipped advisor WITH the MACD family (live code,
 *      evaluateAdvisor defaults).
 *   2. full stack — shipped advisor (MACD on) + HARD EMA TREND GATES
 *      (longTrendGate / shortTrendGate, emaFast 5 / emaSlow 20 on the 15m,
 *      closed bar only) — what a tick would actually do now.
 *
 * No lookahead: 4H window = fetchKlines(coin, "4h", 300, lastSignal) fetched
 * once per coin then sliced per trade to signalTime; the 15m window =
 * fetchKlines(coin, "15m", 250, signalTime) (one call per trade). Both
 * exclude the live candle and end at the signal time. A vetoed trade is
 * removed at its realized pnlUsd (paper execution was at the next price).
 *
 * Usage: bun run src/lib/run-macd-shipped-replay.ts /tmp/trades-export2.json
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { evaluateAdvisor, ADVISOR_MACD_DEFAULTS } from "./htf-advisor";
import { calculateEMA } from "./strategy";

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export2.json";
const WINDOW = 300; // 4H bars per replay decision
const K15_BARS = 250;

interface Trade {
  coin: string;
  type: string;
  signalTime?: number;
  status?: string;
  book?: string;
  realizedR?: number;
  pnlUsd?: number;
  reason?: string;
}

const money = (f: number) => (f >= 0 ? "+" : "-") + "$" + Math.abs(f).toFixed(2);

function stats(rows: Trade[]): { n: number; wr: number; sumR: number; pnl: number } {
  const n = rows.length;
  const wins = rows.filter((t) => (t.realizedR ?? 0) > 0).length;
  return {
    n,
    wr: n ? (wins / n) * 100 : 0,
    sumR: rows.reduce((s, t) => s + (t.realizedR ?? 0), 0),
    pnl: rows.reduce((s, t) => s + (t.pnlUsd ?? 0), 0),
  };
}

function printBook(label: string, rows: Trade[]): void {
  const s = stats(rows);
  console.log(
    `${label.padEnd(48)} ${String(s.n).padStart(3)}t  WR ${s.wr.toFixed(0).padStart(3)}%  ${(s.sumR >= 0 ? "+" : "") + s.sumR.toFixed(1)}R  ${money(s.pnl)}`,
  );
}

/** Hard EMA trend gate, exactly as the shipped engine reads it: the last
 *  CLOSED 15m bar at signal time, emaFast 5 vs emaSlow 20 (DEFAULT_CONFIG). */
function trendGate(
  k15: { close: number }[],
  side: "LONG" | "SHORT",
): boolean {
  const closes = k15.map((k) => k.close);
  const fast = calculateEMA(closes, 5);
  const slow = calculateEMA(closes, 20);
  const i = closes.length - 1;
  if (!Number.isFinite(fast[i]) || !Number.isFinite(slow[i])) return true; // fail open
  return side === "LONG" ? fast[i] > slow[i] : fast[i] < slow[i];
}

async function main(): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const trades = raw.filter(
    (t) =>
      t.book === "layer2" &&
      t.status === "closed" &&
      typeof t.signalTime === "number" &&
      typeof t.realizedR === "number",
  );
  if (trades.length < 10) {
    console.error("no usable trades — export first: bun convex run mining:getAllTrades > /tmp/trades-export2.json");
    process.exit(1);
  }
  trades.sort((a, b) => a.signalTime! - b.signalTime!);
  const coins = [...new Set(trades.map((t) => t.coin))];

  const t0 = new Date(trades[0].signalTime!).toISOString().slice(0, 10);
  const t1 = new Date(trades[trades.length - 1].signalTime!).toISOString().slice(0, 10);
  console.log("═══════════════════════════════════════════════════════════════");
  console.log(`  SHIPPED-STACK REPLAY — ${trades.length} closed trades · ${coins.length} coins · ${t0} → ${t1}`);
  console.log("═══════════════════════════════════════════════════════════════\n");

  // 4H history per coin, once, up to the latest signal for that coin; sliced
  // per trade to signalTime. 15m windows: one fetch per trade (endMs).
  const k4h = new Map<string, Awaited<ReturnType<typeof fetchKlines>>>();
  for (const coin of coins) {
    try {
      const last = Math.max(...trades.filter((t) => t.coin === coin).map((t) => t.signalTime!));
      const k = await fetchKlines(coin, "4h", WINDOW, last);
      if (k && k.length > 150) k4h.set(coin, k);
    } catch { /* skip coin */ }
  }

  const cfg = {
    advisorVetoThreshold: 2,
    advisorLongThreshold: 2,
    advisorShortThreshold: 1,
    advisorDivergenceAgeBars: 6,
    advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70,
    advisorStrongWeight: 2,
    advisorWeakWeight: 0.5,
    // SHIPPED defaults (2026-09-10): MACD on, normal weight.
    advisorMacdEnabled: true,
    advisorMacdWeight: 1,
    ...ADVISOR_MACD_DEFAULTS,
  };

  interface Row extends Trade {
    noMacdVeto: boolean;   // pre-MACD stack verdict
    shippedVeto: boolean;  // shipped stack verdict (MACD on)
    trendBlocked: boolean; // hard EMA gate would block this side
    macdReasons: string[];
  }
  const rows: Row[] = [];

  for (const t of trades) {
    const k = k4h.get(t.coin);
    if (!k) continue;
    const slice = k.filter((b) => b.closeTime <= t.signalTime!);
    if (slice.length < 150) continue;
    const adv = evaluateAdvisor(slice, cfg);
    const advNoMacd = evaluateAdvisor(slice, { ...cfg, advisorMacdEnabled: false });
    const verdict = (a: ReturnType<typeof evaluateAdvisor> | undefined) =>
      a ? (t.type === "LONG" ? a.long : a.short).status === "veto" : false;
    // 15m trend gate window (no lookahead).
    let k15: { close: number }[] = [];
    try {
      k15 = await fetchKlines(t.coin, "15m", K15_BARS, t.signalTime);
    } catch { /* gate fails open */ }
    rows.push({
      ...t,
      noMacdVeto: verdict(advNoMacd),
      shippedVeto: verdict(adv),
      trendBlocked: k15.length >= 60 ? !trendGate(k15, t.type as "LONG" | "SHORT") : false,
      macdReasons: adv
        ? (t.type === "LONG" ? adv.long.reasons : adv.short.reasons).filter((r) => r.includes("MACD"))
        : [],
    });
  }

  console.log(`evaluated ${rows.length} trades with full 4H + 15m context\n`);

  // ── Regression proof: MACD can only add vetoes, never remove one ──
  const removed = rows.filter((r) => r.noMacdVeto && !r.shippedVeto);
  if (removed.length > 0) {
    console.log(`REGRESSION: ${removed.length} pre-MACD vetoes vanished with MACD on!`);
    for (const r of removed) console.log(`  ${r.coin} ${r.type} ${new Date(r.signalTime!).toISOString()}`);
  } else {
    console.log("regression check: every pre-MACD veto still stands with MACD on ✓\n");
  }

  // ── Book level ──
  const keptShipped = rows.filter((r) => !r.shippedVeto);
  const macdOnly = rows.filter((r) => r.shippedVeto && !r.noMacdVeto); // NEW vetoes from MACD
  const fullStack = rows.filter((r) => !r.shippedVeto && !r.trendBlocked);

  printBook("ALL closed trades (as traded)", rows);
  printBook("kept by shipped advisor (MACD on)", keptShipped);
  printBook("new vetoes added by the MACD family", macdOnly);
  printBook("kept by advisor + hard EMA gates (now)", fullStack);

  const sAll = stats(rows), sKept = stats(keptShipped), sFull = stats(fullStack), sMacd = stats(macdOnly);
  console.log("");
  console.log(`MACD family marginal effect: ${money(-(sMacd.pnl))} on ${sMacd.n} newly blocked trades`);
  console.log(`EMA gates marginal effect:   ${money(sKept.pnl - sFull.pnl)} on ${keptShipped.length - fullStack.length} blocked (collateral = forgone PnL)`);
  console.log(`full stack vs as traded:     ${money(sFull.pnl - sAll.pnl)}`);

  // ── Side split ──
  console.log("\n── side split (kept by the full updated stack) ──");
  for (const side of ["LONG", "SHORT"]) {
    printBook(`  ${side}`, fullStack.filter((r) => r.type === side));
  }

  // ── Sep 5–10 window ──
  const last = rows[rows.length - 1].signalTime!;
  const win = rows.filter((t) => t.signalTime! >= last - 6 * 864e5);
  const winFull = win.filter((r) => !r.shippedVeto && !r.trendBlocked);
  const blockedWin = win.filter((r) => r.shippedVeto || r.trendBlocked);
  console.log("\n── last 6 days of the book ──");
  printBook("  as traded", win);
  printBook("  kept by full updated stack", winFull);
  printBook("  blocked by the updated stack", blockedWin);

  // ── EMA-gate collateral: blocked by the gate but NOT advisor-vetoed ──
  console.log("\n── EMA-gate collateral (gate-only blocks, by side) ──");
  const gateOnly = rows.filter((r) => r.trendBlocked && !r.shippedVeto);
  for (const side of ["LONG", "SHORT"]) {
    printBook(`  ${side}`, gateOnly.filter((r) => r.type === side));
  }

  // ── What the MACD family specifically caught (the new coverage) ──
  if (macdOnly.length > 0) {
    console.log("\n── MACD-only vetoes (trades only the new family catches) ──");
    for (const r of macdOnly.slice(0, 12)) {
      console.log(
        `  ${r.coin.padEnd(8)} ${r.type.padEnd(5)} ${new Date(r.signalTime!).toISOString().slice(0, 16)}  ${(r.realizedR ?? 0) >= 0 ? "+" : ""}${(r.realizedR ?? 0).toFixed(1)}R ${money(r.pnlUsd ?? 0)}  ${r.macdReasons[0] ?? ""}`,
      );
    }
    const bad = macdOnly.filter((r) => (r.realizedR ?? 0) <= 0);
    console.log(`  → ${bad.length}/${macdOnly.length} of these were losers (avoided ${money(Math.abs(bad.reduce((s, r) => s + (r.pnlUsd ?? 0), 0)))})`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
