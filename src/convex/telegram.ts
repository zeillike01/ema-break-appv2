/**
 * Telegram alert helper — sends trade notifications via Telegram Bot API.
 *
 * Setup:
 * 1. Create a bot via @BotFather on Telegram
 * 2. Get the bot token from BotFather
 * 3. Send a message to your bot, then visit:
 *    https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates
 *    to find your chat_id
 * 4. Add these env vars in Convex:
 *    - TELEGRAM_BOT_TOKEN
 *    - TELEGRAM_CHAT_ID
 */

const TELEGRAM_API = "https://api.telegram.org/bot";

export async function sendTelegramMessage(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    console.log("[telegram] Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID — skipping alert");
    return false;
  }

  try {
    const res = await fetch(`${TELEGRAM_API}${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });

    const data = await res.json();
    if (!data.ok) {
      console.error("[telegram] Send failed:", data.description);
      return false;
    }
    return true;
  } catch (err: any) {
    console.error("[telegram] Error:", err.message);
    return false;
  }
}

// ── Pre-built message formats ─────────────────────────────────

export function formatTradeAlert(
  action: "OPENED" | "CLOSED",
  pair: string,
  direction: "LONG" | "SHORT",
  price: number,
  extra?: { sl?: number; tp?: number; pnl?: string; leverage?: number; size?: string },
): string {
  const emoji = action === "OPENED"
    ? (direction === "LONG" ? "🟢" : "🔴")
    : (extra?.pnl?.startsWith("+") ? "💰" : "🛑");

  const dirEmoji = direction === "LONG" ? "📈" : "📉";

  let msg = `${emoji} <b>${action}</b> ${dirEmoji} <b>${pair} ${direction}</b>\n`;
  msg += `💰 Price: $${price.toFixed(2)}\n`;

  if (extra?.leverage) msg += `⚡ Leverage: ${extra.leverage}x\n`;
  if (extra?.size) msg += `📦 Size: ${extra.size}\n`;
  if (extra?.sl) msg += `🛑 SL: $${extra.sl.toFixed(2)}\n`;
  if (extra?.tp) msg += `🎯 TP: $${extra.tp.toFixed(2)}\n`;
  if (extra?.pnl) msg += `📊 PnL: ${extra.pnl}\n`;

  msg += `🕐 ${new Date().toISOString().slice(11, 19)} UTC`;

  return msg;
}

export function formatSignalAlert(
  pair: string,
  direction: "LONG" | "SHORT",
  price: number,
  reason: string,
): string {
  const emoji = direction === "LONG" ? "🟢" : "🔴";
  const dirEmoji = direction === "LONG" ? "📈" : "📉";

  let msg = `${emoji} <b>SIGNAL</b> ${dirEmoji} <b>${pair} ${direction}</b>\n`;
  msg += `💰 Price: $${price.toFixed(2)}\n`;
  msg += `📝 ${reason}\n`;
  msg += `🕐 ${new Date().toISOString().slice(11, 19)} UTC`;

  return msg;
}

export function formatScanSummary(results: Array<{ pair: string; action: string }>): string {
  const trades = results.filter((r) => r.action === "trade");
  const waits = results.filter((r) => r.action === "wait");

  let msg = `🤖 <b>Scan Complete</b>\n`;
  msg += `📊 ${results.length} pairs scanned\n`;

  if (trades.length > 0) {
    msg += `\n✅ <b>Trades:</b>\n`;
    for (const t of trades) {
      msg += `  • ${t.pair}\n`;
    }
  }

  if (waits.length > 0) {
    msg += `\n⏳ <b>Waiting:</b> ${waits.map((w) => w.pair).join(", ")}\n`;
  }

  msg += `🕐 ${new Date().toISOString().slice(11, 19)} UTC`;

  return msg;
}
