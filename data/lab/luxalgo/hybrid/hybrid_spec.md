# Hybrid spec (Method A — regime-switching, iteration 1)

Components: moving-average-crossovers, donchian-trend-rules, band-walk, elder-safezone-stop, wolfe-waves — all Robust flag, >=200 trades stack-wide,
pairwise |corr| < 0.15 (band-walk/keltner 0.996 pair deduplicated to band-walk).

Regime mapping (top-3 pool components by stack-wide regime return):
- trend_up: donchian-trend-rules, band-walk, elder-safezone-stop
- trend_down: moving-average-crossovers, wolfe-waves, elder-safezone-stop
- ranging: moving-average-crossovers, elder-safezone-stop, wolfe-waves
- high_vol: band-walk, donchian-trend-rules, moving-average-crossovers

Entry/exit logic: each component trades its own spec signals (next-bar-open,
stop-before-target intrabar, 0.05% fee+slippage/side) only while its regime
is active. On regime change: close positions whose component leaves the active
set at close; newly activated components enter on their next signal.
Position sizing: 1% account risk per trade / 3 (equal weight), cap 2x equity/3
per leg. Risk limits: max 3 concurrent legs; max daily loss 6% (halt new
entries rest of UTC day); no pyramiding. Rebalance: on regime flip only.
