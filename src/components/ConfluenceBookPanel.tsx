import { useEffect, useMemo, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { Activity, Clock3, Database, Pause, Play, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { Chip, FrostHead, SidePill, Stat, Td, Th, pht, signedUsd } from "@/components/ui-kit";
import { cn } from "@/lib/utils";

const num = (value: unknown, digits = 2) => {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: digits }) : "—";
};

const signedR = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}R` : "—";
};

export function ConfluenceBookPanel() {
  const account = useQuery(api.confluenceBook.getAccount);
  const signals = useQuery(api.confluenceBook.getSignals, { limit: 60 }) ?? [];
  const trades = useQuery(api.confluenceBook.getTrades, { limit: 200 }) ?? [];
  const journal = useQuery(api.confluenceBook.getJournal, { limit: 30 }) ?? [];
  const backtest = useQuery(api.confluenceBook.getLatestBacktest);
  const ensureAccount = useMutation(api.confluenceBook.ensureAccount);
  const setEnabled = useMutation(api.confluenceBook.setEnabled);
  const runTick = useAction(api.confluenceBook.confluenceTick);
  const [busy, setBusy] = useState(false);
  const [ensured, setEnsured] = useState(false);

  useEffect(() => {
    if (ensured || account !== null) return;
    setEnsured(true);
    void ensureAccount({}).catch(() => setEnsured(false));
  }, [account, ensured, ensureAccount]);

  const closed = useMemo(() => trades.filter((trade) => trade.status === "closed"), [trades]);
  const open = useMemo(() => trades.filter((trade) => trade.status === "open"), [trades]);
  const wins = closed.filter((trade) => Number(trade.netR) > 0).length;
  const netR = closed.reduce((sum, trade) => sum + Number(trade.netR ?? 0), 0);
  const realized = closed.reduce((sum, trade) => sum + Number(trade.pnlUsd ?? 0), 0);
  const balance = Number(account?.balance ?? 300);
  const startBalance = Number(account?.startingBalance ?? 300);
  const enabled = account?.enabled !== false;
  const report = (backtest?.report ?? null) as any;
  const reportTotals = report?.totals;

  const runScan = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await runTick({ cron: false });
      toast.success("Confluence scan complete", {
        description: `${result?.signals ?? 0} new signals · ${result?.trades ?? 0} new entries`,
      });
    } catch (error: any) {
      toast.error("Confluence scan failed", { description: error?.message ?? "Try again." });
    } finally {
      setBusy(false);
    }
  };

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await setEnabled({ enabled: !enabled });
      toast.success(enabled ? "Confluence book paused" : "Confluence book armed");
    } catch (error: any) {
      toast.error("Could not change book state", { description: error?.message ?? "Try again." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <GlassCard
        icon={<Activity className="size-4" />}
        title="Confluence Book — NVCT + FWMS"
        subtitle="Independent 15m paper book · 4H FWMS alignment · no connection to Layer 2 or Proxy"
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Chip tone={enabled ? "up" : "neutral"}>
              <span className={cn("size-1.5 rounded-full", enabled ? "animate-pulse bg-emerald-500" : "bg-slate-300")} />
              {enabled ? "armed" : "paused"}
            </Chip>
            <Button size="sm" variant="outline" disabled={busy} onClick={toggle}>
              {enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              {enabled ? "Pause" : "Arm"}
            </Button>
            <Button size="sm" disabled={busy} onClick={runScan}>
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
              Scan now
            </Button>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Balance" value={`$${num(balance)}`} tone={balance >= startBalance ? "up" : "down"} sub={`from $${num(startBalance)}`} />
          <Stat label="Realized P&L" value={signedUsd(realized)} tone={realized >= 0 ? "up" : "down"} />
          <Stat label="Net R" value={signedR(netR)} tone={netR >= 0 ? "up" : "down"} />
          <Stat label="Win rate" value={closed.length ? `${((wins / closed.length) * 100).toFixed(1)}%` : "—"} sub={`${wins}/${closed.length} closed`} />
          <Stat label="Open trades" value={open.length} tone={open.length ? "brand" : "flat"} />
          <Stat label="Signals" value={signals.length} sub="latest query window" />
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/60 pt-3 text-[11px] font-medium text-slate-400">
          <Clock3 className="size-3.5" />
          <span>Last scan {pht(account?.lastScanAt)}</span>
          <span className="text-slate-300">·</span>
          <span>{account?.lastScanResult ?? "Waiting for first scan"}</span>
          <span className="ml-auto inline-flex items-center gap-1 text-sky-700"><ShieldCheck className="size-3.5" /> isolated ledger</span>
        </div>
      </GlassCard>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(320px,0.75fr)]">
        <GlassCard icon={<Database className="size-4" />} title="Recent signals" subtitle="Only closed-candle confluence events are persisted.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead><tr><Th>Pair / time</Th><Th>Pattern</Th><Th>Side</Th><Th>HTF</Th><Th>NVCT / FWMS</Th><Th right>Weight</Th></tr></thead>
              <tbody>
                {signals.slice(0, 20).map((signal: any) => (
                  <tr key={`${signal.coin}-${signal.anchorOpenTime}`} className="border-t border-white/50">
                    <Td><div className="font-semibold text-slate-800">{signal.coin}</div><div className="mt-0.5 text-[10px] text-slate-400">{pht(signal.anchorCloseTime)}</div></Td>
                    <Td><Chip tone={signal.pattern === "E" ? "warn" : signal.conviction === "highest" ? "violet" : "brand"}>{signal.pattern} · {signal.conviction}</Chip></Td>
                    <Td><SidePill side={String(signal.direction).toUpperCase()} /></Td>
                    <Td><div className="font-medium text-slate-700">{signal.htfAlignment.replace("_", " ")}</div><div className="text-[10px] text-slate-400">bias {signal.htfBias}</div></Td>
                    <Td><div className="text-[10px] text-slate-600">{signal.nvctSignal ?? "—"}</div><div className="text-[10px] text-slate-400">{signal.fwmsEvent ?? signal.fwmsClassification ?? "—"}</div></Td>
                    <Td right><span className="font-mono font-bold text-slate-700">{num(signal.weight, 2)}</span></Td>
                  </tr>
                ))}
                {signals.length === 0 && <tr><Td><span className="text-slate-400">No signals yet. Run a scan to populate the book.</span></Td></tr>}
              </tbody>
            </table>
          </div>
        </GlassCard>

        <GlassCard icon={<Database className="size-4" />} title="Backtest snapshot" subtitle="Local cached-candle report, if one has been saved.">
          {reportTotals ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <Stat label="Signals" value={reportTotals.signals ?? "—"} />
                <Stat label="Trades" value={reportTotals.trades ?? "—"} />
                <Stat label="Net R" value={signedR(reportTotals.netR)} tone={Number(reportTotals.netR) >= 0 ? "up" : "down"} />
                <Stat label="Win rate" value={reportTotals.trades ? `${(reportTotals.wins / reportTotals.trades * 100).toFixed(1)}%` : "—"} />
              </div>
              <p className="text-[11px] leading-relaxed text-slate-500">{report?.source ?? "No source metadata."} · {report?.from ? `${pht(report.from)} — ${pht(report.to)}` : "No date range."}</p>
            </div>
          ) : (
            <div className="rounded-2xl border border-dashed border-sky-200/70 bg-sky-50/40 p-5 text-center">
              <p className="text-sm font-semibold text-slate-700">No saved backtest report</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-400">Run the local confluence lab and save its report to the book to compare the paper record against history.</p>
            </div>
          )}
        </GlassCard>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <GlassCard icon={<Activity className="size-4" />} title="Trade ledger" subtitle="Entries and exits stay in this book's own tables.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left text-xs">
              <thead><tr><Th>Pair / entry</Th><Th>Pattern</Th><Th>Side</Th><Th>Status</Th><Th right>Net R</Th><Th right>Exit</Th></tr></thead>
              <tbody>
                {trades.slice(0, 20).map((trade: any) => (
                  <tr key={trade._id} className="border-t border-white/50">
                    <Td><div className="font-semibold text-slate-800">{trade.coin}</div><div className="mt-0.5 text-[10px] text-slate-400">{pht(trade.entryTime)}</div></Td>
                    <Td><span className="font-semibold text-slate-600">{trade.pattern}</span></Td>
                    <Td><SidePill side={String(trade.direction).toUpperCase()} /></Td>
                    <Td><Chip tone={trade.status === "open" ? "brand" : trade.netR >= 0 ? "up" : "down"}>{trade.status}</Chip></Td>
                    <Td right><span className={cn("font-mono font-bold", Number(trade.netR) >= 0 ? "text-emerald-600" : "text-rose-600")}>{trade.netR == null ? "—" : signedR(trade.netR)}</span></Td>
                    <Td right><span className="font-mono text-slate-500">{trade.exitPrice == null ? "—" : num(trade.exitPrice, 4)}</span></Td>
                  </tr>
                ))}
                {trades.length === 0 && <tr><Td><span className="text-slate-400">No trades yet.</span></Td></tr>}
              </tbody>
            </table>
          </div>
        </GlassCard>

        <GlassCard icon={<Clock3 className="size-4" />} title="Book journal" subtitle="Signals, entries, exits, and reviews are kept separate from other books.">
          <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
            {journal.map((entry: any) => (
              <div key={entry._id} className="rounded-2xl border border-white/60 bg-white/40 p-3">
                <div className="flex items-center justify-between gap-2"><span className="text-xs font-bold text-slate-700">{entry.title}</span><span className="text-[10px] text-slate-400">{pht(entry.createdAt)}</span></div>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">{entry.body}</p>
                {Array.isArray(entry.tags) && entry.tags.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{entry.tags.map((tag: string) => <Chip key={tag} tone="brand">{tag}</Chip>)}</div>}
              </div>
            ))}
            {journal.length === 0 && <p className="py-8 text-center text-xs text-slate-400">Journal entries will appear here as the book runs.</p>}
          </div>
        </GlassCard>
      </div>
    </div>
  );
}
