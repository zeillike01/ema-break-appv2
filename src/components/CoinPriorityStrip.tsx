/**
 * Coin priority — the live book's scan order, surfaced.
 *
 * The monitor (2026-10-21) ranks every coin by its PAPER record over the last
 * 14 days and the live entry tick scans that order in two passes: profitable
 * coins first, coins with a negative record last. This strip is the readout:
 * who is first in line, who is last, and how fresh the daily snapshot is.
 *
 * It is deliberately a ranking, not a gate — nothing here blocks a trade, so
 * the copy says "last in line", never "blocked".
 */
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Chip, pht } from "@/components/ui-kit";
import { cn } from "@/lib/utils";
import { ListOrdered } from "lucide-react";

interface Bucket {
  coin: string;
  trades: number;
  wins: number;
  sumR: number;
  winRate: number | null;
  tier: string;
}

const fmtR = (r: number) => `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R`;

/** The strip's view — pure props so it can be rendered without a Convex client. */
export function CoinPriorityView({
  state,
  armed,
}: {
  state: (CoinPriorityViewState & { buckets?: Bucket[] }) | null | undefined;
  armed: boolean;
}) {
  // The snapshot is stored in SCAN ORDER (profitable → unproven → avoid, win
  // rate inside each tier), so the first three and the last three are literally
  // the head and tail of what the live tick iterates.
  const buckets: Bucket[] = state?.buckets ?? [];
  const first = buckets.filter((b) => b.tier === "priority").slice(0, 3);
  const last = buckets.filter((b) => b.tier === "avoid").slice(-3);
  const ranked = buckets.length;

  return (
    <div className="mt-3 rounded-2xl border border-white/60 bg-white/45 p-3.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <ListOrdered className="size-3.5 text-slate-500" />
        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
          Coin priority · paper {state?.lookbackDays ?? 14}d
        </p>
        <span className="ml-auto flex items-center gap-1.5">
          {ranked > 0 && (
            <span className="font-mono text-[10px] text-slate-400">{ranked} ranked</span>
          )}
          <Chip
            tone={!state ? "neutral" : !armed ? "neutral" : state.stale ? "amber" : "up"}
            className="text-[9px] font-bold uppercase tracking-wide"
            title={
              !state
                ? "Waiting on the coin-priority snapshot"
                : !armed
                  ? "coinPriorityEnabled is off on the LIVE row — the scan is unordered"
                  : state.stale
                    ? "No fresh daily snapshot; the ranking was recomputed on read"
                    : "Armed — the live entry scan reads this ranking"
            }
          >
            {!state ? "…" : !armed ? "off" : state.stale ? "recomputed" : "armed"}
          </Chip>
        </span>
      </div>

      {ranked === 0 ? (
        <p className="text-[11px] leading-relaxed text-slate-400">
          No paper closes in the window yet — every coin scans in its default order until the
          book has a 14-day record.
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <p className="mb-1 text-[9px] font-bold uppercase tracking-wider text-emerald-600">
              First in line
            </p>
            {first.length === 0 ? (
              <p className="text-[11px] text-slate-400">No coin is net positive yet.</p>
            ) : (
              <ul className="space-y-0.5">
                {first.map((b) => (
                  <li key={b.coin} className="flex items-baseline gap-2 text-[11px]">
                    <span className="font-bold text-slate-700">{b.coin}</span>
                    <span className="font-mono font-semibold tabular-nums text-emerald-700">
                      {fmtR(b.sumR)}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">
                      {b.winRate == null ? "—" : `${Math.round(b.winRate * 100)}%`} · {b.trades}n
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <p className="mb-1 text-[9px] font-bold uppercase tracking-wider text-rose-600">
              Last in line
            </p>
            {last.length === 0 ? (
              <p className="text-[11px] text-slate-400">No coin has a losing record.</p>
            ) : (
              <ul className="space-y-0.5">
                {last.map((b) => (
                  <li key={b.coin} className="flex items-baseline gap-2 text-[11px]">
                    <span className="font-bold text-slate-700">{b.coin}</span>
                    <span className="font-mono font-semibold tabular-nums text-rose-700">
                      {fmtR(b.sumR)}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">
                      {b.winRate == null ? "—" : `${Math.round(b.winRate * 100)}%`} · {b.trades}n
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <p className={cn("mt-2 text-[10px] leading-relaxed text-slate-400")}>
        Refreshed daily · paper measures every coin; live scans the profitable ones first and
        refuses a coin in the losing tier while the block is armed. Paper itself never blocks.
        {state?.computedAt ? ` · snapshot ${pht(state.computedAt)}` : ""}
      </p>
    </div>
  );
}

interface CoinPriorityViewState {
  lookbackDays?: number;
  computedAt?: number;
  stale?: boolean;
}

/** Live page wiring: the daily ranking + the LIVE row's arm switch. */
export function CoinPriorityStrip() {
  const state = useQuery(api.strategyEngine.getCoinProfitState, {});
  const liveConfig = useQuery(api.strategyEngine.getConfig, { book: "live" });
  return <CoinPriorityView state={state} armed={liveConfig?.coinPriorityEnabled !== false} />;
}
