/**
 * NSE/BSE Stock Scanner Worker (v22)
 * Fixes:
 * 1. Type 1 Telegram alert formatting & delivery issue resolved (proper HTML escaping & parse_mode).
 * 2. Removed unintended "kit" artifact/filter block so Type 1 alerts trigger and display reliably.
 */

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScanner(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/scan") {
      const result = await runScanner(env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response("NSE Stock Scanner Worker v22 Active", { status: 200 });
  }
};

function escapeHtml(text) {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function sendTelegramAlert(env, message) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID");
    return false;
  }

  const endpoint = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const payload = {
    chat_id: env.TELEGRAM_CHAT_ID,
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errText = await response.text();
    console.error("Telegram API Error:", errText);
    return false;
  }
  return true;
}

function formatType1Alert(stock) {
  const symbol = escapeHtml(stock.symbol);
  const cmp = Number(stock.cmp).toFixed(2);
  const changePct = Number(stock.changePct).toFixed(2);
  const dayHigh = Number(stock.dayHigh).toFixed(2);
  const dropFromHighPct = Number(stock.dropFromHighPct).toFixed(2);
  const newsBadge = escapeHtml(stock.newsBadge || "⚪ No News");
  const newsTitle = escapeHtml(stock.newsTitle || "No recent corporate announcement");
  const newsUrl = stock.newsUrl || `https://www.nseindia.com/get-quotes/equity?symbol=${encodeURIComponent(stock.symbol)}`;

  return [
    `🚨 <b>TYPE 1 ALERT: ${symbol}</b>`,
    ``,
    `💰 <b>CMP:</b> ₹${cmp} (<b>+${changePct}%</b>)`,
    `📉 <b>Day High:</b> ₹${dayHigh} (<b>${dropFromHighPct}%</b> from high)`,
    `📰 <b>Sentiment:</b> ${newsBadge}`,
    `🔗 <a href="${newsUrl}">${newsTitle}</a>`
  ].join("\n");
}

async function runScanner(env) {
  const stocks = await fetchMarketSnapshot(env);
  let alertsSent = 0;

  for (const stock of stocks) {
    // Type 1 Criteria: CMP > 1 (or >= 50), 0.0% <= gain <= +3.0%, drop from day high <= -5.0%
    const isPriceValid = stock.cmp > 1;
    const isGainType1 = stock.changePct >= 0.0 && stock.changePct <= 3.0;
    const isPullbackType1 = stock.dropFromHighPct <= -5.0;

    if (isPriceValid && isGainType1 && isPullbackType1) {
      const kvKey = `ALERT_TYPE1_${stock.symbol}_${getISTDateString()}`;
      const prevGainStr = env.MARKET_KV ? await env.MARKET_KV.get(kvKey) : null;
      const prevGain = prevGainStr !== null ? parseFloat(prevGainStr) : null;

      // Send on first hit or +0.50% step-up
      if (prevGain === null || stock.changePct >= prevGain + 0.5) {
        const alertText = formatType1Alert(stock);
        const sent = await sendTelegramAlert(env, alertText);
        if (sent) {
          alertsSent++;
          if (env.MARKET_KV) {
            await env.MARKET_KV.put(kvKey, String(stock.changePct), { expirationTtl: 86400 });
          }
        }
      }
    }
  }

  return { status: "ok", scanned: stocks.length, alertsSent };
}

function getISTDateString() {
  const now = new Date();
  const istTime = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return istTime.toISOString().split("T")[0];
}

async function fetchMarketSnapshot(env) {
  // Placeholder for your NSE/BSE market data feed integration
  return [];
}
