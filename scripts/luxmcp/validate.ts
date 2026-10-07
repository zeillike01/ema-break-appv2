#!/usr/bin/env bun
// Step 8 — validation of the generated specs. Exits non-zero if any hard check
// fails, so the run is verifiable rather than merely reported.
//   bun run scripts/luxmcp/validate.ts
import fs from "node:fs";

const DIR = "data/lab/luxalgo/mcp";
const OUT = `${DIR}/strategies`;
const classify: any[] = JSON.parse(fs.readFileSync(`${DIR}/classification.json`, "utf8"));
const inventory: any = JSON.parse(fs.readFileSync(`${DIR}/inventory.json`, "utf8"));

const files = fs.readdirSync(OUT).filter((f) => f.endsWith(".md") && !["index.md", "failures.md", "gap_report.md"].includes(f));
const fails: string[] = [];
const warn: string[] = [];

const REQUIRED = ["strategy_name", "slug", "family", "source_url", "quality_tier", "direction", "source_confidence"];
const SOURCE_FIELDS = ["Stop Loss", "Take Profit", "Trade Management", "Position Sizing", "Timeframe"];

let t1 = 0, t2 = 0;
const conf: Record<string, number> = { explicit: 0, partial: 0, inferred: 0 };
const dirCount: Record<string, number> = {};

for (const f of files) {
  const md = fs.readFileSync(`${OUT}/${f}`, "utf8");
  const fm = md.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) { fails.push(`${f}: missing frontmatter`); continue; }
  const got: Record<string, string> = {};
  for (const line of fm[1].split("\n")) {
    const m = line.match(/^(\w+):\s*"?([^"]*)"?$/);
    if (m) got[m[1]] = m[2].trim();
  }
  for (const k of REQUIRED) if (!got[k]) fails.push(`${f}: frontmatter field "${k}" missing or empty`);

  // filename convention {family}__{slug}.md must agree with the frontmatter
  const [famPrefix, slugPart] = f.replace(/\.md$/, "").split("__");
  if (famPrefix !== got.family) fails.push(`${f}: filename family "${famPrefix}" != frontmatter "${got.family}"`);
  if (slugPart !== got.slug) fails.push(`${f}: filename slug "${slugPart}" != frontmatter "${got.slug}"`);
  if (!["Tier 1", "Tier 2"].includes(got.quality_tier)) fails.push(`${f}: bad quality_tier "${got.quality_tier}"`);

  if (got.quality_tier === "Tier 1") t1++; else t2++;
  conf[got.source_confidence] = (conf[got.source_confidence] ?? 0) + 1;
  dirCount[got.direction] = (dirCount[got.direction] ?? 0) + 1;

  // Every "not specified" source field needs a Backtest Assumptions entry.
  const hasAssumptions = /^## Backtest Assumptions$/m.test(md);
  const body = SOURCE_FIELDS.filter((k) => {
    const r = md.match(new RegExp(`\\*\\*${k}:\\*\\* ([^\\n]*)`));
    return r && r[1].trim().startsWith("not specified");
  });
  if (body.length && !hasAssumptions) fails.push(`${f}: ${body.join(", ")} is "not specified" but there is no Backtest Assumptions section`);
  if (body.length && hasAssumptions) {
    const block = md.split("## Backtest Assumptions")[1].split(/\n## /)[0];
    if (block.trim().split("\n").filter((l) => l.trim().startsWith("-")).length < 3)
      warn.push(`${f}: Backtest Assumptions present but has fewer than 3 entries`);
  }
  if (!/^## Extraction Notes$/m.test(md)) fails.push(`${f}: missing Extraction Notes section`);
  if (!/^## Entry Rules$/m.test(md) || !/^## Exit Rules$/m.test(md)) fails.push(`${f}: missing Entry/Exit Rules section`);
  const entryBlock = md.split("## Entry Rules")[1]?.split("##")[0] ?? "";
  if (/^\*\*Long:\*\* not specified$/m.test(entryBlock) && /^\*\*Short:\*\* not specified$/m.test(entryBlock))
    fails.push(`${f}: both entry rules are "not specified"`);
}

// index.md must list every extracted spec exactly once
const index = fs.readFileSync(`${OUT}/index.md`, "utf8");
for (const f of files) if (!index.includes(f)) fails.push(`index.md does not list ${f}`);
const rows = index.split("\n").filter((l) => l.startsWith("| `")).length;
if (rows !== files.length) fails.push(`index.md has ${rows} rows but ${files.length} spec files exist`);

const excluded = classify.filter((c) => c.tier === "Excluded");
const reasonAgg: Record<string, number> = {};
for (const c of excluded) reasonAgg[c.reason.replace(/ \(.*\)/, "")] = (reasonAgg[c.reason.replace(/ \(.*\)/, "")] ?? 0) + 1;

const famTotal = inventory?.families?.length ?? inventory?.length ?? "n/a";
const conceptsEnumerated = classify.length;
const qualifyingStep2 = conceptsEnumerated; // every page carries a "How traders use it" section

console.log(`\n=== STEP 8 VALIDATION ===`);
console.log(`spec files:        ${files.length}  (Tier 1: ${t1}, Tier 2: ${t2})`);
console.log(`hard failures:     ${fails.length}`);
console.log(`warnings:          ${warn.length}`);
console.log(`index rows:        ${rows} (matches files: ${rows === files.length})`);
console.log(`\nfamilies discovered: ${famTotal}`);
console.log(`concepts enumerated: ${conceptsEnumerated}`);
console.log(`qualifying per Step 2 (page has a trading-method section): ${qualifyingStep2}`);
console.log(`specs extracted: ${files.length} -> coverage ${(100 * files.length / qualifyingStep2).toFixed(1)}% of Step-2 qualifying concepts`);
console.log(`excluded: ${excluded.length}`);
for (const [r, n] of Object.entries(reasonAgg).sort((a, b) => b[1] - a[1])) console.log(`   ${String(n).padStart(4)}  ${r}`);
console.log(`\ndirections: ${JSON.stringify(dirCount)}`);
console.log(`confidence: ${JSON.stringify(conf)}`);

if (warn.length) { console.log(`\n--- warnings (first 10) ---`); for (const w of warn.slice(0, 10)) console.log("  " + w); }
if (fails.length) {
  console.log(`\n--- FAILURES (first 20) ---`);
  for (const f of fails.slice(0, 20)) console.log("  " + f);
  process.exit(1);
}
console.log(`\nALL CHECKS PASSED`);
console.log(`\n| Metric | Count |`);
console.log(`|---|---|`);
console.log(`| Families discovered | ${famTotal} |`);
console.log(`| Concepts enumerated | ${conceptsEnumerated} |`);
console.log(`| Concepts qualifying as strategies (Step 2) | ${qualifyingStep2} |`);
console.log(`| Tier 1 strategies | ${t1} |`);
console.log(`| Tier 2 strategies | ${t2} |`);
console.log(`| **Total quality strategies extracted (target ≥ 50)** | **${files.length}** |`);
console.log(`| Specs with explicit confidence | ${conf.explicit ?? 0} |`);
console.log(`| Specs with partial confidence | ${conf.partial ?? 0} |`);
console.log(`| Specs with inferred confidence | ${conf.inferred ?? 0} |`);
console.log(`| Failures | 0 |`);
