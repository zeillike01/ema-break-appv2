/**
 * WOLFE BOOK PANEL — the forward record for the wolfe-waves strategy.
 *
 * This book trades the luxphase2 `wolfe-waves` StratDef forward on 1H bars
 * (hourly wolfe tick, Layer-1 ex-BTC + 10 Wolfe extras, 1xATR stop / 2R target /
 * SMA20 signal exits). It is not a layer2 derivative and shares no signal
 * path with the other books — the only number that matters is whether the
 * forward record rhymes with the 4Y backtest (+177.5% avg/coin, Sharpe 1.55).
 *
 * Stats are derived from the closed ledger with the same maths as the A+
 * panel so cross-book reads stay comparable.
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { BarChart3, FlaskConical, ListOrdered, Radar, Waves } from "lucide-react";
import { cn } from "@/lib/utils";
import { WolfeAdvancedView } from "@/components/WolfeAdvancedView";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";
import { WolfeAnalyticsPanel } from "./WolfeAnalyticsPanel";

type ClosedRow = {
  realizedR?: number;
  pnlUsd?: number;
  status: string;
  exitTime?: number;
};

type SignalRow = {
  coin?: unknown;
  type?: unknown;
  signalTime?: unknown;
  signalPrice?: unknown;
  entered?: unknown;
  blockReason?: unknown;
  codeVersion?: unknown;
  fwdReturn24hPct?: unknown;
  mfe24hR?: unknown;
  resolvedAt?: unknown;
};

const dtLabel = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString().slice(5, 16).replace("T", " ") : "—";
};

type BookMetrics = {
  n: number;
  wr: number;
  pf: number;
  net: number;
  rPerT: number;
  maxDD: number;
};

/** Same maths as the A+ panel — cross-book reads stay comparable. */
function metrics(trades: ClosedRow[]): BookMetrics {
  const rs = trades
    .filter((t) => t.status === "closed" && Number.isFinite(t.realizedR))
    .map((t) => t.realizedR as number);
  if (rs.length === 0) {
    return { n: 0, wr: NaN, pf: NaN, net: 0, rPerT: NaN, maxDD: 0 };
  }
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let gp = 0;
  let gl = 0;
  let wins = 0;
  for (const r of rs) {
    cum += r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
    if (r > 0) {
      wins++;
      gp += r;
    } else if (r < 0) {
      gl -= r;
    }
  }
  return {
    n: rs.length,
    wr: (wins / rs.length) * 100,
    pf: gl > 0 ? gp / gl : NaN,
    net: rs.reduce((a, b) => a + b, 0),
    rPerT: rs.reduce((a, b) => a + b, 0) / rs.length,
    maxDD: dd,
  };
}

const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "—");

/** Held time for an open row, e.g. "3.5h" (live clock, not a stored field). */
const heldLabel = (v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const h = (Date.now() - n) / 3_600_000;
  return h < 1 ? `${Math.max(1, Math.round(h * 60))}m` : `${h.toFixed(1)}h`;
};

/** Compact price format across magnitudes (BTC 5-fig vs sub-cent alts). */
const fPx = (v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (a >= 100) return n.toFixed(2);
  if (a >= 1) return n.toFixed(4);
  return n.toFixed(6);
};

/**
 * Live spot prices for the open coins, from MEXC's PUBLIC all-symbols ticker
 * (one call, no key — nothing private ever leaves the browser). Polled every
 * 30s; fail-open to {} so a blocked request just hides the column values.
 * Approximate: spot vs the perp fill can differ by the funding basis.
 */
function useLivePrices(symbols: string[]) {
  const key = [...new Set(symbols)].sort().join(",");
  const [prices, setPrices] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!key) return; // nothing open: table is hidden, stale prices unused
    let stop = false;
    const load = async () => {
      try {
        const res = await fetch("https://api.mexc.com/api/v3/ticker/price");
        if (!res.ok) return;
        const all = (await res.json()) as Array<{ symbol?: string; price?: string }>;
        const map: Record<string, number> = {};
        for (const row of all) {
          if (typeof row.symbol === "string" && row.symbol.endsWith("USDT")) {
            const px = Number(row.price);
            if (Number.isFinite(px) && px > 0) map[row.symbol.slice(0, -4)] = px;
          }
        }
        if (!stop) setPrices(map);
      } catch {
        /* offline / CORS-blocked: column shows "—" */
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [key]);
  return prices;
}

/** Unrealized R from a live price; null when uncomputable. */
function liveR(t: Record<string, unknown>, price: number | undefined): number | null {
  const entry = Number(t.entryPrice);
  const stopD = Math.abs(entry - Number(t.slPrice));
  if (price == undefined || !(entry > 0) || !(stopD > 0)) return null;
  const dir = String(t.type) === "SHORT" ? -1 : 1;
  return ((price - entry) * dir) / stopD;
}

function LivePnl({ r }: { r: number | null }) {
  if (r == undefined || !Number.isFinite(r)) return <span className="text-slate-400">—</span>;
  if (Math.abs(r) < 0.02)
    return <span className="font-semibold text-slate-500">flat {f2(r)}R</span>;
  return r > 0 ? (
    <span className="font-semibold text-emerald-600">winning +{f2(r)}R</span>
  ) : (
    <span className="font-semibold text-rose-600">losing {f2(r)}R</span>
  );
}

function Stat({ label, value, tone = "default" }: { label: string; value: string; tone?: "good" | "bad" | "default" }) {
  return (
    <div className="rounded-2xl border border-white/70 bg-white/45 px-4 py-3 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{label}</div>
      <div
        className={
          "mt-1 text-lg font-semibold tabular-nums " +
          (tone === "good" ? "text-emerald-600" : tone === "bad" ? "text-rose-600" : "text-slate-900")
        }
      >
        {value}
      </div>
    </div>
  );
}

const TABS = [
  { key: "trades", label: "Trades", icon: ListOrdered },
  { key: "data", label: "Advanced Data", icon: BarChart3 },
] as const;

type TabKey = (typeof TABS)[number]["key"];

export function WolfeBookPanel() {
  const [view, setView] = useState<TabKey>("trades");

  return (
    <div className="space-y-4">
      {/* Segmented view switch — same styling as Layer2Panel */}
      <div className="flex w-fit items-center gap-1.5 rounded-2xl border border-white/70 bg-white/40 p-1 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        {TABS.map(({ key, label, icon: Icon }) => {
          const active = view === key;
          return (
            <button
              key={key}
              onClick={() => setView(key)}
              className={cn(
                "flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition-all duration-200",
                active
                  ? "border border-white/80 bg-white/85 text-slate-900 shadow-[inset_0_1px_1px_rgba(255,255,255,1),0_2px_8px_-2px_rgba(15,23,42,0.08)]"
                  : "border border-transparent text-slate-500 hover:text-slate-800 hover:bg-white/30",
              )}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          );
        })}
      </div>

      {view === "trades" && (
        <InlineErrorBoundary label="Trades">
          <WolfeTradesTab />
        </InlineErrorBoundary>
      )}
      {view === "data" && (
        <InlineErrorBoundary label="Advanced Data">
          <WolfeAdvancedView />
        </InlineErrorBoundary>
      )}
    </div>
  );
}

function WolfeTradesTab() {
  const wolfeTrades = useQuery(api.paperTrading.getBookTrades, { book: "wolfe" });
  const account = useQuery(api.paperTrading.getWolfeAccount);
  const signals = useQuery(api.paperTrading.getWolfeSignals, { limit: 30 });
  const tickRuns = useQuery(api.paperTrading.getWolfeTickRuns, { limit: 1 });
  const lastRun = (tickRuns ?? [])[0] as
    | { at: number; scanned: number; entered: number; signalClosed: number; skipped: string[]; errors: string[] }
    | undefined;
  const ensureStats = useMutation(api.paperTrading.ensureBookStats);
  const ensureAccount = useMutation(api.paperTrading.ensureWolfeAccount);

  useEffect(() => {
    ensureStats({ book: "wolfe" }).catch(() => {});
    ensureAccount({}).catch(() => {});
  }, [ensureStats, ensureAccount]);

  const m = useMemo(() => metrics((wolfeTrades ?? []) as ClosedRow[]), [wolfeTrades]);
  const openCount = useMemo(
    () => ((wolfeTrades ?? []) as Array<Record<string, unknown>>).filter((t) => t.status === "open").length,
    [wolfeTrades],
  );
  const recent = useMemo(
    () =>
      ((wolfeTrades ?? []) as Array<Record<string, unknown>>)
        .filter((t) => t.status === "closed")
        .slice(0, 20),
    [wolfeTrades],
  );
  const open = useMemo(
    () =>
      ((wolfeTrades ?? []) as Array<Record<string, unknown>>).filter((t) => t.status === "open"),
    [wolfeTrades],
  );
  const livePrices = useLivePrices(
    ((open ?? []) as Array<Record<string, unknown>>).map((t) => String(t.coin ?? "")),
  );
  // Spec §5: rolling windows over the same closed-ledger maths.
  const roll7 = useMemo(() => {
    const cut = Date.now() - 7 * 86_400_000;
    return metrics(((wolfeTrades ?? []) as ClosedRow[]).filter((t) => Number(t.exitTime) > cut));
  }, [wolfeTrades]);
  const roll30 = useMemo(() => {
    const cut = Date.now() - 30 * 86_400_000;
    return metrics(((wolfeTrades ?? []) as ClosedRow[]).filter((t) => Number(t.exitTime) > cut));
  }, [wolfeTrades]);
  const sigRows = useMemo(() => ((signals ?? []) as SignalRow[]), [signals]);
  const liveVersion = sigRows.find((s) => typeof s.codeVersion === "string")?.codeVersion as string | undefined;

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-2">
          <FlaskConical className="size-4 text-sky-600" />
          <span className="text-sm font-semibold text-slate-900">Forward test — not live</span>
          <span className="rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700">
            paper only
          </span>
          <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500" title="Strategy code version — bumped on any logic change (spec §6)">
            {liveVersion ? `v${liveVersion}` : "version —"}
          </span>
        </div>
        <p className="mt-2 max-w-3xl text-xs leading-relaxed text-slate-500">
          Trades the backtested <span className="font-semibold text-slate-700">wolfe-waves</span> pattern
          forward on 1H bars (hourly tick, Layer-1 ex-BTC + 10 Wolfe extras, 1xATR stop / 2R target / SMA20 exits).
          Backtest baseline: <span className="font-semibold text-slate-700">+177.5% avg/coin, Sharpe 1.55</span> over
          2022–2026. The live-book decision is gated on 1–2 weeks of the record below
          (WOLFE_BOOK_JOURNAL.md) — balance:{" "}
          <span className="font-semibold text-slate-700">
            ${typeof account?.balance === "number" ? account.balance.toFixed(2) : "—"}
          </span>
          . Open positions: <span className="font-semibold text-slate-700">{openCount}</span>.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Closed" value={String(m.n)} />
        <Stat label="Win rate" value={`${f2(m.wr)}%`} tone={m.wr >= 50 ? "good" : "default"} />
        <Stat label="Profit factor" value={Number.isFinite(m.pf) ? m.pf.toFixed(2) : "—"} tone={m.pf >= 1 ? "good" : "bad"} />
        <Stat label="Net" value={`${f2(m.net)}R`} tone={m.net >= 0 ? "good" : "bad"} />
        <Stat label="R / trade" value={`${f2(m.rPerT)}R`} tone={m.rPerT >= 0 ? "good" : "bad"} />
        <Stat label="Max DD" value={`${f2(m.maxDD)}R`} />
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-2 flex items-center gap-2">
          <Radar className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Last scan</h3>
        </div>
        {lastRun ? (
          <p className="text-xs tabular-nums text-slate-500">
            {new Date(lastRun.at).toISOString().replace("T", " ").slice(0, 16)} UTC · scanned{" "}
            <span className="font-semibold text-slate-700">{lastRun.scanned}</span> · entries{" "}
            {lastRun.entered} · signal exits {lastRun.signalClosed} · skipped {lastRun.skipped.length} · errors{" "}
            <span className={lastRun.errors.length > 0 ? "font-semibold text-rose-600" : ""}>{lastRun.errors.length}</span>
          </p>
        ) : (
          <p className="text-xs text-slate-400">No scan recorded yet — the first hourly tick after deploy writes this row.</p>
        )}
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-3 flex items-center gap-2">
          <Waves className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Rolling windows</h3>
          <span className="text-[11px] text-slate-400">same ledger maths, trailing 7d / 30d</span>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {[{ label: "Last 7d", m: roll7 }, { label: "Last 30d", m: roll30 }].map(({ label, m: rm }) => (
            <div key={label} className="rounded-xl border border-slate-100 bg-white/50 px-3 py-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{label}</p>
              <p className="mt-1 text-xs tabular-nums text-slate-700">
                {rm.n} trades · WR {f2(rm.wr)}% · Net {f2(rm.net)}R
              </p>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-3 flex items-center gap-2">
          <Waves className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Open positions</h3>
          <span className="text-[11px] text-slate-400">live brackets, stop / target resolve on the 5-min tick</span>
        </div>
        {open.length === 0 ? (
          <p className="text-xs text-slate-400">No open positions — the hourly tick opens the next confirmed Wolfe pattern.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-4 font-semibold">Coin</th>
                  <th className="py-2 pr-4 font-semibold">Side</th>
                  <th className="py-2 pr-4 font-semibold">Entry</th>
                  <th className="py-2 pr-4 font-semibold">Stop</th>
                  <th className="py-2 pr-4 font-semibold">Target</th>
                  <th className="py-2 pr-4 font-semibold">Live P&amp;L</th>
                  <th className="py-2 font-semibold">Held</th>
                </tr>
              </thead>
              <tbody>
                {open.map((t, idx) => (
                  <tr key={idx} className="border-t border-slate-100">
                    <td className="py-2 pr-4 font-semibold">{String(t.coin ?? "—")}</td>
                    <td className="py-2 pr-4">{String(t.type ?? "—")}</td>
                    <td className="py-2 pr-4 tabular-nums">{fPx(t.entryPrice)}</td>
                    <td className="py-2 pr-4 tabular-nums text-rose-600">{fPx(t.slPrice)}</td>
                    <td className="py-2 pr-4 tabular-nums text-emerald-600">{fPx(t.tpPrice)}</td>
                    <td className="py-2 pr-4"><LivePnl r={liveR(t, livePrices[String(t.coin ?? "")])} /></td>
                    <td className="py-2">{heldLabel(t.entryTime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-3 flex items-center gap-2">
          <Waves className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Recent closed trades</h3>
          <span className="text-[11px] text-slate-400">newest first, max 20</span>
        </div>
        {recent.length === 0 ? (
          <p className="text-xs text-slate-400">
            No closed trades yet — the hourly tick books the first signal when a Wolfe pattern confirms on 1H
            (≈0.35 signals/coin/day in the backtest, so the first days may be quiet).
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-4 font-semibold">Coin</th>
                  <th className="py-2 pr-4 font-semibold">Side</th>
                  <th className="py-2 pr-4 font-semibold">Entry</th>
                  <th className="py-2 pr-4 font-semibold">Exit px</th>
                  <th className="py-2 pr-4 font-semibold">Exit</th>
                  <th className="py-2 pr-4 font-semibold">R</th>
                  <th className="py-2 font-semibold">P&L $</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((t, idx) => (
                  <tr key={idx} className="border-t border-slate-100">
                    <td className="py-2 pr-4 font-semibold">{String(t.coin ?? "—")}</td>
                    <td className="py-2 pr-4">{String(t.type ?? "—")}</td>
                    <td className="py-2 pr-4 tabular-nums">{fPx(t.entryPrice)}</td>
                    <td className="py-2 pr-4 tabular-nums">{fPx(t.exitPrice)}</td>
                    <td className="py-2 pr-4 text-slate-500">{String(t.reason ?? "—")}</td>
                    <td className="py-2 pr-4">{f2(Number(t.realizedR))}R</td>
                    <td className="py-2">${f2(Number(t.pnlUsd))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-white/70 bg-white/40 p-4 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9),0_6px_20px_-6px_rgba(15,23,42,0.06)] backdrop-blur-xl">
        <div className="mb-3 flex items-center gap-2">
          <Waves className="size-4 text-sky-600" />
          <h3 className="text-sm font-semibold text-slate-900">Signal journal</h3>
          <span className="text-[11px] text-slate-400">every evaluated fire — entered or blocked, with 24h outcome</span>
        </div>
        {sigRows.length === 0 ? (
          <p className="text-xs text-slate-400">
            No signals journaled yet — rows appear from the next hourly tick (journaling started 2026-10-08; earlier fires predate it).
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-4 font-semibold">Time</th>
                  <th className="py-2 pr-4 font-semibold">Coin</th>
                  <th className="py-2 pr-4 font-semibold">Side</th>
                  <th className="py-2 pr-4 font-semibold">Price</th>
                  <th className="py-2 pr-4 font-semibold">Fate</th>
                  <th className="py-2 font-semibold">24h fwd</th>
                </tr>
              </thead>
              <tbody>
                {sigRows.map((s, idx) => (
                  <tr key={idx} className="border-t border-slate-100">
                    <td className="py-2 pr-4 text-slate-500">{dtLabel(s.signalTime)}</td>
                    <td className="py-2 pr-4 font-semibold">{String(s.coin ?? "—")}</td>
                    <td className="py-2 pr-4">{String(s.type ?? "—")}</td>
                    <td className="py-2 pr-4 tabular-nums">{fPx(s.signalPrice)}</td>
                    <td className="py-2 pr-4">
                      {s.entered ? (
                        <span className="text-emerald-600">entered</span>
                      ) : (
                        <span className="text-slate-500">blocked · {String(s.blockReason ?? "?")}</span>
                      )}
                    </td>
                    <td className="py-2">
                      {s.resolvedAt
                        ? `${Number(s.fwdReturn24hPct) >= 0 ? "+" : ""}${f2(Number(s.fwdReturn24hPct))}%`
                        : <span className="text-slate-400">pending</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <WolfeAnalyticsPanel />
    </div>
  );
}
