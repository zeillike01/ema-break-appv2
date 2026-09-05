/**
 * Layer 2 history hook — ONE reactive subscription to the layer2 book.
 *
 * (2026-09) Reverted from the on-demand action cache: the manual
 * `fetchLayer2History` action never settled in the deployed environment, so
 * every history-based stat (Balance, Return, Closed, Win Rate, Advanced Data)
 * hung on "loading" forever — while reactive queries rendered instantly.
 * Convex's reactive `getLayer2Trades` is the proven path in this app, so
 * history comes straight from it.
 *
 * The single-subscription improvement is preserved: only this hook subscribes
 * to the book. The sub-views (Advanced Data tab, Chart tab) receive the data
 * as props, so there is exactly ONE subscription while the panel is open;
 * new entries/closes arrive automatically with no manual refresh.
 */
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";

export function useLayer2HistoryCache() {
  const queryTrades = useQuery((api as any).paperTrading.getLayer2Trades);
  /** useQuery returns undefined while the first result is in flight → null. */
  const trades = queryTrades === undefined ? null : (queryTrades as any[]);
  return { trades, loading: queryTrades === undefined };
}
