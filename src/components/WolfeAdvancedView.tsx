/**
 * WolfeAdvancedView — the "Advanced Data" tab for the Wolfe book.
 *
 * Mirrors Layer2AdvancedView: the ONLY component that subscribes to the full
 * wolfe book, mounted only while the tab is open, so the always-on Trades
 * tab stays free of full-book reads. Renders the shared Layer2DataPanel
 * (same Overall Performance / MFE / session / regime cards as Layer 2) with
 * the score-correlation card hidden — Wolfe rows carry no longScore /
 * shortScore, so it would read "0 trades" there.
 */
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Layer2DataPanel } from "@/components/Layer2DataPanel";

export function WolfeAdvancedView() {
  const trades = useQuery(api.paperTrading.getBookTrades, { book: "wolfe" });
  // undefined = first result in flight → keep the panel's loading state honest
  // (never show "no data" for an in-flight or missing fetch).
  return (
    <Layer2DataPanel
      trades={trades === undefined ? null : (trades as any[])}
      loading={trades === undefined}
      hideScores
      bookLabel="Wolfe"
    />
  );
}
