#!/usr/bin/env bun
// Step 1 — discover the full inventory: every family, every concept, paginated.
// Writes data/lab/luxalgo/mcp/inventory.json
import fs from "node:fs";
import { callTool, tryJson } from "./client.ts";

const OUT_DIR = "data/lab/luxalgo/mcp";
fs.mkdirSync(OUT_DIR, { recursive: true });

const famText = await callTool("library_list_families", {});
const famJson = tryJson(famText);
if (!famJson?.families) {
  console.error("unexpected families payload:", famText.slice(0, 300));
  process.exit(1);
}
const families: any[] = famJson.families;
console.log(`families: ${families.length}`);

type Concept = { family: string; family_name: string; slug: string; title: string; url?: string; tags?: string[] };
const concepts: Concept[] = [];

for (const f of families) {
  let page = 0;
  const seen = new Set<string>();
  const perFamily: Concept[] = [];
  // page_size max is 200; paginate until a short/empty page comes back.
  while (true) {
    const txt = await callTool("library_list_concepts", { family: f.key, page, page_size: 200 });
    const j = tryJson(txt);
    const list: any[] = j?.concepts ?? j?.items ?? j?.results ?? [];
    if (!list.length) break;
    for (const c of list) {
      const slug = c.slug ?? c.key ?? c.id;
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      perFamily.push({
        family: f.key,
        family_name: f.name,
        slug,
        title: c.title ?? c.name ?? slug,
        url: c.url ?? c.md_url,
        tags: c.tags,
      });
    }
    if (list.length < 200) break;
    page++;
    if (page > 10) break; // safety
  }
  concepts.push(...perFamily);
  console.log(`  ${f.key.padEnd(20)} ${perFamily.length}/${f.concept_count}`);
}

fs.writeFileSync(
  `${OUT_DIR}/inventory.json`,
  JSON.stringify({ generatedAt: new Date().toISOString(), families, concepts }, null, 1),
);
console.log(`\nTOTAL concepts enumerated: ${concepts.length}`);
console.log(`expected sum: ${families.reduce((a, f) => a + f.concept_count, 0)}`);
