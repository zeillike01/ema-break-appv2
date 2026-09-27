/**
 * TEMP — delete after use. Verifies the MEXC INJ/USDT 1D chart read with raw klines.
 */
const BASE = "https://contract.mexc.com";

function ema(vals: number[], period: number): number[] {
  const out = new Array<number>(vals.length).fill(NaN);
  if (vals.length < period) return out;
  const k = 2 / (period + 1);
  let s = 0;
  for (let i = 0; i < period; i++) s += vals[i];
  out[period - 1] = s / period;
  for (let i = period; i < vals.length; i++) out[i] = vals[i] * k + out[i - 1] * (1 - k);
  return out;
}

const nowSec = Math.floor(Date.now() / 1000);
const url = `${BASE}/api/v1/contract/kline/INJ_USDT?interval=Day1&start=${nowSec - 1000 * 86400}&end=${nowSec}`;
const j: any = await (await fetch(url)).json();
if (!j?.success) throw new Error(`MEXC: ${j?.message}`);
const d = j.data;
const bars = (d.time as number[]).map((t, i) => ({
  t: t * 1000,
  o: +d.open[i], h: +d.high[i], l: +d.low[i], c: +d.close[i],
  v: +d.vol[i], q: +d.amount[i],
}));
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
console.log(`bars ${bars.length}  ${day(bars[0].t)} → ${day(bars[bars.length - 1].t)} (last bar may be unclosed)`);

const c = bars.map((b) => b.c);
const vol = bars.map((b) => b.v);
const E = (p: number) => ema(c, p);
const [e7, e20, e30, e75, e200] = [7, 20, 30, 75, 200].map(E);
const ef = ema(c, 5), es = ema(c, 12);
const dif = c.map((_, i) => ef[i] - es[i]);
const deaTail = ema(dif.slice(11), 10);
const dea = dif.map((_, i) => (i >= 21 ? deaTail[i - 11] : NaN));
const v5 = ema(vol, 5), v10 = ema(vol, 10);

// ATR14 (Wilder) on 1D
const tr = bars.map((b, i) => {
  if (i === 0) return b.h - b.l;
  const pc = bars[i - 1].c;
  return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
});
const atr = new Array<number>(tr.length).fill(NaN);
atr[13] = tr.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
for (let i = 14; i < tr.length; i++) atr[i] = (atr[i - 1] * 13 + tr[i]) / 14;

const n = bars.length - 1;
console.log("\nlast 15 bars:");
console.log("date        open   high   low    close      V(M)   MA5    MA10   EMA7   EMA20  EMA200  DIF    DEA    MACD");
for (let i = Math.max(0, n - 14); i <= n; i++) {
  const b = bars[i];
  console.log(
    `${day(b.t)}  ${b.o.toFixed(3)}  ${b.h.toFixed(3)}  ${b.l.toFixed(3)}  ${b.c.toFixed(3)}  ` +
    `${(b.v / 1e6).toFixed(2).padStart(6)}  ${(v5[i] / 1e6).toFixed(2).padStart(5)}  ${(v10[i] / 1e6).toFixed(2).padStart(5)}  ` +
    `${e7[i].toFixed(3)}  ${e20[i].toFixed(3)}  ${e200[i].toFixed(3)}  ${dif[i].toFixed(3)}  ${dea[i].toFixed(3)}  ${(dif[i] - dea[i]).toFixed(3)}`,
  );
}

// swing high / low
const hi = Math.max(...c);
const hiIdx = c.indexOf(hi);
const lo = Math.min(...c);
console.log(`\nwindow high ${hi.toFixed(3)} on ${day(bars[hiIdx].t)} (${n - hiIdx} bars ago)`);
console.log(`window low  ${lo.toFixed(3)} on ${day(bars[c.indexOf(lo)].t)}`);

// since the high: how far did it pull back, and did any close break EMA7?
const after = bars.slice(hiIdx);
const pullLow = Math.min(...after.map((b) => b.l));
console.log(`since high: lowest low ${pullLow.toFixed(3)} (${(((hi - pullLow) / hi) * 100).toFixed(1)}% off high), high intrabar ${Math.max(...after.map((b) => b.h)).toFixed(3)}`);
let belowEma7 = 0;
for (let i = hiIdx; i <= n; i++) if (bars[i].c < e7[i]) belowEma7++;
console.log(`closes below EMA7 since high: ${belowEma7} of ${n - hiIdx + 1} bars`);

// last N bars stats
const last = bars[n];
console.log(`\nlast close ${last.c.toFixed(3)}  EMA7 ${e7[n].toFixed(3)} (${(((last.c - e7[n]) / e7[n]) * 100).toFixed(2)}%)  EMA20 ${e20[n].toFixed(3)} (${(((last.c - e20[n]) / e20[n]) * 100).toFixed(2)}%)`);
console.log(`ATR14 ${atr[n].toFixed(3)} = ${((atr[n] / last.c) * 100).toFixed(2)}% of price`);
console.log(`dist to EMA7 = ${(((last.c - e7[n]) / atr[n])).toFixed(2)} ATR   dist to EMA20 = ${(((last.c - e20[n]) / atr[n])).toFixed(2)} ATR`);
console.log(`stop suggestion 1.5% = ${(last.c * 0.985).toFixed(3)}  2xATR = ${(last.c - 2 * atr[n]).toFixed(3)}  24h-low style structural = ${Math.min(...bars.slice(-2).map(b => b.l)).toFixed(3)}`);
console.log(`\nvolume last ${(last.v / 1e6).toFixed(2)}M  MA5 ${(v5[n] / 1e6).toFixed(2)}M (${((last.v / v5[n]) * 100).toFixed(0)}%)  MA10 ${(v10[n] / 1e6).toFixed(2)}M (${((last.v / v10[n]) * 100).toFixed(0)}%)`);
console.log(`MACD ${(dif[n] - dea[n]).toFixed(3)}  DIF ${dif[n].toFixed(3)}  DEA ${dea[n].toFixed(3)}  histogram negative for last ${(() => { let k = 0; for (let i = n; i >= 0 && dif[i] < dea[i]; i--) k++; return k; })()} bars`);
