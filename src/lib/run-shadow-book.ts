#!/usr/bin/env bun
/**
 * SHADOW BOOK RUNNER — evaluate an alternative EXIT policy over the book's real
 * entries. Offline by construction: no cron, no Convex, no exchange traffic.
 *
 * HOW IT AVOIDS COST
 *   1. Trades come from a JSON snapshot on disk, not a live query. Refresh it
 *      by hand when you want a new report (that single read is the only Convex
 *      touch, and it is a read, not a write):
 *          bunx convex run paperTrading:getAllTradesRaw > data/shadow/trades.json
 *   2. Bars come from the local kline cache with `localOnly: true`, so the
 *      loader can never widen the window over the network. If the cache is
 *      stale, refresh it explicitly with `bun run cache:update`.
 *   3. Nothing is written anywhere. Re-running is free.
 *
 * WHAT IT DOES NOT DO
 *   It replays exit policies against entries the live engine already took. It
 *   does not validate entry selection, and it is not a forward test — for that
 *   you would need the engine to hold a parallel position, which is exactly the
 *   cron/I-O cost this tool exists to avoid.
 *
 * USAGE
 *   bun run shadow:book                      # layer2, default policy
 *   bun run shadow:book -- --book=proxy
 *   bun run shadow:book -- --snapshot=data/shadow/trades.json --json
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  LIVE_BRACKET_POLICY,
  SCALE_OUT_POLICY,
  simulateShadowTrade,
  summarizeShadow,
  type ShadowPolicy,
  type ShadowResult,
  type ShadowTradeInput,
} from "./shadow-book";

const BAR_MS = 900_000; // 15m

type CliArgs = {
  book: string;
  snapshot: string;
  json: boolean;
  horizon: number;
};

function parseArgs(argv: string[]): CliArgs {
  const get = (name: string, fallback: string) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  return {
    book: get("book", "layer2"),
    snapshot: get("snapshot", path.join("data", "shadow", "trades.json")),
    json: argv.includes("--json"),
    horizon: Number(get("horizon", String(SCALE_OUT_POLICY.horizonBars))),
  };
}

const f2 = (x: number) => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "n/a");
const pct = (x: number) => (Number.isFinite(x) ? (100 * x).toFixed(0) + "%" : "n/a");
const pad = (s: string, w: number) => s.padEnd(w);
const padL = (s: string, w: number) => s.padStart(w);
const hours = (bars: number) => `${((bars * 15) / 60).toFixed(1)}h`;

/** Collapse a raw ledger row into the shape the shadow policy needs. */
function toInput(row: any): ShadowTradeInput | null {
  const side = row.type === "LONG" || row.type === "SHORT" ? row.type : null;
  if (!side) return null;
  if (!(row.entryPrice > 0) || !(row.slPrice > 0)) return null;
  if (!row.entryTime) return null;
  return {
    id: String(row._id),
    coin: String(row.coin),
    side,
    entryTime: row.entryTime,
    entryPrice: row.entryPrice,
    slPrice: row.slPrice,
    realizedR: Number(row.realizedR ?? 0),
    realizedPnlUsd: typeof row.pnlUsd === "number" ? row.pnlUsd : undefined,
    status: String(row.status ?? "open"),
    session: row.session,
    exitTime: row.exitTime,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(args.snapshot)) {
    console.error(`No trade snapshot at ${args.snapshot}\n`);
    console.error("Create one with a single read (the only Convex touch this tool ever needs):\n");
    console.error(`  bunx convex run paperTrading:getAllTradesRaw > ${args.snapshot}\n`);
    process.exit(1);
  }

  const raw: any[] = JSON.parse(fs.readFileSync(args.snapshot, "utf8"));
  const snapshotAgeMin = (Date.now() - fs.statSync(args.snapshot).mtimeMs) / 60_000;
  const bookRows = raw.filter((r) => r.book === args.book);
  const inputs = bookRows.map(toInput).filter((x): x is ShadowTradeInput => x !== null);
  if (!inputs.length) {
    console.error(`No usable trades for book "${args.book}" in ${args.snapshot}`);
    process.exit(1);
  }

  const policies: ShadowPolicy[] = [
    { ...SCALE_OUT_POLICY, horizonBars: args.horizon },
    { ...LIVE_BRACKET_POLICY, horizonBars: args.horizon },
  ];
  const byName = new Map<string, Map<string, ShadowResult>>(policies.map((p) => [p.name, new Map()]));

  // Group by coin so each kline file is parsed once, not once per trade.
  const byCoin = new Map<string, ShadowTradeInput[]>();
  for (const t of inputs) {
    const list = byCoin.get(t.coin) ?? [];
    list.push(t);
    byCoin.set(t.coin, list);
  }

  let missing = 0;
  for (const [coin, trades] of byCoin) {
    const minEntry = Math.min(...trades.map((t) => t.entryTime));
    const maxNeeded = Math.max(...trades.map((t) => t.entryTime + (args.horizon + 2) * BAR_MS));
    let bars: CachedKline[] = [];
    try {
      bars = await getCachedKlines(coin, "15m", {
        startMs: Math.max(0, minEntry - 20 * BAR_MS),
        endMs: Math.min(Date.now(), maxNeeded),
        closedOnly: true,
        readOnly: true,
        localOnly: true, // offline: never widen over the network
      });
    } catch {
      bars = [];
    }
    if (!bars.length) missing++;

    for (const trade of trades) {
      const idx = bars.findIndex((b) => b.openTime >= trade.entryTime - BAR_MS);
      const held = idx >= 0 ? bars.slice(idx) : [];
      for (const policy of policies) {
        const result = simulateShadowTrade(trade, held, policy);
        // A zero-length window is not a "stop at 0R", it is missing data.
        byName.get(policy.name)!.set(trade.id, held.length ? result : { ...result, covered: false });
      }
    }
  }

  if (missing) console.warn(`⚠ no local klines for ${missing} coin(s) — their trades are excluded from coverage\n`);

  const closedIds = inputs.filter((t) => t.status === "closed").map((t) => t.id);
  const openIds = inputs.filter((t) => t.status !== "closed").map((t) => t.id);

  const report = (policy: ShadowPolicy) => {
    const all = byName.get(policy.name)!;
    return {
      policy,
      closed: closedIds.map((id) => all.get(id)!).filter(Boolean),
      closedCovered: closedIds.map((id) => all.get(id)!).filter((r) => r && r.covered),
      open: openIds.map((id) => all.get(id)!).filter(Boolean),
    };
  };

  const shadow = report(policies[0]);
  const live = report(policies[1]);

  if (args.json) {
    console.log(JSON.stringify({ book: args.book, shadow: shadow.closed, open: shadow.open }, null, 2));
    return;
  }

  // ── header ──────────────────────────────────────────────────────────
  const line = "─".repeat(96);
  console.log(`\n${line}`);
  console.log(`SHADOW BOOK — ${policies[0].name}`);
  console.log(line);
  console.log(`book          ${args.book}`);
  console.log(`snapshot      ${args.snapshot}  (${snapshotAgeMin < 90 ? `${snapshotAgeMin.toFixed(0)}m` : `${(snapshotAgeMin / 60).toFixed(1)}h`} old)`);
  console.log(`trades        ${inputs.length}  (${closedIds.length} closed, ${openIds.length} open)`);
  console.log(`cost          local replay only — no cron, no Convex writes, no exchange calls`);
  console.log(`horizon       ${args.horizon} bars (${hours(args.horizon)})`);

  // ── replay fidelity self-check ──────────────────────────────────────
  const liveSum = summarizeShadow(live.closed, policies[1]);
  const shadowSum = summarizeShadow(shadow.closed, policies[0]);
  console.log(`\n${line}`);
  console.log("REPLAY FIDELITY CHECK");
  console.log(line);
  console.log(`Replaying the LIVE bracket through this same engine should reproduce the ledger.`);
  console.log(`  ledger total R        ${f2(liveSum.totalRealR)}`);
  console.log(`  replayed bracket      ${f2(liveSum.totalR)}   (drift ${f2(liveSum.totalR - liveSum.totalRealR)}R)`);
  console.log(`  ledger win rate       ${pct(liveSum.realWinRate)}   ·   replayed ${pct(liveSum.winRate)}`);
  console.log(`  A small drift is expected: the ledger fills on broker ticks and books fees,`);
  console.log(`  this replays closed 15m bars. A LARGE drift would mean the replay is wrong.`);

  // ── headline ────────────────────────────────────────────────────────
  console.log(`\n${line}`);
  console.log(`HEADLINE — closed trades (n=${shadowSum.trades})`);
  console.log(line);
  console.log(`  ${pad("", 26)}${padL("real book", 12)}${padL("shadow", 12)}${padL("delta", 12)}`);
  const row = (label: string, a: string, b: string) =>
    console.log(`  ${pad(label, 26)}${padL(a, 12)}${padL(b, 12)}${padL("", 12)}`);
  row("total R", f2(shadowSum.totalRealR), f2(shadowSum.totalR));
  console.log(`  ${pad("delta R", 26)}${padL("", 12)}${padL("", 12)}${padL(f2(shadowSum.deltaR), 12)}`);
  row("expectancy / trade", f2(shadowSum.realExpectancyR) + "R", f2(shadowSum.expectancyR) + "R");
  row("win rate", pct(shadowSum.realWinRate), pct(shadowSum.winRate));
  row("avg hold", hours(shadowSum.avgBarsHeld), hours(shadowSum.avgBarsHeld));

  // ── live shadow (persisted by the existing exit tick) ───────────────
  // This half comes from the database rather than the replay: resolveLayer2Exits
  // advances one leg per Layer 2 entry and patches these fields. Reading them
  // here costs nothing extra — the snapshot was already in hand.
  const liveRows = bookRows.filter((r) => r.shadowOpen === 1 || r.shadowResolvedAt != null);
  if (liveRows.length) {
    const pending = liveRows.filter((r) => r.shadowOpen === 1);
    const done = liveRows.filter((r) => r.shadowResolvedAt != null);
    const doneR = done.reduce((s, r) => s + (r.shadowR ?? 0), 0);
    const banked = pending.filter((r) => r.shadowTp1At != null);
    const liveExits: Record<string, number> = {};
    for (const r of done) liveExits[r.shadowExitReason ?? "?"] = (liveExits[r.shadowExitReason ?? "?"] ?? 0) + 1;
    console.log(`\n${line}`);
    console.log("LIVE SHADOW BOOK — persisted by the existing 5-minute exit tick");
    console.log(line);
    console.log(`  no cron of its own   the exit tick prices the legs from the batch it already fetches`);
    console.log(`  legs pending         ${pending.length}${banked.length ? `  (${banked.length} already banked the first target)` : ""}`);
    console.log(`  legs resolved        ${done.length}   total ${f2(doneR)}R   ${Object.entries(liveExits).map(([k, v]) => `${k}:${v}`).join(" ") || "—"}`);
    if (done.length) {
      console.log(`\n  ${pad("coin", 9)}${pad("side", 6)}${padL("shadow R", 10)}  ${pad("exit", 16)}resolved`);
      for (const r of done.slice(-10)) {
        console.log(
          `  ${pad(r.coin, 9)}${pad(r.type, 6)}${padL(f2(r.shadowR ?? 0), 10)}  ${pad(r.shadowExitReason ?? "?", 16)}${new Date(
            r.shadowResolvedAt,
          )
            .toISOString()
            .slice(5, 16)
            .replace("T", " ")}`,
        );
      }
    }
    console.log(`\n  A pending leg can outlive its real trade: the policy's first target sits`);
    console.log(`  beyond the book's take-profit, so the position closes first.`);
  }

  // ── unbiased subset ─────────────────────────────────────────────────
  const ur = shadow.closedCovered.map((s) => s.realR);
  const us = shadow.closedCovered.map((s) => s.shadowR);
  const covered = shadow.closedCovered.length;
  console.log(`\n${line}`);
  console.log(`UNBIASED SUBSET — only trades with a full ${hours(args.horizon)} of forward bars (n=${covered}/${shadowSum.trades})`);
  console.log(line);
  if (covered !== shadowSum.trades) {
    console.log(`  ${shadowSum.trades - covered} trade(s) are too recent for the policy to resolve — excluded here.`);
    console.log(`  THIS is the number to trust; the headline above is truncated for those trades.\n`);
  }
  const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
  console.log(`  real book   total ${f2(sum(ur))}R   expectancy ${f2(sum(ur) / (covered || 1))}R   win rate ${pct(ur.filter((x) => x > 0).length / (covered || 1))}`);
  console.log(`  shadow      total ${f2(sum(us))}R   expectancy ${f2(sum(us) / (covered || 1))}R   win rate ${pct(us.filter((x) => x > 0).length / (covered || 1))}`);
  console.log(`  delta                                        ${f2(sum(us) - sum(ur))}R`);
  const uImp = shadow.closedCovered.filter((r) => r.shadowR - r.realR > 0.01).length;
  const uWor = shadow.closedCovered.filter((r) => r.shadowR - r.realR < -0.01).length;
  console.log(`  per trade   improved ${uImp}   worsened ${uWor}   flat ${covered - uImp - uWor}`);

  // ── exit attribution ────────────────────────────────────────────────
  console.log(`\n${line}`);
  console.log("EXIT ATTRIBUTION (shadow, closed, all)");
  console.log(line);
  for (const [reason, count] of Object.entries(shadowSum.exits).sort((a, b) => b[1] - a[1])) {
    const share = ((100 * count) / shadowSum.trades).toFixed(0) + "%";
    console.log(`  ${pad(reason, 18)}${padL(String(count), 5)}  ${padL(share, 5)}`);
  }

  // ── per-trade ───────────────────────────────────────────────────────
  console.log(`\n${line}`);
  console.log("PER-TRADE — biggest movers (closed)");
  console.log(line);
  console.log(`  ${pad("coin", 9)}${pad("side", 6)}${pad("entry (UTC)", 15)}${padL("real", 8)}${padL("shadow", 9)}${padL("delta", 8)}  ${pad("exit", 14)}cover`);
  const sorted = [...shadow.closed].sort((a, b) => b.shadowR - b.realR - (a.shadowR - a.realR));
  const show = [...sorted.slice(0, 8), ...sorted.slice(-5)];
  for (const r of show) {
    const d = r.shadowR - r.realR;
    console.log(
      `  ${pad(r.coin, 9)}${pad(r.side, 6)}${pad(new Date(r.entryTime).toISOString().slice(5, 16).replace("T", " "), 15)}${padL(f2(r.realR), 8)}${padL(
        f2(r.shadowR),
        9,
      )}${padL(f2(d), 8)}  ${pad(r.reason, 14)}${r.covered ? "yes" : "NO"}`,
    );
  }
  const improved = shadow.closed.filter((r) => r.shadowR - r.realR > 0.01).length;
  const worsened = shadow.closed.filter((r) => r.shadowR - r.realR < -0.01).length;
  console.log(`\n  improved ${improved}   worsened ${worsened}   flat ${shadowSum.trades - improved - worsened}`);

  // ── open positions ──────────────────────────────────────────────────
  if (shadow.open.length) {
    console.log(`\n${line}`);
    console.log(`OPEN POSITIONS — what the shadow policy would have done so far (n=${shadow.open.length})`);
    console.log(line);
    console.log(`  ${pad("coin", 9)}${pad("side", 6)}${pad("entry (UTC)", 15)}${padL("policy R", 10)}  ${pad("state", 16)}bars`);
    for (const r of shadow.open.sort((a, b) => a.entryTime - b.entryTime)) {
      console.log(
        `  ${pad(r.coin, 9)}${pad(r.side, 6)}${pad(new Date(r.entryTime).toISOString().slice(5, 16).replace("T", " "), 15)}${padL(f2(r.shadowR), 10)}  ${pad(
          r.reason,
          16,
        )}${r.barsHeld}`,
      );
    }
    // A policy "timeout" inside the horizon just means the policy is still
    // holding — that is NOT a divergence. Anything else (a stop, a target, or
    // the horizon actually reached) is a position the policy would have closed.
    const stillRunning = (r: ShadowResult) =>
      (r.reason === "timeout" || r.reason === "tp1+timeout") && r.barsHeld < args.horizon;
    const closedByPolicy = shadow.open.filter((r) => !stillRunning(r));
    const banked = shadow.open.filter((r) => r.tp1Filled);
    console.log(`\n  ${closedByPolicy.length} of ${shadow.open.length} open position(s) would already be CLOSED by the policy.`);
    console.log(`  ${banked.length} would have already banked the first target (banking 1:2.5 and running the rest).`);
  }
  console.log("");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
