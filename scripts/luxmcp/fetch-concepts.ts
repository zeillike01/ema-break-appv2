#!/usr/bin/env bun
// Step 3 — fetch full concept content (resumable, concurrent).
// Caches one raw JSON per slug so extraction never re-hits the network.
//   bun run scripts/luxmcp/fetch-concepts.ts [--limit=N] [--offset=N] [--with-source] [--only=a,b,c]
import fs from "node:fs";
import { callTool, tryJson } from "./client.ts";

const DIR = "data/lab/luxalgo/mcp";
const RAW = `${DIR}/raw/concept`;
fs.mkdirSync(RAW, { recursive: true });

const argN = (n: string, d: number) => {
  const h = process.argv.find((a) => a.startsWith(`--${n}=`));
  return h ? Number(h.slice(n.length + 3)) : d;
};
const argS = (n: string) => {
  const h = process.argv.find((a) => a.startsWith(`--${n}=`));
  return h ? h.slice(n.length + 3) : null;
};
const WITH_SOURCE = process.argv.includes("--with-source");

const inv = JSON.parse(fs.readFileSync(`${DIR}/inventory.json`, "utf8"));
let list: any[] = inv.concepts;
const only = argS("only");
if (only) list = list.filter((c) => only.split(",").includes(c.slug));
const offset = argN("offset", 0);
const limit = argN("limit", list.length);
const slice = list.slice(offset, offset + limit);

const CONC = Number(process.env.LUX_CONC ?? 8);
const failures: any[] = [];
let done = 0, skipped = 0, fetched = 0, failed = 0;

const queue = [...slice];
async function worker() {
  while (queue.length) {
    const c = queue.shift();
    if (!c) break;
    const path = `${RAW}/${c.slug}.json`;
    if (fs.existsSync(path)) { skipped++; done++; continue; }
    try {
      const conceptText = await callTool("library_get_concept", { slug: c.slug });
      const concept = tryJson(conceptText);
      if (!concept) throw new Error("concept payload not JSON");
      const rec: any = { family: c.family, family_name: c.family_name, slug: c.slug, title: c.title, concept };
      if (WITH_SOURCE) {
        try {
          const indText = await callTool("library_get_indicator", { slug: c.slug });
          rec.indicator = tryJson(indText) ?? indText;
        } catch (e) { rec.indicator_error = String((e as any)?.message ?? e).slice(0, 200); }
        try {
          const srcText = await callTool("library_get_source_code", { slug: c.slug });
          rec.source = tryJson(srcText) ?? srcText;
        } catch (e) { rec.source_error = String((e as any)?.message ?? e).slice(0, 200); }
      }
      fs.writeFileSync(path, JSON.stringify(rec));
      fetched++;
    } catch (e) {
      failed++;
      const msg = String((e as any)?.message ?? e).slice(0, 200);
      failures.push({ slug: c.slug, family: c.family, error: msg, at: new Date().toISOString() });
      fs.writeFileSync(`${DIR}/failures.json`, JSON.stringify(failures, null, 1));
    }
    done++;
    if (done % 25 === 0) console.log(`  ...${done}/${slice.length} (fetched ${fetched}, cached ${skipped}, failed ${failed})`);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
console.log(`batch done: ${done}/${slice.length} | fetched=${fetched} cached=${skipped} failed=${failed}`);
if (failures.length) console.log("failures:", failures.map((f) => f.slug).join(","));
