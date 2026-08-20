/**
 * Hyperliquid exchange integration.
 *
 * API keys are read from environment variables (set via Freebuff Keys tab):
 *   HYPERLIQUID_PRIVATE_KEY — wallet private key (0x...)
 *   HYPERLIQUID_ACCOUNT_ADDRESS — wallet address (0x...)
 *
 * Uses the @nktkas/hyperliquid SDK with testnet by default.
 * All actions execute server-side — keys never reach the client.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import type { Kline } from "../lib/types";
import { scanForSignals } from "../lib/strategy";
import { getPairConfig, calculatePositionSize } from "../lib/pair-config";

// ── Helpers ───────────────────────────────────────────────────

function getCredentials() {
  const privateKey = process.env.HYPERLIQUID_PRIVATE_KEY;
  const accountAddress = process.env.HYPERLIQUID_ACCOUNT_ADDRESS;

  if (!privateKey || !accountAddress) {
    throw new Error(
      "Hyperliquid credentials not configured. Add HYPERLIQUID_PRIVATE_KEY and HYPERLIQUID_ACCOUNT_ADDRESS in the project's Keys/API keys tab.",
    );
  }
  return { privateKey, accountAddress };
}

/**
 * Fetch candles from Hyperliquid public API (no auth).
 * Uses the raw REST endpoint to avoid SDK import issues in Convex.
 */
async function fetchHLCandles(
  coin: string,
  interval: string,
  startTime: number,
  endTime: number,
): Promise<Kline[]> {
  const url = "https://api.hyperliquid-testnet.xyz/info";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval, startTime, endTime },
    }),
  });

  if (!res.ok) throw new Error(`Hyperliquid candle error: ${res.status}`);
  const data = (await res.json()) as Array<{
    t: number; // open time ms
    T: number; // close time ms
    s: string; // symbol
    i: string; // interval
    o: string; // open
    c: string; // close
    h: string; // high
    l: string; // low
    v: string; // volume
    n: number; // trades
  }>;

  return data.map((r) => ({
    openTime: r.t,
    open: parseFloat(r.o),
    high: parseFloat(r.h),
    low: parseFloat(r.l),
    close: parseFloat(r.c),
    volume: parseFloat(r.v),
    closeTime: r.T,
    quoteVolume: 0,
    trades: r.n,
    isClosed: true, // all returned candles are closed
  }));
}

/**
 * Fetch klines in paginated chunks from Hyperliquid.
 */
async function fetchKlines(
  coin: string,
  interval: string,
  totalBars: number,
): Promise<Kline[]> {
  const now = Date.now();
  const intervalMs =
    interval === "15m" ? 15 * 60 * 1000 : 4 * 60 * 60 * 1000;
  const startTime = now - totalBars * intervalMs;

  const all = await fetchHLCandles(coin, interval, startTime, now);

  // Dedup by openTime
  const seen = new Set<number>();
  return all.filter((k) => {
    if (seen.has(k.openTime)) return false;
    seen.add(k.openTime);
    return true;
  });
}

/**
 * Make a request to Hyperliquid's exchange endpoint with EIP-712 signing.
 * Implements the signing flow from the Hyperliquid Python SDK.
 */
async function hlExchangeRequest(
  action: Record<string, unknown>,
): Promise<unknown> {
  const { privateKey, accountAddress } = getCredentials();
  const isTestnet = true;

  // Dynamic import to avoid bundling issues
  const { privateKeyToAccount } = await import("viem/accounts");
  const { keccak256, toBytes, toHex } = await import("viem");
  const { encode: msgpackEncode } = await import("@msgpack/msgpack");

  const wallet = privateKeyToAccount(privateKey as `0x${string}`);

  // 1. Encode action with msgpack
  const actionBytes = msgpackEncode(action);

  // 2. Create nonce (timestamp ms)
  const nonce = Date.now();

  // 3. Hash: keccak256(msgpack(action) + nonce_bytes(8, big) + 0x00)
  const nonceBytes = new Uint8Array(8);
  const view = new DataView(nonceBytes.buffer);
  view.setBigUint64(0, BigInt(nonce));
  const dataForHash = new Uint8Array(actionBytes.length + 9);
  dataForHash.set(new Uint8Array(actionBytes), 0);
  dataForHash.set(nonceBytes, actionBytes.length);
  dataForHash[actionBytes.length + 8] = 0x00; // no vault

  const hash = keccak256(dataForHash);

  // 4. Construct phantom agent
  const phantomAgent = {
    source: isTestnet ? "b" : "a",
    connectionId: hash,
  };

  // 5. EIP-712 sign
  const signature = await wallet.signTypedData({
    domain: {
      chainId: 1337,
      name: "Exchange",
      verifyingContract:
        "0x0000000000000000000000000000000000000000",
      version: "1",
    },
    types: {
      Agent: [
        { name: "source", type: "string" },
        { name: "connectionId", type: "bytes32" },
      ],
    },
    primaryType: "Agent",
    message: phantomAgent,
  });

  // 6. Extract r, s, v from signature
  const sigBytes = toBytes(signature);
  const r = toHex(sigBytes.slice(0, 32));
  const s = toHex(sigBytes.slice(32, 64));
  const v = sigBytes[64];

  // 7. POST to exchange endpoint
  const body = {
    action,
    nonce,
    signature: { r, s, v },
    vaultAddress: null,
    expiresAfter: null,
  };

  const baseUrl = isTestnet
    ? "https://api.hyperliquid-testnet.xyz"
    : "https://api.hyperliquid.xyz";

  const res = await fetch(`${baseUrl}/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let result: any;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`Hyperliquid API returned non-JSON: ${text.substring(0, 200)}`);
  }
  if (result.status === "err") {
    throw new Error(`Hyperliquid exchange error: ${JSON.stringify(result)}`);
  }
  return result;
}

/**
 * Get the asset ID for any coin from meta.
 */
/**
 * Round a price to the correct tick size for a given coin.
 * Hyperliquid rejects prices that aren't divisible by the tick size.
 * BTC: $0.5, ETH: $0.1, others: $0.01 (safe default).
 */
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

async function getAssetId(coin: string): Promise<number> {
  const url = "https://api.hyperliquid-testnet.xyz/info";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });
  const data = (await res.json()) as [any, any[]];
  const universe = data[0].universe;
  const idx = universe.findIndex((a: any) => a.name === coin);
  if (idx === -1) throw new Error(`Coin not found on Hyperliquid: ${coin}`);
  return idx;
}

// ── Actions ───────────────────────────────────────────────────

/** Get current BTC price from Hyperliquid */
export const getPrice = action({
  args: {},
  handler: async () => {
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
    });
    const mids = (await res.json()) as Record<string, string>;
    const last = mids["BTC"] ?? "0";
    return {
      last,
      bid: last,
      ask: last,
    };
  },
});

/** Get clearinghouse state (balance, positions) */
export const getBalance = action({
  args: {},
  handler: async () => {
    const { accountAddress } = getCredentials();
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: accountAddress,
      }),
    });
    const state = (await res.json()) as any;
    const crossMargin = state?.crossMarginSummary ?? {};
    const accountValue = crossMargin?.accountValue ?? "0";
    const available = crossMargin?.totalMarginUsed
      ? (
          parseFloat(accountValue) -
          parseFloat(crossMargin.totalMarginUsed)
        ).toString()
      : accountValue;

    return {
      totalEq: accountValue,
      availableEq: available,
      frozenBal: crossMargin?.totalMarginUsed ?? "0",
    };
  },
});

/** Get open positions */
export const getPositions = action({
  args: {},
  handler: async () => {
    const { accountAddress } = getCredentials();
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: accountAddress,
      }),
    });
    const state = (await res.json()) as any;
    const positions = state?.assetPositions ?? [];

    return positions
      .filter((p: any) => parseFloat(p.position.szi) !== 0)
      .map((p: any) => ({
        posId: p.position.coin,
        posSide: parseFloat(p.position.szi) > 0 ? "long" : "short",
        pos: p.position.szi,
        avgPx: p.position.entryPx ?? "0",
        upl: p.position.unrealizedPnl ?? "0",
        uplRatio: p.position.returnPnl ?? "0",
        lever: p.position.leverage?.value ?? "1",
        liqPx: p.position.liquidationPx ?? "0",
      }));
  },
});

/** Get recent fills/trades */
export const getTradeHistory = action({
  args: {},
  handler: async () => {
    const { accountAddress } = getCredentials();
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "userFills",
        user: accountAddress,
      }),
    });
    const fills = (await res.json()) as any[];

    return (fills ?? []).slice(0, 50).map((t: any) => ({
      fillId: t.cloid ?? t.oid?.toString() ?? "",
      orderId: t.oid?.toString() ?? "",
      side: t.dir === "Open Long" || t.dir === "Close Short" ? "buy" : "sell",
      price: t.px ?? "0",
      size: t.sz ?? "0",
      fee: t.fee ?? "0",
      feeCcy: "USDC",
      ts: t.time?.toString() ?? Date.now().toString(),
    }));
  },
});

/** Set leverage on a coin */
export const setupDemo = action({
  args: {
    leverage: v.string(),
    coin: v.optional(v.string()),
  },
  handler: async (_, args) => {
    const assetId = await getAssetId(args.coin ?? "BTC");
    await hlExchangeRequest({
      type: "updateLeverage",
      asset: assetId,
      isCross: true,
      leverage: parseInt(args.leverage),
    });
    return { ok: true };
  },
});

/** Place a market order on any coin perps (sets leverage first, optionally places SL/TP) */
export const placeOrder = action({
  args: {
    side: v.union(v.literal("buy"), v.literal("sell")),
    size: v.string(),
    coin: v.optional(v.string()),
    leverage: v.optional(v.string()),
    slPct: v.optional(v.string()),  // e.g. "0.3" for 0.3% stop loss
    tpPct: v.optional(v.string()),  // e.g. "1.2" for 1.2% take profit
  },
  handler: async (_, args) => {
    const coin = args.coin ?? "BTC";
    const assetId = await getAssetId(coin);

    // Set leverage before placing the order
    if (args.leverage) {
      const maxLev: Record<string, number> = { BTC: 40, ETH: 25, HYPE: 10 };
      const lev = Math.min(parseInt(args.leverage), maxLev[coin] ?? 40);
      try {
        await hlExchangeRequest({
          type: "updateLeverage",
          asset: assetId,
          isCross: true,
          leverage: lev,
        });
      } catch {
        // Ignore — leverage may already be set or at max
      }
    }

    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
    });
    const mids = (await res.json()) as Record<string, string>;
    const mid = parseFloat(mids[coin] ?? "0");

    if (mid === 0) throw new Error(`Could not get ${coin} mid price`);

    // Calculate position size dynamically based on account balance
    const { accountAddress } = getCredentials();
    const balanceRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "clearinghouseState", user: accountAddress }),
    });
    const balanceState = (await balanceRes.json()) as any;
    const accountBalance = parseFloat(balanceState?.crossMarginSummary?.accountValue ?? "0");

    const cfg = getPairConfig(coin);
    const levCap = args.leverage ? Math.min(parseInt(args.leverage), cfg.maxLev) : cfg.maxLev;
    const dynamicSize = calculatePositionSize(accountBalance, mid, coin, levCap);
    const sizeStep = coin === "HYPE" ? 0 : coin === "ETH" ? 2 : 3;
    const finalSize = dynamicSize.toFixed(sizeStep);

    console.log(`[placeOrder] ${coin} ${args.side}: mid=$${mid}, balance=$${accountBalance}, dynamicSize=${dynamicSize}, finalSize=${finalSize}, lev=${levCap}`);

    // Aggressive price: +5% for buy, -5% for sell (IoC ensures fill at best price)
    const slippage = 0.05;
    const price =
      args.side === "buy" ? mid * (1 + slippage) : mid * (1 - slippage);
    // Round to the correct tick size for this coin
    const roundedPrice = roundToTickSize(price, coin);

    const result = await hlExchangeRequest({
      type: "order",
      orders: [
        {
          a: assetId,
          b: args.side === "buy",
          p: roundedPrice.toString(),
          s: finalSize,
          r: false,
          t: { limit: { tif: "Ioc" } },
        },
      ],
      grouping: "na",
    });

    // Check the actual order status from Hyperliquid
    const status = (result as any)?.response?.data?.statuses?.[0];
    const orderOid = status?.oid ?? "unknown";
    const orderStatus = status?.status;
    const isFilled = status?.filled !== undefined;
    const filledPrice = status?.filled?.avgPx;
    const filledSz = status?.filled?.sz;

    // If the order was rejected (not filled), throw an error
    if (!isFilled && orderStatus !== "filled") {
      const errorMsg = status?.error ?? JSON.stringify(result);
      throw new Error(
        `Order rejected by Hyperliquid: ${errorMsg}. ` +
        `Check your testnet USDC balance — you may need to deposit funds on the Hyperliquid testnet site.`,
      );
    }

    const entryPrice = parseFloat(filledPrice ?? mid.toString());

    // Place SL/TP trigger orders if percentages provided
    const slTpResults: string[] = [];
    if (entryPrice > 0 && (args.slPct || args.tpPct)) {
      const isLong = args.side === "buy";

      // Stop Loss
      if (args.slPct) {
        const slPctVal = parseFloat(args.slPct) / 100;
        const slPrice = isLong
          ? entryPrice * (1 - slPctVal)
          : entryPrice * (1 + slPctVal);
        const roundedSl = roundToTickSize(slPrice, coin);

        await hlExchangeRequest({
          type: "order",
          orders: [{
            a: assetId,
            b: !isLong,
            p: roundedSl.toString(),
            s: filledSz ?? finalSize,
            r: true,
            t: { trigger: { isMarket: true, triggerPx: roundedSl.toString(), tpsl: "sl" } },
          }],
          grouping: "na",
        });
        slTpResults.push(`SL @ $${roundedSl}`);
      }

      // Take Profit
      if (args.tpPct) {
        const tpPctVal = parseFloat(args.tpPct) / 100;
        const tpPrice = isLong
          ? entryPrice * (1 + tpPctVal)
          : entryPrice * (1 - tpPctVal);
        const roundedTp = roundToTickSize(tpPrice, coin);

        await hlExchangeRequest({
          type: "order",
          orders: [{
            a: assetId,
            b: !isLong,
            p: roundedTp.toString(),
            s: filledSz ?? finalSize,
            r: true,
            t: { trigger: { isMarket: true, triggerPx: roundedTp.toString(), tpsl: "tp" } },
          }],
          grouping: "na",
        });
        slTpResults.push(`TP @ $${roundedTp}`);
      }
    }

    return {
      ordId: String(orderOid),
      sCode: "0",
      sMsg: filledPrice
        ? `Filled: ${filledSz} @ $${filledPrice}${slTpResults.length ? ` · ${slTpResults.join(" · ")}` : ""}`
        : `Order ${orderOid}`,
    };
  },
});

/** Close all open positions */
export const closePosition = action({
  args: {},
  handler: async () => {
    const { accountAddress } = getCredentials();

    // Get current positions
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: accountAddress,
      }),
    });
    const state = (await res.json()) as any;
    const positions = (state?.assetPositions ?? []).filter(
      (p: any) => parseFloat(p.position.szi) !== 0,
    );

    if (positions.length === 0) return { ok: true, msg: "No positions to close" };

    // 1. Get mid prices for proper pricing
    const midsRes = await fetch("https://api.hyperliquid-testnet.xyz/info", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
    });
    const mids = (await midsRes.json()) as Record<string, string>;

    // 2. Close each position with an IoC order in the opposite direction
    const results = [];
    for (const p of positions) {
      const coin = p.position.coin;
      const assetId = await getAssetId(coin);
      const szi = parseFloat(p.position.szi);
      const isBuy = szi < 0; // close short = buy, close long = sell
      const closeSize = Math.abs(szi).toString();
      const mid = parseFloat(mids[coin] ?? "0");
      // Aggressive price: +5% for buy to close short, -5% for sell to close long
      const closePrice = roundToTickSize(isBuy ? mid * 1.05 : mid * 0.95, coin);

      const result = await hlExchangeRequest({
        type: "order",
        orders: [
          {
            a: assetId,
            b: isBuy,
            p: closePrice.toString(),
            s: closeSize,
            r: true, // reduce only
            t: { limit: { tif: "Ioc" } },
          },
        ],
        grouping: "na",
      });
      results.push(result);
    }

    return { ok: true, msg: `Closed ${results.length} position(s)` };
  },
});

// ── Public API (no auth) ─────────────────────────────────────

/**
 * Fetch live 15m and 4h klines from Hyperliquid testnet.
 */
export const getKlines = action({
  args: {},
  handler: async () => {
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines("BTC", "15m", 400),
      fetchKlines("BTC", "4h", 200),
    ]);
    return { klines15m, klines4h };
  },
});

/**
 * Run a full bot cycle on Hyperliquid:
 * 1. Fetch live klines
 * 2. Run strategy (MACD filter)
 * 3. Check for new signals
 * 4. Place trade if signal found
 */
export const scanAndTrade = action({
  args: {
    lastSignalTime: v.optional(v.number()),
    leverage: v.string(),
    orderSize: v.string(),
    coin: v.optional(v.string()),
  },
  handler: async (_, args) => {
    const coin = args.coin ?? "BTC";
    // 1. Fetch live data
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines(coin, "15m", 400),
      fetchKlines(coin, "4h", 200),
    ]);

    if (klines15m.length < 60 || klines4h.length < 30) {
      return {
        action: "skip" as const,
        reason: `Insufficient data: ${klines15m.length} × 15m, ${klines4h.length} × 4h`,
        signals: [],
        newSignal: null,
      };
    }

    // 2. Run strategy with MACD filter and per-pair EMA
    const cfg = getPairConfig(coin);
    const signals = scanForSignals(klines15m, klines4h, 5, "macd", cfg.ema15m);

    if (signals.length === 0) {
      return {
        action: "scan" as const,
        reason: "No signals in current data window",
        signals: [],
        newSignal: null,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 3. Check latest signal
    const latestSignal = signals[signals.length - 1];
    const isNewSignal =
      !args.lastSignalTime || latestSignal.time > args.lastSignalTime;

    if (!isNewSignal) {
      return {
        action: "scan" as const,
        reason: `Latest signal (${new Date(latestSignal.time).toISOString()}) already executed`,
        signals: signals.slice(-5),
        newSignal: null,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 4. Check existing positions
    const { accountAddress } = getCredentials();
    const url = "https://api.hyperliquid-testnet.xyz/info";
    const stateRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "clearinghouseState",
        user: accountAddress,
      }),
    });
    const state = (await stateRes.json()) as any;
    const activePositions = (state?.assetPositions ?? []).filter(
      (p: any) => parseFloat(p.position.szi) !== 0,
    );

    if (activePositions.length > 0) {
      return {
        action: "hold" as const,
        reason: `Already in position — skipping new signal`,
        signals: signals.slice(-5),
        newSignal: latestSignal,
        currentPrice: klines15m[klines15m.length - 1].close,
      };
    }

    // 5. Set leverage and place trade
    try {      const orderAssetId = await getAssetId(coin);

      // Set leverage (capped to Hyperliquid max per coin)
      const lev = Math.min(parseInt(args.leverage), cfg.maxLev);
      await hlExchangeRequest({
        type: "updateLeverage",
        asset: orderAssetId,
        isCross: true,
        leverage: lev,
      });

      // Get mid price for aggressive order
      const midRes = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "allMids" }),
      });
      const mids = (await midRes.json()) as Record<string, string>;
      const mid = parseFloat(mids[coin] ?? "0");

      // Calculate dynamic position size based on account balance
      const balanceRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "clearinghouseState", user: accountAddress }),
      });
      const balanceState = (await balanceRes.json()) as any;
      const accountBalance = parseFloat(balanceState?.crossMarginSummary?.accountValue ?? "0");
      const dynSize = calculatePositionSize(accountBalance, mid, coin, lev);
      const sizeStep = coin === "HYPE" ? 0 : coin === "ETH" ? 2 : 3;
      const orderSize = dynSize.toFixed(sizeStep);

      const isBuy = latestSignal.type === "LONG";
      const price = isBuy ? mid * 1.05 : mid * 0.95;
      const roundedPrice = roundToTickSize(price, coin);

      // Debug: log order params before sending
      console.log(`[scanAndTrade] ${coin} ${isBuy ? 'LONG' : 'SHORT'}: mid=$${mid}, price=$${price}, rounded=$${roundedPrice}, size=${orderSize}, assetId=${orderAssetId}, lev=${lev}`);

      const result = await hlExchangeRequest({
        type: "order",
        orders: [
          {
            a: orderAssetId,
            b: isBuy,
            p: roundedPrice.toString(),
            s: orderSize,
            r: false,
            t: { limit: { tif: "Ioc" } },
          },
        ],
        grouping: "na",
      });

      const oid =
        (result as any)?.response?.data?.statuses?.[0]?.oid ?? "unknown";
      const statusObj = (result as any)?.response?.data?.statuses?.[0];
      const isFilled = statusObj?.filled !== undefined;
      const filledPrice = statusObj?.filled?.avgPx;
      const filledSz = statusObj?.filled?.sz;

      if (!isFilled) {
        const errorMsg = statusObj?.error ?? JSON.stringify(result);
        throw new Error(`Order rejected: ${errorMsg}`);
      }

      // Place SL/TP trigger orders using per-pair config
      const slPctVal = cfg.slPct;
      const tpPctVal = cfg.tpPct;
      const entryPrice = parseFloat(filledPrice ?? mid.toString());

      if (entryPrice > 0) {
        const slPrice = isBuy ? entryPrice * (1 - slPctVal) : entryPrice * (1 + slPctVal);
        const tpPrice = isBuy ? entryPrice * (1 + tpPctVal) : entryPrice * (1 - tpPctVal);
        const roundedSl = roundToTickSize(slPrice, coin);
        const roundedTp = roundToTickSize(tpPrice, coin);
        console.log(`[scanAndTrade] SL/TP: entry=$${entryPrice}, slRaw=$${slPrice}, slRounded=$${roundedSl}, tpRaw=$${tpPrice}, tpRounded=$${roundedTp}, size=${filledSz ?? args.orderSize}`);
        // Use the dynamic order size (not the fallback args.orderSize which may be wrong)
        const slTpSize = orderSize;
        console.log(`[scanAndTrade] SL/TP size: ${slTpSize} (filledSz=${filledSz}, args.orderSize=${args.orderSize})`);

        await hlExchangeRequest({
          type: "order",
          orders: [
            { a: orderAssetId, b: !isBuy, p: roundedSl.toString(), s: slTpSize, r: true,
              t: { trigger: { isMarket: true, triggerPx: roundedSl.toString(), tpsl: "sl" } } },
            { a: orderAssetId, b: !isBuy, p: roundedTp.toString(), s: slTpSize, r: true,
              t: { trigger: { isMarket: true, triggerPx: roundedTp.toString(), tpsl: "tp" } } },
          ],
          grouping: "na",
        });
      }

      return {
        action: "trade" as const,
        reason: `${coin} ${latestSignal.type} signal executed — ${latestSignal.reason}`,
        newSignal: latestSignal,
        order: {
          ordId: String(oid),
          sCode: (result as any)?.status === "ok" ? "0" : "-1",
          sMsg: `Filled: ${filledSz} @ $${filledPrice} · SL @ $${roundToTickSize(entryPrice * (1 - (isBuy ? 0.003 : -0.003)), coin)} · TP @ $${roundToTickSize(entryPrice * (1 + (isBuy ? 0.012 : -0.012)), coin)}`,
        },
        currentPrice: klines15m[klines15m.length - 1].close,
        signals: signals.slice(-5),
      };
    } catch (err: any) {
      return {
        action: "error" as const,
        reason: `Order failed: ${err.message}`,
        newSignal: latestSignal,
        currentPrice: klines15m[klines15m.length - 1].close,
        signals: signals.slice(-5),
      };
    }
  },
});
