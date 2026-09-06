/**
 * HTF LONG-FILTER DETAIL (1h timeframe, per-trade)
 *
 * Answers: "show me every trade of the backtest as traded (baseline) vs. as
 * it would have been with the 1H long mirror enabled" — i.e. LONG entries
 * blocked when the coin's 1H trend at entry is DOWN (mirror of the short
 * gate, which blocks SHORT when 1H is UP).
 *
 * Method — identical re-classification to run-htf-gate-sweep.ts:
 *   1. Reads the closed Layer-2 book from a convex mining dump:
 *        bun convex run mining:getAllTrades > /tmp/trades.json
 *   2. Fetches MEXC 1h history for every coin (paged, sample span + warm-up).
 *   3. For EVERY closed trade, re-classifies the 1H trend AT ENTRY exactly
 *      how the live gate reads it: last <=60 CLOSED 1h bars before entry,
 *      EMA(period) vs the prior bar's close.
 *   4. Prints one row per trade (chronological) with which filter(s) would
 *      have vetoed it, then compares three scenarios:
 *        A. Book as traded (baseline)
 *        B. Current live rules (short gate on at htfShortEma)
 *        C. B + long mirror at the requested period (default 15)
 *
 * Caveat printed loudly: the Layer-2 sample is short (~4 days as of
 * 2026-09-06), so treat results as directional, not a 30-day verdict.
 */
import type { Kline } from "./types";

const MEXC_BASE = "https://contract.mexc.com";
const period = Number(process.argv[3] ?? 15);
const shortEma = 15; // the shipped short-gate period (live config default)

async function getPage(coin: string, startSec: number, endSec: number): Promise<any> {
  const url =
    `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=Min60&start=${startSec}&end=${endSec}`;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`MEXC kline HTTP ${res.status} (${coin})`);
      const json = (await res.json()) as any;
      if (!json.success) throw new Error(`MEXC kline: ${json.message} (${coin})`);
      return json.data;
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastErr;
}

async function fetch1hRange(coin: string, startSec: number, endSec: number): Promise<Kline[]> {
  const collected: Kline[] = [];
  let end = endSec;
  let pages = 0;
  while (pages++ < 6) {
    const start = end - 999 * 3600;
    const d = await getPage(coin, start, end);
    const n = d?.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i],
        close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + 3600_000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    if (n < 900) break;
    end = start - 1;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  const seen = new Set<number>();
  return collected.filter((k) => (seen.has(k.openTime) ? false : (seen.add(k.openTime), true)));
}

/** Mirror the live gate: EMA(period) over a 60-bar window vs prior close. */
function classifyWindow(closes: number[], p: number): "up" | "down" | "flat" | undefined {
  const win = closes.length > 60 ? closes.slice(-60) : closes;
  if (win.length < 20) return undefined;
  const k = 2 / (p + 1);
  let ema = win[0];
  for (let i = 1; i < win.length; i++) ema = win[i] * k + ema * (1 - k);
  const prevClose = win[win.length - 2];
  if (prevClose == null) return undefined;
  return ema > prevClose ? "up" : ema < prevClose ? "down" : "flat";
}

type Trade = {
  coin: string; side: "LONG" | "SHORT"; entryTime: number; exitTime?: number;
  entryPrice?: number; exitPrice?: number; pnlUsd: number; realizedR?: number;
};

function stats(trades: Trade[]) {
  const wins = trades.filter((t) => t.pnlUsd > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnlUsd <= 0).reduce((s, t) => s + t.pnlUsd, 0));
  return {
    n: trades.length,
    wr: trades.length ? +((wins.length / trades.length) * 100).toFixed(1) : 0,
    pf: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? Infinity : 0,
    pnl: +trades.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2),
  };
}

async function main() {
  const path = process.argv[2] ?? "/tmp/trades.json";
  const fs = await import("node:fs");
  const raw = JSON.parse(fs.readFileSync(path, "utf8")) as any[];

  const trades: Trade[] = raw
    .filter((r) => (r.book ?? "main") === "layer2" && r.status === "closed")
    .map((r) => ({
      coin: r.coin,
      side: ((r.type ?? r.side) === "SHORT" ? "SHORT" : "LONG") as "SHORT" | "LONG",
      entryTime: r.entryTime,
      exitTime: r.exitTime,
      entryPrice: r.entryPrice,
      exitPrice: r.exitPrice,
      pnlUsd: Number(r.pnlUsd ?? 0),
      realizedR: r.realizedR != null ? Number(r.realizedR) : undefined,
    }))
    .filter((t) => Number.isFinite(t.entryTime) && t.coin)
    .sort((a, b) => a.entryTime - b.entryTime);

  if (trades.length === 0) {
    console.log("No closed layer2 trades found in dump.");
    return;
  }

  const minAll = Math.min(...trades.map((t) => t.entryTime));
  const maxAll = Math.max(...trades.map((t) => t.entryTime));
  const spanDays = (maxAll - minAll) / 86_400_000;
  const coins = [...new Set(trades.map((t) => t.coin))];

  console.log(`Sample: ${trades.length} closed layer2 trades · ${coins.length} coins · ` +
    `${new Date(minAll).toISOString().slice(0, 10)} → ${new Date(maxAll).toISOString().slice(0, 10)} (~${spanDays.toFixed(1)} days)`);
  console.log(`  LONG ${trades.filter((t) => t.side === "LONG").length} · SHORT ${trades.filter((t) => t.side === "SHORT").length}\n`);
  if (spanDays < 14) {
    console.log("⚠  Book span is < 14 days — treat every number below as directional, NOT a 30-day verdict.\n");
  }
  console.log(`Long mirror classified with 1H EMA(${period}); short gate with 1H EMA(${shortEma}).\n`);

  // One paged 1h fetch per coin: sample span + 250 bars of warm-up before the first entry.
  const byCoin: Record<string, { bars: Kline[] }> = {};
  for (const coin of coins) {
    const coinEntries = trades.filter((t) => t.coin === coin).map((t) => t.entryTime);
    const cMin = Math.min(...coinEntries);
    const cMax = Math.max(...coinEntries);
    const startSec = Math.floor((cMin - 250 * 3600_000) / 1000);
    const endSec = Math.ceil(cMax / 1000) + 3600;
    try {
      const bars = await fetch1hRange(coin, startSec, endSec);
      byCoin[coin] = { bars };
      console.error(`  fetched ${coin}: ${bars.length} bars`);
    } catch (e: any) {
      console.error(`  (${coin}: 1h fetch failed — ${(e as Error).message})`);
    }
  }

  const closeBarsBefore = (coin: string, entryTime: number): number[] | null => {
    const data = byCoin[coin];
    if (!data) return null;
    let idx = -1;
    for (let i = 0; i < data.bars.length; i++) {
      if (data.bars[i].openTime + 3600_000 <= entryTime) idx = i;
      else break;
    }
    if (idx < 0) return null;
    return data.bars.slice(0, idx + 1).map((k) => k.close);
  };

  // Annotate each trade: which filter would veto it.
  const rows = trades.map((t) => {
    const closes = closeBarsBefore(t.coin, t.entryTime);
    const trend = closes ? classifyWindow(closes, period) : undefined;
    const trendS = closes ? classifyWindow(closes, shortEma) : undefined;
    const longGate = t.side === "LONG" && trend === "down";
    const shortGate = t.side === "SHORT" && trendS === "up";
    return { t, trend, longGate, shortGate };
  });

  const pad = (s: string, n = 11) => String(s).padStart(n);
  const fmt = (t: Trade) => new Date(t.entryTime).toISOString().replace("T", " ").slice(0, 16);

  // ── Per-trade ledger ────────────────────────────────────────────────
  console.log(
    "  #   coin     side   entry (UTC)          1H@" + period + "   vetoed-by        pnlUsd     R",
  );
  console.log("-".repeat(88));
  rows.forEach((r, i) => {
    const veto =
      r.shortGate ? "SHORT-gate(S-up)" :
      r.longGate ? "LONG-gate (L-dn)" : "—";
    const rStr = r.t.realizedR != null ? r.t.realizedR.toFixed(2) + "R" : "";
    console.log(
      String(i + 1).padStart(4) +
      "  " + r.t.coin.padEnd(8) +
      pad(r.t.side, 6) +
      "  " + fmt(r.t) +
      "  " + (r.trend ?? "n/a").padEnd(6) +
      "  " + veto.padEnd(18) +
      pad(r.t.pnlUsd.toFixed(2), 10) +
      "  " + rStr.padStart(7),
    );
  });
  console.log("-".repeat(88));

  // ── Scenario comparison ────────────────────────────────────────────
  const longs = trades.filter((t) => t.side === "LONG");
  const shorts = trades.filter((t) => t.side === "SHORT");
  const blockedL = longs.filter((t) => rows.find((r) => r.t === t)?.longGate);
  const blockedS = shorts.filter((t) => rows.find((r) => r.t === t)?.shortGate);
  const keepS = shorts.filter((t) => !blockedS.includes(t));

  // A. As traded
  const A = stats(trades);
  // B. Current live rules (short gate on) over this book
  const B = stats([...longs, ...keepS]);
  // C. B + long mirror @ period
  const keepL = longs.filter((t) => !blockedL.includes(t));
  const C = stats([...keepL, ...keepS]);

  const line = (label: string, s: { n: number; wr: number; pf: number; pnl: number }, note = "") =>
    console.log(`${label.padEnd(44)} n=${String(s.n).padStart(3)}  WR=${String(s.wr).padStart(5)}%  ` +
      `PF=${s.pf === Infinity ? "∞" : String(s.pf).padStart(4)}  PnL=$${String(s.pnl).padStart(8)}  ${note}`);

  console.log("");
  console.log("── Scenario totals ──");
  line("A. Book as traded (baseline)", A);
  line("B. Current live rules (short gate on)", B, `(removes SHORT∩1H-up@${shortEma}, n=${blockedS.length})`);
  line(`C. B + LONG mirror @1H EMA(${period})`, C, `(also removes LONG∩1H-down, n=${blockedL.length})`);
  console.log("");
  console.log(`Δ A→C: ${(C.pnl - A.pnl) >= 0 ? "+" : ""}$${(C.pnl - A.pnl).toFixed(2)} PnL · ` +
    `${C.n - A.n >= 0 ? "+" : ""}${C.n - A.n} trades · WR ${A.wr}% → ${C.wr}%`);
  console.log("");

  // ── The buckets the gates remove ──
  const bsS = stats(blockedS);
  const bsL = stats(blockedL);
  console.log("── Buckets removed by each gate ──");
  console.log(`SHORT∩1H-up@${shortEma} (short gate):  n=${bsS.n}  WR=${bsS.wr}%  PF=${bsS.pf === Infinity ? "∞" : bsS.pf}  PnL=$${bsS.pnl}`);
  console.log(`LONG∩1H-down@${period} (long mirror):  n=${bsL.n}  WR=${bsL.wr}%  PF=${bsL.pf === Infinity ? "∞" : bsL.pf}  PnL=$${bsL.pnl}`);
  console.log("");
  console.log("blocked PnL = what the gate would have vetoed. Negative = losses avoided.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
