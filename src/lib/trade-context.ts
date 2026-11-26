/**
 * Pure trade-context derivations used by the mining backfill (and, by mirror,
 * the engine enrichment paths they replicate).
 *
 * Extracted from src/convex/mining.ts so the exact formulas can be
 * unit-tested against the engine semantics they mirror. The engines' own
 * copies live inside paperTrading.ts (atrPct / classifyRegime4h / sessionOf)
 * and strategyEngine.ts (sessionOf) — this module must stay formula-identical
 * to them. No I/O — keep it that way.
 */

export type ContextPatch = {
  session?: string;
  regime?: string;
  volPct?: number;
};

/**
 * Strip `undefined` keys from a context patch. Convex's ctx.db.patch treats
 * an explicit `undefined` value as DELETE — passing one through silently
 * wipes an already-correct field. This caused a real data-loss bug once (the
 * regime backfill deleted good session/volPct on 78 rows), so the strip is a
 * pure, unit-tested rule that every patch path must run its input through.
 */
export function compactContextPatch(p: ContextPatch): ContextPatch {
  const out: ContextPatch = {};
  if (p.session !== undefined) out.session = p.session;
  if (p.regime !== undefined) out.regime = p.regime;
  if (p.volPct !== undefined) out.volPct = p.volPct;
  return out;
}

export type Candle = {
  high: number;
  low: number;
  close: number;
  closeTime?: number;
};

/**
 * Every session label the engines can produce, in UTC order.
 *
 * The session breaker buckets the FULL grid (session × side), so a
 * (session, side) the paper book has never closed is still a bucket — with
 * zero evidence — instead of an absent row nobody can refuse.
 */
export const SESSION_LABELS = ["asia", "london", "ldn-ny", "ny", "late"] as const;

/**
 * The session breaker's finer buckets (2026-11-26): Asia, London–New York and
 * New York are split into equal QUARTERS, London into thirds, and `late` (two
 * hours) stays whole — every boundary on the 15m grid with no rounding.
 *
 * Equal quarters only land on whole 15m bars when the span is a multiple of
 * 60: Asia 7h ⇒ 105 min, L–NY 4h ⇒ 60 min, NY 5h ⇒ 75 min. Their thirds did
 * not — 80 and 100 min are not whole bars — so those two sessions are cut in
 * four instead. No 15m signal ever straddles two buckets.
 *
 * The allowlists and trade records keep the coarse SESSION_LABELS above; only
 * the profitability gate and its card use these keys.
 */
export const SESSION_BUCKETS = [
  { key: "asia-1", group: "Asia", label: "Asia 1", hours: "00:00–01:44", title: "Asia first quarter · 00:00–01:44 UTC" },
  { key: "asia-2", group: "Asia", label: "Asia 2", hours: "01:45–03:29", title: "Asia second quarter · 01:45–03:29 UTC" },
  { key: "asia-3", group: "Asia", label: "Asia 3", hours: "03:30–05:14", title: "Asia third quarter · 03:30–05:14 UTC" },
  { key: "asia-4", group: "Asia", label: "Asia 4", hours: "05:15–06:59", title: "Asia final quarter · 05:15–06:59 UTC" },
  { key: "london-1", group: "London", label: "Lon 1", hours: "07:00–08:59", title: "London first third · 07:00–08:59 UTC" },
  { key: "london-2", group: "London", label: "Lon 2", hours: "09:00–10:59", title: "London second third · 09:00–10:59 UTC" },
  { key: "london-3", group: "London", label: "Lon 3", hours: "11:00–12:59", title: "London final third · 11:00–12:59 UTC" },
  { key: "ldn-ny-1", group: "L–NY", label: "L–NY 1", hours: "13:00–13:59", title: "London–New York first quarter · 13:00–13:59 UTC" },
  { key: "ldn-ny-2", group: "L–NY", label: "L–NY 2", hours: "14:00–14:59", title: "London–New York second quarter · 14:00–14:59 UTC" },
  { key: "ldn-ny-3", group: "L–NY", label: "L–NY 3", hours: "15:00–15:59", title: "London–New York third quarter · 15:00–15:59 UTC" },
  { key: "ldn-ny-4", group: "L–NY", label: "L–NY 4", hours: "16:00–16:59", title: "London–New York final quarter · 16:00–16:59 UTC" },
  { key: "ny-1", group: "NY", label: "NY 1", hours: "17:00–18:14", title: "New York first quarter · 17:00–18:14 UTC" },
  { key: "ny-2", group: "NY", label: "NY 2", hours: "18:15–19:29", title: "New York second quarter · 18:15–19:29 UTC" },
  { key: "ny-3", group: "NY", label: "NY 3", hours: "19:30–20:44", title: "New York third quarter · 19:30–20:44 UTC" },
  { key: "ny-4", group: "NY", label: "NY 4", hours: "20:45–21:59", title: "New York final quarter · 20:45–21:59 UTC" },
  { key: "late", group: "Late", label: "Late", hours: "22:00–23:59", title: "Late · 22:00–23:59 UTC (unsplit)" },
] as const;

/**
 * Bucket starts in minutes since UTC midnight, index-aligned with
 * SESSION_BUCKETS — the single source of truth for the boundaries, so the
 * mapping function, the gate and the card cannot drift apart.
 */
export const SESSION_BUCKET_START_MIN = [
  0, 105, 210, 315, 420, 540, 660, 780, 840, 900, 960, 1020, 1095, 1170, 1245, 1320,
] as const;

export const SESSION_BUCKET_LABELS = SESSION_BUCKETS.map((b) => b.key);

/** Trading session from UTC hour (PHT = UTC+8). Same buckets as the engines. */
export function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

/**
 * The session bucket containing `ms`, in UTC: the last boundary at or before
 * that minute (boundaries come from SESSION_BUCKET_START_MIN). Every boundary
 * is on the 15m grid, so a signal bar never straddles two buckets.
 */
export function sessionBucketOf(ms: number): string {
  const d = new Date(ms);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  let i = 0;
  for (let k = 1; k < SESSION_BUCKET_START_MIN.length; k++) {
    if (m >= SESSION_BUCKET_START_MIN[k]) i = k;
  }
  return SESSION_BUCKET_LABELS[i];
}

/**
 * 15m ATR(14) as % of the latest close, over bars that all CLOSED at/before
 * the anchor moment. Mirrors the engine's atrPct() exactly (last 14 bars,
 * TR = max(range, |high−prevClose|, |low−prevClose|), normalized by the final
 * close) — the input is the same "bars the engine saw at entry" list, so the
 * result equals what the entry-time enrichment would have stored. Returns
 * undefined when fewer than 15 closed bars are available.
 */
export function atrPctOf(bars: Candle[]): number | undefined {
  if (bars.length < 15) return undefined;
  let sum = 0;
  for (let i = bars.length - 14; i < bars.length; i++) {
    sum += Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close),
    );
  }
  const atr = sum / 14;
  const last = bars[bars.length - 1].close;
  return last > 0 ? (atr / last) * 100 : undefined;
}

/**
 * Wilder's ADX(14) — trend strength at the anchor bar, timeframe-agnostic
 * Standard construction: Wilder-smoothed
 * TR/+DM/−DM over 14, DX from the smoothed DIs, ADX as the 14-bar Wilder
 * average of DX. Needs 28+ candles (14 to seed the smoothers + 14 DX
 * values); undefined below that. Rounded to 2dp; NaN-safe (0/0 → 0 DX).
 */
export function adx14Of(bars: Candle[]): number | undefined {
  if (bars.length < 28) return undefined;
  const TR: number[] = [];
  const pDM: number[] = [];
  const mDM: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const dn = bars[i - 1].low - bars[i].low;
    pDM.push(up > dn && up > 0 ? up : 0);
    mDM.push(dn > up && dn > 0 ? dn : 0);
    TR.push(
      Math.max(
        bars[i].high - bars[i].low,
        Math.abs(bars[i].high - bars[i - 1].close),
        Math.abs(bars[i].low - bars[i - 1].close),
      ),
    );
  }
  const wilder = (xs: number[]): number[] => {
    const out: number[] = [];
    let acc = 0;
    for (let i = 0; i < 14; i++) acc += xs[i];
    out.push(acc);
    for (let i = 14; i < xs.length; i++) out.push(out[out.length - 1] - out[out.length - 1] / 14 + xs[i]);
    return out;
  };
  const sTR = wilder(TR);
  const sP = wilder(pDM);
  const sM = wilder(mDM);
  const DX: number[] = [];
  for (let i = 0; i < sTR.length; i++) {
    const atr = sTR[i];
    if (!(atr > 0)) {
      DX.push(0);
      continue;
    }
    const pdi = (100 * sP[i]) / atr;
    const mdi = (100 * sM[i]) / atr;
    const sum = pdi + mdi;
    DX.push(sum > 0 ? (100 * Math.abs(pdi - mdi)) / sum : 0);
  }
  let adx = 0;
  for (let i = 0; i < 14; i++) adx += DX[i];
  adx /= 14;
  for (let i = 14; i < DX.length; i++) adx = adx - adx / 14 + DX[i] / 14;
  return Number.isFinite(adx) ? +adx.toFixed(2) : undefined;
}

/**
 * 4H EMA50 slope regime over bars that all CLOSED at/before the anchor
 * moment. Mirrors the engine's classifyRegime4h() exactly: slope of the EMA50
 * over the last 6 × 4h bars, ±0.3% thresholds, "unknown" when fewer than 60
 * bars. The mining backfill treats the null return (insufficient history) as
 * "leave the field missing for the next run" — never persist "unknown".
 */
export function regimeFrom4hBars(bars: Candle[]): string | null {
  if (bars.length < 60) return null;
  const period = 50;
  const k = 2 / (period + 1);
  let ema = bars[0].close;
  const emas: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    ema = bars[i].close * k + ema * (1 - k);
    emas.push(ema);
  }
  const now = emas[emas.length - 1];
  const ago = emas[emas.length - 7]; // 6 × 4h bars = 24h ago
  const slopePct = ((now - ago) / ago) * 100;
  if (slopePct > 0.3) return "trend-up";
  if (slopePct < -0.3) return "trend-down";
  return "chop";
}
