import { useState, useEffect } from "react";
import { useAction } from "convex/react";
import { api } from "../convex/_generated/api";
import { Button } from "@/components/ui/button";
import { GlassPanel, GlassCard } from "@/components/GlassPanel";
import { cn } from "@/lib/utils";
import {
  TrendingUp,
  TrendingDown,
  Loader2,
  Wallet,
  Activity,
  ArrowUpDown,
  AlertTriangle,
  CheckCircle2,
} from "lucide-react";

interface BalanceInfo {
  totalEq: string;
  availableEq: string;
  frozenBal: string;
}

interface PositionInfo {
  posId: string;
  posSide: string;
  pos: string;
  avgPx: string;
  upl: string;
  uplRatio: string;
  lever: string;
  liqPx: string;
}

interface TradeInfo {
  fillId: string;
  orderId: string;
  side: string;
  price: string;
  size: string;
  fee: string;
  feeCcy: string;
  ts: string;
}

export function OKXDemoPanel() {
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [balance, setBalance] = useState<BalanceInfo | null>(null);
  const [positions, setPositions] = useState<PositionInfo[]>([]);
  const [trades, setTrades] = useState<TradeInfo[]>([]);
  const [price, setPrice] = useState<{ last: string; bid: string; ask: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [orderSize, setOrderSize] = useState("1");
  const [leverage, setLeverage] = useState("50");
  const [lastAction, setLastAction] = useState<string | null>(null);

  const getBalance = useAction(api.okx.getBalance);
  const getPrice = useAction(api.okx.getPrice);
  const getPositions = useAction(api.okx.getPositions);
  const getTradeHistory = useAction(api.okx.getTradeHistory);
  const placeOrder = useAction(api.okx.placeOrder);
  const closePositionAction = useAction(api.okx.closePosition);
  const setupDemo = useAction(api.okx.setupDemo);

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const [bal, pos, hist, pr] = await Promise.all([
        getBalance(),
        getPositions(),
        getTradeHistory(),
        getPrice(),
      ]);
      setBalance(bal);
      setPositions(pos);
      setTrades(hist);
      setPrice(pr);
      setConnected(true);
    } catch (e: any) {
      setError(e.message);
      setConnected(false);
    }
    setLoading(false);
  };

  const handleSetup = async () => {
    setLoading(true);
    setError(null);
    try {
      await setupDemo({ leverage });
      await refresh();
      setLastAction("Demo account configured");
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  const handleLong = async () => {
    setLoading(true);
    setError(null);
    try {
      await placeOrder({ side: "buy", size: orderSize, leverage });
      setLastAction("LONG order placed");
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  const handleShort = async () => {
    setLoading(true);
    setError(null);
    try {
      await placeOrder({ side: "sell", size: orderSize, leverage });
      setLastAction("SHORT order placed");
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  const handleClose = async () => {
    setLoading(true);
    setError(null);
    try {
      await closePositionAction();
      setLastAction("Position closed");
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
    setLoading(false);
  };

  // Auto-refresh on mount
  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 15000);
    return () => clearInterval(interval);
  }, []);

  return (
    <GlassPanel className="p-6">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className={cn(
            "flex size-10 items-center justify-center rounded-xl",
            connected
              ? "bg-emerald-100/60 text-emerald-600"
              : "bg-slate-100/60 text-slate-400"
          )}>
            <Activity className="size-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-700">OKX Demo Trading</h3>
            <p className="text-xs text-slate-400">
              {connected ? "Connected · Simulated" : "Not connected"}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={refresh}
            disabled={loading}
            className="text-xs"
          >
            {loading ? <Loader2 className="size-3 animate-spin" /> : "Refresh"}
          </Button>
        </div>
      </div>

      {/* Error */}
      {error && (
        <div className="mb-4 rounded-lg bg-red-50/80 border border-red-200/60 p-3 text-xs text-red-600 flex items-start gap-2">
          <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">{error.includes("credentials") ? "API Keys Required" : "Error"}</p>
            <p className="mt-1 text-red-500/80">{error}</p>
            {error.includes("credentials") && (
              <p className="mt-1 text-red-500/60">
                Go to <strong>Keys/API keys</strong> tab and add: OKX_API_KEY, OKX_SECRET_KEY, OKX_PASSPHRASE
              </p>
            )}
          </div>
        </div>
      )}

      {/* Last action */}
      {lastAction && (
        <div className="mb-4 rounded-lg bg-emerald-50/80 border border-emerald-200/60 p-2 text-xs text-emerald-600 flex items-center gap-2">
          <CheckCircle2 className="size-3.5" />
          {lastAction}
        </div>
      )}

      {/* Price + Balance */}
      <div className="grid grid-cols-2 gap-3 mb-4">
        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">BTC Price</p>
          <p className="text-lg font-semibold text-slate-700">
            ${parseFloat(price?.last ?? "0").toLocaleString("en-US", { maximumFractionDigits: 0 })}
          </p>
          <div className="flex gap-3 mt-1">
            <span className="text-[10px] text-emerald-500">Bid ${parseFloat(price?.bid ?? "0").toLocaleString()}</span>
            <span className="text-[10px] text-red-400">Ask ${parseFloat(price?.ask ?? "0").toLocaleString()}</span>
          </div>
        </GlassCard>

        <GlassCard className="p-3">
          <p className="text-[10px] text-slate-400 uppercase tracking-wider mb-1">Demo Balance</p>
          <p className="text-lg font-semibold text-slate-700">
            ${parseFloat(balance?.availableEq ?? "0").toLocaleString("en-US", { maximumFractionDigits: 2 })}
          </p>
          <p className="text-[10px] text-slate-400 mt-1">
            Total: ${parseFloat(balance?.totalEq ?? "0").toLocaleString("en-US", { maximumFractionDigits: 2 })}
          </p>
        </GlassCard>
      </div>

      {/* Controls */}
      <GlassCard className="p-4 mb-4">
        <div className="flex items-center gap-2 mb-3">
          <ArrowUpDown className="size-3.5 text-slate-400" />
          <p className="text-xs font-medium text-slate-500">Place Order</p>
        </div>

        <div className="grid grid-cols-3 gap-2 mb-3">
          <div>
            <label className="text-[10px] text-slate-400 block mb-1">Size (contracts)</label>
            <input
              type="number"
              value={orderSize}
              onChange={(e) => setOrderSize(e.target.value)}
              className="w-full rounded-lg border border-slate-200/60 bg-white/60 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-300"
            />
          </div>
          <div>
            <label className="text-[10px] text-slate-400 block mb-1">Leverage</label>
            <input
              type="number"
              value={leverage}
              onChange={(e) => setLeverage(e.target.value)}
              className="w-full rounded-lg border border-slate-200/60 bg-white/60 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-300"
            />
          </div>
          <div className="flex items-end">
            <Button
              variant="outline"
              size="sm"
              onClick={handleSetup}
              disabled={loading}
              className="w-full text-[10px] h-8"
            >
              Setup
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <Button
            onClick={handleLong}
            disabled={loading || !connected}
            className="bg-emerald-500 hover:bg-emerald-600 text-white text-xs h-9"
          >
            <TrendingUp className="size-3.5 mr-1" /> LONG
          </Button>
          <Button
            onClick={handleShort}
            disabled={loading || !connected}
            className="bg-red-500 hover:bg-red-600 text-white text-xs h-9"
          >
            <TrendingDown className="size-3.5 mr-1" /> SHORT
          </Button>
          <Button
            onClick={handleClose}
            disabled={loading || !connected}
            variant="outline"
            className="text-xs h-9 border-slate-200"
          >
            Close All
          </Button>
        </div>
      </GlassCard>

      {/* Open Positions */}
      {positions.length > 0 && (
        <GlassCard className="p-4 mb-4">
          <div className="flex items-center gap-2 mb-3">
            <Wallet className="size-3.5 text-slate-400" />
            <p className="text-xs font-medium text-slate-500">Open Positions</p>
          </div>
          {positions.map((p) => (
            <div key={p.posId} className="flex items-center justify-between py-2 border-t border-slate-100/60 first:border-0">
              <div className="flex items-center gap-2">
                <span className={cn(
                  "text-[10px] font-semibold px-1.5 py-0.5 rounded",
                  p.pos === "0" ? "text-slate-400 bg-slate-50" :
                  parseFloat(p.upl) >= 0 ? "text-emerald-600 bg-emerald-50" : "text-red-500 bg-red-50"
                )}>
                  {parseFloat(p.pos) > 0 ? "LONG" : parseFloat(p.pos) < 0 ? "SHORT" : "FLAT"}
                </span>
                <span className="text-xs text-slate-500">{p.lever}x</span>
              </div>
              <div className="text-right">
                <p className={cn(
                  "text-xs font-medium",
                  parseFloat(p.upl) >= 0 ? "text-emerald-600" : "text-red-500"
                )}>
                  ${parseFloat(p.upl).toFixed(2)} ({(parseFloat(p.uplRatio) * 100).toFixed(1)}%)
                </p>
                <p className="text-[10px] text-slate-400">
                  Entry ${parseFloat(p.avgPx).toLocaleString()} · Liq ${parseFloat(p.liqPx).toLocaleString()}
                </p>
              </div>
            </div>
          ))}
        </GlassCard>
      )}

      {/* Recent Trades */}
      {trades.length > 0 && (
        <GlassCard className="p-4">
          <p className="text-xs font-medium text-slate-500 mb-3">Recent Trades</p>
          {trades.slice(0, 5).map((t) => (
            <div key={t.fillId} className="flex items-center justify-between py-1.5 border-t border-slate-100/60 first:border-0">
              <div className="flex items-center gap-2">
                <span className={cn(
                  "text-[10px] font-semibold",
                  t.side === "buy" ? "text-emerald-600" : "text-red-500"
                )}>
                  {t.side.toUpperCase()}
                </span>
                <span className="text-[10px] text-slate-400">
                  {new Date(parseInt(t.ts)).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </span>
              </div>
              <div className="text-right">
                <p className="text-xs text-slate-600">
                  {t.size} @ ${parseFloat(t.price).toLocaleString()}
                </p>
                <p className="text-[10px] text-slate-400">
                  Fee: ${Math.abs(parseFloat(t.fee)).toFixed(4)} {t.feeCcy}
                </p>
              </div>
            </div>
          ))}
        </GlassCard>
      )}
    </GlassPanel>
  );
}
