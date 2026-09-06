/**
 * HTF GATE EMA-PERIOD SWEEP (1h timeframe)
 *
 * Answers: "which 1H EMA period is the sweet spot for the direction gates?"
 *   - SHORT blocked when 1H trend is UP
 *   - LONG  blocked when 1H trend is DOWN (the mirror)
 *
 * Method — runs on the REAL closed trade sample, not synthetic candles:
 *   1. Reads the closed Layer-2 book from a convex mining dump:
 *        bun convex run mining:getAllTrades > /tmp/trades.json
 *   2. Fetches MEXC 1h history for every coin in the sample (one paged
 *      request per coin, covering the sample span + EMA warm-up).
 *   3. For every closed trade, re-classifies the coin's 1H trend AT ENTRY
 *      (entryTime) exactly the way the live gate reads it: last ≤60 CLOSED
 *      1h bars before entry, EMA(period) vs the prior bar's close.
 *   4. Buckets trades per period × side into would-be-blocked
 *      (SHORT∩up / LONG∩down) vs allowed, then prints WR / PF / PnL of the
 *      blocked bucket and what the gate would have done to book PnL.
 *
 * Caveat printed loudly: the Layer-2 book sample is short (~4 days as of
 * 2026-09-06), so treat results as directional, not a 30-day verdict.
 */
import type { Kline } from "./types";

const MEXC_BASE = "https://contract.mexc.com";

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
function classifyWindow(closes: number[], period: number): "up" | "down" | "flat" | undefined {
  // Closest runtime analogue (liveBroker.htfTrend1h): last ≤60 closed bars,
  // require ≥20 of them before classifying.
  const win = closes.length > 60 ? closes.slice(-60) : closes;
  if (win.length < 20) return undefined;
  const k = 2 / (period + 1);
  let ema = win[0];
  for (let i = 1; i < win.length; i++) ema = win[i] * k + ema * (1 - k);
  const prevClose = win[win.length - 2];
  if (prevClose == null) return undefined;
  return ema > prevClose ? "up" : ema < prevClose ? "down" : "flat";
}

type Trade = {
  coin: string; side: "LONG" | "SHORT"; entryTime: number;
  pnlUsd: number; book?: string; status?: string;
};

function bucketStats(trades: Trade[]) {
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
      pnlUsd: Number(r.pnlUsd ?? 0),
    }))
    .filter((t) => Number.isFinite(t.entryTime) && t.coin);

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

  // One paged 1h fetch per coin: sample span + 250 bars of warm-up before the first entry.
  const byCoin: Record<string, { bars: Kline[]; startTime: number }> = {};
  for (const coin of coins) {
    const coinEntries = trades.filter((t) => t.coin === coin).map((t) => t.entryTime);
    const cMin = Math.min(...coinEntries);
    const cMax = Math.max(...coinEntries);
    const startSec = Math.floor((cMin - 250 * 3600_000) / 1000);
    const endSec = Math.ceil(cMax / 1000) + 3600;
    try {
      const bars = await fetch1hRange(coin, startSec, endSec);
      byCoin[coin] = { bars, startTime: bars[0]?.openTime ?? 0 };
      console.error(`  fetched ${coin}: ${bars.length} bars`);
    } catch (e: any) {
      console.error(`  (${coin}: 1h fetch failed — ${(e as Error).message})`);
    }
  }

  const periods = [5, 10, 15, 20, 30, 50, 75, 100];
  const totals = {
    SHORT: bucketStats(trades.filter((t) => t.side === "SHORT")),
    LONG: bucketStats(trades.filter((t) => t.side === "LONG")),
  };

  // Baseline reference: the current gate behaviour at EMA 20 on the stored htfTrend1h
  // field would have been applied to the whole book; here we re-classify everything.
  const rows: Record<string, any> = {};
  for (const p of periods) {
    const blockedS: Trade[] = [];
    const blockedL: Trade[] = [];
    const clsCount = { S: 0, L: 0 };
    for (const t of trades) {
      const data = byCoin[t.coin];
      if (!data) continue;
      // Bars closed strictly before entry: openTime + 1h <= entryTime.
      const idx = data.bars.reduce((best, k, i) => (k.openTime + 3600_000 <= t.entryTime ? i : best), -1);
      if (idx < 0) continue;
      const closes = data.bars.slice(0, idx + 1).map((k) => k.close);
      const cls = classifyWindow(closes, p);
      if (cls == null) continue;
      if (t.side === "SHORT") { clsCount.S++; if (cls === "up") blockedS.push(t); }
      else { clsCount.L++; if (cls === "down") blockedL.push(t); }
    }
    const bs = bucketStats(blockedS);
    const bl = bucketStats(blockedL);
    // What the book keeps if that bucket is vetoed (blocked trades never taken).
    const keepS = +((totals.SHORT.pnl - bs.pnl)).toFixed(2);
    const keepL = +((totals.LONG.pnl - bl.pnl)).toFixed(2);
    rows[p] = { bs, bl, keepS, keepL, clsCount, effS: +((keepS / totals.SHORT.pnl) * 100).toFixed(0) };
  }

  const pad = (s: string, n = 12) => s.padStart(n);
  console.log(`Baseline (all ${totals.SHORT.n + totals.LONG.n} trades, no gate): ` +
    `SHORT n=${totals.SHORT.n} pnl=$${totals.SHORT.pnl} · LONG n=${totals.LONG.n} pnl=$${totals.LONG.pnl}`);
  console.log("");
  console.log(
    pad("period") + pad("S-up n") + pad("WR%") + pad("PF") + pad("blocked$") + pad("keep$") +
    pad("| L-dn n") + pad("WR%") + pad("PF") + pad("blocked$") + pad("keep$"),
  );
  for (const p of periods) {
    const r = rows[p];
    const s = r.bs, l = r.bl;
    console.log(
      pad(String(p)) +
      pad(String(s.n)) + pad(String(s.wr)) + pad(s.pf === Infinity ? "∞" : String(s.pf)) +
      pad(String(s.pnl)) + pad(String(r.keepS)) +
      pad("| ") + pad(String(l.n)) + pad(String(l.wr)) + pad(l.pf === Infinity ? "∞" : String(l.pf)) +
      pad(String(l.pnl)) + pad(String(r.keepL)),
    );
  }
  console.log("");
  console.log("blocked$ = PnL of the vetoed bucket (negative = losses the gate avoids).");
  console.log("keep$ = what the book would have finished with if that bucket had been vetoed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
