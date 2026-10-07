#!/usr/bin/env bun
// Fetch indicator metadata + Pine source for every indicator slug referenced by
// a concept's "Implementations in the Library" section. Cached + resumable.
//   bun run scripts/luxmcp/fetch-sources.ts
import fs from "node:fs";
import { callTool, tryJson } from "./client.ts";

const DIR = "data/lab/luxalgo/mcp";
const RAW = `${DIR}/raw/indicator`;
fs.mkdirSync(RAW, { recursive: true });

// indicator slugs harvested from every concept's implementations section
const slugs = new Set<string>();
for (const f of fs.readdirSync(`${DIR}/raw/concept`)) {
  const r = JSON.parse(fs.readFileSync(`${DIR}/raw/concept/${f}`, "utf8"));
  const md: string = r.concept?.content_markdown ?? "";
  const sec = md.split(/\n## /).find((s) => /Implementations in the Library/i.test(s));
  if (!sec) continue;
  for (const m of sec.matchAll(/\/library\/indicator\/([a-z0-9-]+)\//g)) slugs.add(m[1]);
}
const list = [...slugs].sort();
console.log(`indicator slugs referenced by concepts: ${list.length}`);

const CONC = Number(process.env.LUX_CONC ?? 8);
const queue = [...list];
const failures: any[] = [];
let fetched = 0, cached = 0, failed = 0;
async function worker() {
  while (queue.length) {
    const slug = queue.shift();
    if (!slug) break;
    const path = `${RAW}/${slug}.json`;
    if (fs.existsSync(path)) { cached++; continue; }
    const rec: any = { slug };
    try {
      try { rec.indicator = tryJson(await callTool("library_get_indicator", { slug })) ?? null; }
      catch (e) { rec.indicator_error = String((e as any)?.message ?? e).slice(0, 200); }
      try {
        const raw = await callTool("library_get_source_code", { slug });
        rec.source_raw = raw;
        const j = tryJson(raw);
        rec.source = j ?? null;
        // The payload may nest the pine text under different keys.
        rec.pine = j?.pine ?? j?.source ?? j?.code ?? j?.pine_script ?? (typeof j === "string" ? j : null);
      } catch (e) { rec.source_error = String((e as any)?.message ?? e).slice(0, 200); }
      fs.writeFileSync(path, JSON.stringify(rec));
      fetched++;
    } catch (e) {
      failed++;
      failures.push({ slug, error: String((e as any)?.message ?? e).slice(0, 200) });
    }
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
fs.writeFileSync(`${DIR}/source-failures.json`, JSON.stringify(failures, null, 1));
console.log(`indicator fetch: fetched=${fetched} cached=${cached} failed=${failed}`);
