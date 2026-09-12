/**
 * Book B — the STRUCTURE book's live state, as a read-only research panel.
 *
 * Book B is the answer to "is there a better entry than the layer2 score?":
 * a 15m close beyond the EMA 50, then a confirmed pivot Higher Low (long) or
 * Lower High (short), gated by the 4H EMA 75, entered on a limit at a 50%
 * retrace with a stop beyond the pivot. The logic lives in
 * src/lib/book-b-signal.ts (unit-tested) and the scan in src/convex/bookB.ts.
 *
 * This panel exists because the spec asks for exactly these fields — the 15m
 * EMA 50, the 4H EMA 75, whether a break happened, whether the structure
 * shifted, and which way the 4H filter is allowing — and because a book that
 * only exists inside a bun lab script cannot be watched while the market moves.
 *
 * It is deliberately NOT wired to anything that can trade. Its own lab measured
 * Book B NET NEGATIVE on every variant (best: limit + trail, +31.7R gross /
 * -14.2R net over 34 coins, 10 days in sample), so the verdict is printed next
 * to the data instead of being left for the reader to assume. Nothing here
 * places an order, and the reasons/blockers are shown verbatim from the pure
 * module so a quiet scan is inspectable rather than mysterious.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { RefreshCw, Loader2, Waypoints, FlaskConical } from "lucide-react";
import type { BookBRow, BookBScan } from "@/convex/bookB";
import { BOOK_B_DEFAULT_COINS, LAYER1_PAIRS } from "@/lib/tracked-pairs";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { Chip, FrostHead, SidePill, Td, Th, px, pht } from "@/components/ui-kit";

const MAX_COINS = 6;

/** Compact "why not" line: the module's own words, first blocker wins. */
function whyText(row: BookBRow): string {
  if (row.error) return row.error;
  if (row.blockers.length) return row.blockers.join(" · ");
  return row.reasons.join(" · ");
}

export function BookBPanel() {
  const scan = useAction(api.bookB.scanBookB);
  const [selected, setSelected] = useState<string[]>(BOOK_B_DEFAULT_COINS);
  const [data, setData] = useState<BookBScan | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const run = useCallback(
    async (coins: string[]) => {
      if (busy.current) return;
      busy.current = true;
      setLoading(true);
      setError(null);
      try {
        const res = (await scan({ coins })) as BookBScan;
        setData(res);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        busy.current = false;
        setLoading(false);
      }
    },
    [scan],
  );

  // One scan per coin-set. The action caches for 20s, so a double-mount costs
  // nothing at MEXC.
  useEffect(() => {
    void run(BOOK_B_DEFAULT_COINS);
  }, [run]);

  const toggle = (coin: string) => {
    setSelected((prev) => {
      const next = prev.includes(coin)
        ? prev.filter((c) => c !== coin)
        : prev.length >= MAX_COINS
          ? prev
          : [...prev, coin];
      if (next.length) void run(next);
      return next.length ? next : prev;
    });
  };

  const rows = data?.coins ?? [];
  const live = rows.filter((r) => r.side);

  return (
    <GlassCard
      icon={<Waypoints className="size-4" />}
      title="Book B — structure book"
      subtitle="EMA 50 break → confirmed Higher Low / Lower High → 4H EMA 75 gate · limit entry at a 50% retrace · stop beyond the pivot"
      action={
        <div className="flex items-center gap-2">
          <Chip tone="amber" title="No orders are placed. Book B measured net negative in its own lab.">
            <FlaskConical className="size-3" />
            research only
          </Chip>
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 rounded-xl border-white/70 bg-white/55 text-xs font-semibold text-slate-600 backdrop-blur-md hover:bg-white/75"
            onClick={() => void run(selected)}
            disabled={loading}
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            Rescan
          </Button>
        </div>
      }
    >
      {/* Verdict — the honest headline, not a footnote. */}
      <div className="rounded-2xl border border-white/60 bg-white/40 p-3 text-[11px] leading-relaxed text-slate-500 backdrop-blur-xl">
        <span className="font-semibold text-slate-600">Not tradeable, and not wired to anything.</span>{" "}
        Replaying this exact logic over 34 coins / 10 days: the limit filled 76% of setups and cut
        round-trip drag to 0.084R (vs 0.106R on a market entry), yet the best variant still netted{" "}
        <span className="font-mono font-semibold text-rose-500">−14.2R</span> after costs (gross{" "}
        <span className="font-mono">+31.7R</span>, max drawdown <span className="font-mono">−39.5R</span>).
        The pullback entry fixes the late-entry defect the layer2 book bled from; it does not create an
        edge. A stop-distance × exit grid (1–4% stops against four fixed targets and three trails) turns{" "}
        <span className="font-mono font-semibold text-rose-500">0 of 35 cells</span> net positive, so this
        is not a sizing knob set wrong — the structure entry has no positive expectancy on this window.
        Shorts are off: only 1 of 96 production shorts ever reached +3R, so the side has no tail.
      </div>

      {/* Coin picker — the tracked universe, capped at MAX_COINS per scan. */}
      <div className="mt-4 flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
          scan set ({selected.length}/{MAX_COINS})
        </span>
        {LAYER1_PAIRS.map((coin) => {
          const on = selected.includes(coin);
          return (
            <button
              key={coin}
              type="button"
              onClick={() => toggle(coin)}
              title={on ? `Remove ${coin} from the scan` : `Add ${coin} to the scan`}
              className={
                "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-tight backdrop-blur-md transition-colors " +
                (on
                  ? "border-sky-500/30 bg-sky-500/10 text-sky-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.8)]"
                  : "border-white/60 bg-white/40 text-slate-400 hover:bg-white/65 hover:text-slate-600")
              }
            >
              {coin}
            </button>
          );
        })}
      </div>

      {error && (
        <p className="mt-3 rounded-xl border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs text-rose-600">
          Scan failed: {error}
        </p>
      )}

      {/* Status table — the fields the spec asks to see, one row per coin. */}
      <div className="mt-4 overflow-x-auto rounded-2xl border border-white/60 bg-white/30">
        <table className="w-full border-collapse text-left">
          <FrostHead>
            <Th>coin</Th>
            <Th right>15m close</Th>
            <Th right>EMA 50</Th>
            <Th>break</Th>
            <Th>structure</Th>
            <Th right>4H close</Th>
            <Th right>EMA 75</Th>
            <Th>4H filter</Th>
            <Th>signal / why not</Th>
          </FrostHead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <Td className="py-6 text-center text-slate-400">
                  {loading ? "Scanning MEXC for closed 15m + 4H bars…" : "No scan yet."}
                </Td>
              </tr>
            )}
            {rows.map((row) => {
              const hl = row.reasons.some((r) => r.includes("Higher Low confirmed"));
              const lh = row.reasons.some((r) => r.includes("Lower High confirmed"));
              const htf =
                row.htfClose == null || row.htfEma75 == null
                  ? null
                  : row.htfClose > row.htfEma75
                    ? "LONG"
                    : "SHORT";
              const htfDelta =
                row.htfClose != null && row.htfEma75
                  ? ((row.htfClose - row.htfEma75) / row.htfEma75) * 100
                  : null;
              return (
                <tr key={row.coin} className="border-b border-white/45 last:border-b-0 hover:bg-white/35">
                  <Td className="font-semibold text-slate-700">{row.coin}</Td>
                  <Td right className="font-mono">{px(row.price)}</Td>
                  <Td right className={row.price != null && row.ema50 != null && row.price > row.ema50 ? "font-mono text-emerald-600" : "font-mono text-rose-500"}>
                    {px(row.ema50)}
                  </Td>
                  <Td>
                    {row.breakIdx == null ? (
                      <Chip tone="neutral">none in window</Chip>
                    ) : (
                      <Chip tone="brand" title={`break on bar #${row.breakIdx} of the fetched window`}>
                        {row.breakAgeBars}b ago
                      </Chip>
                    )}
                  </Td>
                  <Td>
                    {hl ? (
                      <Chip tone="up" title={`pivot ${px(row.pivotPrice)} > prior ${px(row.priorPivotPrice)}`}>
                        Higher Low
                      </Chip>
                    ) : lh ? (
                      <Chip tone="down" title={`pivot ${px(row.pivotPrice)} < prior ${px(row.priorPivotPrice)}`}>
                        Lower High
                      </Chip>
                    ) : (
                      <Chip tone="neutral">no shift yet</Chip>
                    )}
                  </Td>
                  <Td right className="font-mono">{px(row.htfClose)}</Td>
                  <Td right className="font-mono">{px(row.htfEma75)}</Td>
                  <Td>
                    {htf == null ? (
                      <Chip tone="neutral">unreadable</Chip>
                    ) : (
                      <Chip
                        tone={htf === "LONG" ? "up" : "down"}
                        title={`last closed 4H bar ${pht(row.htfTime)} · ${htfDelta?.toFixed(2)}% from its EMA`}
                      >
                        allows {htf}
                      </Chip>
                    )}
                  </Td>
                  <Td className="max-w-[320px] whitespace-normal">
                    {row.side ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <SidePill side={row.side} />
                        <span className="font-mono text-[11px] text-slate-600">
                          L {px(row.limitPrice)} · SL {px(row.stopPrice)} · TP {px(row.tpPrice)}
                        </span>
                        <Chip tone="violet" title="stop distance as % of the limit price">
                          {row.riskPct?.toFixed(2)}% risk{row.riskFloored ? " (floor)" : ""}
                        </Chip>
                      </div>
                    ) : (
                      <span className="text-[11px] leading-relaxed text-slate-400">{whyText(row)}</span>
                    )}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <span>
          {live.length > 0
            ? `${live.length} coin${live.length > 1 ? "s" : ""} with a live setup on the last closed 15m bar`
            : "No setup on the last closed bar — nothing to take, which is the normal state"}
        </span>
        <span className="font-mono">
          as of {data ? pht(data.asOf) : "—"} PHT · EMA {data?.cfg.emaPeriod ?? 50} vs 4H EMA{" "}
          {data?.cfg.htfEmaPeriod ?? 75} · {data?.cfg.rewardRisk ?? 2}R target
        </span>
      </div>

      <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
        Closed candles only. Price does not need to retest or touch the EMA 50 again — the Higher Low or
        Lower High alone is the trigger, and the break is the side's own last cross <em>before</em> that
        pivot (a fixed bug: the pullback through the EMA used to be re-read as a fresh break and killed
        17% of setups).
      </p>
    </GlassCard>
  );
}
