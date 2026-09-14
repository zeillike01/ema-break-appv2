/**
 * ProxySignalMonitor — the proxy book's signal-vs-verdict surface.
 *
 * Every 15m MACD flip the scanner evaluates lands here with its full gate
 * chain: which filters passed it, which one vetoed it, and the gate's own
 * words. Data is written by proxyTick into proxyScanDiagnostics (48h window),
 * so the monitor shows the same funnel the book actually trades — not a
 * re-computation. "Run scan now" forces a tick when you want a fresh look.
 */
import { useEffect, useMemo, useState } from "react";
import { useAction, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { FrostHead, SidePill, Stat, Td, Th, pht, dur } from "@/components/ui-kit";
import {
  Activity,
  ChevronDown,
  Filter,
  Loader2,
  Radar,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  ShieldX,
  Timer,
} from "lucide-react";

type GateCheck = { gate: string; result: string; detail?: string };

type DiagRow = {
  _id: string;
  pair: string;
  side: "LONG" | "SHORT";
  signalBarClose: number;
  histPrev: number;
  histCur: number;
  status: "ENTERED" | "BLOCKED" | "STALE" | "DEDUPE" | "SKIP";
  vetoStage?: string;
  vetoReason?: string;
  gateChecks?: GateCheck[];
  scannedAt: number;
};

type SignalStats = {
  total: number;
  entered: number;
  blocked: number;
  stale: number;
  other: number;
  byStage: Record<string, number>;
};

const STATUS_META: Record<
  DiagRow["status"],
  { label: string; cls: string; dot: string }
> = {
  ENTERED: {
    label: "Entered",
    cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600",
    dot: "bg-emerald-500",
  },
  BLOCKED: {
    label: "Vetoed",
    cls: "border-rose-500/30 bg-rose-500/10 text-rose-600",
    dot: "bg-rose-500",
  },
  STALE: {
    label: "Stale",
    cls: "border-amber-500/30 bg-amber-500/10 text-amber-600",
    dot: "bg-amber-500",
  },
  DEDUPE: {
    label: "Duplicate",
    cls: "border-violet-500/30 bg-violet-500/10 text-violet-600",
    dot: "bg-violet-500",
  },
  SKIP: {
    label: "Skipped",
    cls: "border-slate-400/30 bg-slate-400/10 text-slate-500",
    dot: "bg-slate-400",
  },
};

const STAGE_LABEL: Record<string, string> = {
  advisor4h: "4H advisor",
  advisor1h: "1H advisor",
  tightAtr: "Tight-ATR",
  ema75: "4H EMA75",
  btcRegime: "BTC regime",
  allowSide: "Side switch",
  session: "Session",
  dedupe: "Dedupe / lock",
  price: "Ticker",
};

const STAGE_ORDER = ["advisor4h", "advisor1h", "tightAtr", "ema75", "btcRegime", "allowSide", "session", "dedupe", "price"];

const hist = (v: number) => (v >= 0 ? `+${v.toFixed(4)}` : v.toFixed(4));

export function ProxySignalMonitor() {
  const statsQuery = useQuery((api as any).proxyEngine.getProxySignalStats, {});
  const diagQuery = useQuery((api as any).proxyEngine.getProxyScanDiagnostics, { limit: 80 });
  const tick = useAction((api as any).proxyEngine.proxyTick);

  const [expanded, setExpanded] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | DiagRow["status"]>("all");
  const [running, setRunning] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const stats: SignalStats | null = statsQuery ?? null;
  const rows: DiagRow[] = useMemo(() => diagQuery ?? [], [diagQuery]);
  const ready = diagQuery !== undefined;

  const filtered = useMemo(
    () => (statusFilter === "all" ? rows : rows.filter((r) => r.status === statusFilter)),
    [rows, statusFilter],
  );

  const latestScan = rows.length ? Math.max(...rows.map((r) => r.scannedAt)) : null;
  const stageCounts = STAGE_ORDER.filter((s) => (stats?.byStage[s] ?? 0) > 0);

  const runScan = async () => {
    setRunning(true);
    try {
      const res: any = await tick({});
      toast.success(
        `Scan complete — ${res?.scanned ?? 0} pairs · ${res?.entries ?? 0} entr${res?.entries === 1 ? "y" : "ies"}${
          res?.stale ? ` · ${res.stale} stale` : ""
        }`,
      );
    } catch (e: any) {
      toast.error(`Scan failed: ${e?.message ?? e}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* ── 24h funnel ── */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="Signals · 24h"
          value={stats ? stats.total : "…"}
          sub={stats ? `${stats.entered} entered · ${stats.stale} stale` : undefined}
          tone="brand"
          icon={<Activity className="size-3.5 text-sky-500" />}
        />
        <Stat
          label="Vetoed · 24h"
          value={stats ? stats.blocked : "…"}
          sub={stats && stats.total > 0 ? `${((100 * stats.blocked) / stats.total).toFixed(0)}% of signals stopped` : "no signals yet"}
          tone="down"
          icon={<ShieldX className="size-3.5 text-rose-500" />}
        />
        <Stat
          label="Top veto gate"
          value={
            stats && stageCounts.length > 0
              ? (STAGE_LABEL[stageCounts[0]] ?? stageCounts[0])
              : "—"
          }
          sub={
            stats && stageCounts.length > 0
              ? `${stats.byStage[stageCounts[0]]} veto${stats.byStage[stageCounts[0]] === 1 ? "" : "s"} in 24h`
              : "gate mix appears with vetoes"
          }
          icon={<Filter className="size-3.5 text-slate-400" />}
        />
        <Stat
          label="Last scan"
          value={latestScan ? dur(now - latestScan) : "…"}
          sub={latestScan ? `at ${pht(latestScan, false)}` : "run a scan to populate"}
          tone="flat"
          icon={<Timer className="size-3.5 text-slate-400" />}
        />
      </div>

      <GlassCard
        icon={<Radar className="size-4" />}
        title="Signal Monitor — proxy book"
        subtitle="Every evaluated MACD flip with its full gate chain — the exact funnel the book trades"
        action={
          <div className="flex items-center gap-2">
            <div className="hidden items-center gap-1 rounded-full border border-white/70 bg-white/50 p-0.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] sm:flex">
              {(["all", "BLOCKED", "ENTERED"] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setStatusFilter(f)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-[10px] font-bold tracking-wide transition-colors",
                    statusFilter === f
                      ? "bg-white shadow-[0_1px_4px_-1px_rgba(15,23,42,0.15)] text-slate-800"
                      : "text-slate-400 hover:text-slate-600",
                  )}
                >
                  {f === "all" ? "All" : STATUS_META[f].label}
                </button>
              ))}
            </div>
            <Button
              size="sm"
              onClick={runScan}
              disabled={running}
              className="h-8 gap-1.5 rounded-xl border border-white/70 bg-white/60 text-slate-700 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-xl hover:bg-white/80"
            >
              {running ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
              <span className="text-[11px] font-semibold">Run scan now</span>
            </Button>
          </div>
        }
      >
        {/* gate-mix strip */}
        {stats && stageCounts.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            {stageCounts.map((s) => (
              <span
                key={s}
                className="inline-flex items-center gap-1 rounded-full border border-white/70 bg-white/55 px-2 py-0.5 text-[10px] font-semibold text-slate-500 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-md"
              >
                <ShieldX className="size-3 text-rose-400" />
                {STAGE_LABEL[s] ?? s}
                <span className="font-mono tabular-nums text-slate-700">{stats.byStage[s]}</span>
              </span>
            ))}
          </div>
        )}

        {!ready ? (
          <div className="flex h-32 items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="size-4 animate-spin" /> loading verdicts…
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-32 flex-col items-center justify-center gap-1.5 text-center">
            <ScanSearch className="size-5 text-slate-300" />
            <p className="text-sm font-medium text-slate-500">
              {statusFilter === "all" ? "No signals evaluated in the last 48h" : `No ${STATUS_META[statusFilter as DiagRow["status"]].label.toLowerCase()} signals in the window`}
            </p>
            <p className="text-xs text-slate-400">
              Rows appear the moment the scanner evaluates a flip — or press “Run scan now”.
            </p>
          </div>
        ) : (
          <div className="-mx-2 max-h-[520px] overflow-auto rounded-xl px-2">
            <table className="w-full min-w-[640px] border-separate border-spacing-0">
              <FrostHead>
                <tr>
                  <Th>Pair</Th>
                  <Th>Side</Th>
                  <Th>Signal bar</Th>
                  <Th right>Hist flip</Th>
                  <Th>Verdict</Th>
                  <Th>Vetoed by</Th>
                  <Th right>Scanned</Th>
                  <Th />
                </tr>
              </FrostHead>
              <tbody>
                {filtered.map((r) => {
                  const meta = STATUS_META[r.status] ?? STATUS_META.SKIP;
                  const open = expanded === r._id;
                  const gates = r.gateChecks ?? [];
                  return (
                    <>
                      <tr
                        key={r._id}
                        onClick={() => gates.length > 0 && setExpanded(open ? null : r._id)}
                        className={cn(
                          "group cursor-pointer border-b border-white/50 transition-colors",
                          open ? "bg-white/60" : "hover:bg-white/40",
                        )}
                      >
                        <td className="px-2.5 py-2.5 text-xs font-bold text-slate-800">{r.pair}</td>
                        <td className="px-2.5 py-2.5">
                          <SidePill side={r.side} />
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2.5 text-[11px] font-medium tabular-nums text-slate-500">
                          {pht(r.signalBarClose, false)}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2.5 text-right font-mono text-[11px] tabular-nums text-slate-500">
                          {hist(r.histPrev)} → <span className={r.histCur >= 0 ? "text-emerald-600" : "text-rose-600"}>{hist(r.histCur)}</span>
                        </td>
                        <td className="px-2.5 py-2.5">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-bold backdrop-blur-md",
                              meta.cls,
                            )}
                          >
                            <span className={cn("size-1.5 rounded-full", meta.dot, r.status === "ENTERED" && "animate-pulse")} />
                            {meta.label}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2.5 text-[11px] font-semibold text-slate-600">
                          {r.vetoStage ? (STAGE_LABEL[r.vetoStage] ?? r.vetoStage) : "—"}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2.5 text-right text-[11px] tabular-nums text-slate-400">
                          {pht(r.scannedAt, false)}
                        </td>
                        <td className="px-2 py-2.5 text-right">
                          <ChevronDown
                            className={cn(
                              "size-3.5 text-slate-300 transition-transform duration-200 group-hover:text-slate-500",
                              open && "rotate-180 text-slate-500",
                            )}
                          />
                        </td>
                      </tr>
                      {open && (
                        <tr key={`${r._id}-x`} className="border-b border-white/50">
                          <td colSpan={8} className="px-2.5 pb-4 pt-1">
                            <div className="rounded-xl border border-white/70 bg-white/50 p-3 shadow-[inset_0_1px_1px_rgba(255,255,255,0.9)] backdrop-blur-xl">
                              {r.vetoReason && (
                                <p className="mb-2.5 flex items-start gap-2 text-xs leading-relaxed text-slate-600">
                                  <ShieldX className="mt-0.5 size-3.5 shrink-0 text-rose-400" />
                                  <span>
                                    <span className="font-bold text-slate-800">Why vetoed: </span>
                                    {r.vetoReason}
                                  </span>
                                </p>
                              )}
                              {r.status === "ENTERED" && (
                                <p className="mb-2.5 flex items-start gap-2 text-xs leading-relaxed text-slate-600">
                                  <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
                                  <span>All gates passed — the position opened at the next bar's open with SL/TP brackets.</span>
                                </p>
                              )}
                              <p className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                                Gate chain · engine order
                              </p>
                              <ol className="space-y-1.5">
                                {gates.map((g, gi) => (
                                  <li key={gi} className="flex items-start gap-2 text-xs leading-relaxed">
                                    <span
                                      className={cn(
                                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-[9px] font-bold",
                                        g.result === "veto"
                                          ? "bg-rose-500/15 text-rose-600"
                                          : g.result === "pass"
                                            ? "bg-emerald-500/15 text-emerald-600"
                                            : "bg-slate-500/10 text-slate-400",
                                      )}
                                    >
                                      {g.result === "veto" ? "✕" : g.result === "pass" ? "✓" : "–"}
                                    </span>
                                    <span className="text-slate-600">
                                      <span className="font-semibold text-slate-800">{g.gate}</span>
                                      {g.detail ? ` — ${g.detail}` : ""}
                                    </span>
                                  </li>
                                ))}
                              </ol>
                            </div>
                          </td>
                        </tr>
                      )}
                    </>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <p className="mt-3 flex items-center gap-1.5 text-[11px] text-slate-400">
          <ScanSearch className="size-3" />
          48h rolling window · one row per (pair, side, signal bar) · written by the scanner, never re-computed
        </p>
      </GlassCard>
    </div>
  );
}
