# Method notes — spec-to-code mapping (luxphase2-v1)

All 85 specs executed on 1H with next-bar-open fills. Prose rules translated as follows; deviations from the letter of each spec are listed here (additions live in Backtest Assumptions, never in source fields).

- Trend/momentum/volatility/volume/structure/SMC/Wyckoff/levels/time/risk: direct indicator translations of the documented triggers (see src/lib/luxphase2/strategies{1,2,3}.ts). HalfTrend uses a 2-bar high/low average +/- 2xATR simplified flip. TTM squeeze uses BB-in-KC + ROC(12) histogram proxy. Waddah uses MACD histogram vs 0.15xATR dead-zone proxy.
- Harmonics (gartley/bat/butterfly/crab/cypher/shark/abcd/PRZ): 5-pivot (XABCD) fractal detection with pattern-specific B/D retracement windows; confirmation close required. Simplified vs full PRZ geometry.
- Chart patterns (flags/H&S/double/cup/wedge/Wolfe): pivot-symmetry detectors with tolerance bands; cup-and-handle, H&S sides and morning/evening stars implemented single-direction per classical definitions (spec frontmatter Both retained; shorts/longs marked not-specified go through Backtest Assumptions).
- Candlestick patterns (engulfing/pin/inside/hikkake/stars): standard single-bar definitions; gap-and-go uses 0.5xATR overnight-gap proxy (rare on 24/7 crypto 1H — thin sample logged).
- Time exits: opening-range-and-orb only (10 bars). Targets: 2R where the spec gives no objective; 99R (=runner-up/trailing exits) where the spec defines flip/trailing exits.
- Sizing: 1% risk on stop distance (spec stops where given, else 1.5xATR(14) assumption); notional capped at 2x equity.
