/**
 * PAPER BOOK IDENTIFIERS — one source of truth.
 *
 * A book tag is the join key for the whole paper ledger: `paperTrades.book`,
 * `bookStats.book`, and `paperAccount.name`. Two modules need the same literal
 * — convex/paperTrading.ts (insertTrade's dedupe + open-position lock, the
 * close path that decides whose balance to credit, and the per-book stats
 * fold) and the engine that writes the rows — and if they ever disagreed the
 * failure would be SILENT: trades land under a tag whose account and stats doc
 * don't exist, so P&L is credited nowhere and the book's header reads zero
 * forever.
 *
 * That is the same shape of bug as the 2026-09-12 audit finding in reset.ts
 * (a value that must agree across modules, duplicated as a literal). Declared
 * once here instead.
 *
 * 2026-09-26: the proxy and confluence books were removed. Layer2 is now the
 * only book, and the tag stays a named constant because the failure mode above
 * is unchanged.
 */

/** The EMA-momentum book: convex/strategyEngine.ts. */
export const LAYER2_BOOK = "layer2";

/** Every book that maintains its own bookStats doc (see foldBookStats). */
export const STATS_BOOKS: readonly string[] = [LAYER2_BOOK];
