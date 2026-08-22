/**
 * MEXC LIVE Trading Panel — real orders, real money.
 *
 * SAFETY MODEL:
 *   1. Requires MEXC API keys configured (verify button tests read-only auth)
 *   2. Separate ARM toggle — no order can ever be placed while disarmed
 *   3. Start/Stop controls the scan loop (cron runs server-side 24/7)
 *   4. Risk % and leverage adjustable; defaults conservative (1% risk)
 */
import { useState, useEffect } from "react";
import { useMutation, useQuery, useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { GlassCard } from "@/components/GlassPanel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Play, Square, ShieldCheck, ShieldAlert, Loader2, TrendingUp, TrendingDown, KeyRound } from "lucide-react";

export function MexcLivePanel() {
  const account = useQuery(api.mexcLive.getLiveAccount);
  const trades = useQuery(api.mexcLive.getLiveTrades);
  const ensureAccount = useMutation(api.mexcLive.ensureLiveAccount);
  const setEnabled = useMutation(api.mexcLive.setLiveEnabled);
  const setArmed = useMutation(api.mexcLive.setLiveArmed);
  const setRisk = useMutation(api.mexcLive.setLiveRisk);
  const verifyAuth = useAction(api.mexcLive.verifyAuth);

  const [authStatus, setAuthStatus] = useState<"unknown" | "checking" | "ok" | "fail">("unknown");
  const [authMsg, setAuthMsg] = useState("");
  const [armConfirm, setArmConfirm] = useState(false);
  const [riskInput, setRiskInput] = useState("1.0");
  const [levInput, setLevInput] = useState("20");

  useEffect(() => {
    void ensureAccount({});
  }, [ensureAccount]);

  // Live-ticking uptime
  const [, setClock] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClock((c) => c + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  if (!account) return null;

  const openTrades = (trades ?? []).filter((t: any) => t.status === "open");
  const closedTrades = (trades ?? []).filter((t: any) => t.status === "closed");
  const wins = closedTrades.filter((t: any) => (t.pnlUsd ?? 0) > 0).length;
  const totalPnl = closedTrades.reduce((s: number, t: any) => s + (t.pnlUsd ?? 0), 0);
  const sessionMs = account.enabled && account.enabledSince ? Date.now() - account.enabledSince : 0;
  const fmtDur = (ms: number) => {
    if (ms <= 0) return "—";
    const d = Math.floor(ms / 86_400_000), h = Math.floor((ms % 86_400_000) / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000);
    return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  };

  const doVerify = async () => {
    setAuthStatus("checking");
    try {
      await verifyAuth({});
      setAuthStatus("ok");
      setAuthMsg("Keys valid — read-only auth confirmed");
    } catch (e: any) {
      setAuthStatus("fail");
      setAuthMsg(e.message);
    }
  };

  const applyRisk = async () => {
    const r = Math.max(0.0025, Math.min(0.03, parseFloat(riskInput) / 100));
    const l = Math.max(1, Math.min(50, parseInt(levInput)));
    await setRisk({ riskPct: r, leverage: l });
  };

  return (
    <div className="space-y-4">
      {/* ── SAFETY BANNER ── */}
      <GlassCard className={cn("p-4 border-2", account.armed ? "border-red-300 bg-red-50/40" : "border-slate-200")}>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <p className="text-xs font-bold flex items-center gap-1.5">
              {account.armed
                ? <><ShieldAlert className="size-4 text-red-500" /> <span className="text-red-600">ARMED — REAL ORDERS ENABLED</span></>
                : <><ShieldCheck className="size-4 text-emerald-600" /> <span className="text-slate-600">SAFE MODE — no orders possible</span></>}
            </p>
            <p className="text-[10px] text-slate-500 mt-0.5">
              {account.armed
                ? "The bot will place live market orders and exchange-side stops on MEXC futures."
                : "Arm to allow real order execution. Nothing is sent while disarmed."}
            </p>
          </div>
          {!account.armed ? (
            armConfirm ? (
              <div className="flex gap-1.5">
                <Button size="sm" className="text-[11px] bg-red-600 hover:bg-red-700 text-white"
                  onClick={async () => { await setArmed({ armed: true }); setArmConfirm(false); }}>
                  CONFIRM ARM LIVE TRADING
                </Button>
                <Button size="sm" variant="outline" className="text-[11px]" onClick={() => setArmConfirm(false)}>Cancel</Button>
              </div>
            ) : (
              <Button size="sm" variant="outline" className="text-[11px]" onClick={() => setArmConfirm(true)}>
                Arm Live Trading…
              </Button>
            )
          ) : (
            <Button size="sm" variant="outline" className="text-[11px] border-red-300 text-red-600"
              onClick={() => setArmed({ armed: false })}>
              Disarm (safety mode)
            </Button>
          )}
        </div>
      </GlassCard>

      {/* ── API KEYS ── */}
      <GlassCard className="p-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <p className="text-xs font-medium text-slate-600 flex items-center gap-1.5"><KeyRound className="size-3.5" /> MEXC API Keys</p>
            <p className="text-[10px] text-slate-400 mt-0.5">
              Add <code>MEXC_API_KEY</code> + <code>MEXC_SECRET_KEY</code> in the Keys tab (futures-enabled key).
            </p>
          </div>
          <div className="flex items-center gap-2">
            {authStatus === "ok" && <span className="text-[11px] font-medium text-emerald-600">✓ Verified</span>}
            {authStatus === "fail" && <span className="text-[11px] text-red-500 max-w-45 truncate">{authMsg}</span>}
            <Button size="sm" variant="outline" className="text-[11px]" onClick={doVerify} disabled={authStatus === "checking"}>
              {authStatus === "checking" ? <Loader2 className="size-3 animate-spin mr-1" /> : null} Verify keys
            </Button>
          </div>
        </div>
      </GlassCard>

      {/* ── CONTROLS ── */}
      <GlassCard className="p-4">
        <div className="flex items-center gap-2 flex-wrap">
          {account.enabled ? (
            <Button size="sm" onClick={() => setEnabled({ enabled: false })}
              className="text-xs bg-red-500 hover:bg-red-600 text-white">
              <Square className="size-3 mr-1" /> Stop Live Bot
            </Button>
          ) : (
            <Button size="sm" disabled={!account.armed || authStatus !== "ok"}
              title={!account.armed ? "Arm live trading first" : authStatus !== "ok" ? "Verify your API keys first" : ""}
              onClick={() => setEnabled({ enabled: true })}
              className="text-xs bg-emerald-500 hover:bg-emerald-600 text-white">
              <Play className="size-3 mr-1" /> Start Live Bot
            </Button>
          )}
          <div className="flex items-center gap-1.5 ml-auto">
            <label className="text-[10px] text-slate-400 uppercase">Risk %</label>
            <input value={riskInput} onChange={(e) => setRiskInput(e.target.value)}
              className="w-14 px-1.5 py-1 rounded border border-white/40 bg-white/30 text-[11px] text-slate-700" />
            <label className="text-[10px] text-slate-400 uppercase ml-2">Lev</label>
            <input value={levInput} onChange={(e) => setLevInput(e.target.value)}
              className="w-12 px-1.5 py-1 rounded border border-white/40 bg-white/30 text-[11px] text-slate-700" />
            <Button size="sm" variant="outline" className="text-[11px]" onClick={applyRisk}>Apply</Button>
          </div>
        </div>
        <p className="text-[10px] text-slate-400 mt-2">
          Live 24/7 server cron · strategy identical to paper trader (15m EMA break → structure → 4H MACD → 3m confirm → R-lock 3→8R)
          {account.lastScanResult && <> · last scan: {account.lastScanResult.slice(0, 120)}</>}
        </p>
      </GlassCard>

      {/* ── STATS ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Live PnL (realized)</p>
          <p className={cn("text-xl font-bold", totalPnl >= 0 ? "text-emerald-600" : "text-red-500")}>
            {totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(2)}
          </p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Win Rate</p>
          <p className="text-xl font-bold text-slate-700">{closedTrades.length ? `${((wins / closedTrades.length) * 100).toFixed(0)}%` : "—"}</p>
          <p className="text-[10px] text-slate-400">{wins}W / {closedTrades.length - wins}L</p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Open Positions</p>
          <p className="text-xl font-bold text-slate-700">{openTrades.length}</p>
        </GlassCard>
        <GlassCard className="p-4">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Bot Uptime</p>
          <p className="text-xl font-bold text-slate-700">{account.enabled ? fmtDur(sessionMs) : "Stopped"}</p>
          <p className="text-[10px] text-slate-400">Scans: {account.totalScans ?? 0}</p>
        </GlassCard>
      </div>

      {/* ── OPEN LIVE POSITIONS ── */}
      <GlassCard className="p-4">
        <p className="text-xs font-medium text-slate-600 mb-2">Open Live Positions</p>
        {openTrades.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-3 text-center">No live positions</p>
        ) : (
          <table className="w-full text-[11px]">
            <thead>
              <tr className="text-slate-400 text-left">
                <th className="pb-1 pr-3">Coin</th><th className="pb-1 pr-3">Side</th>
                <th className="pb-1 pr-3">Entry</th><th className="pb-1 pr-3">Stop now at</th>
                <th className="pb-1 pr-3">Peak</th><th className="pb-1">8R target</th>
              </tr>
            </thead>
            <tbody>
              {openTrades.map((t: any) => (
                <tr key={t._id} className="border-t border-white/40">
                  <td className="py-1.5 pr-3 font-semibold text-slate-700">{t.coin}</td>
                  <td className="py-1.5 pr-3">
                    <span className={cn("inline-flex items-center gap-0.5 font-medium px-1.5 rounded",
                      t.type === "LONG" ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600")}>
                      {t.type === "LONG" ? <TrendingUp className="size-2.5" /> : <TrendingDown className="size-2.5" />}
                      {t.type}
                    </span>
                  </td>
                  <td className="py-1.5 pr-3">${t.entryPrice.toLocaleString()}</td>
                  <td className="py-1.5 pr-3 text-red-500">${(t.trailLockPrice || t.slPrice).toLocaleString()}</td>
                  <td className="py-1.5 pr-3">{(t.trailPeakR ?? 0).toFixed(1)}R</td>
                  <td className="py-1.5 text-emerald-600">${t.maxTargetPrice.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </GlassCard>

      {/* ── CLOSED LIVE TRADES ── */}
      <GlassCard className="p-4">
        <p className="text-xs font-medium text-slate-600 mb-2">Closed Live Trades ({closedTrades.length})</p>
        {closedTrades.length === 0 ? (
          <p className="text-[11px] text-slate-400 py-3 text-center">No closed trades yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-left">
                  <th className="pb-1 pr-3">Coin</th><th className="pb-1 pr-3">Entry</th><th className="pb-1 pr-3">Exit</th>
                  <th className="pb-1 pr-3">Reason</th><th className="pb-1 pr-3">PnL $</th>
                </tr>
              </thead>
              <tbody>
                {closedTrades.slice(0, 20).map((t: any) => (
                  <tr key={t._id} className="border-t border-white/40">
                    <td className="py-1 pr-3 font-semibold">{t.coin}</td>
                    <td className="py-1 pr-3">${t.entryPrice.toLocaleString()}</td>
                    <td className="py-1 pr-3">${t.exitPrice?.toLocaleString()}</td>
                    <td className="py-1 pr-3 text-slate-500">{t.reason}</td>
                    <td className={cn("py-1 font-semibold", (t.pnlUsd ?? 0) >= 0 ? "text-emerald-600" : "text-red-500")}>
                      {(t.pnlUsd ?? 0) >= 0 ? "+" : ""}${(t.pnlUsd ?? 0).toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
    </div>
  );
}
