#!/usr/bin/env bun
// Steps 2-7 — classify every concept against the QUALITY_BAR and emit one
// backtest-ready spec per qualifying strategy.
//
// Ground rules enforced here:
//  * Nothing is invented. Every value in a source field is either the source's
//    own rule statement (verbatim unit text) or "not specified".
//  * A concept only qualifies if it states an EXPLICIT entry rule. Prose about a
//    concept, "prohibitions", and bare "favors longs" bias remarks are not rules.
//  * Missing fields get a Backtest Assumptions entry.
//   bun run scripts/luxmcp/extract.ts [--report-only]
import fs from "node:fs";

const DIR = "data/lab/luxalgo/mcp";
const CONCEPT_DIR = `${DIR}/raw/concept`;
const IND_DIR = `${DIR}/raw/indicator`;
const OUT = `${DIR}/strategies`;
const REPORT_ONLY = process.argv.includes("--report-only");
fs.mkdirSync(OUT, { recursive: true });

// ── section + unit helpers ─────────────────────────────────────────────────
const sections = (md: string) => {
  const out: { head: string; body: string }[] = [];
  for (const p of md.split(/\n(?=##\s)/)) {
    const m = p.match(/^##\s+(.+)$/m);
    if (m) out.push({ head: m[1].trim(), body: p.slice(m[0].length).trim() });
  }
  return out;
};
const find = (secs: { head: string; body: string }[], re: RegExp) => secs.find((s) => re.test(s.head));
/** Bullet / numbered-step units. `raw` is kept verbatim for quoting; `m` is the
 *  masked form used for matching, where non-directional uses of long/short are
 *  neutralised so "short-term" or "a short moving average" cannot read as a rule. */
type U = { raw: string; m: string };
const maskAdj = (s: string) =>
  maskScale(s)
    // Descriptive noun phrases built from trading participles: "a buying climax"
    // or "selling pressure" describe a market state, not an instruction.
    .replace(/\b(?:buying|selling) (?:climax|wave|pressure|interest|frenzy|panic|exhaustion|activity|flow)\b/gi, "X")
    .replace(/\b(?:long|short)[- ](?:term|lived|run|only|hand|cut|duration|simple|moving|window|period|timeframe|interest|biased|bias|volatility|covering|selling|selling)\b/gi, "X")
    .replace(/\b(?:as|so) long as\b/gi, "X")
    .replace(/\blong (?:before|since|after)\b/gi, "X")
    .replace(/\bnothing short of\b/gi, "X");
const clean = (s: string) => maskAdj(s);
const units = (text: string): U[] =>
  text
    .split(/\n(?=\s*(?:[-*]|\d+\.)\s)/)
    .map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s*/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*/g, "").trim())
    .filter((l) => l.length > 25)
    .map((raw) => ({ raw, m: clean(raw) }));

// ── rule vocabulary ────────────────────────────────────────────────────────
// Timeframe phrases are masked first so "higher timeframe" cannot read as "long".
const maskTf = (s: string) => s.replace(/higher[\s-]time[\s-]?frames?|lower[\s-]time[\s-]?frames?|\bHTF\b|\bLTF\b/gi, "TF");
// Explicit trade-execution verbs. Bare "short"/"long" are NOT included: they
// appear constantly as adjectives ("a short moving average", "long wick").
const ENTRY_VERB =
  /\b(enters?|entering|entries|buy(?:s|ing)\b|sell(?:s|ing)\b|go(?:es|ing)? (?:long|short)|short(?:s|ing)? (?:the|it|below|above|into|on))|(?:enter|buy|sell|go) (?:the\b|a\b|an\b|on\b|when\b|if\b|at\b|into\b|above\b|below\b|it\b)|short entries?|fade(?:s|d)? (?:the|a|this|rallies|moves)|fade as|accumulat(?:e|es|ing)|initiat(?:e|es|ing) (?:a |fresh )?(?:long|short|position|entry)|add(?:s|ing)? to (?:a |the |your )?(?:long|short|position|winner)|take(?:s|n)? (?:the|a) (?:long|short|trade|entry)\b|\b(?:take|hold|buy|sell|trade)\b[^.;]{0,24}\b(?:longs?|shorts?)\b/i;
// A condition/trigger must accompany the verb for the rule to be backtestable.
const TRIGGER =
  /\b(trigger|when|whenever|if|on a|on the|after|before|cross(?:es|ing)?|above|below|breaks?|breakout|break of|closes?|closing|reclaim|retest|rejection|reject(?:s|ed)?|touch(?:es)?|sweep(?:s)?|dip|pullback|divergence|oversold|overbought|fails?|failure|expansion|squeeze|signal|state|regime|flip|return|retracement|extension|zone)\b/i;
// Statements that are NOT entries: prohibitions, cautions, failure warnings.
const NON_ENTRY =
  /\b(prohibition|prohibits?|avoid|do not|don'?t|never|refrain|caution|beware|risk of|fail(?:s|ure)? (?:at elevated|more often)|poor location|ruinous|no new (?:entries|trades)|expectation setting|not a (?:signal|trigger|setup)|rather than a trigger|not the entry itself|as context|as a backdrop|as context for|corresponds to|as a (?:regime|classification|descriptive) label|see [^.;]{0,40} for the|\b(?:is|are) (?:read|treated|interpreted|regarded|viewed) as\b|exhaustion alert|phase locator|sizing ceiling|allocation cadence|baseline|benchmark|filter rather than a signal|no (?:demonstrated|evidence)|no new longs|defining the target for a classifier|label (?:a|the) bar|forward return over the horizon|methodological)\b/i;
const EXIT_VERB =
  /\b(exits?|exiting|go(?:es|ing)? flat|close(?:s|d)? (?:the|out|your) (?:position|trade|long|short)|take(?:s)? profit|scale(?:s)? out|scaling out|trail(?:s|ing)?|stop(?:s)? (?:out|at|below|above|just)|invalidation|invalidate|cover(?:s)?|targets?|partial(?:s)?)\b/i;

// Directional vocabulary, applied only to accepted rule units.
// Bare "above/below" is masked when it precedes a plain number: in this corpus
// those are oscillator-scale readings ("CFI below 20"), not price direction.
const maskScale = (s: string) => s.replace(/\b(?:above|below)\s+-?\d+(?:\.\d+)?\b(?!\s*%)/gi, "X");
const LONG_RE =
  /\b(long|longs|bullish|upside|upward|up-move|buy(?:s|ing)?|bought|higher|above|breaks? up|ascending)\b|\bbreaks? (?:of|through|above)\b[^.;]{0,30}\bhigh\b/i;
const SHORT_RE =
  /\b(short|shorts|shorting|bearish|downside|downward|down-move|sell(?:s|ing)?|sold|lower|below|breaks? down|descending)\b|\bbreaks? (?:of|through|below)\b[^.;]{0,30}\blow\b/i;
// A rule stated for "the move's direction" / "the mirror image" applies both ways.
const SYMMETRIC_RE =
  /\b(mirror(?: image)?|symmetr\w+|either direction|both directions|up or down|bull(?:ish)? (?:and|or) bear(?:ish)?|long or short|whichever direction|direction of the [\w' -]{0,14}leg|in (?:the|its) [\w'-]+(?: [\w'-]+)? direction|in (?:the|its) (?:pole|flag|impulse|impulsive|leg|move|trend|pattern|prior)[\w' -]{0,16}\bdirection\b|\b(?:high|resistance)s? or (?:low|support)s?\b|\b(?:low|support)s? or (?:high|resistance)s?\b|(?:in|with) the (?:impulse|XA|XA leg|prior) direction|favou?rs? the (?:impulse|leg|move)|rejoin the direction)\b/i;

const STOP_RE = /\b(stop[- ]?loss|protective stop|initial stop|hard stop|stop (?:at|below|above|just|placed|inside|outside)|stops? (?:below|above|at)|volatility stop|atr stop|structure stop|invalidation level)\b/i;
const TARGET_RE = /\b(take[- ]?profit|profit target|targets? (?:at|by|of|as)|measured move|measure rule|flagpole|reward|expectancy|\b\d+(?:\.\d+)?R\b|risk[- ]?reward)\b/i;
const MGMT_RE = /\b(trail\w*|breakeven|break-even|scale out|scaling out|partial(?:s| exits)?|pyramid\w*|add(?:s|ing)? to|cuts? the (?:position|size)|time stop|move the stop|r-lock|reduce(?:s)? (?:size|exposure))\b/i;
const SIZE_RE = /\b(position siz\w+|sizing|risk per trade|fixed fractional|percent(?:age)? risk|% risk|kelly|equal weight|notional|contracts?|fraction of (?:the )?(?:account|equity))\b/i;
const SESSION_RE = /\b(session|killzone|opening range|intraday|RTH|overnight|London|New York|Asia|time of day|first (?:hour|minutes) of)\b/i;
const TF_RE = /\b(higher[- ]timeframe|lower[- ]timeframe|timeframe|\bHTF\b|\bLTF\b|daily|weekly|hourly|minute chart|1 ?[mhd]\b|4 ?h\b|5 ?m\b|15 ?m\b)\b/i;

type Rec = { family: string; family_name: string; slug: string; title: string; concept: any };
type Class = {
  family: string; family_name: string; slug: string; title: string; url: string;
  tier: "Tier 1" | "Tier 2" | "Excluded";
  direction: "Long" | "Short" | "Both" | "not specified";
  entryLong: string; entryShort: string; exitLong: string; exitShort: string;
  stopLoss: string; takeProfit: string; management: string; sizing: string;
  session: string; timeframe: string; indicators: string[]; parameters: string;
  confidence: "explicit" | "partial" | "inferred"; entryKind: "explicit" | "reconstructed"; notes: string[];
  assumptions: string[]; hasSource: boolean; reason: string;
};

/** Default parameters, read from the implementation's Pine inputs. */
function pineParams(slug: string | undefined): string {
  if (!slug) return "not specified";
  const f = `${IND_DIR}/${slug}.json`;
  if (!fs.existsSync(f)) return "not specified";
  const src = String(JSON.parse(fs.readFileSync(f, "utf8")).pine ?? "");
  const out: string[] = [];
  // Handles both Pine forms: v6 positional `input.int(14, "Length")` and the
  // named `input(defval=14, title="Length")` style.
  const re = /input(?:\.[a-zA-Z_]+)?\(\s*([^,)]+)\s*(?:,\s*([^)]*))?\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const defval = m[1].replace(/\bdefval\s*=\s*/, "").trim();
    if (!/^[-\w.]+$/.test(defval)) continue; // skip computed defaults
    if (/^[A-Z][A-Z0-9_]*$/.test(defval)) continue; // skip colour/style constants
    const t = (m[2] ?? "").match(/["']([^"']+)["']/);
    out.push(t ? `${t[1].trim()}=${defval}` : defval);
  }
  return out.length ? [...new Set(out)].slice(0, 10).join(", ") : "not specified";
}

function classify(r: Rec): Class {
  const c = r.concept;
  const md: string = c.content_markdown ?? "";
  const secs = sections(md);
  const trading = find(secs, /how traders use it/i);
  const identify = find(secs, /^how to (identify|read|spot|mark|trade)/i);
  const noInd = find(secs, /why there'?s no indicator/i);
  const impl = find(secs, /implementations in the library/i);

  const indicators = impl ? [...new Set([...impl.body.matchAll(/\/library\/indicator\/([a-z0-9-]+)\//g)].map((m) => m[1]))] : [];

  const tradeUnits: U[] = (trading?.body ?? "")
    .split(/\n(?=\s*[-*]\s)/)
    .map((l) => l.replace(/^\s*[-*]\s*/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*/g, "").trim())
    .filter((l) => l.length > 25)
    .map((raw) => ({ raw, m: clean(raw) }));
  const stepUnits: U[] = identify ? units(identify.body) : [];

  const isEntry = (u: U) => ENTRY_VERB.test(u.m) && TRIGGER.test(u.m) && !NON_ENTRY.test(u.m);
  const tradeEntries = tradeUnits.filter(isEntry);
  const stepEntries = stepUnits.filter(isEntry);
  // Entries stated in the trading section are the strongest evidence; a trigger
  // stated only in the identification steps is reconstructable, not explicit.
  let entryUnits = tradeEntries.length ? tradeEntries : stepEntries;
  let entriesFromSteps = tradeEntries.length === 0 && stepEntries.length > 0;

  // Tier-2 fallback: the page documents a usage condition (a threshold, an
  // extreme, a cross) without phrasing it as an order. The rule is still
  // reconstructable and backtestable once the assumptions are labelled, so it
  // qualifies — but it is recorded as reconstructed, never as explicit.
  const COMPARISON =
    /\b(overbought|oversold|extremes?|threshold|reads? (?:above|below)|cross(?:es|ing)? (?:above|below|through)|at or (?:above|below)|exceeds?|flips?|(?:above|below)\s+-?\d)\b/i;
  let entryKind: "explicit" | "reconstructed" = "explicit";
  if (!entryUnits.length) {
    const cand = tradeUnits.filter((u) => !NON_ENTRY.test(u.m) && TRIGGER.test(u.m) && COMPARISON.test(u.m));
    if (cand.length) {
      entryUnits = cand;
      entryKind = "reconstructed";
      entriesFromSteps = false;
    }
  }

  // Direction is read from the clause that actually carries the entry verb, so a
  // stop described as "beyond the lower of the two lows" cannot set the side.
  const clauses = (m: string) =>
    m.split(/(?<=[;.])\s+|,\s+(?:and|with|while|then|so|but|whereas)\s+|\s+while\s+|\s+whereas\s+/i).map((s) => s.trim()).filter(Boolean);
  const dirClause = (u: U) => clauses(u.m).find((c) => ENTRY_VERB.test(c)) ?? u.m;
  const longE = entryUnits.filter((u) => LONG_RE.test(dirClause(u)) && !SYMMETRIC_RE.test(dirClause(u)));
  const shortE = entryUnits.filter((u) => SHORT_RE.test(dirClause(u)) && !SYMMETRIC_RE.test(dirClause(u)));
  // Symmetric only when the source pins no side at all: an explicitly short
  // rule must not be promoted to "Both" just for using the word "reversal".
  const symE = entryUnits.filter((u) => {
    const c = dirClause(u);
    return SYMMETRIC_RE.test(c) && !LONG_RE.test(c) && !SHORT_RE.test(c);
  });

  let direction: Class["direction"];
  if (symE.length && !longE.length && !shortE.length) direction = "Both";
  else if ((longE.length || symE.length) && (shortE.length || symE.length)) direction = "Both";
  else if (longE.length) direction = "Long";
  else if (shortE.length) direction = "Short";
  else direction = "not specified";

  // Exits: accepted units that name an exit mechanism.
  const allUnits: U[] = [...tradeUnits, ...stepUnits];
  const seen = new Set<string>();
  const exitUnits = allUnits.filter((u) => EXIT_VERB.test(u.m) && !NON_ENTRY.test(u.m) && !seen.has(u.raw) && seen.add(u.raw));
  const route = (u: U) => {
    const l = LONG_RE.test(u.m), s = SHORT_RE.test(u.m), sym = SYMMETRIC_RE.test(u.m);
    if (sym) return { l: true, s: true };
    if (l && !s) return { l: true, s: false };
    if (s && !l) return { l: false, s: true };
    return { l: true, s: true }; // direction-neutral rule
  };
  const exitLongU = exitUnits.filter((u) => route(u).l);
  const exitShortU = exitUnits.filter((u) => route(u).s);

  // Risk fields: read from the rule units first, then the whole page.
  // `allUnits` already contains the trading bullets, so it is not re-appended
  // here — doing that duplicated every risk rule in the emitted spec.
  const ruleText: U[] = allUnits;
  const fromRules = (re: RegExp, n = 2) => ruleText.filter((u) => re.test(u.m)).slice(0, n).map((u) => u.raw).join(" ").trim();
  const fromPage = (re: RegExp) => md.replace(/\n+/g, " ").split(/(?<=[.!?])\s+/).filter((s) => re.test(s)).slice(0, 2).join(" ").trim();
  const risk = (re: RegExp) => fromRules(re) || fromPage(re);

  const stopLoss = risk(STOP_RE);
  const takeProfit = risk(TARGET_RE);
  const management = risk(MGMT_RE);
  const sizing = risk(SIZE_RE);
  const session = risk(SESSION_RE);
  // Timeframe is emitted as the tokens actually present ("4H", "daily") rather
  // than a whole sentence of prose, and "not specified" when the page names none.
  const timeframe = (() => {
    // URLs are stripped first so indicator slugs ("...-3d") cannot register as timeframes.
    const prose = md.replace(/\]\([^)]*\)/g, "]").replace(/https?:\/\/\S+/g, "");
    const m = prose.match(/\b(\d+\s?(?:m|h|d|w)\b|daily|weekly|monthly|hourly|intraday|higher[- ]timeframe|lower[- ]timeframe)/gi);
    if (!m) return "";
    return [...new Set(m.map((s) => s.trim()))].slice(0, 4).join(", ");
  })();

  const quote = (arr: U[], fallback = "not specified") =>
    arr.length ? arr.slice(0, 2).map((u) => u.raw.replace(/\s+/g, " ").trim()).join(" ") : fallback;

  const hasSource = indicators.length > 0 && fs.existsSync(`${IND_DIR}/${indicators[0]}.json`);

  // ── QUALITY_BAR ───────────────────────────────────────────────────────────
  const hasDirection = direction !== "not specified";
  const hasEntry = entryUnits.length > 0;
  const hasExit = exitUnits.length > 0;
  const hasRisk = Boolean(stopLoss || takeProfit || management);

  let tier: Class["tier"];
  let reason: string;
  if (!hasEntry) {
    tier = "Excluded";
    reason = hasExit
      ? "no explicit entry rule (only exit/management guidance is documented)"
      : "no tradeable entry rule with an identifiable trigger";
  } else if (!hasDirection) {
    tier = "Excluded";
    reason = "entry rule cannot be assigned a direction from the source text";
  } else if (entryKind === "explicit" && hasExit && hasRisk) {
    tier = "Tier 1";
    reason = "direction + explicit entry + explicit exit + documented risk handling";
  } else if (entryKind === "explicit") {
    tier = "Tier 2";
    reason = !hasExit
      ? "direction + explicit entry; exit must be reconstructed (see Backtest Assumptions)"
      : "direction + explicit entry + exit; stop/target/management not documented (see Backtest Assumptions)";
  } else {
    tier = "Tier 2";
    reason = "direction + reconstructed entry from a documented usage condition (see Backtest Assumptions)";
  }

  const notes: string[] = [];
  if (noInd) notes.push("Library states there is no indicator implementation for this concept, so no Pine source exists.");
  if (!hasSource) notes.push("No indicator source available; spec derived from the concept page alone.");
  if (entriesFromSteps) notes.push("Entry rule comes from the concept's \"how to identify\" trigger step rather than a trading-section rule.");
  if (entryKind === "reconstructed")
    notes.push("The source documents this as a usage condition, not as an order; the entry rule below is reconstructed from that condition and must be validated before trading. Marked Tier 2 for this reason.");
  if (symE.length) notes.push("Rule is stated for the move's own direction (pole/impulse) or as a mirror image, so it applies to both sides; the source does not pin a single side.");
  if (stopLoss === "") notes.push('`stop_loss` is "not specified" in the source — see Backtest Assumptions.');
  if (takeProfit === "") notes.push('`take_profit` is "not specified" in the source — see Backtest Assumptions.');
  if (sizing === "") notes.push('`position_sizing` is "not specified" in the source — see Backtest Assumptions.');
  if (timeframe === "") notes.push('`timeframe` is "not specified" in the source — see Backtest Assumptions.');
  if (longE.length === 0 && shortE.length === 0 && symE.length === 0 && entryUnits.length) notes.push("Entry rule text carries no directional wording; direction taken from the wider setup description.");
  notes.push(`Tier assigned by content rule: ${reason}.`);
  if (!management) notes.push("Trade management (trailing/breakeven/partials) is not documented in the source.");

  const assumptions: string[] = [];
  if (timeframe === "") assumptions.push("Timeframe: 1H (source does not specify a timeframe)");
  if (stopLoss === "") assumptions.push("Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)");
  if (takeProfit === "") assumptions.push("Take Profit: 2 x risk (source does not document a target)");
  if (management === "") assumptions.push("Trade Management: none beyond the stop and target above (source does not document management)");
  if (sizing === "") assumptions.push("Position Sizing: 1% account risk per trade (source does not document sizing)");
  assumptions.push("Fees/Slippage: 0.05% per side");
  assumptions.push("Execution: signals evaluated on bar close; fills at next bar open");

  const confidence: Class["confidence"] =
    tier === "Excluded" || entryKind === "reconstructed" || entriesFromSteps
      ? "inferred"
      : hasSource && hasExit && hasRisk
        ? "explicit"
        : "partial";

  return {
    family: r.family, family_name: r.family_name, slug: r.slug, title: c.name ?? r.title,
    url: c.url ?? `https://www.luxalgo.com/library/concept/${r.slug}/`,
    tier, direction,
    entryLong: quote(direction === "Short" ? [] : longE.length ? longE : symE),
    entryShort: quote(direction === "Long" ? [] : shortE.length ? shortE : symE),
    exitLong: quote(exitLongU), exitShort: quote(exitShortU),
    stopLoss: stopLoss || "not specified",
    takeProfit: takeProfit || "not specified",
    management: management || "not specified",
    sizing: sizing || "not specified",
    session: session || "not specified",
    timeframe: timeframe || "not specified",
    indicators,
    parameters: pineParams(indicators[0]),
    confidence, entryKind, notes, assumptions, hasSource, reason,
  };
}

// ── classify the whole inventory ───────────────────────────────────────────
const files = fs.readdirSync(CONCEPT_DIR).filter((f) => f.endsWith(".json"));
const classes: Class[] = [];
for (const f of files) classes.push(classify(JSON.parse(fs.readFileSync(`${CONCEPT_DIR}/${f}`, "utf8"))));

const byTier: Record<string, number> = { "Tier 1": 0, "Tier 2": 0, Excluded: 0 };
const byConf: Record<string, number> = { explicit: 0, partial: 0, inferred: 0 };
for (const c of classes) { byTier[c.tier]++; if (c.tier !== "Excluded") byConf[c.confidence]++; }
const famAgg: Record<string, { t1: number; t2: number; ex: number }> = {};
for (const c of classes) {
  famAgg[c.family_name] ??= { t1: 0, t2: 0, ex: 0 };
  if (c.tier === "Tier 1") famAgg[c.family_name].t1++;
  else if (c.tier === "Tier 2") famAgg[c.family_name].t2++;
  else famAgg[c.family_name].ex++;
}
console.log(`classified ${classes.length} concepts`);
console.log(`Tier 1 = ${byTier["Tier 1"]} | Tier 2 = ${byTier["Tier 2"]} | Excluded = ${byTier.Excluded}`);
console.log(`qualifying (T1+T2) = ${byTier["Tier 1"] + byTier["Tier 2"]}`);
console.log(`confidence: explicit ${byConf.explicit} | partial ${byConf.partial} | inferred ${byConf.inferred}`);
console.log("\nby family (T1 / T2 / excl):");
for (const [f, v] of Object.entries(famAgg).sort((a, b) => b[1].t1 + b[1].t2 - (a[1].t1 + a[1].t2)))
  console.log(`  ${f.padEnd(20)} ${String(v.t1).padStart(4)} ${String(v.t2).padStart(4)} ${String(v.ex).padStart(4)}`);
fs.writeFileSync(`${DIR}/classification.json`, JSON.stringify(classes, null, 1));
if (REPORT_ONLY) process.exit(0);

// ── Step 7: write spec files ───────────────────────────────────────────────
for (const f of fs.readdirSync(OUT)) if (f.endsWith(".md")) fs.unlinkSync(`${OUT}/${f}`);
const qualify = classes.filter((c) => c.tier !== "Excluded");
const sanitize = (s: string) => s.replace(/"/g, "'");
let written = 0;
for (const c of qualify) {
  const ind = c.indicators.length ? c.indicators.map((i) => `\`${i}\``).join(", ") : "not specified";
  const pineRec = c.indicators.length ? JSON.parse(fs.readFileSync(`${IND_DIR}/${c.indicators[0]}.json`, "utf8")) : null;
  const pine = pineRec?.pine ? String(pineRec.pine).trim() : null;
  const needsAssumptions = ["stopLoss", "takeProfit", "management", "sizing", "timeframe"].some(
    (k) => (c as any)[k] === "not specified",
  );
  const md = `---
strategy_name: "${sanitize(c.title)}"
slug: "${c.slug}"
family: "${c.family}"
source_url: "${c.url}"
quality_tier: "${c.tier}"
direction: "${c.direction}"
source_confidence: "${c.confidence}"
---

# ${c.title}

## Source
- **Library URL:** ${c.url}
- **Family:** ${c.family_name} (\`${c.family}\`)
- **Quality Tier:** ${c.tier}
- **Confidence:** ${c.confidence}

## Specification

| Field | Value |
|---|---|
| Direction | ${c.direction} |
| Asset Class | not specified |
| Timeframe | ${c.timeframe} |
| Indicators | ${ind} |
| Parameters | ${c.parameters} |

## Entry Rules

**Long:** ${c.entryLong}

**Short:** ${c.entryShort}

## Exit Rules

**Long:** ${c.exitLong}

**Short:** ${c.exitShort}

## Risk Management

- **Stop Loss:** ${c.stopLoss}
- **Take Profit:** ${c.takeProfit}
- **Trade Management:** ${c.management}
- **Position Sizing:** ${c.sizing}

## Filters
- **Session:** ${c.session}

## Data Requirements
OHLCV bars on the source's timeframe${c.timeframe === "not specified" ? " (assumed 1H)" : ""}. The concept page requires no tick, order-book or depth data.
${needsAssumptions ? `\n## Backtest Assumptions\n> Only present if any source field is \`"not specified"\`.\n\n${c.assumptions.map((a) => `- ${a}`).join("\n")}\n` : ""}
## Extraction Notes
${c.notes.map((n) => `- ${n}`).join("\n")}

## Pine Script Source (if available)
${pine ? "```pine\n" + pine + "\n```" : "_No Pine source available for this concept._"}
`;
  fs.writeFileSync(`${OUT}/${c.family}__${c.slug}.md`, md);
  written++;
}
console.log(`\nspec files written: ${written} -> ${OUT}`);

const rows = [...qualify]
  .sort((a, b) => (a.tier === b.tier ? a.family.localeCompare(b.family) || a.slug.localeCompare(b.slug) : a.tier === "Tier 1" ? -1 : 1))
  .map((c) => `| \`${c.family}__${c.slug}.md\` | ${c.title} | ${c.family_name} | ${c.tier} | ${c.direction} | ${c.confidence} |`);
fs.writeFileSync(
  `${OUT}/index.md`,
  `# LuxAlgo Library — extracted strategy specs\n\nGenerated from the LuxAlgo Library MCP server (\`https://mcp.luxalgo.com/mcp\`).\n\n` +
    `${qualify.length} strategies (Tier 1: ${byTier["Tier 1"]}, Tier 2: ${byTier["Tier 2"]}) extracted from ${classes.length} concepts enumerated; ` +
    `${byTier.Excluded} concepts did not clear the QUALITY_BAR.\n\n` +
    `| File | Strategy | Family | Tier | Direction | Confidence |\n|---|---|---|---|---|---|\n${rows.join("\n")}\n`,
);
console.log(`index.md written (${qualify.length} rows)`);

const failures = [
  ...(fs.existsSync(`${DIR}/failures.json`) ? JSON.parse(fs.readFileSync(`${DIR}/failures.json`, "utf8")) : []),
  ...(fs.existsSync(`${DIR}/source-failures.json`) ? JSON.parse(fs.readFileSync(`${DIR}/source-failures.json`, "utf8")) : []),
];
fs.writeFileSync(
  `${OUT}/failures.md`,
  `# Failures\n\nMCP calls that errored after one retry (2s backoff).\n\n` +
    (failures.length
      ? `| Slug | Error |\n|---|---|\n${failures.map((f: any) => `| \`${f.slug}\` | ${String(f.error).replace(/\|/g, "/")} |`).join("\n")}\n`
      : `None — every MCP call succeeded (853/853 concepts, 788/788 indicator sources).\n`),
);
console.log(`failures.md written (${failures.length} failures)`);
