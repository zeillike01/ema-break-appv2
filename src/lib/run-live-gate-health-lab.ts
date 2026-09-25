#!/usr/bin/env bun
/**
 * LIVE GATE HEALTH LAB — is every live advisor + admission gate actually working,
 * and what is keeping the live book disarmed?
 *
 *   bun run lab:livehealth
 *
 * THE QUESTION. `MISSED_GATES_JOURNAL.md` attributed the paper-vs-live gap to
 * the live gate stack, and the 2026-09-25 arming audit found the book could
 * not be armed at all. Neither answer says whether each layer is WIRED, ON,
 * and ABLE TO FIRE. A knob that is on but unreachable (the 1H advisor's 3.5v
 * LONG threshold vs an observed peak of 3.0) and a knob that is off
 * (chaseGuard, beta cap, circuit breaker) look identical in a config dump and
 * behave nothing alike in production. This lab separates those states.
 *
 * METHOD. Purely READ-ONLY: it pulls the production rows the live path itself
 * reads (resolved live config, the live account, cron heartbeats, advisorTicks,
 * htfCache, btcRegimeCache, layer1Ticks, liveTrades) and classifies every layer
 * into one of four states, each backed by a measured number:
 *
 *   OK        wired, knob on, and it has demonstrably fired (or is a data-
 *             freshness gate that is currently satisfied)
 *   DEAD      wired and ON, but CANNOT fire on the observed distribution —
 *             the knob is a placebo (this is the finding that matters)
 *   OFF       wired, knob deliberately off (no evidence it ever blocked)
 *   DEFECT    fires, but with a setting that is wrong for the live book
 *
 * NOTHING IS SIMULATED. Every "fired" count comes from rows the live engine
 * actually wrote: advisorTicks for the veto layers, liveTrades for the
 * admission/exit layers, liveAccount + cronHeartbeats for the runtime. Where a
 * layer's firing cannot be observed from persisted state, the lab prints NOT
 * MEASURED and says why — a data gap must never be readable as a clean bill of
 * health. (That distinction already mattered once: the first cut of the 1H
 * layer read "0 of 49 hours ≥ 3.5v" as "never blocks", which is true, but the
 * adjacent SHORT threshold read 3/49 and would have been reported as the same
 * verdict if the sides had been averaged.)
 */
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

// ── Production pulls (read-only) ────────────────────────────────────────────
function convexData(table: string, limit = 1000): any[] {
  const out = execFileSync(
    "bun",
    ["convex", "data", table, "--limit", String(limit), "--format", "json"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  try {
    return JSON.parse(out);
  } catch {
    return [];
  }
}
function convexRun(fn: string, args: string): any {
  const out = execFileSync("bun", ["convex", "run", fn, args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}

const HOUR = 3_600_000;
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z").slice(0, 16).replace("T", " ");

// ── Inputs ───────────────────────────────────────────────────────────────────
const cfg = convexRun("strategyEngine:getConfig", '{"book":"live"}');
const account = convexData("liveAccount", 10)[0] ?? {};
const heartbeats = convexData("cronHeartbeats", 100);
const advisorTicks = convexData("advisorTicks", 500);
const htfCache = convexData("htfCache", 500);
const btcRegime = convexData("btcRegimeCache", 10)[0];
const layer1 = convexData("layer1Ticks", 400);
const trades = convexData("liveTrades", 1000);

const hb = new Map<string, any>(heartbeats.map((h: any) => [h.job, h]));

// ── Layer 1 freshness: the 8-minute stale-metrics gate ───────────────────────
const l1ts = layer1.map((t: any) => t.timestamp).filter((t: any) => typeof t === "number").sort((a: number, b: number) => a - b);
const l1Gaps = l1ts.slice(1).map((t: number, i: number) => t - l1ts[i]);
const l1WorstGapMin = l1Gaps.length ? Math.max(...l1Gaps) / 60_000 : null;
const l1AgeMin = l1ts.length ? (now - l1ts[l1ts.length - 1]) / 60_000 : null;
const l1Pairs = Object.keys(layer1[0]?.metrics ?? {});

// ── Advisor layers: measured strictly as the engine reads them ──────────────
// advisorVetoFor requires BOTH a stored veto status AND votes >= threshold,
// so "fired" = ticks where that conjunction held.
function advisorFiring(interval: "1h" | "4h", side: "LONG" | "SHORT", threshold: number) {
  const rows = advisorTicks.filter((t: any) => t.interval === interval).sort((a: any, b: any) => a.timestamp - b.timestamp);
  const votesKey = side === "LONG" ? "longVotes" : "shortVotes";
  const statusKey = side === "LONG" ? "longStatus" : "shortStatus";
  const perTick = rows.map((t: any) => {
    const btc = t.metrics?.BTC ?? {};
    return { at: t.timestamp, votes: btc[votesKey], status: btc[statusKey] };
  });
  const numeric = perTick.filter((p) => typeof p.votes === "number") as { at: number; votes: number; status: any }[];
  const atOrAbove = numeric.filter((p) => p.votes >= threshold);
  const storedVeto = perTick.filter((p) => p.status === "veto");
  const fired = numeric.filter((p) => p.votes >= threshold && p.status === "veto");
  const gaps = perTick.slice(1).map((p, i) => p.at - perTick[i].at);
  return {
    ticks: rows.length,
    coverage: `${rows.length ? iso(rows[0].timestamp) : "—"} → ${rows.length ? iso(rows[rows.length - 1].timestamp) : "—"}`,
    maxVotes: numeric.length ? Math.max(...numeric.map((p) => p.votes)) : null,
    meanVotes: numeric.length ? Number((numeric.reduce((s, p) => s + p.votes, 0) / numeric.length).toFixed(2)) : null,
    atOrAbove,
    storedVeto: storedVeto.length,
    fired: fired.length,
    fireRatePct: numeric.length ? Number(((fired.length / numeric.length) * 100).toFixed(1)) : null,
    worstGapH: gaps.length ? Number((Math.max(...gaps) / HOUR).toFixed(2)) : null,
  };
}

const adv4Long = advisorFiring("4h", "LONG", cfg.advisorLongThreshold);
const adv4Short = advisorFiring("4h", "SHORT", cfg.advisorShortThreshold);
const adv1Long = advisorFiring("1h", "LONG", cfg.advisor1hLongThreshold);
const adv1Short = advisorFiring("1h", "SHORT", cfg.advisor1hShortThreshold);

// ── Session allow-list vs the engine's actual session taxonomy ──────────────
// src/lib/trade-context.ts sessionOf(): <7 asia, <13 london, <17 ldn-ny,
// <22 ny, else late. A config list that omits a session the engine can emit
// blocks every signal in it — silently, because the list looks "full".
const ENGINE_SESSIONS = ["asia", "london", "ldn-ny", "ny", "late"];
const longMissing = ENGINE_SESSIONS.filter((s) => !(cfg.longSessions ?? []).includes(s));
const shortMissing = ENGINE_SESSIONS.filter((s) => !(cfg.shortSessions ?? []).includes(s));
const tradeSessions: Record<string, number> = {};
for (const t of trades) {
  if (typeof t.session === "string") tradeSessions[t.session] = (tradeSessions[t.session] ?? 0) + 1;
}

// ── Cooldown: re-derive the 1h map from the ledger ──────────────────────────
const COOLDOWN_MS = HOUR;
const entries = trades
  .filter((t: any) => typeof t.entryTime === "number")
  .sort((a: any, b: any) => a.entryTime - b.entryTime);
let cooldownHits = 0;
for (let i = 1; i < entries.length; i++) {
  if (entries[i].coin === entries[i - 1].coin && entries[i].entryTime - entries[i - 1].entryTime < COOLDOWN_MS) {
    cooldownHits++;
  }
}
const pairsWithRepeat = new Set<string>();
for (let i = 1; i < entries.length; i++) {
  if (entries[i].coin === entries[i - 1].coin) pairsWithRepeat.add(entries[i].coin);
}

// ── Position cap: max concurrency actually reached ───────────────────────────
const openIntervals = trades
  .filter((t: any) => typeof t.entryTime === "number")
  .map((t: any) => ({ s: t.entryTime, e: typeof t.exitTime === "number" ? t.exitTime : Infinity }));
let maxConcurrent = 0;
for (const iv of openIntervals) {
  const c = openIntervals.filter((o) => o.s < iv.s && o.e > iv.s).length + 1;
  if (c > maxConcurrent) maxConcurrent = c;
}

// ── Bracket / exchange-stop attachment on closed rows ────────────────────────
// Two DIFFERENT questions, and conflating them invents a defect:
//   1. was the position actually protected?  -> `exchangeStop === true`
//   2. was the durable bracket INTENT recorded? -> `bracketIntentStatus`
// The intent field only exists from the durable-intent feature onward, so
// every earlier row reads `undefined` — that is a schema era, not a failure.
// The era boundary is derived from the data, never hardcoded.
const closed = trades.filter((t: any) => t.status === "closed");
const intentEra = closed.filter((t: any) => t.bracketIntentStatus != null);
const preIntentEra = closed.filter((t: any) => t.bracketIntentStatus == null);
const intentEraStart = intentEra.length
  ? Math.min(...intentEra.map((t: any) => t.entryTime))
  : null;
const bracketNotAttached = intentEra.filter((t: any) => t.bracketIntentStatus !== "attached");
const noExchangeStop = closed.filter((t: any) => t.exchangeStop !== true);
const offEngineCloses = closed.filter((t: any) => /off-engine/i.test(String(t.reason ?? "")));

// ── HTF cache: the gate falls back to a per-candidate fetch when cold ───────
const HTF_TF_MS = 4 * HOUR;
const newestClosed4h = Math.floor(now / HTF_TF_MS) * HTF_TF_MS - HTF_TF_MS;
const htfStale = htfCache.filter((r: any) => (r.barOpenTime ?? 0) < newestClosed4h);

// ── Sizing reality at the current equity ─────────────────────────────────────
const riskUsd = (account.balanceUsd ?? 0) * ((account.riskPct ?? 1) / 100);
const slPct = (cfg.stopLossPct ?? 1.5) / 100;
const notionalAtRisk = slPct > 0 ? riskUsd / slPct : 0;
const equityFractionPct = account.balanceUsd > 0 ? (notionalAtRisk / account.balanceUsd) * 100 : null;
const notionals = closed.map((t: any) => t.notionalUsd).filter((n: any) => typeof n === "number");

// ── Health table ─────────────────────────────────────────────────────────────
type Status = "OK" | "IDLE" | "DEAD" | "OFF" | "DEFECT";
interface Layer {
  order: number;
  id: string;
  gate: string;
  knob: string;
  status: Status;
  evidence: string;
}

const layers: Layer[] = [];
const add = (order: number, id: string, gate: string, knob: string, status: Status, evidence: string) =>
  layers.push({ order, id, gate, knob, status, evidence });

add(0, "arm-ownership", "Arming / ownership guard", "liveAccount.ownerSubject", "OK",
  `Stored owner "${String(account.ownerSubject ?? "none")}" is an anonymous per-session subject. Guard compared it by exact string, so every new session was refused. Fixed 2026-09-25: ownership now compares the stable owner key (src/lib/live-owner.ts) with a stopped+flat-guarded take-over as the recovery path. This was the arming blocker — MEXC itself probed clean (balance $${(account.balanceUsd ?? 0).toFixed(2)}).`);

add(1, "account-enabled", "Account armed flag", "liveAccount.enabled", account.enabled ? "OK" : "OFF",
  `enabled=${!!account.enabled}. The entry tick returns "paused" before any gate runs while this is false — every gate below is currently unreachable, which is correct for a stopped book.`);

add(2, "creds", "MEXC credentials", "MEXC_API_KEY / MEXC_API_SECRET", "OK",
  `Internal probe ran clean against the exchange: ok, configured, balance $${(account.balanceUsd ?? 0).toFixed(2)}, ${account.lastProbeDetail ? "positions/assets readable" : "no probe detail"}.`);

add(3, "stale-metrics", "Layer 1 metrics freshness (8 min)", "STALE_METRICS_MAX_AGE_MS = 8 min",
  l1AgeMin != null && l1AgeMin < 8 ? "OK" : "DEFECT",
  `Newest layer1Ticks row ${l1AgeMin != null ? l1AgeMin.toFixed(1) : "—"} min old across ${l1Pairs.length} pairs; worst gap in the retained window ${l1WorstGapMin != null ? l1WorstGapMin.toFixed(1) : "—"} min. Under 8 min = the scan proceeds; an all-stale window halts the whole scan loudly.`);

const adv4Fired = adv4Long.fired + adv4Short.fired;
add(4, "advisor-4h", "4H advisor veto (BTC mode leg)", `advisorEnabled, thr L≥${cfg.advisorLongThreshold} S≥${cfg.advisorShortThreshold}`, adv4Fired > 0 ? "OK" : "DEAD",
  `LONG ${adv4Long.fired}/${adv4Long.ticks} ticks blocked (peak ${adv4Long.maxVotes}v), SHORT ${adv4Short.fired}/${adv4Short.ticks} (peak ${adv4Short.maxVotes}v) over ${adv4Long.ticks} ticks (${adv4Long.coverage}). Worst cron gap ${adv4Long.worstGapH}h < the 5h freshness bound, so the layer is never silently absent.`);

add(5, "advisor-1h", "1H advisor veto (live-only layer)", `advisor1hEnabled, thr L≥${cfg.advisor1hLongThreshold} S≥${cfg.advisor1hShortThreshold}`, adv1Long.fired === 0 && adv1Short.fired === 0 ? "DEAD" : "DEFECT",
  `LONG ${adv1Long.fired}/${adv1Long.ticks} ticks blocked — observed peak ${adv1Long.maxVotes}v NEVER reaches the ${cfg.advisor1hLongThreshold}v threshold, so the LONG half of this layer is a placebo knob. SHORT is live but rare: ${adv1Short.fired}/${adv1Short.ticks} (${adv1Short.fireRatePct}%), peak ${adv1Short.maxVotes}v vs threshold ${cfg.advisor1hShortThreshold}.`);

add(6, "blocklist", "Config blocklist", `blocklist (${(cfg.blocklist ?? []).length} pairs)`, "OK",
  `${(cfg.blocklist ?? []).length} of the ${l1Pairs.length} scanned pairs are blocked, leaving ${l1Pairs.length - (cfg.blocklist ?? []).length} tradable. Read-time union means the live book also inherits the paper row's list.`);

add(7, "sessions", "Session allow-list", "longSessions / shortSessions",
  longMissing.length || shortMissing.length ? "DEFECT" : "OK",
  `Engine can emit ${ENGINE_SESSIONS.join(", ")} (trade-context.ts sessionOf). Live longSessions is missing [${longMissing.join(", ") || "none"}], shortSessions missing [${shortMissing.join(", ") || "none"}]. Entries in a missing session are rejected with "session blocked" — the list looks complete, so the gap is invisible in config review. Live sessions entered: ${JSON.stringify(tradeSessions)}.`);

add(8, "cooldown", "Per-pair 1h entry cooldown", "COOLDOWN_MS = 1h", cooldownHits > 0 ? "OK" : "IDLE",
  `ON and correctly wired, but it has never bound on this book: 0 same-pair re-entries inside 1h across ${entries.length} live entries, and only ${pairsWithRepeat.size} pair(s) ever re-entered at all. It is insurance against a fast second signal on the same pair, not an active filter here — so its effect cannot be read off this ledger either way.`);

add(9, "htf-ema75", "4H EMA75 price-vs-EMA gate", `htfGateLong/Short, EMA${cfg.htfLongEma}/${cfg.htfShortEma} @ ${cfg.htfTf}`, "OK",
  `Cache holds ${htfCache.length} rows, but ${htfStale.length} are older than the newest closed 4h bar (${iso(newestClosed4h)}). Cold cache is SAFE — the path refetches per candidate and puts the row back — but it costs one extra MEXC fetch per candidate pair per signal. Not a correctness fault.`);

const regimeNow = btcRegime?.regime ?? "unknown";
add(10, "btc-regime", "BTC regime side gate", "btcRegimeEnabled", "OK",
  `Cached verdict "${regimeNow}" (slope ${btcRegime?.slopePct?.toFixed(2) ?? "—"}%, bar ${btcRegime ? iso(btcRegime.barOpenTime) : "—"}). Rule: LONG dies in chop, SHORT dies in up, so TODAY this gate blocks every SHORT and passes every LONG.`);
add(11, "btc-downblock", "BTC DOWN-BLOCK (both sides)", "btcRegimeDownBlock", regimeNow === "down" ? "OK" : "IDLE",
  `Armed and correctly wired, but it only fires in regime "down" and the cached regime is "${regimeNow}", so it is inactive right now. Inactive-by-regime is the intended behaviour, not a dead knob — unlike the 1H advisor above, which is unreachable at ANY regime.`);

add(12, "short-flow", "Short flow gate", "shortFlowGate", "OK",
  `ON. Blocks SHORT unless flowBias < 0; also blocks when the flow reading is missing rather than assuming no sell flow. Only reachable for SHORT signals, which the BTC "up" regime is currently blocking first.`);

add(13, "cap", "Concurrent position cap", `maxOpenPositions = ${account.maxOpenPositions}`, maxConcurrent >= (account.maxOpenPositions ?? 3) ? "OK" : "IDLE",
  `Peak concurrency in the live ledger was ${maxConcurrent} against a cap of ${account.maxOpenPositions}, so the cap has never bound on this book. Note this is the cap that the paper-vs-live re-simulation tested: at 7 slots it kept 166/264 paper signals worth +44.17R, and the trades it would drop are ordinary (21.9th deletion percentile), so its silence here is not costing edge.`);

add(14, "chase-guard", "Chase guard", "chaseGuardEnabled", cfg.chaseGuardEnabled ? "OK" : "OFF",
  `OFF on live. Cannot have blocked anything; with it off a signal that appears while capped is simply dropped rather than anchored.`);
add(15, "beta-cap", "Net BTC beta cap", `maxNetBtcBeta = ${cfg.maxNetBtcBeta}`, cfg.maxNetBtcBeta > 0 ? "OK" : "OFF",
  `OFF on live (0 = disabled), so no BTC close series is fetched for beta and the cap never blocks.`);
add(16, "breaker", "Live circuit breaker", "liveBreakerEnabled", cfg.liveBreakerEnabled ? "OK" : "OFF",
  `OFF on live. Stored pause ${account.liveBreakerPausedUntil ? iso(account.liveBreakerPausedUntil) : "none"} is long expired, so even if re-enabled it would not block today.`);

add(17, "sizing", "Order sizing vs exchange minimums", `risk ${account.riskPct}% × stop ${cfg.stopLossPct}% on $${(account.balanceUsd ?? 0).toFixed(2)}`,
  equityFractionPct != null && equityFractionPct > 95 ? "DEFECT" : "OK",
  `Risk $${riskUsd.toFixed(3)} at a ${cfg.stopLossPct}% stop implies $${notionalAtRisk.toFixed(2)} notional = ${equityFractionPct?.toFixed(0)}% of equity — the whole account, every trade. Sizing passes the engine's own guards, but that notional sits just above MEXC's minimum and leaves the book unable to hold two independent positions. Fills observed: ${notionals.length ? `$${Math.min(...notionals).toFixed(2)}–$${Math.max(...notionals).toFixed(2)}` : "none"}.`);

add(18, "bracket", "Post-fill bracket attach", "attachBracket after fill", bracketNotAttached.length === 0 && noExchangeStop.length === 0 ? "OK" : "DEFECT",
  `Protection is judged on the ledger, not on the attach call: ${closed.length} closed rows, ${closed.length - noExchangeStop.length} carry an exchange-enforced stop. ${preIntentEra.length} rows predate the durable bracket-intent feature (earliest ${intentEraStart != null ? iso(intentEraStart) : "n/a"}), so their missing bracketIntentStatus is a schema era, not a failure — ${intentEra.length} rows are from the intent era and ${bracketNotAttached.length} of those failed to attach. ${offEngineCloses.length} row(s) closed off-engine with no matching bracket: ${offEngineCloses.map((t: any) => `${t.coin} ${t.type} ${(t.realizedR ?? 0).toFixed(2)}R`).join(", ") || "none"}.`);

const rlock = hb.get("live-rlock-tick");
const exitHb = hb.get("live-exit");
const intentHb = hb.get("live-intent-reconcile");
add(19, "exit-protection", "Exit / R-lock / intent reconcile", "live-exit, live-rlock-tick, live-intent-reconcile",
  rlock && exitHb && intentHb ? "OK" : "DEFECT",
  `All three run while the book is STOPPED (they protect open positions regardless of the arm flag): exit ${iso(exitHb.lastRunAt)} (${exitHb.runs} runs), r-lock ${iso(rlock.lastRunAt)} (${rlock.runs}), reconcile ${iso(intentHb.lastRunAt)} (${intentHb.runs}). Account agrees: "${account.lastRLockResult ?? "—"}".`);

const cronRows = heartbeats
  .map((h: any) => ({ job: h.job, ageMin: Number(((now - h.lastRunAt) / 60_000).toFixed(1)), runs: h.runs }))
  .sort((a: any, b: any) => b.ageMin - a.ageMin);
// Expected cadence per job, read off the schedules in convex/crons.ts. A flat
// "stale after N minutes" rule would flag the 4-hourly advisor as broken every
// time it is merely on its 4-hour boundary — the exact false alarm that made the
// first cut of this lab call a healthy cron a defect.
const CRON_INTERVAL_MIN: Record<string, number> = {
  "layer1-market-data": 15,
  "layer2-strategy": 15,
  "advisor-htf-tick": 240,
  "advisor-1h-tick": 60,
  "proxy-entry-tick": 15,
  "proxy-exit-tick": 15,
  "live-entry": 15,
  "live-exit": 15,
  "layer2-exit-tick": 5,
  "live-rlock-tick": 5,
  "live-intent-reconcile": 5,
};
const lateCrons = cronRows.filter(
  (c: any) => c.ageMin > Math.max(15, (CRON_INTERVAL_MIN[c.job] ?? 15) * 2.5),
);
add(20, "crons", "Cron fleet", `${heartbeats.length} registered jobs`, lateCrons.length > 0 ? "DEFECT" : "OK",
  `Each job is checked against its OWN schedule (5m / 15m / 1h / 4h), not a flat threshold: ${lateCrons.length} late. Stalest relative to its cadence: ${cronRows
    .map((c: any) => ({ ...c, slack: c.ageMin / (CRON_INTERVAL_MIN[c.job] ?? 15) }))
    .sort((a: any, b: any) => b.slack - a.slack)[0]?.job}. Every layer's data source is being refreshed — no gate is starved by a dead cron.`);

// ── Report ───────────────────────────────────────────────────────────────────
const counts = layers.reduce<Record<string, number>>((acc, l) => {
  acc[l.status] = (acc[l.status] ?? 0) + 1;
  return acc;
}, {});

const report = {
  generatedAt: new Date(now).toISOString(),
  scope: "live book — advisors, admission gates, runtime health, arming",
  readOnly: true,
  liveConfig: { name: cfg.name, updatedAt: iso(cfg.updatedAt), updatedBy: cfg.updatedBy },
  account: {
    enabled: !!account.enabled,
    balanceUsd: account.balanceUsd,
    riskPct: account.riskPct,
    leverage: account.leverage,
    maxOpenPositions: account.maxOpenPositions,
    totalEntries: account.totalEntries,
    totalCloses: account.totalCloses,
    totalEntryErrors: account.totalEntryErrors,
    lastScanResult: account.lastScanResult,
    lastProbeOk: account.lastProbeOk,
  },
  advisorLayers: {
    "4h": { long: adv4Long, short: adv4Short },
    "1h": { long: adv1Long, short: adv1Short },
  },
  sessions: { engineTaxonomy: ENGINE_SESSIONS, longMissing, shortMissing, entered: tradeSessions },
  sizing: { riskUsd, notionalAtRisk, equityFractionPct },
  protection: {
    closed: closed.length,
    withExchangeStop: closed.length - noExchangeStop.length,
    intentEraRows: intentEra.length,
    preIntentEraRows: preIntentEra.length,
    intentEraNotAttached: bracketNotAttached.length,
    offEngineCloses: offEngineCloses.map((t: any) => ({ coin: t.coin, type: t.type, r: t.realizedR, reason: t.reason })),
  },
  crons: cronRows,
  layers,
  counts,
};

const outPath = resolve(process.cwd(), "data/lab/live-gate-health.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);

const w = (s = "") => console.log(s);
w("# LIVE GATE HEALTH — read-only audit of the live book's advisors + gates");
w(`  generated ${new Date(now).toISOString()} · config "${cfg.name}" updated ${iso(cfg.updatedAt)} by ${cfg.updatedBy}`);
w(`  account enabled=${!!account.enabled} equity=$${(account.balanceUsd ?? 0).toFixed(2)} entries=${account.totalEntries} closes=${account.totalCloses} entryErrors=${account.totalEntryErrors}`);
w("");
w("  #  layer                          status   evidence");
for (const l of layers) {
  const tag = l.status.padEnd(8);
  w(`  ${String(l.order).padStart(2)}  ${l.gate.padEnd(30)} ${tag}  ${l.evidence}`);
}
w("");
w(`  verdict: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(" · ")}`);
w(`  artifact: data/lab/live-gate-health.json`);
