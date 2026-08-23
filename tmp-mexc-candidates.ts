/** MEXC futures: active, USDT-quoted, maxLeverage >= 50, ranked by 24h turnover (amount24) */
const r = await fetch("https://contract.mexc.com/api/v1/contract/detail");
const j = await r.json();
const rows = (j.data as any[])
  .filter((c) => c.state === 0 && c.quoteCoin === "USDT" && c.maxLeverage >= 50)
  .map((c) => ({ coin: c.baseCoin as string, lev: c.maxLeverage as number }));
const t = await fetch("https://contract.mexc.com/api/v1/contract/ticker");
const tj = await t.json();
const tickers = new Map<string, any>((tj.data as any[]).map((x) => [x.symbol, x]));
const ranked = rows
  .map((x) => {
    const tk = tickers.get(`${x.coin}_USDT`);
    return { ...x, turn24: tk ? Number(tk.amount24) : -1, chg: tk ? Number(tk.riseFallRate) : 0 };
  })
  .filter((x) => x.turn24 > 0)
  .sort((a, b) => b.turn24 - a.turn24);
console.log("eligible with volume:", ranked.length);
for (const x of ranked.slice(0, 45)) {
  console.log(`${x.coin.padEnd(14)} ${String(x.lev).padStart(3)}x  $${(x.turn24 / 1e6).toFixed(0)}M  24h=${(x.chg * 100).toFixed(2)}%`);
}
