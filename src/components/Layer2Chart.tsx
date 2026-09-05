/**
 * Layer2Chart — TradingView Lightweight Charts view for the Layer 2 book.
 *
 * Candles: EXACT MEXC perpetual candles, fetched on demand through one small
 * Convex action (chartData.getChartKlines). MEXC blocks direct browser calls
 * (no CORS headers), so the action is the single relay. No cron, no polling:
 * one fetch per chart open / pair change / manual Refresh.
 *
 * Markers: the bot's real entries/exits come from the paperTrades query the
 * Layer 2 panel already subscribes to (book="layer2") — no extra reads here.
 *
 *   LONG  entry → green ▲ below bar   SHORT entry → red ▼ above bar
 *   exit  → green circle (TP) / red circle (SL) with realized R
 *   open trade → dashed SL/TP price lines
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import { ema } from "@/lib/mexc/metrics";
import {
  CHART_STEP_MS,
  chartBarTime,
  fmtPrice,
  toChartRows,
  type ChartRow,
} from "@/lib/chart-utils";
import { Loader2, RefreshCw, CandlestickChart } from "lucide-react";
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  LineSeries,
  ColorType,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";

const INTERVALS = ["15m", "1h", "4h"] as const;
const BAR_OPTIONS = [400, 800, 1500] as const;

const UP = "#10b981";      // emerald-500 (longs / up candles)
const DOWN = "#f43f5e";    // rose-500 (shorts / down candles)

interface Props {
  /** Layer 2 book trades (book="layer2"), already loaded by the panel. */
  trades: any[] | null;
  emaFast?: number;
  emaSlow?: number;
}

export function Layer2Chart({ trades, emaFast = 7, emaSlow = 30 }: Props) {
  const { isDark } = useTheme();
  const palette = useMemo(
    () =>
      isDark
        ? { text: "#94a3b8", grid: "rgba(148, 163, 184, 0.12)", border: "rgba(148, 163, 184, 0.24)" }
        : { text: "#475569", grid: "rgba(100, 116, 139, 0.10)", border: "rgba(100, 116, 139, 0.20)" },
    [isDark],
  );
  const getKlines = useAction(api.chartData.getChartKlines);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const fastSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const slowSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);

  // Pairs the bot has traded, most recent activity first. If none yet, fall
  // back to SOL so the chart is still usable for watching the market.
  const tradedPairs = useMemo(() => {
    const lastByCoin = new Map<string, number>();
    for (const t of trades ?? []) {
      const prev = lastByCoin.get(t.coin) ?? 0;
      if ((t.entryTime ?? 0) > prev) lastByCoin.set(t.coin, t.entryTime);
    }
    const coins = [...lastByCoin.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
    return coins.length > 0 ? coins : ["SOL"];
  }, [trades]);

  const [pair, setPair] = useState<string>("");
  const [interval, setInterval] = useState<string>("15m");
  const [bars, setBars] = useState<number>(800);
  const [refreshTick, setRefreshTick] = useState(0);

  const [candles, setCandles] = useState<ChartRow[] | null>(null);
  const [loaded, setLoaded] = useState<{ pair: string; interval: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);

  const activePair = pair || tradedPairs[0];
  // The painting on screen matches the state only when the loaded config equals
  // the selected one — after a pair/interval switch, stale bars must not be
  // re-labeled as the new selection before its fetch lands.
  const configReady = loaded?.pair === activePair && loaded?.interval === interval;

  // Fetch candles — only on mount / pair / interval / bars / manual refresh.
  // Normalize right here so every consumer (series, markers, legend) sees the
  // exact same validated, ascending, deduped bar set.
  useEffect(() => {
    let alive = true;
    const cfg = { pair: activePair, interval };
    setLoading(true);
    setError(null);
    getKlines({ pair: activePair, interval, bars })
      .then((data: any) => {
        if (!alive) return;
        const rows = toChartRows(Array.isArray(data) ? data : []);
        setCandles(rows);
        setLoaded(cfg);
        setFetchedAt(Date.now());
      })
      .catch((e: any) => {
        if (!alive) return;
        // Mark this config as loaded-but-empty so the draw effect clears the
        // previous painting instead of leaving stale bars under the error.
        setCandles([]);
        setLoaded(cfg);
        setError(e?.message ?? "Failed to load MEXC candles");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [activePair, interval, bars, refreshTick, getKlines]);

  // Create the chart once per mount.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Defensive init: if the chart engine throws (zero-size container, canvas
    // limits, plugin hiccup...) it must NOT take down the whole app — surface
    // it as an inline error on this tab instead. See InlineErrorBoundary.
    let chart: IChartApi | null = null;
    try {
      chart = createChart(el, {
        autoSize: true,
        layout: {
          background: { type: ColorType.Solid, color: "transparent" },
          textColor: palette.text,
          fontSize: 11,
        },
        grid: {
          vertLines: { color: palette.grid },
          horzLines: { color: palette.grid },
        },
        rightPriceScale: { borderColor: palette.border },
        timeScale: {
          borderColor: palette.border,
          timeVisible: true,
          secondsVisible: false,
          rightOffset: 4,
        },
        crosshair: { mode: 0 as const }, // CrosshairMode.Normal
      });

    const candlesSeries = chart.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      borderVisible: false,
      wickUpColor: UP,
      wickDownColor: DOWN,
    });
    const fastSeries = chart.addSeries(LineSeries, {
      color: "#6366f1",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const slowSeries = chart.addSeries(LineSeries, {
      color: "#0ea5e9",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const markersPlugin = createSeriesMarkers(candlesSeries);

    chartRef.current = chart;
    candleSeriesRef.current = candlesSeries;
    fastSeriesRef.current = fastSeries;
    slowSeriesRef.current = slowSeries;
    markersPluginRef.current = markersPlugin;
    } catch (e: any) {
      console.error("[Layer2Chart] engine init failed:", e);
      try { chart?.remove(); } catch { /* ignore */ }
      setInitError(e?.message ?? "chart engine failed to start");
    }

    return () => {
      markersPluginRef.current = null;
      chartRef.current?.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      fastSeriesRef.current = null;
      slowSeriesRef.current = null;
      priceLinesRef.current = [];
    };
  }, []);

  // Follow the light/dark theme for axis text + grid without rebuilding.
  useEffect(() => {
    chartRef.current?.applyOptions({
      layout: { textColor: palette.text },
      grid: { vertLines: { color: palette.grid }, horzLines: { color: palette.grid } },
      rightPriceScale: { borderColor: palette.border },
      timeScale: { borderColor: palette.border },
    });
  }, [palette]);

  // Push candle + EMA data whenever a fresh fetch lands. If a fetch fails or
  // returns nothing, clear the series so the previous pair's candles are not
  // left visible under the error/empty overlay. Every engine call is contained:
  // a draw failure degrades to the inline error overlay, never a blank page.
  useEffect(() => {
    const chart = chartRef.current;
    const cSeries = candleSeriesRef.current;
    if (!chart || !cSeries) return;
    if (!configReady || !candles || candles.length === 0) {
      // Stale frame (config switched) or empty/failed fetch → clear surface.
      try {
        cSeries.setData([]);
        fastSeriesRef.current?.setData([]);
        slowSeriesRef.current?.setData([]);
        markersPluginRef.current?.setMarkers([]);
        priceLinesRef.current.forEach((l) => cSeries.removePriceLine(l));
        priceLinesRef.current = [];
      } catch (e: any) {
        console.error("[Layer2Chart] clearing series failed:", e);
      }
      return;
    }

    const rows = candles; // already validated + sorted by toChartRows
    try {
      cSeries.setData(rows);

      const closes = rows.map((r) => r.close);
      const toLine = (values: number[]) =>
        values.map((v, i) => ({ time: rows[i].time, value: v }));
      fastSeriesRef.current?.setData(toLine(ema(closes, emaFast)));
      slowSeriesRef.current?.setData(toLine(ema(closes, emaSlow)));

      // Show the most recent ~150 bars, right edge at the latest candle.
      const len = rows.length;
      if (len > 150) {
        chart.timeScale().setVisibleLogicalRange({ from: len - 150, to: len + 4 });
      } else {
        chart.timeScale().fitContent();
      }
    } catch (e: any) {
      console.error("[Layer2Chart] drawing data failed:", e);
      setError(e?.message ?? "Failed to draw candles");
      try {
        cSeries.setData([]);
        fastSeriesRef.current?.setData([]);
        slowSeriesRef.current?.setData([]);
      } catch { /* ignore */ }
    }
  }, [candles, configReady, interval, emaFast, emaSlow, loaded]);

  // Markers (entries/exits) + price lines (open SL/TP) for the active pair.
  // Markers must be ascending by time and land exactly on a loaded bar, or the
  // plugin can throw; sorting + clamping + a full try/catch keep this contained.
  useEffect(() => {
    const cSeries = candleSeriesRef.current;
    if (!cSeries || !configReady || !candles || candles.length === 0) return;

    const step = CHART_STEP_MS[interval] ?? 900_000;
    const firstT = (candles[0].time as number) * 1000;
    const lastT = (candles[candles.length - 1].time as number) * 1000;

    const toChartTime = (ms: number): Time =>
      (chartBarTime(ms, step, firstT, lastT) / 1000) as UTCTimestamp;

    const markers: SeriesMarker<Time>[] = [];
    const myTrades = (trades ?? []).filter((t: any) => t.coin === activePair);

    for (const t of myTrades) {
      const long = t.type === "LONG";
      const entryTime = Number(t.signalTime ?? t.entryTime);
      if (Number.isFinite(entryTime) && entryTime >= firstT - step && entryTime <= lastT + step) {
        const price = Number(t.entryPrice);
        markers.push({
          time: toChartTime(entryTime),
          position: long ? "belowBar" : "aboveBar",
          color: long ? UP : DOWN,
          shape: long ? "arrowUp" : "arrowDown",
          text: `${long ? "L" : "S"} ${Number.isFinite(price) ? fmtPrice(price) : ""}`,
          size: 1,
        });
      }
      const exitTime = Number(t.exitTime);
      if (t.status === "closed" && Number.isFinite(exitTime) && exitTime >= firstT - step && exitTime <= lastT + step) {
        const win = (t.pnlUsd ?? 0) > 0;
        const r = Number(t.realizedR ?? 0);
        markers.push({
          time: toChartTime(exitTime),
          position: win ? "aboveBar" : "belowBar",
          color: win ? UP : DOWN,
          shape: "circle",
          text: `${win ? "TP" : "SL"} ${r >= 0 ? "+" : ""}${Number.isFinite(r) ? r.toFixed(1) : "0.0"}R`,
          size: 1,
        });
      }
    }
    markers.sort((a, b) => (a.time as number) - (b.time as number));

    try {
      markersPluginRef.current?.setMarkers(markers);

      // Dashed SL/TP lines for the (at most one) open position on this pair.
      for (const line of priceLinesRef.current) cSeries.removePriceLine(line);
      priceLinesRef.current = [];
      const open = myTrades.find((t: any) => t.status === "open");
      const sl = Number(open?.slPrice);
      const tp = Number(open?.tpPrice);
      if (open && Number.isFinite(sl) && sl > 0) {
        priceLinesRef.current.push(
          cSeries.createPriceLine({
            price: sl,
            color: DOWN,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: "SL",
          }),
        );
      }
      if (open && Number.isFinite(tp) && tp > 0) {
        priceLinesRef.current.push(
          cSeries.createPriceLine({
            price: tp,
            color: UP,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: "TP",
          }),
        );
      }
    } catch (e: any) {
      // Markers are cosmetic — never let them take the chart (or app) down.
      console.error("[Layer2Chart] markers/price-lines failed:", e);
    }
  }, [candles, configReady, trades, activePair, interval, loaded]);

  const lastCandle = configReady ? candles?.[(candles?.length ?? 1) - 1] : undefined;
  const lastClose = lastCandle?.close as number | undefined;
  const closesAll = candles && configReady && candles.length > 0 ? candles.map((r) => r.close) : undefined;
  const emaFastVal = closesAll ? ema(closesAll, emaFast)[closesAll.length - 1] : undefined;
  const emaSlowVal = closesAll ? ema(closesAll, emaSlow)[closesAll.length - 1] : undefined;
  const openOnPair = (trades ?? []).find((t: any) => t.coin === activePair && t.status === "open");
  const shownCount = configReady && candles ? candles.length : 0;

  return (
    <GlassCard className="p-4">
      {/* ── Header ── */}
      <div className="flex items-center gap-2 mb-0.5">
        <CandlestickChart className="size-4 text-blue-500" />
        <div>
          <p className="text-xs font-semibold text-slate-700">
            Chart — {activePair}USDT Perp
          </p>
          <p className="text-[10px] text-slate-400">
            {fetchedAt && configReady
              ? `MEXC exact candles · ${interval} · ${shownCount} closed bars · fetched ${new Date(fetchedAt).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
              : "MEXC exact candles · closed bars only · fetched only while this tab is open"}
          </p>
        </div>
        <ThemeToggle className="ml-auto" />
      </div>

      {/* ── Toolbar ── */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">Pair</label>
        <select
          value={activePair}
          onChange={(e) => setPair(e.target.value)}
          className="rounded-lg border border-white/40 bg-white/60 px-2 py-1 text-xs font-medium text-slate-700 outline-none focus:border-sky-300 backdrop-blur-sm"
        >
          {tradedPairs.map((c) => (
            <option key={c} value={c}>{c}/USDT</option>
          ))}
        </select>
        <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider ml-2">TF</label>
        <select
          value={interval}
          onChange={(e) => setInterval(e.target.value)}
          className="rounded-lg border border-white/40 bg-white/60 px-2 py-1 text-xs font-medium text-slate-700 outline-none focus:border-sky-300 backdrop-blur-sm"
        >
          {INTERVALS.map((iv) => (
            <option key={iv} value={iv}>{iv}</option>
          ))}
        </select>
        <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider ml-2">Bars</label>
        <select
          value={bars}
          onChange={(e) => setBars(Number(e.target.value))}
          className="rounded-lg border border-white/40 bg-white/60 px-2 py-1 text-xs font-medium text-slate-700 outline-none focus:border-sky-300 backdrop-blur-sm"
        >
          {BAR_OPTIONS.map((b) => (
            <option key={b} value={b}>{b}</option>
          ))}
        </select>
        <button
          onClick={() => setRefreshTick((x) => x + 1)}
          disabled={loading}
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-white/40 bg-white/50 px-2.5 py-1 text-[11px] font-medium text-slate-600 backdrop-blur-sm hover:bg-white/70 transition-colors disabled:opacity-50"
        >
          {loading ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
          Refresh
        </button>
      </div>

      {/* ── Legend chips ── */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-2 text-[10px] text-slate-500">
        {lastClose != null && lastCandle && (
          <span>
            Close{" "}
            <b className={cn("text-xs", lastCandle.close >= lastCandle.open ? "text-emerald-600" : "text-rose-500")}>
              {fmtPrice(lastClose)}
            </b>
          </span>
        )}
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3 h-0.5 rounded bg-indigo-500" /> EMA {emaFast}
          {emaFastVal != null && <b className="text-indigo-600">{fmtPrice(emaFastVal)}</b>}
        </span>
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3 h-0.5 rounded bg-sky-500" /> EMA {emaSlow}
          {emaSlowVal != null && <b className="text-sky-600">{fmtPrice(emaSlowVal)}</b>}
        </span>
        {openOnPair && (
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block size-1.5 rounded-full bg-emerald-500" /> Open {openOnPair.type}
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <i className="inline-block size-1.5 rounded-full bg-emerald-500" /> ▲ L entry
        </span>
        <span className="inline-flex items-center gap-1.5">
          <i className="inline-block size-1.5 rounded-full bg-rose-500" /> ▼ S entry
        </span>
        <span className="inline-flex items-center gap-1.5">
          <i className="inline-block size-1.5 rounded-full bg-slate-400" /> ● exit (TP green / SL red)
        </span>
      </div>

      {/* ── Chart surface ── */}
      <div className="relative rounded-xl border border-white/40 bg-white/25 overflow-hidden">
        <div ref={containerRef} className="h-[420px] w-full" />
        {initError && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/40 backdrop-blur-[2px]">
            <p className="text-xs font-medium text-rose-600 max-w-sm text-center px-4">
              Chart engine failed to start: {initError}
            </p>
          </div>
        )}
        {loading && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/40 backdrop-blur-[2px]">
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-500">
              <Loader2 className="size-4 animate-spin" /> Loading MEXC {interval} candles…
            </span>
          </div>
        )}
        {!loading && error && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/40 backdrop-blur-[2px]">
            <p className="text-xs font-medium text-rose-600 max-w-sm text-center px-4">
              Failed to load candles: {error}
            </p>
          </div>
        )}
        {!loading && !error && configReady && (!candles || candles.length === 0) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center">
            <p className="text-xs text-slate-400">No closed candles returned for {activePair}/USDT.</p>
          </div>
        )}
      </div>
    </GlassCard>
  );
}
