import { getCachedKlines } from "./src/lib/kline-cache";
import { computeAtrPct } from "./src/lib/mexc/indicators";
import { computeLayer2Signal, resolvePaperConfig } from "./src/lib/layer2-signal";
import fs from "node:fs";
const cfg = resolvePaperConfig({...JSON.parse(fs.readFileSync("data/lab/2sided-config.json","utf8")), bookWeight: 11, flowWeight: 11});
const bars = await getCachedKlines("ADA", "15m", { localOnly: true });
const t0 = Date.parse("2026-09-05T07:52:13Z"), t1 = Date.parse("2026-09-25T18:30:29Z");
let n = 0; const t = Date.now();
for (let i = 0; i < bars.length; i++) {
  const bar = bars[i]!;
  if (bar.closeTime < t0 || bar.closeTime > t1) continue;
  const from = Math.max(0, i+1-400);
  const closes = bars.slice(from, i+1).map(b=>b.close);
  if (closes.length < 60) continue;
  computeLayer2Signal(closes, 0.1, 0.1, undefined, 0.5, computeAtrPct(bars.slice(from,i+1),14), 0.5, 0.02, 1e8, cfg);
  n++;
  if (n % 500 === 0) console.log(`${n} cells ${(Date.now()-t)/1000}s`);
}
console.log(`done ${n} cells ${(Date.now()-t)/1000}s`);
