const BASE = "https://contract.mexc.com";
async function main() {
  const url = `${BASE}/v1/contract/kline/SOL_USDT?interval=Min1&limit=5`;
  console.log("URL:", url);
  const r = await fetch(url);
  const text = await r.text();
  console.log("Status:", r.status);
  console.log("Body:", text.slice(0, 500));
}
main();
