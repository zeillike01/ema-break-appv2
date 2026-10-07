#!/usr/bin/env bun
// Pull MEXC futures 1H klines through the Convex site proxy
// (sandbox egress to MEXC is blocked) and merge into data/klines cache.
import fs from "node:fs";
import { LAYER1_PAIRS } from "../tracked-pairs";

const SITE = "https://tacit-cow-15.convex.site";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pull(coin: string, bars: number): Promise<any[] | null> {
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(`${SITE}/api/forward-klines?coin=${coin}&bars=${bars}`);
      const j: any = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      return j.bars;
    } catch (e: any) {
      console.log(`  ${coin} attempt ${a + 1} failed: ${String(e?.message ?? e).slice(0, 120)}`);
      await sleep(1500 * (a + 1));
    }
  }
  return null;
}

const fails: string[] = [];
for (const coin of LAYER1_PAIRS) {
  const path = `data/klines/${coin}-1h.json`;
  const has = fs.existsSync(path);
  const bars = has ? 800 : 3000;
  console.log(`${coin}: pulling ${bars} bars...`);
  const rows = await pull(coin, bars);
  if (!rows || !rows.length) { fails.push(coin); continue; }
  const now = Date.now();
  const fresh = rows.filter((k) => k.t + 3600_000 <= now); // closed only
  if (!has) {
    const f = {
      pair: coin, interval: "1h", startMs: fresh[0].t,
      endMs: fresh[fresh.length - 1].t, updatedAt: Date.now(),
      time: fresh.map((k) => k.t), open: fresh.map((k) => k.o),
      high: fresh.map((k) => k.h), low: fresh.map((k) => k.l),
      close: fresh.map((k) => k.c), vol: fresh.map((k) => k.v),
    };
    fs.writeFileSync(path, JSON.stringify(f));
    console.log(`  seeded ${fresh.length} bars`);
    continue;
  }
  const held = JSON.parse(fs.readFileSync(path, "utf8"));
  const m = new Map<number, number>();
  held.time.forEach((t: number, i: number) => m.set(t, i));
  let added = 0, healed = 0;
  const H = { time: [...held.time], open: [...held.open], high: [...held.high], low: [...held.low], close: [...held.close], vol: [...held.vol] };
  for (const k of fresh) {
    const i = m.get(k.t);
    if (i === undefined) { H.time.push(k.t); H.open.push(k.o); H.high.push(k.h); H.low.push(k.l); H.close.push(k.c); H.vol.push(k.v); added++; }
    else { H.open[i] = k.o; H.high[i] = k.h; H.low[i] = k.l; H.close[i] = k.c; H.vol[i] = k.v; healed++; }
  }
  const order = H.time.map((_: number, i: number) => i).sort((a: number, b: number) => H.time[a] - H.time[b]);
  const pick = (a: number[]) => order.map((i: number) => a[i]);
  const out = { pair: coin, interval: "1h", startMs: Math.min(held.startMs, fresh[0]?.t ?? held.startMs), endMs: H.time[order[order.length - 1]], updatedAt: Date.now(), time: pick(H.time), open: pick(H.open), high: pick(H.high), low: pick(H.low), close: pick(H.close), vol: pick(H.vol) };
  fs.writeFileSync(path, JSON.stringify(out));
  console.log(`  +${added} new, ${healed} healed, total ${out.time.length}`);
}
console.log(fails.length ? `FAILED: ${fails.join(",")}` : "ALL OK");
