import { v } from "convex/values";
import { action } from "./_generated/server";
import { getPairConfig } from "../lib/pair-config";

// ── Helpers ──────────────────────────────────────────────────

function getCredentials() {
  const pk = process.env.HYPERLIQUID_PRIVATE_KEY;
  if (!pk) throw new Error("HYPERLIQUID_PRIVATE_KEY not set");
  return { privateKey: pk };
}

async function hlExchangeRequest(body: any) {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { keccak256, toBytes, toHex } = await import("viem");
  const { encode: msgpackEncode } = await import("@msgpack/msgpack");
  const { privateKey } = getCredentials();
  const wallet = privateKeyToAccount(privateKey as `0x${string}`);

  const actionBytes = msgpackEncode(body.action);
  const nonce = body.nonce ?? Date.now();
  const nonceBytes = new Uint8Array(8);
  new DataView(nonceBytes.buffer).setBigUint64(0, BigInt(nonce));
  const hashInput = new Uint8Array(actionBytes.length + 9);
  hashInput.set(new Uint8Array(actionBytes), 0);
  hashInput.set(nonceBytes, actionBytes.length);
  hashInput[actionBytes.length + 8] = 0x00;
  const hash = keccak256(hashInput);

  const sig = await wallet.signTypedData({
    domain: {
      chainId: 1337,
      name: "Exchange",
      verifyingContract: "0x0000000000000000000000000000000000000000",
      version: "1",
    },
    types: {
      Agent: [
        { name: "source", type: "string" },
        { name: "connectionId", type: "bytes32" },
      ],
    },
    primaryType: "Agent",
    message: { source: "b", connectionId: hash },
  });

  const sigBytes = toBytes(sig);
  const res = await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: body.action,
      nonce,
      signature: {
        r: toHex(sigBytes.slice(0, 32)),
        s: toHex(sigBytes.slice(32, 64)),
        v: sigBytes[64],
      },
      vaultAddress: null,
      expiresAfter: null,
    }),
  });
  return res.json();
}

async function getAssetId(coin: string): Promise<number> {
  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "meta" }),
  });
  const meta = (await res.json()) as any;
  const idx = (meta.universe ?? []).findIndex((a: any) => a.name === coin);
  if (idx === -1) throw new Error("Coin not found: " + coin);
  return idx;
}

function roundToTickSize(price: number, coin: string): number {
  const tickSizes: Record<string, number> = {
    BTC: 0.5,
    ETH: 0.1,
    HYPE: 0.01,
    SOL: 0.01,
    DOGE: 0.00001,
  };
  const tick = tickSizes[coin] ?? 0.01;
  return Math.round(price / tick) * tick;
}

// ── Shared order placement helper ─────────────────────────

interface OrderResult {
  ordId: string;
  sMsg: string;
}

async function executeOrder(args: {
  coin: string;
  side: string;
  size: string;
  leverage: number;
}): Promise<OrderResult> {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { keccak256, toBytes, toHex } = await import("viem");
  const { encode: msgpackEncode } = await import("@msgpack/msgpack");
  const { privateKey } = getCredentials();
  const wallet = privateKeyToAccount(privateKey as `0x${string}`);

  const assetId = await getAssetId(args.coin);
  const pcfg = getPairConfig(args.coin);

  // Set leverage
  const lev = Math.min(args.leverage, pcfg.maxLev);
  const levAction = {
    type: "updateLeverage",
    asset: assetId,
    isCross: true,
    leverage: lev,
  };
  const levBytes = msgpackEncode(levAction);
  const levNonce = Date.now();
  const levNonceBytes = new Uint8Array(8);
  new DataView(levNonceBytes.buffer).setBigUint64(0, BigInt(levNonce));
  const levHashInput = new Uint8Array(levBytes.length + 9);
  levHashInput.set(new Uint8Array(levBytes), 0);
  levHashInput.set(levNonceBytes, levBytes.length);
  levHashInput[levBytes.length + 8] = 0x00;
  const levHash = keccak256(levHashInput);
  const levSig = await wallet.signTypedData({
    domain: {
      chainId: 1337,
      name: "Exchange",
      verifyingContract: "0x0000000000000000000000000000000000000000",
      version: "1",
    },
    types: {
      Agent: [
        { name: "source", type: "string" },
        { name: "connectionId", type: "bytes32" },
      ],
    },
    primaryType: "Agent",
    message: { source: "b", connectionId: levHash },
  });
  const levSigBytes = toBytes(levSig);
  await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: levAction,
      nonce: levNonce,
      signature: {
        r: toHex(levSigBytes.slice(0, 32)),
        s: toHex(levSigBytes.slice(32, 64)),
        v: levSigBytes[64],
      },
      vaultAddress: null,
      expiresAfter: null,
    }),
  }).catch(() => {});

  // Get mid price
  const midRes = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
  });
  const mids = (await midRes.json()) as Record<string, string>;
  const mid = parseFloat(mids[args.coin] ?? "0");
  if (mid === 0) throw new Error("No mid price for " + args.coin);
  const price = roundToTickSize(
    args.side === "buy" ? mid * 1.05 : mid * 0.95,
    args.coin,
  );

  const orderAction = {
    type: "order",
    orders: [
      {
        a: assetId,
        b: args.side === "buy",
        p: String(price),
        s: args.size,
        r: false,
        t: { limit: { tif: "Ioc" } },
      },
    ],
    grouping: "na",
  };

  const result = await hlExchangeRequest({
    action: orderAction,
    nonce: Date.now(),
  });
  const status = (result as any)?.response?.data?.statuses?.[0];
  if (status?.error) throw new Error(status.error);

  // Place SL/TP
  const entryPrice = parseFloat(status?.filled?.avgPx ?? String(mid));
  const filledSz = status?.filled?.sz ?? args.size;
  const isLong = args.side === "buy";
  const slPrice = roundToTickSize(
    isLong ? entryPrice * (1 - pcfg.slPct) : entryPrice * (1 + pcfg.slPct),
    args.coin,
  );
  const tpPrice = roundToTickSize(
    isLong ? entryPrice * (1 + pcfg.tpPct) : entryPrice * (1 - pcfg.tpPct),
    args.coin,
  );

  const slTpAction = {
    type: "order",
    orders: [
      {
        a: assetId,
        b: !isLong,
        p: String(slPrice),
        s: filledSz,
        r: true,
        t: {
          trigger: {
            isMarket: true,
            triggerPx: String(slPrice),
            tpsl: "sl",
          },
        },
      },
      {
        a: assetId,
        b: !isLong,
        p: String(tpPrice),
        s: filledSz,
        r: true,
        t: {
          trigger: {
            isMarket: true,
            triggerPx: String(tpPrice),
            tpsl: "tp",
          },
        },
      },
    ],
    grouping: "na",
  };
  await hlExchangeRequest({ action: slTpAction, nonce: Date.now() }).catch(
    () => {},
  );

  return {
    ordId: status?.oid ?? "unknown",
    sMsg: `Filled: ${filledSz} @ $${entryPrice} · SL @ $${slPrice} · TP @ $${tpPrice}`,
  };
}

// ── Actions ──────────────────────────────────────────────────

/** Get Hyperliquid account balance */
export const getBalance = action({
  args: {},
  handler: async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { privateKey } = getCredentials();
    const wallet = privateKeyToAccount(privateKey as `0x${string}`);
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: wallet.address,
      }),
    });
    const state = (await res.json()) as any;
    const crossMargin = state?.crossMarginSummary ?? {};
    const accountValue = crossMargin?.accountValue ?? "0";
    const totalMarginUsed = crossMargin?.totalMarginUsed ?? "0";
    const available = (
      parseFloat(accountValue) - parseFloat(totalMarginUsed)
    ).toString();
    return {
      totalEq: accountValue,
      availableEq: available,
      frozenBal: totalMarginUsed,
    };
  },
});

/** Get current mid price for a coin */
export const getPrice = action({
  args: { coin: v.string() },
  handler: async (_, args) => {
    const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
    });
    const mids = (await res.json()) as Record<string, string>;
    const last = parseFloat(mids[args.coin] ?? "0");
    return {
      last: last.toString(),
      bid: last.toString(),
      ask: last.toString(),
    };
  },
});

/** Get open positions */
export const getPositions = action({
  args: {},
  handler: async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { privateKey } = getCredentials();
    const wallet = privateKeyToAccount(privateKey as `0x${string}`);
    const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: wallet.address,
      }),
    });
    const state = (await res.json()) as any;
    const positions = (state?.assetPositions ?? [])
      .filter((p: any) => parseFloat(p.position.szi) !== 0)
      .map((p: any) => ({
        coin: p.position.coin,
        side: parseFloat(p.position.szi) > 0 ? "long" : "short",
        size: p.position.szi,
        entryPrice: p.position.entryPx,
        unrealizedPnl: p.position.unrealizedPnl,
        leverage: p.position.leverage,
        liquidationPrice: p.position.liquidationPrice,
        marginUsed: p.position.marginUsed,
      }));

    return positions;
  },
});

/** Get recent fills/trades — groups SL/TP trigger fills with main order */
export const getTradeHistory = action({
  args: {},
  handler: async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { privateKey } = getCredentials();
    const wallet = privateKeyToAccount(privateKey as `0x${string}`);
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "userFills", user: wallet.address }),
    });
    const fills = (await res.json()) as any[];

    const rawFills = (fills ?? []).slice(0, 100);

    // Group fills within 5 seconds on same side into one trade
    const grouped: any[] = [];
    for (const t of rawFills) {
      const side =
        t.dir === "Open Long" || t.dir === "Close Short" ? "buy" : "sell";
      const ts = Number(t.time ?? 0);
      const last = grouped[grouped.length - 1];

      if (last && last._side === side && Math.abs(ts - last._ts) < 5000) {
        last._size = (
          parseFloat(last._size) + parseFloat(t.sz ?? "0")
        ).toString();
        last._fee = (
          parseFloat(last._fee) + parseFloat(t.fee ?? "0")
        ).toString();
        if (ts < last._ts) last._ts = ts;
      } else {
        grouped.push({
          _side: side,
          _ts: ts,
          _size: t.sz ?? "0",
          _fee: t.fee ?? "0",
          _price: t.px ?? "0",
        });
      }
    }

    return grouped.slice(0, 50).map((t: any) => ({
      fillId: "",
      orderId: "",
      side: t._side,
      price: t._price,
      size: t._size,
      fee: t._fee,
      feeCcy: "USDC",
      ts: t._ts.toString(),
    }));
  },
});

/** Place an order on Hyperliquid testnet.
 *  `leverage` accepts string or number from the UI. */
export const placeOrder = action({
  args: {
    coin: v.string(),
    side: v.string(),
    size: v.string(),
    leverage: v.number(),
  },
  handler: async (_, args) => {
    return executeOrder(args);
  },
});

/** Close all open positions */
export const closePosition = action({
  args: {},
  handler: async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { privateKey } = getCredentials();
    const wallet = privateKeyToAccount(privateKey as `0x${string}`);
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const stateRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: wallet.address,
      }),
    });
    const state = (await stateRes.json()) as any;
    const positions = (state?.assetPositions ?? []).filter(
      (p: any) => parseFloat(p.position.szi) !== 0,
    );

    const url2 = "https://api.hyperliquid-testnet.xyz/info";
    const midsRes = await fetch(url2, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
    });
    const mids = (await midsRes.json()) as Record<string, string>;

    const results = [];
    for (const p of positions) {
      const coin = p.position.coin;
      const assetId = await getAssetId(coin);
      const szi = parseFloat(p.position.szi);
      const isBuy = szi < 0;
      const closeSize = Math.abs(szi).toString();
      const mid = parseFloat(mids[coin] ?? "0");
      const closePrice = roundToTickSize(
        isBuy ? mid * 1.05 : mid * 0.95,
        coin,
      );

      const result = await hlExchangeRequest({
        action: {
          type: "order",
          orders: [
            {
              a: assetId,
              b: isBuy,
              p: closePrice.toString(),
              s: closeSize,
              r: true,
              t: { limit: { tif: "Ioc" } },
            },
          ],
          grouping: "na",
        },
        nonce: Date.now(),
      });
      results.push(result);
    }

    return { ok: true, msg: `Closed ${results.length} position(s)` };
  },
});

/** Set up demo account */
export const setupDemo = action({
  args: {},
  handler: async () => {
    const res = await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: { type: "dpassSeed" },
        nonce: Date.now(),
        signature: { r: "0x0", s: "0x0", v: 0 },
        vaultAddress: null,
        expiresAfter: null,
      }),
    });
    return res.json();
  },
});

/** Get klines for a coin */
export const getKlines = action({
  args: {},
  handler: async () => {
    const fetchKlines = async (
      coin: string,
      interval: string,
      count: number,
    ) => {
      const now = Date.now();
      const ms =
        interval === "15m"
          ? 15 * 60_000
          : interval === "3m"
            ? 3 * 60_000
            : interval === "5m"
              ? 5 * 60_000
              : 4 * 3_600_000;
      const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "candleSnapshot",
          req: {
            coin,
            interval,
            startTime: now - count * ms,
            endTime: now,
          },
        }),
      });
      if (!res.ok) throw new Error("HL candles: " + res.status);
      const data = (await res.json()) as any[];
      return data.map((r: any) => ({
        openTime: r.t,
        open: parseFloat(r.o),
        high: parseFloat(r.h),
        low: parseFloat(r.l),
        close: parseFloat(r.c),
        volume: parseFloat(r.v),
        closeTime: r.T,
        quoteVolume: 0,
        trades: r.n,
        isClosed: true,
      }));
    };
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines("BTC", "15m", 400),
      fetchKlines("BTC", "4h", 200),
    ]);
    return { klines15m, klines4h };
  },
});

/** Scan and trade — fetches klines, runs strategy, places trade if signal fires */
export const scanAndTrade = action({
  args: {
    lastSignalTime: v.optional(v.number()),
    leverage: v.string(),
    orderSize: v.string(),
    coin: v.optional(v.string()),
  },
  handler: async (_, args) => {
    const coin = args.coin ?? "BTC";
    const { privateKeyToAccount } = await import("viem/accounts");
    const { privateKey } = getCredentials();
    const wallet = privateKeyToAccount(privateKey as `0x${string}`);

    // 1. Fetch live data
    const now = Date.now();
    const [klines15mRes, klines4hRes] = await Promise.all([
      fetch("https://api.hyperliquid-testnet.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "candleSnapshot",
          req: {
            coin,
            interval: "15m",
            startTime: now - 400 * 15 * 60_000,
            endTime: now,
          },
        }),
      }),
      fetch("https://api.hyperliquid-testnet.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "candleSnapshot",
          req: {
            coin,
            interval: "4h",
            startTime: now - 200 * 4 * 3_600_000,
            endTime: now,
          },
        }),
      }),
    ]);
    const klines15mData = (await klines15mRes.json()) as any[];
    const klines4hData = (await klines4hRes.json()) as any[];

    const klines15m = klines15mData.map((r: any) => ({
      openTime: r.t,
      open: parseFloat(r.o),
      high: parseFloat(r.h),
      low: parseFloat(r.l),
      close: parseFloat(r.c),
      volume: parseFloat(r.v),
      closeTime: r.T,
      quoteVolume: 0,
      trades: r.n,
      isClosed: true,
    }));
    const klines4h = klines4hData.map((r: any) => ({
      openTime: r.t,
      open: parseFloat(r.o),
      high: parseFloat(r.h),
      low: parseFloat(r.l),
      close: parseFloat(r.c),
      volume: parseFloat(r.v),
      closeTime: r.T,
      quoteVolume: 0,
      trades: r.n,
      isClosed: true,
    }));

    if (klines15m.length < 60 || klines4h.length < 30) {
      return {
        action: "skip" as const,
        reason: "Insufficient data",
        signals: [],
        newSignal: null,
      };
    }

    // 2. Run strategy
    const { scanForSignals } = await import("../lib/strategy");
    const cfg = getPairConfig(coin);
    const signals = scanForSignals(klines15m, klines4h, 5, "macd", cfg.ema15m);
    const currentPrice = klines15m[klines15m.length - 1].close;

    if (signals.length === 0) {
      return {
        action: "scan" as const,
        reason: "No signals",
        signals: [],
        newSignal: null,
        currentPrice,
      };
    }

    const latestSignal = signals[signals.length - 1];
    const isNew = !args.lastSignalTime || latestSignal.time > args.lastSignalTime;

    if (!isNew) {
      return {
        action: "scan" as const,
        reason: "Latest signal already executed",
        signals: signals.slice(-5),
        newSignal: null,
        currentPrice,
      };
    }

    // 3. Check existing positions
    const stateRes = await fetch("https://api.hyperliquid-testnet.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: wallet.address,
      }),
    });
    const state = (await stateRes.json()) as any;
    const activePositions = (state?.assetPositions ?? []).filter(
      (p: any) => parseFloat(p.position.szi) !== 0,
    );

    if (activePositions.length > 0) {
      return {
        action: "hold" as const,
        reason: "Already in position",
        signals: signals.slice(-5),
        newSignal: latestSignal,
        currentPrice,
      };
    }

    // 4. Place trade
    try {
      const result = await executeOrder({
        coin,
        side: latestSignal.type === "LONG" ? "buy" : "sell",
        size: args.orderSize,
        leverage: parseInt(args.leverage),
      });

      return {
        action: "trade" as const,
        reason: `${coin} ${latestSignal.type} signal executed — ${latestSignal.reason}`,
        newSignal: latestSignal,
        order: result,
        currentPrice,
        signals: signals.slice(-5),
      };
    } catch (err: any) {
      return {
        action: "error" as const,
        reason: `Order failed: ${err.message}`,
        newSignal: latestSignal,
        currentPrice,
        signals: signals.slice(-5),
      };
    }
  },
});
