/**
 * Live Trading — /live (protected).
 *
 * The REAL Layer 2 auto-bot: same EMA Momentum + Order Flow engine as the
 * paper book (same config doc, same shared scoring, same Layer 1 metrics,
 * same 15m cadence) but entries/exits are real orders on the trader's MEXC
 * futures account. Fresh ledger — live history only ever starts when the bot
 * is armed from this page. Runs in parallel with paper (see /dashboard).
 *
 * Nothing here can move money while the bot is stopped: entries fire only
 * inside liveBroker.liveEntryTick when liveAccount.enabled = true AND the
 * MEXC_API_KEY / MEXC_API_SECRET env vars exist on the deployment. Exits keep
 * running while stopped so open positions stay managed to their SL/TP.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useAuth } from "@/hooks/use-auth";
import { useNavigate } from "react-router";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { GlassCard, GlassPanel } from "@/components/GlassPanel";
import { ThemeToggle } from "@/components/ThemeToggle";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Loader2,
  Play,
  Power,
  Radio,
  RefreshCw,
  ShieldCheck,
  Square,
  TrendingUp,
  Wallet,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const phtOf = (ms: number) =>
  new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));

const fmtDur = (ms: number) => {
  if (!(ms > 0)) return "—";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
};

const usd = (n: number | undefined, digits = 2) =>
  n == null || isNaN(n) ? "—" : `$${n.toLocaleString("en-US", { maximumFractionDigits: digits })}`;

function StatTile({ label, value, tone }: { label: string; value: ReactNode; tone?: "up" | "down" | "flat" }) {
  return (
    <div className="rounded-lg bg-white/40 border border-white/50 px-2 py-1.5">
      <p className="text-[9px] text-slate-400 uppercase tracking-wide">{label}</p>
      <p
        className={cn(
          "text-sm font-bold truncate",
          tone === "up" ? "text-emerald-600" : tone === "down" ? "text-red-500" : "text-slate-700",
        )}
      >
        {value}
      </p>
    </div>
  );
}

export default function Live() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  const account = useQuery(api.liveEngine.getLiveAccount as any);
  const openTrades = useQuery(api.liveEngine.getLiveOpenTrades as any) ?? [];
  const closedTrades = useQuery(api.liveEngine.getLiveClosedTrades as any, { limit: 100 }) ?? [];
  const stats = useQuery(api.liveEngine.getLiveClosedStats as any) ?? null;

  const ensure = useMutation(api.liveEngine.ensureLiveAccount as any);
  const setEnabled = useMutation(api.liveEngine.setLiveEnabled as any);
  const updateSettings = useMutation(api.liveEngine.updateLiveSettings as any);
  const probe = useAction(api.liveBroker.probeLiveConnection as any);
  const closeManual = useAction(api.liveBroker.manualCloseLiveTrade as any);

  const [probing, setProbing] = useState(false);
  const [arming, setArming] = useState(false);
  const [confirmStart, setConfirmStart] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  const [levInput, setLevInput] = useState<string>("");
  const [riskInput, setRiskInput] = useState<string>("");
  const [maxPosInput, setMaxPosInput] = useState<string>("");

  const ready = account !== undefined && account !== null;
  const enabled = !!account?.enabled;
  const lev = account?.leverage ?? 50;
  const riskPct = account?.riskPct ?? 2.5;
  const maxOpen = account?.maxOpenPositions ?? 3;

  // Ensure the liveAccount row exists once (idempotent) before the UI relies
  // on it — mutations never run from render.
  useEffect(() => {
    if (!ready) void ensure({}).catch(() => {});
  }, [ready, ensure]);
  const balanceUsd = account?.balanceUsd;
  const lastProbe = account?.lastProbeAt ? phtOf(account.lastProbeAt) : null;
  const lastScan = account?.lastScanAt ? phtOf(account.lastScanAt) : null;
  const lastExit = account?.lastExitAt ? phtOf(account.lastExitAt) : null;

  const closed = closedTrades.length;
  const wins = stats?.wins ?? 0;
  const pnl = stats?.totalPnl ?? 0;
  const fees = stats?.totalFees ?? 0;
  const winRate = stats && stats.closedCount > 0 ? stats.winRate : 0;

  const handleStart = async () => {
    setConfirmStart(false);
    setArming(true);
    try {
      const res: any = await probe({});
      if (!res?.ok) {
        toast.error("Live bot not armed", { description: res?.detail ?? "Connection test failed." });
        return;
      }
      await setEnabled({ enabled: true });
      toast.success("Live bot ARMED", {
        description: "Same Layer 2 engine, real MEXC orders. First entry scan runs on the 15m cron.",
      });
    } catch (e: any) {
      toast.error("Failed to arm", { description: e?.message ?? "Unknown error" });
    } finally {
      setArming(false);
    }
  };

  const handleStop = async () => {
    await setEnabled({ enabled: false }).catch(() => {});
    toast("Live bot stopped", {
      description: "No new entries. Open positions are still managed to their SL/TP by the exit cron.",
    });
  };

  const handleProbe = async () => {
    setProbing(true);
    try {
      const res: any = await probe({});
      if (res?.ok) {
        toast.success("MEXC connection OK", { description: res.detail });
      } else {
        toast.error("MEXC connection failed", { description: res?.detail ?? "See probe detail below." });
      }
    } catch (e: any) {
      toast.error("Probe error", { description: e?.message ?? "Unknown error" });
    } finally {
      setProbing(false);
    }
  };

  const saveRisk = async () => {
    const leverage = levInput !== "" ? Number(levInput) : undefined;
    const riskPctNum = riskInput !== "" ? Number(riskInput) : undefined;
    const maxPosNum = maxPosInput !== "" ? Number(maxPosInput) : undefined;
    if (leverage != null && (isNaN(leverage) || leverage < 1 || leverage > 125)) {
      toast.error("Leverage must be between 1 and 125");
      return;
    }
    if (riskPctNum != null && (isNaN(riskPctNum) || riskPctNum < 0.1 || riskPctNum > 10)) {
      toast.error("Risk % must be between 0.1 and 10");
      return;
    }
    if (maxPosNum != null && (isNaN(maxPosNum) || !Number.isInteger(maxPosNum) || maxPosNum < 1 || maxPosNum > 20)) {
      toast.error("Max open positions must be a whole number between 1 and 20");
      return;
    }
    await updateSettings({ leverage, riskPct: riskPctNum, maxOpenPositions: maxPosNum }).catch((e: any) =>
      toast.error("Save failed", { description: e?.message }),
    );
    setLevInput("");
    setRiskInput("");
    setMaxPosInput("");
    toast.success("Risk settings saved", {
      description: `Leverage ${leverage ?? lev}x · risk ${riskPctNum ?? riskPct}% per trade · max ${maxPosNum ?? maxOpen} open`,
    });
  };

  const handleClose = async (id: string) => {
    setClosing(id);
    const res: any = await closeManual({ id }).catch((e: any) => ({ ok: false, reason: e?.message }));
    if (res?.ok) toast.success("Close order placed", { description: "Ledger updated once the market fill is accepted." });
    else toast.error("Close failed", { description: res?.reason ?? "Unknown error" });
    setClosing(null);
  };

  const handleSignOut = async () => {
    await signOut();
    navigate("/");
  };

  if (!ready) {
    // account row not created yet; useEffect ensures it above. Render a light
    // placeholder instead of flashing empty tables.
    return (
      <main className="flex min-h-screen items-center justify-center">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Loader2 className="size-4 animate-spin" /> Preparing live engine…
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen relative">
      {/* Background */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-32 -right-32 size-[400px] rounded-full bg-gradient-to-br from-rose-200/25 to-orange-100/10 blur-3xl" />
        <div className="absolute top-1/2 -left-20 size-[300px] rounded-full bg-gradient-to-tr from-sky-200/20 to-cyan-100/10 blur-3xl" />
        <div className="absolute bottom-0 right-1/3 size-[250px] rounded-full bg-gradient-to-tl from-emerald-200/15 to-teal-100/8 blur-3xl" />
      </div>

      <div className="relative z-10 mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        {/* ── Header ── */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-xl bg-gradient-to-br from-rose-500 to-orange-500 shadow-lg shadow-rose-500/20">
              <Radio className="size-5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-slate-800">
                Live Trading <span className="text-rose-500">· Real MEXC</span>
              </h1>
              <p className="text-[11px] text-slate-400">
                Same Layer 2 auto-bot as paper — real USDT futures orders · fresh ledger
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/dashboard"
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/60 bg-white/40 px-3 py-1.5 text-[11px] font-medium text-slate-600 backdrop-blur-sm hover:bg-white/60 transition-colors"
            >
              <ArrowLeft className="size-3" />
              Paper workspace
            </Link>
            <span className="hidden md:inline text-xs text-slate-400">{user?.name || "Account"}</span>
            <ThemeToggle />
            <Button
              variant="outline"
              size="sm"
              onClick={handleSignOut}
              className="rounded-full border-slate-200/60 bg-white/40 text-slate-600 backdrop-blur-sm text-xs"
            >
              Sign out
            </Button>
          </div>
        </header>

        {/* ── Status strip ── */}
        <GlassPanel className="p-4 mb-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold",
                  enabled ? "bg-rose-100 text-rose-700" : "bg-slate-100 text-slate-500",
                )}
              >
                <span
                  className={cn(
                    "size-2 rounded-full",
                    enabled ? "bg-rose-500 animate-pulse" : "bg-slate-300",
                  )}
                />
                {enabled ? "BOT ARMED — LIVE ORDERS ACTIVE" : "BOT STOPPED"}
              </span>
              {account?.lastProbeOk === true && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-1 text-[10px] font-medium text-emerald-700">
                  <ShieldCheck className="size-3" /> API connected
                </span>
              )}
              {account?.lastProbeOk === false && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-[10px] font-medium text-amber-700">
                  <AlertTriangle className="size-3" /> API needs attention
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                className="h-8 rounded-full border-slate-200/60 bg-white/40 text-slate-600 backdrop-blur-sm text-[11px]"
                onClick={handleProbe}
                disabled={probing}
              >
                {probing ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                Test connection
              </Button>
              {!enabled ? (
                <Button
                  size="sm"
                  onClick={() => setConfirmStart(true)}
                  disabled={arming}
                  className="h-8 rounded-full bg-gradient-to-r from-rose-500 to-orange-500 text-white shadow-lg shadow-rose-500/25 text-[11px] hover:from-rose-600 hover:to-orange-600"
                >
                  {arming ? <Loader2 className="size-3 animate-spin mr-1" /> : <Play className="size-3 mr-1" />}
                  Start live bot
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleStop}
                  className="h-8 rounded-full border-rose-200/60 bg-rose-50/60 text-rose-600 backdrop-blur-sm text-[11px] hover:bg-rose-100/70"
                >
                  <Square className="size-3 mr-1" />
                  Stop (keeps SL/TP on open positions)
                </Button>
              )}
            </div>
          </div>
        </GlassPanel>

        {/* ── Connection / probe detail ── */}
        <GlassPanel className="p-4 mb-4">
          <div className="flex flex-col gap-2 text-[11px] text-slate-500 md:flex-row md:items-center md:justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <Wallet className="size-4 text-sky-500 shrink-0" />
              <p className="truncate">
                {account?.lastProbeDetail ? (
                  account.lastProbeDetail
                ) : (
                  <>
                    Not tested yet — credentials live in the project Keys tab as{" "}
                    <code className="rounded bg-white/60 px-1 font-mono text-[10px] text-slate-600">MEXC_API_KEY</code>{" "}
                    and{" "}
                    <code className="rounded bg-white/60 px-1 font-mono text-[10px] text-slate-600">MEXC_API_SECRET</code>
                    {" "}(futures key with read + order-placing permission; bind your server IP).
                  </>
                )}
              </p>
            </div>
            {lastProbe && <span className="text-slate-400 shrink-0">probed {lastProbe} PHT</span>}
          </div>
        </GlassPanel>

        {/* ── Risk config ── */}
        <GlassCard title="Risk settings" subtitle="Applied to every live entry · paper Layer 2 sizing mirrors this (risk % of live equity at the SL distance)">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">Leverage</label>
              <input
                type="number"
                value={levInput !== "" ? levInput : lev}
                min={1}
                max={125}
                disabled={enabled}
                onChange={(e) => setLevInput(e.target.value)}
                className="mt-1 block w-28 rounded-lg border border-white/40 bg-white/50 px-3 py-1.5 text-sm text-slate-700 backdrop-blur-sm outline-none focus:border-sky-300 disabled:opacity-50"
              />
            </div>
            <div>
              <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">Risk per trade %</label>
              <input
                type="number"
                value={riskInput !== "" ? riskInput : riskPct}
                step={0.1}
                min={0.1}
                max={10}
                disabled={enabled}
                onChange={(e) => setRiskInput(e.target.value)}
                className="mt-1 block w-28 rounded-lg border border-white/40 bg-white/50 px-3 py-1.5 text-sm text-slate-700 backdrop-blur-sm outline-none focus:border-sky-300 disabled:opacity-50"
              />
            </div>
            <div>
              <label className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">Max open positions</label>
              <input
                type="number"
                value={maxPosInput !== "" ? maxPosInput : maxOpen}
                min={1}
                max={20}
                disabled={enabled}
                onChange={(e) => setMaxPosInput(e.target.value)}
                className="mt-1 block w-28 rounded-lg border border-white/40 bg-white/50 px-3 py-1.5 text-sm text-slate-700 backdrop-blur-sm outline-none focus:border-sky-300 disabled:opacity-50"
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              className="rounded-lg border-slate-200/60 bg-white/40 text-slate-600 backdrop-blur-sm"
              disabled={enabled || (levInput === "" && riskInput === "" && maxPosInput === "")}
              onClick={saveRisk}
            >
              Save
            </Button>
            <p className="text-[10px] text-slate-400 w-full md:w-auto md:ml-1">
              {enabled
                ? "Stop the bot to change risk settings (open positions are unaffected)."
                : `Current: ${lev}x leverage · ${riskPct}% of live USDT equity risked per trade · max ${maxOpen} concurrent positions.`}
            </p>
          </div>
        </GlassCard>

        {/* ── Engine diagnostics ── */}
        <GlassPanel className="p-4 mb-4">
          <div className="flex items-center gap-2 mb-2">
            <Activity className="size-4 text-violet-500" />
            <p className="text-xs font-medium text-slate-600">Engine diagnostics</p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[10px] text-slate-500">
            <div className="rounded-lg bg-white/40 border border-white/50 px-3 py-2">
              <p className="text-slate-400 uppercase tracking-wide mb-0.5">Last entry scan {lastScan ? `· ${lastScan} PHT` : ""}</p>
              <p className="break-words text-slate-600">{account?.lastScanResult ?? "No scan yet — runs every 15 min while armed."}</p>
            </div>
            <div className="rounded-lg bg-white/40 border border-white/50 px-3 py-2">
              <p className="text-slate-400 uppercase tracking-wide mb-0.5">Last exit check {lastExit ? `· ${lastExit} PHT` : ""}</p>
              <p className="break-words text-slate-600">{account?.lastExitResult ?? "No exit check yet — runs every 5 min."}</p>
            </div>
          </div>
        </GlassPanel>

        {/* ── Stats ── */}
        <div className="grid grid-cols-2 lg:grid-cols-6 gap-2 mb-4">
          <StatTile label="Exchange balance" value={usd(balanceUsd)} tone={(balanceUsd ?? 0) > 0 ? "up" : "flat"} />
          <StatTile label="Open positions" value={`${openTrades.length} / ${maxOpen}`} />
          <StatTile label="Closed" value={closed} />
          <StatTile label="Wins / Losses" value={closed > 0 ? `${wins} / ${closed - wins}` : "—"} />
          <StatTile label="Win rate" value={closed > 0 ? `${winRate.toFixed(0)}%` : "—"} />
          <StatTile label="Realized PnL" value={usd(pnl)} tone={pnl >= 0 ? "up" : "down"} />
        </div>

        {/* ── Open positions ── */}
        <GlassCard title={`Open positions (${openTrades.length})`} subtitle="Exits are managed every 5 min against your SL/TP — independent of the Start/Stop button">
          {openTrades.length === 0 ? (
            <p className="text-[11px] text-slate-400 py-6 text-center">
              No open live positions. When armed, the engine places real orders the moment a signal qualifies.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="text-slate-400 text-left">
                    <th className="pb-1 pr-2">Coin</th>
                    <th className="pb-1 pr-2">Side</th>
                    <th className="pb-1 pr-2">Entry est.</th>
                    <th className="pb-1 pr-2">SL</th>
                    <th className="pb-1 pr-2">TP</th>
                    <th className="pb-1 pr-2">Contracts</th>
                    <th className="pb-1 pr-2">Notional</th>
                    <th className="pb-1 pr-2">Margin</th>
                    <th className="pb-1 pr-2">Leverage</th>
                    <th className="pb-1 pr-2">Session</th>
                    <th className="pb-1 pr-2">Held</th>
                    <th className="pb-1"></th>
                  </tr>
                </thead>
                <tbody>
                  {openTrades.map((t: any) => (
                    <tr key={t._id} className="border-t border-white/40">
                      <td className="py-1.5 pr-2 font-semibold text-slate-700">{t.coin}</td>
                      <td className={cn("py-1.5 pr-2 font-medium", t.type === "LONG" ? "text-emerald-600" : "text-red-500")}>{t.type}</td>
                      <td className="py-1.5 pr-2">{t.entryPrice ? usd(t.entryPrice, 4) : "—"}</td>
                      <td className="py-1.5 pr-2 text-red-500">{usd(t.slPrice, 4)}</td>
                      <td className="py-1.5 pr-2 text-emerald-600">{usd(t.tpPrice, 4)}</td>
                      <td className="py-1.5 pr-2">{t.volContracts}</td>
                      <td className="py-1.5 pr-2">{usd(t.notionalUsd)}</td>
                      <td className="py-1.5 pr-2">{usd(t.marginUsd)}</td>
                      <td className="py-1.5 pr-2">{t.leverage}x</td>
                      <td className="py-1.5 pr-2 text-[10px] text-slate-400">{t.session ?? "—"}</td>
                      <td className="py-1.5 pr-2 text-slate-500 text-[10px]">{fmtDur(Date.now() - t.entryTime)}</td>
                      <td className="py-1.5">
                        <Button
                          size="sm"
                          variant="destructive"
                          className="h-6 px-2 text-[10px]"
                          disabled={closing === t._id}
                          onClick={() => handleClose(t._id)}
                        >
                          {closing === t._id ? <Loader2 className="size-2.5 animate-spin" /> : <Power className="size-2.5" />}
                          Close now
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </GlassCard>

        {/* ── Closed trades ── */}
        <GlassCard
          title={`Closed trades (${closedTrades.length}${closed > closedTrades.length ? `+ · ${closed} total` : ""})`}
          subtitle={pnl !== 0 ? `Realized PnL ${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))}${fees > 0 ? ` · est. fees ${usd(fees)}` : ""}` : "Live ledger starts empty until the first real trade closes."}
          className="mt-4"
        >
          {closedTrades.length === 0 ? (
            <p className="text-[11px] text-slate-400 py-6 text-center">
              No closed live trades yet. Nothing is migrated from paper — this book only records real fills from this page.
            </p>
          ) : (
            <div className="overflow-x-auto max-h-80 overflow-y-auto">
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="text-slate-400 text-left sticky top-0 bg-white/70 backdrop-blur">
                    <th className="pb-1 pr-2">Coin</th>
                    <th className="pb-1 pr-2">Side</th>
                    <th className="pb-1 pr-2">Entry</th>
                    <th className="pb-1 pr-2">Exit</th>
                    <th className="pb-1 pr-2">Reason</th>
                    <th className="pb-1 pr-2">R</th>
                    <th className="pb-1 pr-2">PnL</th>
                    <th className="pb-1 pr-2">Fees</th>
                    <th className="pb-1 pr-2">Session</th>
                    <th className="pb-1 pr-2">Entered (PHT)</th>
                  </tr>
                </thead>
                <tbody>
                  {closedTrades.map((t: any) => {
                    const isWin = (t.pnlUsd ?? 0) > 0;
                    return (
                      <tr key={t._id} className="border-t border-white/40">
                        <td className="py-1 pr-2 font-semibold text-slate-700">{t.coin}</td>
                        <td className={cn("py-1 pr-2 font-medium", t.type === "LONG" ? "text-emerald-600" : "text-red-500")}>{t.type}</td>
                        <td className="py-1 pr-2">{t.entryPrice ? usd(t.entryPrice, 4) : "—"}</td>
                        <td className="py-1 pr-2">{t.exitPrice ? usd(t.exitPrice, 4) : "—"}</td>
                        <td className="py-1 pr-2">
                          <span
                            className={cn(
                              "px-1.5 rounded text-[9px]",
                              (t.reason ?? "").includes("Take Profit") ? "bg-emerald-100 text-emerald-700"
                                : (t.reason ?? "").includes("Stop Loss") ? "bg-red-100 text-red-600"
                                  : "bg-slate-100 text-slate-500",
                            )}
                          >
                            {t.reason ?? "—"}
                          </span>
                        </td>
                        <td className={cn("py-1 pr-2 font-medium", isWin ? "text-emerald-600" : "text-red-500")}>
                          {t.realizedR != null ? `${t.realizedR >= 0 ? "+" : ""}${t.realizedR.toFixed(1)}R` : "—"}
                        </td>
                        <td className={cn("py-1 pr-2 font-medium", isWin ? "text-emerald-600" : "text-red-500")}>
                          {t.pnlUsd != null ? `${t.pnlUsd >= 0 ? "+" : "−"}${usd(Math.abs(t.pnlUsd))}` : "n/a"}
                        </td>
                        <td className="py-1 pr-2 text-[10px] text-slate-500">{t.feesUsd ? usd(t.feesUsd) : "—"}</td>
                        <td className="py-1 pr-2 text-[10px] text-slate-400">{t.session ?? "—"}</td>
                        <td className="py-1 text-[10px] text-slate-500">{phtOf(t.entryTime)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </GlassCard>

        {/* ── How the engine behaves (parity note) ── */}
        <GlassPanel className="p-4 mt-4">
          <div className="flex items-center gap-2 mb-2">
            <TrendingUp className="size-4 text-sky-500" />
            <p className="text-xs font-medium text-slate-600">How this bot runs</p>
          </div>
          <ul className="text-[10px] text-slate-500 space-y-1 list-disc pl-4">
            <li>
              <span className="font-medium text-slate-600">Same engine as paper Layer 2:</span> identical EMA Momentum +
              Order Flow scoring, the same strategyConfig doc the Paper workspace edits, the same Layer 1 metrics, and the
              same 15m signal rules (closed candles only).
            </li>
            <li>
              <span className="font-medium text-slate-600">Fresh book:</span> no Layer 1 / Layer 2 / exit history is copied
              here. The live ledger starts empty when you arm it.
            </li>
            <li>
              <span className="font-medium text-slate-600">Runs in parallel with paper:</span> the paper books on the Paper
              workspace keep scanning while this bot trades.
            </li>
            <li>
              <span className="font-medium text-slate-600">Exits:</span> the 5-min exit check closes positions at your SL/TP
              (isolated margin, market close). If a position disappears on the exchange another way, the ledger is marked
              closed without inventing a PnL.
            </li>
            <li>
              <span className="font-medium text-slate-600">Position cap:</span> never more than{" "}
              {maxOpen} concurrent live positions — counted on the exchange itself, not just the ledger. Entry scans are
              skipped while the cap is full; raise it in Risk settings once more funds are in.
            </li>
            <li>
              <span className="font-medium text-slate-600">Safety:</span> nothing is placed unless you press Start live bot,
              the API keys exist, and an entry signal passes every filter. Stopping only pauses new entries.
            </li>
          </ul>
        </GlassPanel>
      </div>

      {/* ── Arm confirmation ── */}
      <AlertDialog open={confirmStart} onOpenChange={setConfirmStart}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-4 text-rose-500" />
              Start the live bot with REAL money?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This places real orders on the MEXC futures account connected by your API keys. It is the same Layer 2
              strategy as paper trading — but trades are executed with your actual funds, sized at the risk settings above.
              Nothing is migrated in: the live ledger starts empty now.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleStart}
              className="bg-gradient-to-r from-rose-500 to-orange-500 hover:from-rose-600 hover:to-orange-600"
            >
              Yes — arm the bot
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
