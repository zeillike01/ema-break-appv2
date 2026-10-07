# Unsupported runs

No coin list config found; stack = workspace LAYER1_PAIRS.

- VIRTUAL (*): no local 1H cache and MEXC fetch blocked (HTTP 403)
- SHIB (*): no local 1H cache and MEXC fetch blocked (HTTP 403)

Common window: 2026-07-15T09:00:00.000Z -> 2026-09-12T12:00:00.000Z (1420 bars/coin, warmup 250).

MEXC live fetch returned HTTP 403 in this environment, so VIRTUAL/SHIB 1H could not be seeded and the tail could not be extended past cache end. All runs use identical local windows.
