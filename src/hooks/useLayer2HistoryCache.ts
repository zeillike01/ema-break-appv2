/**
 * Layer 2 history cache (2026-09) — on-demand loading instead of a permanent
 * reactive subscription.
 *
 * Why: the old `useQuery(getLayer2Trades)` re-ran a full-table collect over
 * the whole layer2 book (open + closed, 400+ rows) on every trade insert or
 * patch, from two panels at once. This hook downloads history once (when a
 * view opens) and keeps it in browser memory; it only re-downloads when you
 * ask (manual Refresh) or when the cache is older than `minAgeMs` and a view
 * needs it. Live positions stay on the cheap open-only query, so the panel
 * never re-downloads the full book in the background.
 */
import { useCallback, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";

/** Re-fetch when a view opens only if the cached copy is older than this. */
const DEFAULT_MIN_AGE_MS = 60_000;

export function useLayer2HistoryCache(minAgeMs = DEFAULT_MIN_AGE_MS) {
  const fetchHistory = useAction((api as any).paperTrading.fetchLayer2History);

  /** null = never loaded; [] = loaded, book empty. */
  const [trades, setTrades] = useState<any[] | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);
  const [loading, setLoading] = useState(false);
  /** Last fetch failure message — null when the last fetch succeeded. */
  const [error, setError] = useState<string | null>(null);
  // Coalesce concurrent refreshes so two views opening at once share one fetch.
  const inFlight = useRef<Promise<any[] | null> | null>(null);

  const refresh = useCallback(async (): Promise<any[] | null> => {
    if (inFlight.current) return inFlight.current;
    setLoading(true);
    const p = (async () => {
      try {
        const data = await fetchHistory();
        setTrades(data ?? []);
        setLoadedAt(Date.now());
        setError(null);
        return data ?? [];
      } catch (e: any) {
        // Keep any previously loaded rows (stale beats fake-empty); record
        // the failure so the panel can show an error instead of "no trades".
        setError(e?.message ?? "history fetch failed");
        return null;
      } finally {
        setLoading(false);
        inFlight.current = null;
      }
    })();
    inFlight.current = p;
    return p;
  }, [fetchHistory]);

  /** Fetch only if we have no data yet or the copy is older than minAgeMs. */
  const ensureFresh = useCallback(async (): Promise<any[] | null> => {
    if (trades !== null && Date.now() - loadedAt < minAgeMs) return trades;
    return refresh();
  }, [trades, loadedAt, minAgeMs, refresh]);

  return { trades, loadedAt, loading, error, refresh, ensureFresh };
}
