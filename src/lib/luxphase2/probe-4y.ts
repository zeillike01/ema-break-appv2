#!/usr/bin/env bun
// Probe: did each coin exist on MEXC futures 4 years ago?
// Window entirely BEFORE 2022-10-07 cutoff — any bars returned = listed 4y ago.
import { LAYER1_PAIRS } from "../tracked-pairs";
const SITE = "https://tacit-cow-15.convex.site";
const ENDMS = Date.parse("2022-10-07T00:00:00Z");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const old: string[] = [], young: string[] = [];
for (const coin of LAYER1_PAIRS) {
  try {
    const r = await fetch(`${SITE}/api/forward-klines?coin=${coin}&bars=10&endMs=${ENDMS}`);
    const j: any = await r.json();
    if (r.ok && j.bars?.length) {
      const first = new Date(j.bars[0].t).toISOString().slice(0, 10);
      console.log(`${coin.padEnd(9)} OLD  earliest-in-window=${first} n=${j.bars.length}`);
      old.push(coin);
    } else {
      console.log(`${coin.padEnd(9)} NEW  (${(j.error ?? "no bars").toString().slice(0, 60)})`);
      young.push(coin);
    }
  } catch (e: any) {
    console.log(`${coin.padEnd(9)} ERR  ${String(e?.message ?? e).slice(0, 60)}`);
    young.push(coin);
  }
  await sleep(400);
}
console.log(`\nOLD(${old.length}): ${old.join(",")}`);
console.log(`NEW(${young.length}): ${young.join(",")}`);
