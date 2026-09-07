/**
 * Shared closed-book analytics aggregator.
 *
 * One pure function feeds the paper Advanced Data panel and the live
 * Advanced Data panel so the session × direction / worst-cell / worst-trade
 * math can never drift between the two books (they previously duplicated it,
 * and the two copies disagreed on the win definition). Wins are counted as
 * (pnlUsd ?? 0) > 0 — the same definition bookStats, liveStats, and the
 * mining export use. Fees are intentionally excluded: paper rows carry
 * `totalFeesUsd`/`fundingCostUsd`, live rows carry `feesUsd`, and each panel
 * sums its own.
 *
 * Pure and unit-testable. No I/O — keep it that way.
 */

export type TradeLike = {
  coin?: string;
  type?: string;
  session?: string;
  reason?: string;
  pnlUsd?: number | null;
  realizedR?: number | null;
  entryTime?: number;
  [key: string]: unknown;
};

export type CellStats = {
  trades: number;
  wins: number;
  winRate: number;
  pnl: number;
  avgR: number;
};

export type GroupedStats = CellStats & { key: string };

export type SessionDirCell = CellStats & { session: string; side: string };

export type BookSummary = {
  total: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  grossWin: number;
  grossLoss: number;
  profitFactor: number;
  avgR: number;
  perSession: GroupedStats[]; // by session, best PnL first
  perPair: GroupedStats[]; // by coin, best PnL first
  perReason: GroupedStats[]; // by exit reason (unsorted: caller colors buckets)
  longs: CellStats;
  shorts: CellStats;
  perSessionDirection: SessionDirCell[]; // worst PnL first (any sign)
  worstCells: SessionDirCell[]; // perSessionDirection filtered to pnl < 0
  worstTrades: TradeLike[]; // top N losers by pnlUsd (ascending)
};

const isWin = (t: TradeLike) => (t.pnlUsd ?? 0) > 0;

const avg = (vals: number[]) =>
  vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
const sum = (vals: number[]) => vals.reduce((a, b) => a + b, 0);

function cellStats(ts: TradeLike[]): CellStats {
  const wins = ts.filter(isWin).length;
  return {
    trades: ts.length,
    wins,
    winRate: ts.length ? (wins / ts.length) * 100 : 0,
    pnl: sum(ts.map((t) => t.pnlUsd ?? 0)),
    avgR: avg(ts.map((t) => t.realizedR ?? 0)),
  };
}

function groupBy(
  closed: TradeLike[],
  keyOf: (t: TradeLike) => string,
): GroupedStats[] {
  const map = new Map<string, TradeLike[]>();
  for (const t of closed) {
    const k = keyOf(t);
    const arr = map.get(k) || [];
    arr.push(t);
    map.set(k, arr);
  }
  return [...map.entries()]
    .map(([key, ts]) => ({ key, ...cellStats(ts) }))
    .sort((a, b) => b.pnl - a.pnl);
}

/**
 * Summarize a closed-trade list. `closed` should already be filtered to
 * status === "closed" with a pnlUsd; rows without a pnlUsd are skipped.
 * Returns null when nothing is analyzable.
 */
export function summarizeBook(closed: TradeLike[], topLosers = 10): BookSummary | null {
  const rows = closed.filter((t) => t.pnlUsd != null);
  if (rows.length === 0) return null;

  const wins = rows.filter(isWin);
  const losses = rows.filter((t) => !isWin(t));
  const grossWin = sum(wins.map((t) => t.pnlUsd ?? 0));
  const grossLoss = Math.abs(sum(losses.map((t) => t.pnlUsd ?? 0)));
  const totalPnl = sum(rows.map((t) => t.pnlUsd ?? 0));

  const perSessionDirection = (() => {
    const map = new Map<string, { session: string; side: string; ts: TradeLike[] }>();
    for (const t of rows) {
      const side = t.type === "LONG" ? "LONG" : "SHORT";
      const session = t.session || "unknown";
      const k = session + "\u0000" + side;
      let cell = map.get(k);
      if (!cell) {
        cell = { session, side, ts: [] };
        map.set(k, cell);
      }
      cell.ts.push(t);
    }
    return [...map.values()]
      .map(({ session, side, ts }) => ({ session, side, ...cellStats(ts) }))
      .sort((a, b) => a.pnl - b.pnl); // worst first, any sign
  })();

  return {
    total: rows.length,
    wins: wins.length,
    losses: losses.length,
    winRate: (wins.length / rows.length) * 100,
    totalPnl,
    grossWin,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    avgR: avg(rows.map((t) => t.realizedR ?? 0)),
    perSession: groupBy(rows, (t) => t.session || "unknown"),
    perPair: groupBy(rows, (t) => t.coin || "?"),
    perReason: groupBy(rows, (t) => t.reason || "unknown"),
    longs: cellStats(rows.filter((t) => t.type === "LONG")),
    shorts: cellStats(rows.filter((t) => t.type !== "LONG")),
    perSessionDirection,
    worstCells: perSessionDirection.filter((c) => c.pnl < 0),
    worstTrades: [...rows].sort((a, b) => a.pnlUsd! - b.pnlUsd!).slice(0, topLosers),
  };
}
