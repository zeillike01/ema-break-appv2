# LuxAlgo Library → backtest-ready strategy specs

Extraction pipeline for the LuxAlgo Library MCP server (`https://mcp.luxalgo.com/mcp`,
JSON-RPC over streamable HTTP, stateless, server `luxalgo` v1.5.0).

**Result: 208 strategy specs (69 Tier 1, 139 Tier 2) out of 853 concepts enumerated
across all 17 families, 0 failures.** Machine-checked by `validate.ts`, which exits
non-zero on any hard failure.

## Pipeline

| Step | Command | Output |
|---|---|---|
| 1. Enumerate | `bun run lux:inventory` | `inventory.json` — 17 families, 853 concepts (paginated, no page left behind) |
| 3. Fetch content | `bun run lux:fetch` | `raw/concept/*.json` (853), `raw/indicator/*.json` (788 Pine sources), `source-failures.json` |
| 2/4/5/6. Classify + extract | `bun run lux:extract` | `classification.json`, `strategies/*.md` (one per strategy), `index.md`, `failures.md` |
| 8. Validate | `bun run lux:validate` | pass/fail report + summary table |

Both fetchers are resumable (each slug is cached to disk and skipped on re-run) and
retry once after a 2 s delay before recording a failure. Every MCP call succeeded.

## QUALITY_BAR as applied

| Tier | Rule | Count |
|---|---|---|
| **Tier 1** | direction + **explicit** entry rule (trade verb + trigger) + explicit exit + documented risk handling (stop, target or management) | 69 |
| **Tier 2** | direction + entry rule that is explicit (139 − 53) or reconstructed from a documented usage condition (53); exit and/or risk documented, or supplied by a labelled `Backtest Assumptions` section | 139 |
| **Excluded** | no identifiable entry rule with a trigger (225), entry rule with no direction stated in the source (283), exit/management guidance only with no entry (137) | 645 |

`source_confidence` is `explicit` (59) when rules and a Pine implementation corroborate
each other, `partial` (96) when a field or the Pine source is missing, and `inferred`
(53) when the entry had to be reconstructed from a usage condition instead of an order.

## How rules are extracted

Nothing in a source field is invented: each value is either the source's own rule
sentence, verbatim, or the literal string `not specified`.

- **Rules** come from the `## How traders use it` bullets and the numbered trigger steps
  of `## How to identify …`.
- **Entry rules** require a trade-execution verb (`enter`, `buys`, `sells`, `go long`,
  `take or hold longs`, `fade the …`) **and** a trigger/condition. Prose about a concept
  does not qualify.
- **Non-entries are filtered**: prohibitions ("as a prohibition on new entries"),
  cautions ("ruinous tail risk"), analytical framing ("is read as a selling climax"),
  benchmarks, and sizing/statistics methodology.
- **Direction** is read from the clause that carries the entry verb, so a stop described
  as "beyond the lower of the two lows" cannot set the side. Adjective uses of
  long/short ("short-term", "a short moving average"), oscillator scale readings
  ("below 20") and timeframe phrases ("higher timeframe") are masked before matching.
- **Symmetric setups** ("in the XA direction", "an old high or low", "stops gather
  beyond the extremes") are recorded as `direction: Both`, with a note; an explicitly
  one-sided rule is never promoted to Both.
- **Parameters** are read from the implementation's Pine inputs (both the v6 positional
  `input.int(14, "Length")` and named `defval=` forms), with colour/style constants dropped.

## Honest limitations

- **Step 2 selects everything.** All 853 concept pages carry a `How traders use it`
  section, so Step 2's own filter qualifies 853/853 and carries no information; all
  discrimination happens in Step 4. Coverage is therefore reported as 208/853 (24.4%).
- **No Pine in this library executes trades.** 0 of 788 indicator sources contain
  `strategy.entry`, `strategy.exit` or `strategy()`. Every source is an `indicator(…)`
  script, so Step 2's third criterion (source contains trade-execution logic) matches
  nothing. Exits and stops are always derived from the concept page.
- **Extraction is regex/rule-based, not a language model.** Precision was spot-checked
  across tiers (see `classification.json` for the per-concept reason line) but not
  exhaustively audited; the 53 `inferred` Tier-2 entries carry the highest risk of a
  rule that reads as a usage note rather than an order, and each one says so in its
  `## Extraction Notes`.
- **Known misses.** Directionless XABCD completions — `butterfly`, `crab`, `cypher`,
  `shark`, `abcd`, `5-0` — are real strategies but are excluded because the page never
  names a side ("look for rejection before positioning"); the same page text for
  `gartley`/`bat` does name a direction and those are Tier 1. Profit-target taxonomies
  (`measured-move`, `profit-target-taxonomy`) are excluded because they size targets for
  someone else's entry.
- **These are extraction artifacts, not validated edges.** No strategy here has been
  forward-tested; `Backtest Assumptions` values (ATR stop, 2R target, 1% risk, 0.05%
  costs) are placeholders that make a spec runnable, and are labelled as such in every
  file that uses them.

## Reproducing from scratch

```bash
bun run lux:inventory   # 17 families, 853 concepts
bun run lux:fetch       # raw/concept + raw/indicator (~22 s, resumable)
bun run lux:extract     # 208 specs + index.md + failures.md
bun run lux:validate    # exits 0 only if all checks pass
```

Raw MCP responses are cached under `raw/`, so classify/extract/validate re-run offline
and deterministically.
