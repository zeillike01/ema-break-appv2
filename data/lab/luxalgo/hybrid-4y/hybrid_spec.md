# Hybrid spec (Method A — regime-switching, iteration 1)

Components: wolfe-waves, abcd, butterfly, 1-2-3-reversal, cypher, bat — all Robust flag, >=200 trades stack-wide,
pairwise |corr| < 0.15 (no pairs exceeded the 0.15 threshold; no deduplication needed).

Regime mapping (top-3 pool components by stack-wide regime return):
- trend_up: wolfe-waves, 1-2-3-reversal, abcd
- trend_down: 1-2-3-reversal, wolfe-waves, abcd
- ranging: wolfe-waves, abcd, 1-2-3-reversal
- high_vol: abcd, wolfe-waves, 1-2-3-reversal

Entry/exit logic: each component trades its own spec signals (next-bar-open,
stop-before-target intrabar, 0.05% fee+slippage/side) only while its regime
is active. On regime change: close positions whose component leaves the active
set at close; newly activated components enter on their next signal.
Position sizing: 1% account risk per trade / 3 (equal weight), cap 2x equity/3
per leg. Risk limits: max 3 concurrent legs; max daily loss 6% (halt new
entries rest of UTC day); no pyramiding. Rebalance: on regime flip only.
