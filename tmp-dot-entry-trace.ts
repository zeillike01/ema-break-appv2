import { calculateMACD, scanForSignals } from "./src/lib/strategy";

const MEXC_BASE = "https://contract.mexc.com";
const IV: Record<string, string> = { "1m": "Min1", "15m": "Min15", "4h": "Hour4" };

async function fetchKlines(symbol: string, interval: string, bars: number) {
  const iv = IV[interval];
  const stepSec = interval === "4h" ? 14400 : interval === "15m" ? 900 : 60;
  const end = Math.floor(Date.now() / 1000);
  let collected: any[] = [];
  let e = end;
  while (collected.length < bars) {
    const s = e - 999 * stepSec;
    const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${s}&end=${e}`;
    const res = await fetch(url);
    const json: any = await res.json();
    const d = json.data;
    if (!d?.time?.length) break;
    const batch = d.time.map((t: number, i: number) => ({
      openTime: t * 1000,
      closeTime: (t + stepSec) * 1000 - 1,
      open: d.open[i],
      high: d.high[i],
      low: d.low[i],
      close: d.close[i],
      volume: d.vol ? Number(d.vol[i]) || 0 : 0,
      closed: true,
    }));
    collected = [...batch, ...collected];
    if (batch.length < 2) break;
    e = batch[0].openTime / 1000 - 1;
  }
  return collected.slice(-bars);
}

async function main() {
  const DOT_ENTRY_MS = 1787447700000; // 2026-08-23 01:15:00 UTC
  const DOT_ENTRY_SEC = DOT_ENTRY_MS / 1000;

  // Fetch enough 4h bars to cover MACD warmup + signal window
  const k4h = await fetchKlines("DOT_USDT", "4h", 200);
  const k15 = await fetchKlines("DOT_USDT", "15m", 400);

  console.log("=== 4H bars around DOT entry ===");
  console.log("Entry time:", new Date(DOT_ENTRY_MS).toISOString());

  const closes4h = k4h.map((k) => k.close);
  const macd = calculateMACD(closes4h, 8, 17, 9);

  for (let i = 0; i < k4h.length; i++) {
    const bar = k4h[i];
    const hist = macd.histogram[i];
    const isOpen = bar.openTime <= DOT_ENTRY_MS && bar.closeTime >= DOT_ENTRY_MS;
    const wasClosedBeforeEntry = bar.closeTime < DOT_ENTRY_MS;
    const isOpenOrFuture = bar.openTime >= DOT_ENTRY_MS;

    if (bar.closeTime >= DOT_ENTRY_MS - 8 * 3600 * 1000) { // last 8 hours before entry
      console.log(
        `${new Date(bar.openTime).toISOString()} → ${new Date(bar.closeTime).toISOString()}`,
        `close=${bar.close}`,
        `hist=${hist.toFixed(6)}`,
        `allowedLong=${hist > 0}`,
        isOpen ? " <<< FORMING AT ENTRY" : wasClosedBeforeEntry ? " (closed before entry)" : " (future)",
      );
    }
  }

  // Now find exactly which 4H bar the signal would have used
  // Find the 15m bar at/near entry
  console.log("\n=== 15m bars around entry ===");
  for (let i = k15.length - 10; i < k15.length; i++) {
    const bar = k15[i];
    const isOpen = bar.openTime <= DOT_ENTRY_MS && bar.closeTime >= DOT_ENTRY_MS;
    console.log(
      `${new Date(bar.openTime).toISOString()} → ${new Date(bar.closeTime).toISOString()}`,
      `close=${bar.close}`,
      isOpen ? " <<< ENTRY BAR" : "",
    );
  }

  // Run scanForSignals to see what it produces for this data
  const signals = scanForSignals(k15, k4h, 4, "macd", 50);
  console.log(`\n=== scanForSignals output: ${signals.length} signals ===`);
  for (const s of signals) {
    const barTime = new Date(s.time).toISOString();
    const sigBar = k15.find((k) => k.closeTime === s.time);
    const openTime15m = sigBar?.openTime ?? 0;
    console.log(
      `${s.type} @ ${barTime} price=$${s.price.toFixed(4)}`,
      `reason: ${s.reason}`,
    );
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
