/**
 * Coin priority — the live book's scan order, as a full ranked card.
 *
 * The monitor (2026-10-21) ranks every coin by its PAPER record over the last
 * 14 days and the live entry tick scans that order: profitable coins first,
 * coins too young to judge in the middle, coins with a losing record last
 * (and refused outright while the block is armed). This card is the readout —
 * every coin, in the exact order the live tick walks them.
 *
 * It reads the same snapshot the engine does (`getCoinProfitState`), so the
 * list you see is the list that ran — no client-side re-sorting.
 */
import { useMemo } from "react";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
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

interface CardState {
  lookbackDays?: number;
  minTrades?: number;
  computedAt?: number;
  stale?: boolean;
  buckets?: Bucket[];
}

const fmtR = (r: number) => `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R`;

const TIER_LABEL: Record<string, string> = {
  priority: "First in line",
  neutral: "Unproven",
  avoid: "Last in line",
};

const TIER_TONE: Record<string, string> = {
  priority: "text-emerald-600",
  neutral: "text-slate-400",
  avoid: "text-rose-600",
};

/** Pure view — props only, so it renders without a Convex client. */
export function CoinPriorityCardView({
  state,
  armed,
  blockArmed,
}: {
  state: CardState | null | undefined;
  armed: boolean;
  blockArmed: boolean;
}) {
  const buckets = state?.buckets ?? [];

  // The snapshot is stored in SCAN ORDER (tier → win rate → net R), so the
  // card renders it as-is and only groups consecutive rows for readability.
  const groups = useMemo(() => {
    const out: { tier: string; items: Bucket[] }[] = [];
    for (const b of buckets) {
      const last = out[out.length - 1];
      if (last && last.tier === b.tier) last.items.push(b);
      else out.push({ tier: b.tier, items: [b] });
    }
    return out;
  }, [buckets]);

  // Running list positions, so the rank column is the scan position across
  // tier bands (1..N over the whole snapshot).
  const groupStarts = useMemo(() => {
    let n = 0;
    return groups.map((g) => {
      const start = n;
      n += g.items.length;
      return start;
    });
  }, [groups]);

  const counts = useMemo(() => {
    const c = { priority: 0, neutral: 0, avoid: 0 } as Record<string, number>;
    for (const b of buckets) c[b.tier] = (c[b.tier] ?? 0) + 1;
    return c;
  }, [buckets]);

  return (
    <GlassCard
      icon={<ListOrdered className="size-4" />}
      title="Coin priority"
      subtitle={`Paper ${state?.lookbackDays ?? 14}d record → the order the live entry scan walks. Refreshed daily; order is tier, then win rate, then net R.`}
      action={
        <span className="flex flex-wrap items-center justify-end gap-1.5">
          {buckets.length > 0 && (
            <Chip tone="neutral" className="font-mono text-[10px]">
              {buckets.length} ranked
            </Chip>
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
      }
    >
      {buckets.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-slate-400">
          No paper closes in the window yet — every coin scans in its default order until the book
          has a {state?.lookbackDays ?? 14}-day record.
        </p>
      ) : (
        <>
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <Chip tone="up" className="font-mono text-[10px]">
              {counts.priority ?? 0} first
            </Chip>
            <Chip tone="neutral" className="font-mono text-[10px]">
              {counts.neutral ?? 0} unproven
            </Chip>
            <Chip tone="down" className="font-mono text-[10px]">
              {counts.avoid ?? 0} last
            </Chip>
            <span className="ml-auto font-mono text-[10px] text-slate-400">
              floor {state?.minTrades ?? 10} closes
            </span>
          </div>

          {/* MOBILE (2026-10-28): `overflow-hidden` clipped the Scan column on a
              phone; the six columns now scroll horizontally instead. */}
          <div className="overflow-x-auto rounded-2xl border border-white/60 bg-white/45 shadow-[inset_0_1px_1px_rgba(255,255,255,0.85)] backdrop-blur-md">
            <div className="max-h-[22rem] overflow-y-auto">
              <table className="w-full min-w-[360px] border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 bg-white/85 backdrop-blur-md">
                  <tr className="text-[9px] uppercase tracking-wider text-slate-400">
                    <th className="w-8 px-2 py-1.5 text-left font-bold">#</th>
                    <th className="px-2 py-1.5 text-left font-bold">Coin</th>
                    <th className="px-2 py-1.5 text-right font-bold">14d R</th>
                    <th className="px-2 py-1.5 text-right font-bold">WR</th>
                    <th className="px-2 py-1.5 text-right font-bold">Closes</th>
                    <th className="px-2 py-1.5 text-right font-bold">Scan</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map((g, i) => (
                    <TierGroup
                      key={g.tier}
                      tier={g.tier}
                      items={g.items}
                      startRank={groupStarts[i]}
                      blockArmed={blockArmed}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
            Paper measures every coin; live scans the profitable ones first.
            {blockArmed
              ? " Coins in the last-in-line tier are refused on LIVE while the block is armed."
              : " The losing tier still trades — the block is disarmed."}
            {!armed ? " Ranking is computed but the arm switch is off, so the scan is unordered." : ""}
            {state?.computedAt ? ` · snapshot ${pht(state.computedAt)}` : ""}
          </p>
        </>
      )}
    </GlassCard>
  );
}

/**
 * One tier band: a heading row plus its coins in snapshot order.
 *
 * `startRank` is the zero-based offset of this band's first coin, so the rank
 * column reads as the coin's position in what the live tick iterates.
 */
function TierGroup({
  tier,
  items,
  startRank,
  blockArmed,
}: {
  tier: string;
  items: Bucket[];
  startRank: number;
  blockArmed: boolean;
}) {
  return (
    <>
      <tr>
        <td
          colSpan={6}
          className={cn(
            "border-y border-white/60 bg-white/35 px-2 py-1 text-[9px] font-bold uppercase tracking-wider",
            TIER_TONE[tier] ?? "text-slate-400",
          )}
        >
          {TIER_LABEL[tier] ?? tier} · {items.length}
        </td>
      </tr>
      {items.map((b, i) => (
        <tr key={b.coin} className="border-b border-white/40 last:border-b-0">
          <td className="px-2 py-1 font-mono text-[10px] tabular-nums text-slate-400">
            {startRank + i + 1}
          </td>
          <td className="px-2 py-1 font-bold text-slate-700">{b.coin}</td>
          <td
            className={cn(
              "px-2 py-1 text-right font-mono font-semibold tabular-nums",
              b.sumR > 0 ? "text-emerald-700" : b.sumR < 0 ? "text-rose-700" : "text-slate-500",
            )}
          >
            {fmtR(b.sumR)}
          </td>
          <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-600">
            {b.winRate == null ? "—" : `${Math.round(b.winRate * 100)}%`}
          </td>
          <td className="px-2 py-1 text-right font-mono tabular-nums text-slate-400">
            {b.trades}
          </td>
          <td className="px-2 py-1 text-right">
            {tier === "avoid" && blockArmed ? (
              <span
                className="inline-flex rounded-full border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-rose-600"
                title="Live entries for this coin are refused while the block is armed"
              >
                blocked
              </span>
            ) : tier === "priority" ? (
              <span className="text-[9px] font-bold uppercase tracking-wide text-emerald-600">
                first
              </span>
            ) : (
              <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">
                {tier === "avoid" ? "last" : "—"}
              </span>
            )}
          </td>
        </tr>
      ))}
    </>
  );
}

/** Live page wiring: the daily ranking + the LIVE row's two switches. */
export function CoinPriorityCard() {
  const state = useQuery(api.strategyEngine.getCoinProfitState, {});
  const liveConfig = useQuery(api.strategyEngine.getConfig, { book: "live" });
  return (
    <CoinPriorityCardView
      state={state}
      armed={liveConfig?.coinPriorityEnabled !== false}
      blockArmed={liveConfig?.coinPriorityBlockAvoid !== false}
    />
  );
}
