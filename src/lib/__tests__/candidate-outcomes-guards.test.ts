/**
 * GUARDS for the Stage 2 replay layer (2026-10-10).
 *
 * These pin the three promises that are easy to break by accident and hard to
 * notice: the daily job's REQUEST BUDGET (one kline batch per pair, nothing
 * else), the fact that the replayer reuses the shipped exit functions instead
 * of re-implementing them, and the cron wiring itself.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const convex = (f: string) => fs.readFileSync(path.join(__dirname, "..", "..", "convex", f), "utf8");
const lib = (f: string) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

describe("request budget — Stage 2 adds one daily kline batch and nothing else", () => {
  const src = convex("candidateOutcomes.ts");

  it("imports fetchKlines and no other MEXC fetcher", () => {
    const fetchers = src.match(/from "\.\.\/lib\/mexc\/mexcFetchers"/)?.[0];
    expect(fetchers).toBeDefined();
    const importLine = src.split("\n").find((l) => l.includes("mexcFetchers"))!;
    expect(importLine).toContain("fetchKlines");
    for (const fn of ["fetchDepth", "fetchTrades", "fetchTicker", "fetchAllTickers", "fetchFundingRate", "fetchContractSize", "fetchHtfTrend"]) {
      expect(importLine).not.toContain(fn);
    }
  });

  it("never fetches klines more than once per pair per run (no per-candidate fetch)", () => {
    const calls = src.match(/fetchKlines\(/g) ?? [];
    // Exactly two call sites: the pair loop in the backfill and the one small
    // window in the parity check. A third would mean a per-candidate fetch.
    expect(calls.length).toBe(2);
  });

  it("aggregates the 5m series from the 1m fetch instead of requesting it", () => {
    expect(src).toContain("aggregateBars(");
    expect(src).not.toContain('"5m"');
  });
});

describe("reuse — the replayer prices exits with the shipped code paths", () => {
  const src = convex("candidateOutcomes.ts");

  it("calls the shared replay + plan modules", () => {
    expect(src).toContain('from "../lib/exit-replay"');
    expect(src).toContain('from "../lib/exit-replay-plan"');
    expect(src).toContain("replayExit(");
    expect(src).toContain("planEntry(");
  });

  it("does not re-implement the lock bracket", () => {
    // The r-lock maths lives in r-lock.ts / exit-replay.ts only.
    expect(src).not.toContain("rLockBarStep(");
    expect(src).not.toContain("Math.floor((peakR");
  });

  it("never stores an incomplete replay as an outcome", () => {
    expect(src).toMatch(/if \(!out\.complete\) \{[\s\S]{0,120}continue;/);
  });
});

describe("replay start point — a replay must price from the ENTRY, not the fetch start", () => {
  const src = convex("candidateOutcomes.ts");

  it("every replayExit call passes entryTime", () => {
    // `bars` is the whole ~74h fetch. Without entryTime, replayExit falls back
    // to bars[0].openTime and prices pre-entry bars against the bracket while
    // measuring the 48h horizon from ~74h before the decision.
    const calls = src.match(/replayExit\(\{[\s\S]*?\}\);/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toContain("entryTime:");
  });

  it("the backfill uses the planned entry bar's time", () => {
    expect(src).toMatch(/entryTime: plan\.entryTime/);
  });

  it("the parity check uses the recorded entry time", () => {
    expect(src).toMatch(/entryTime: t\.entryTime/);
  });

  it("only reads decisions whose horizon has already closed", () => {
    // Reading up to `now` fetched 3x the docs and discarded two thirds as
    // skippedPending, on every pair batch.
    expect(src).toMatch(/const decisionToTs = now - \(DEFAULT_HORIZON_MS/);
    expect(src).toMatch(/toTs: decisionToTs > fromTs \? decisionToTs : now/);
  });
});

describe("parity coverage advances", () => {
  const src = convex("candidateOutcomes.ts");

  it("skips trades that already have a parity row", () => {
    expect(src).toContain("parityCheckedIds");
    expect(src).toMatch(/pool\.filter\(\(t\) => !checked\.includes\(t\.id\)\)/);
  });

  it("surfaces the un-checked backlog instead of hiding it", () => {
    expect(src).toContain("closed trades still unchecked parity");
  });
});

describe("retention can actually keep up with inflow", () => {
  it("the replay prune drains to a cap instead of one batch", () => {
    const src = convex("candidateOutcomes.ts");
    expect(src).toContain("PRUNE_CAP_OUTCOMES");
    expect(src).toMatch(/while \(deleted < cap\)/);
    expect(src).toContain("backlog");
  });

  it("the candidate-log prune drains instead of one 200-row batch", () => {
    const src = convex("candidateLog.ts");
    expect(src).toMatch(/while \(deleted < PRUNE_CAP\)/);
  });
});

describe("cron wiring", () => {
  const src = convex("crons.ts");

  it("schedules the backfill and parity jobs once each, daily", () => {
    expect((src.match(/candidateOutcomes\.backfillCandidates/g) ?? []).length).toBe(1);
    expect((src.match(/candidateOutcomes\.checkPaperParity/g) ?? []).length).toBe(1);
    for (const [job, fn] of [
      ["ema-outcome-backfill", "internal.candidateOutcomes.backfillCandidates"],
      ["ema-parity-check", "internal.candidateOutcomes.checkPaperParity"],
    ] as const) {
      const at = src.indexOf(`"${job}"`);
      expect(at, `${job} cron missing`).toBeGreaterThan(0);
      const block = src.slice(at, at + 250);
      expect(block).toContain(fn);
      // the schedule argument follows the job name
      expect(block).toMatch(/"[0-9*\/, ]+"/);
    }
  });

  it("prunes the replay tables on a bounded interval", () => {
    expect(src).toContain("cleanup-ema-replay");
    expect(src).toContain("pruneReplayTables");
  });

  it("staggered the new daily jobs on the wall clock, not on the deploy instant", () => {
    // `interval({ hours: 24 })` is anchored to the deploy time, so every such
    // job fires in the same second — one thundering herd of heavy mutations.
    for (const job of [
      "cleanup-candidate-log",
      "cleanup-ema-replay",
      "ema-exec-backfill",
      "ema-liq-anomaly-scan",
      "ema-rollup-daily",
      "cleanup-ema-rollups",
    ]) {
      const at = src.indexOf(`"${job}"`);
      expect(at, `${job} missing`).toBeGreaterThan(0);
      // `crons.cron(` precedes the job name; the comments above it explain the
      // stagger, so widen the window backwards.
      const block = src.slice(Math.max(0, at - 900), at + 300);
      expect(block, `${job} should use crons.cron`).toContain("crons.cron(");
      expect(block.slice(block.lastIndexOf("crons.")), `${job} must not be an interval`).not.toContain(
        "{ hours: 24 }",
      );
    }
  });
});

describe("report readers cannot truncate silently", () => {
  const src = convex("emaReports.ts");

  it("the live readers are paged and resumable", () => {
    expect(src).toContain("nextCursor");
    expect(src).toMatch(/cursor: v\.optional\(v\.number\(\)\)/);
  });

  it("the report reads rollups first and bounds the live fallback", () => {
    expect(src).toContain("collectRollupRows");
    expect(src).toContain("MAX_FALLBACK_QUERIES");
    expect(src).toContain("MAX_PAGES_PER_DAY");
  });

  it("an incomplete window is disclosed in the payload", () => {
    expect(src).toContain("COVERAGE INCOMPLETE");
    expect(src).toContain("coverage");
    expect(src).toContain("daysUncovered");
  });

  it("passes the SEP11 universe so rule 5 can be checked", () => {
    expect(src).toContain("SEP11_25_SNAPSHOT");
    expect(src).toMatch(/universe: SEP11_25_SNAPSHOT/);
  });

  it("systemEventList honours its kind filter", () => {
    expect(src).toMatch(/args\.kind \? rows\.filter\(\(r\) => r\.kind === args\.kind\)/);
  });
});

describe("incremental rollups — the report must not rescan 45 days of fat docs", () => {
  const rollups = convex("emaRollups.ts");
  const reports = convex("emaReports.ts");
  const schema = convex("schema.ts");

  it("stores compact rows split under the document limit", () => {
    expect(rollups).toContain("ROLLUP_PART_BYTES");
    expect(rollups).toContain("export function splitParts");
    expect(rollups).toMatch(/JSON\.stringify\(buf\)\.length > maxBytes/);
  });

  it("maps rows through the SAME functions the paged reader uses", () => {
    // If these diverge, the report changes the day the rollup starts covering.
    expect(rollups).toMatch(/import \{[\s\S]{0,120}decisionRowsFromDoc[\s\S]{0,120}\} from "\.\/emaReports"/);
    expect(rollups).toContain("outcomeRowFromDoc(row)");
    expect(reports).toContain("export function decisionRowsFromDoc");
    expect(reports).toContain("export function outcomeRowFromDoc");
    // One definition of each mapping, not two that could drift.
    expect((reports.match(/const components: Record<string, number \| null> = \{\};/g) ?? []).length).toBe(1);
  });

  it("never marks a day covered before its outcomes settle", () => {
    // Rolling up day D on D+1 stores no outcomes and marks it covered: silent
    // data loss. The lag is load-bearing.
    expect(rollups).toMatch(/export const ROLLUP_LAG_DAYS = \d/);
    expect(rollups).toMatch(/windowDayKeys\(now - ROLLUP_LAG_DAYS \* DAY_MS, days\)/);
  });

  it("coverage is an explicit singleton index, not a scan", () => {
    expect(rollups).toContain("emaRollupState");
    expect(rollups).toContain("coveredDays");
    expect(schema).toContain("emaRollupState: defineTable");
    expect(schema).toMatch(/emaRollup: defineTable\(\{[\s\S]{0,600}index\("by_kind_day"/);
  });

  it("is idempotent per day and self-draining on retention", () => {
    expect(rollups).toMatch(/for \(const row of existing\) \{[\s\S]{0,80}ctx\.db\.delete/);
    expect(rollups).toMatch(/while \(deleted < 5000\)/);
  });

  it("is scheduled, and the rollup job runs before the outcome backfill", () => {
    const crons = convex("crons.ts");
    expect(crons).toContain("ema-rollup-daily");
    expect(crons).toContain("cleanup-ema-rollups");
    const rollupAt = crons.indexOf('"ema-rollup-daily"');
    const backfillAt = crons.indexOf('"ema-outcome-backfill"');
    expect(rollupAt).toBeGreaterThan(0);
    expect(rollupAt).toBeGreaterThan(backfillAt); // runs after the backfill...
    const block = crons.slice(rollupAt, rollupAt + 120);
    expect(block).toContain('"40 3 * * *"'); // ...and still before the 04:10 report
    expect(crons.slice(crons.indexOf('"ema-daily-report"')).slice(0, 120)).toContain('"10 4 * * *"');
  });
});

describe("parity matching is strict, and rules 4/5 are enforced", () => {
  it("a reason mismatch is a mismatch even when R is close", () => {
    const src = lib("exit-replay.ts");
    expect(src).toContain("reasonClose5");
    expect(src).toContain("export const REASON_TOLERANCE_R");
    expect(src).toMatch(/const reasonMatch5 = five\.exitReason === rec;/);
    expect(src).not.toMatch(/reasonMatch5 = five\.exitReason === rec \|\|/);
  });

  it("the promotion gate needs both halves, the holdout and the SEP11 sign", () => {
    const src = lib("ema-reports.ts");
    expect(src).toContain("export function promotionCheck");
    expect(src).toMatch(/bothHalvesPositive && holdoutPass === true && sameSign === true/);
    expect(src).toContain("rules 4/5 BLOCK promotion");
  });
});

describe("module graph and single sources of truth (2026-10-10 second pass)", () => {
  it("emaReports and emaRollups do not import each other statically", () => {
    // emaReports needed windowDayKeys and emaRollups needed
    // decisionRowsFromDoc, which made the two Convex modules import each other.
    // A cycle across function modules is fragile under bundling, so the day
    // helpers moved to the pure lib.
    const reports = convex("emaReports.ts");
    const rollups = convex("emaRollups.ts");
    expect(reports).not.toMatch(/import[\s\S]{0,200}from "\.\/emaRollups"/);
    expect(rollups).toMatch(/from "\.\.\/lib\/ema-days"/);
    expect(reports).toMatch(/from "\.\.\/lib\/ema-days"/);
    expect(lib("ema-days.ts")).toContain("export function windowDayKeys");
  });

  it("a day that hits a per-day cap is NOT marked covered", () => {
    const rollups = convex("emaRollups.ts");
    expect(rollups).toContain("truncated");
    expect(rollups).toMatch(/if \(res\?\.truncated\) \{[\s\S]{0,500}continue;/);
    expect(rollups).toMatch(/MAX_OUTCOME_PAGES/);
  });

  it("one skip-row builder, shared by both books", () => {
    const paper = convex("strategyEngine.ts");
    const live = convex("liveBrokerRuntime.ts");
    expect(paper).toContain("const skipRow = makeSkipRow");
    expect(paper).toContain("makeSkipRow");
    expect(live).toContain("makeSkipRow");
    // No second, locally-written copy of the row literal.
    expect(paper).not.toMatch(/function skipRow\(m: MetricSnapshot/);
  });

  it("the shared `reports` table keeps its EMA rows bounded, kind-scoped", () => {
    const reports = convex("emaReports.ts");
    const crons = convex("crons.ts");
    // The EMA report is one row a day, forever, on the table the Wolfe book
    // ALSO full-scans. Without retention both grow without bound.
    expect(reports).toContain("pruneEmaReports");
    expect(reports).toMatch(/q\.eq\("kind", "ema-daily"\)/);
    // Must never be able to touch the Wolfe rows it shares the table with.
    const at = reports.indexOf("export const pruneEmaReports");
    const body = reports.slice(at, at + 1200);
    expect(body).toContain('"ema-daily"');
    expect(body).not.toMatch(/delete\(\)\)?\s*;\s*\/\/\s*all rows/);
    expect(crons).toContain("cleanup-ema-reports");
  });

  it("the coverage singleton self-heals a duplicate", () => {
    const rollups = convex("emaRollups.ts");
    const at = rollups.indexOf("export const markCovered");
    const body = rollups.slice(at, at + 1600);
    expect(body).toMatch(/emaRollupState"\).take\(5\)/);
    expect(body).toMatch(/docs\.slice\(1\)/);
  });

  it("the snapshot's flow bias respects flowValid", () => {
    const inst = lib("ema-instrumentation.ts");
    expect(inst).toMatch(/fb: rate\(metrics\?\.flowBias, metrics\?\.flowValid\)/);
  });
});

describe("no dead exports left in the replay layer", () => {
  it("variantSpecs is gone (it duplicated defaultVariants)", () => {
    expect(lib("exit-replay.ts")).not.toContain("export function variantSpecs");
  });

  it("entryBarAfter is actually used by the parity path", () => {
    expect(convex("candidateOutcomes.ts")).toContain("entryBarAfter(");
  });

  it("latestReport has no argument it ignores", () => {
    const src = convex("emaReports.ts");
    const at = src.indexOf("export const latestReport");
    expect(src.slice(at, at + 200)).toContain("args: {}");
  });
});

describe("planning helpers stay pure", () => {
  it("exit-replay-plan.ts has no I/O and no clock", () => {
    const src = lib("exit-replay-plan.ts");
    expect(src).not.toContain("Date.now");
    expect(src).not.toContain("fetch(");
    expect(src).not.toContain("ctx.");
  });
});

/**
 * THIRD-PASS AUDIT GUARDS (2026-10-10). Each of these pins a defect that had no
 * guard, and each failed against the pre-fix source.
 */
describe("third-pass audit — the reads and writes that silently lost coverage", () => {
  const outcomes = convex("candidateOutcomes.ts");

  it("outcomeSummary pages the window instead of taking the OLDEST `limit` rows", () => {
    // `by_key` is (tickTs, book, pair, variant) — ascending — so a bare
    // `.take(limit)` returned the oldest slice of a `sinceTs` window and a
    // "14-day" summary was really the first ~3 days.
    const at = outcomes.indexOf("export const outcomeSummary");
    const body = outcomes.slice(at, outcomes.indexOf("export const paritySummary"));
    // Match a CALL, not the explanatory comment that names the old pattern.
    expect(body).not.toMatch(/\.take\(limit\)\s*;/);
    expect(body).toContain("truncated");
    expect(body).toContain("scanned");
  });

  it("storeParity persists whether the replay could evaluate the trade", () => {
    expect(outcomes).toContain("complete5: res.complete5");
    expect(outcomes).toContain("complete1: res.complete1");
  });

  it("paritySummary separates 'not evaluated' from 'not a mismatch'", () => {
    expect(outcomes).toContain("notEvaluated:");
    expect(outcomes).toMatch(/notEvaluated:[^\n]*complete5 === false/);
  });

  it("a multi-batch run accumulates instead of overwriting the previous batch", () => {
    const at = outcomes.indexOf("export const finishRun");
    const body = outcomes.slice(at, outcomes.indexOf("// ── the daily backfill"));
    expect(body).toContain("prev?.errors");
    expect(body).toContain("(prev?.barsFetched ?? 0) + args.barsFetched");
    expect(body).toContain("(prev?.resolved ?? 0) + args.resolved");
    // A clean final batch must not report "ok" over an earlier batch's errors.
    expect(body).toContain('priorErrors.length > 0 || args.errors.length > 0 ? "partial"');
  });

  it("the three prunes fit inside one mutation's write budget", () => {
    // Convex allows 16,000 documents written per mutation; all three drains run
    // in the same one, so 5000+5000+5000 was a 6% margin.
    const small = outcomes.match(/const PRUNE_CAP_SMALL = (\d+)/)?.[1];
    const big = outcomes.match(/const PRUNE_CAP_OUTCOMES = (\d+)/)?.[1];
    expect(Number(big) + 2 * Number(small)).toBeLessThanOrEqual(10_000);
    expect((outcomes.match(/PRUNE_CAP_SMALL,/g) ?? []).length).toBe(2);
  });
});

describe("third-pass audit — the execution backfill reaches the rows it exists for", () => {
  it("scans the OLDEST closed trades first", () => {
    const src = convex("executionRecord.ts");
    const at = src.indexOf("export const backfillExecutionRecords");
    const body = src.slice(at, src.indexOf("export const scanLiquidationAnomalies"));
    // Rows written BEFORE the instrumentation are the oldest ones: a descending
    // scan took the newest `limit` (almost all already backfilled) and never
    // reached them.
    expect(body).toContain('.order("asc")');
    expect(body).not.toContain('.order("desc")');
  });

  it("recentExecRecords queries the book it was asked for", () => {
    const src = convex("executionRecord.ts");
    const at = src.indexOf("export const recentExecRecords");
    const body = src.slice(at);
    expect(body).toContain('book === "live"');
    expect(body).toContain('query("liveTrades")');
  });
});

describe("third-pass audit — a partially covered window can never look full", () => {
  const reports = convex("emaReports.ts");

  it("discloses days whose live read returned no rows", () => {
    // candidateLog retains 30 days and the report window is 45, so the tail of
    // the window simply does not exist yet during catch-up. Those days were
    // counted as "read live" — a 30-day analysis wearing a 45-day label.
    expect(reports).toContain("emptyDays");
    expect(reports).toContain("COVERAGE GAP");
    expect(reports).toContain("CANDIDATE_LOG_RETENTION_DAYS");
  });

  it("detects an empty day from the LIVE READS, not the shared array delta", () => {
    // A truncated day already contributed rollup rows, so its live rows are all
    // de-duplicated and a `decisions.length` delta would call it empty.
    expect(reports).toContain("liveDocs += dec.docsRead");
    expect(reports).toContain("liveDocs += out.docsRead");
    expect(reports).toContain("if (liveDocs === 0) emptyDays.push(day)");
  });

  it("rule 9's forward sample is scoped to the gate the threshold governs", () => {
    const libsrc = lib("ema-reports.ts");
    expect(libsrc).toMatch(/name: "chaseStreak"[^}]*gate: "streak"/);
    expect(libsrc).toContain("frozenSamples");
  });
});
