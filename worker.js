/**
 * NSE / BSE Equity Scanner & News Alert Worker
 * Ready to deploy as worker.js or index.js on Cloudflare Workers
 *
 * Required Bindings in wrangler.toml:
 *   [[kv_namespaces]]
 *   binding = "MARKET_KV"
 *   id = "YOUR_KV_NAMESPACE_ID"
 *
 * Required Secrets (set via `wrangler secret put`):
 *   TELEGRAM_BOT_TOKEN
 *   TELEGRAM_CHAT_ID
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Add NSE/BSE market holidays (YYYY-MM-DD in IST)
const MARKET_HOLIDAYS = new Set([
  "2027-01-26", // Republic Day
  "2027-03-26", // Good Friday
  "2027-08-15", // Independence Day
  "2027-10-02", // Gandhi Jayanti
  "2027-12-25"  // Christmas
]);

function getISTDate(date = new Date()) {
  return new Date(date.getTime() + IST_OFFSET_MS);
}

function formatISTDateString(istDate) {
  return istDate.toISOString().split("T")[0];
}

function isMarketOpen(now = new Date()) {
  const ist = getISTDate(now);
  const day = ist.getUTCDay(); // 0 = Sun, 6 = Sat
  if (day === 0 || day === 6) return false;

  const dateStr = formatISTDateString(ist);
  if (MARKET_HOLIDAYS.has(dateStr)) return false;

  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const marketStart = 9 * 60 + 15; // 09:15 IST
  const marketEnd = 15 * 60 + 30;  // 15:30 IST
  return minutes >= marketStart && minutes <= marketEnd;
}

function classifyNewsSentiment(headline) {
  const text = headline.toLowerCase();
  const goodKeywords = [
    "order win", "bags order", "awarded", "profit jumps", "net profit up",
    "dividend", "bonus", "stock split", "buyback", "approval", "usfda",
    "partnership", "acquisition", "expansion", "record high", "surge"
  ];
  const badKeywords = [
    "loss", "net profit down", "penalty", "fine", "fraud", "raid",
    "sebi", "default", "downgrade", "resigns", "shutdown", "fire",
    "probe", "investigation", "slump", "plunge"
  ];

  if (goodKeywords.some((k) => text.includes(k))) return "GOOD";
  if (badKeywords.some((k) => text.includes(k))) return "BAD";
  return "NEUTRAL";
}

function passesThreeGateCheck(stock) {
  const { price, pctChange, dayHigh } = stock;
  if (!price || !dayHigh || dayHigh <= 0) return false;

  // Gate 1: Minimum price Rs 50+
  if (price < 50) return false;

  // Gate 2: Daily gain between 0.0% and +3.0%
  if (pctChange < 0.0 || pctChange > 3.0) return false;

  // Gate 3: At least -5.0% drop from today's intraday high
  const dropFromHighPct = ((price - dayHigh) / dayHigh) * 100;
  if (dropFromHighPct > -5.0) return false;

  return true;
}

async function shouldSendAlert(env, symbol, currentGainPct, todayStr) {
  if (!env.MARKET_KV) return true;
  const key = `alert:${todayStr}:${symbol}`;
  const prevRaw = await env.MARKET_KV.get(key);

  if (!prevRaw) {
    await env.MARKET_KV.put(key, JSON.stringify({ gain: currentGainPct, ts: Date.now() }), {
      expirationTtl: 86400
    });
    return true;
  }

  const prev = JSON.parse(prevRaw);
  // Step-up rule: re-alert only if gain increases by +0.50% or more
  if (currentGainPct - prev.gain >= 0.5) {
    await env.MARKET_KV.put(key, JSON.stringify({ gain: currentGainPct, ts: Date.now() }), {
      expirationTtl: 86400
    });
    return true;
  }

  return false;
}

async function sendTelegramMessage(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    })
  });
}

async function fetchUniverseSymbols() {
  // Replace with your NSE EQUITY_L.csv / KV cached symbol list loader
  return [];
}

async function fetchStockQuote(symbol) {
  // Replace with your NSE/BSE quote endpoint fetch logic
  return null;
}

async function fetchLatestNews(symbol, companyName) {
  // Replace with your Google News RSS / BSE announcements fetcher
  return [];
}

async function runScannerCycle(env) {
  const ist = getISTDate();
  const todayStr = formatISTDateString(ist);

  if (!isMarketOpen()) {
    return { status: "skipped", reason: "Market closed or holiday", date: todayStr };
  }

  const symbols = await fetchUniverseSymbols();
  const batchSize = 40;
  const cursorKey = `cursor:${todayStr}`;
  const cursor = parseInt((await env.MARKET_KV?.get(cursorKey)) || "0", 10);
  const batch = symbols.slice(cursor, cursor + batchSize);
  const nextCursor = cursor + batchSize >= symbols.length ? 0 : cursor + batchSize;

  if (env.MARKET_KV) {
    await env.MARKET_KV.put(cursorKey, String(nextCursor), { expirationTtl: 86400 });
  }

  let alertsSent = 0;

  for (const item of batch) {
    const quote = await fetchStockQuote(item.symbol);
    if (!quote || !passesThreeGateCheck(quote)) continue;

    const okToSend = await shouldSendAlert(env, item.symbol, quote.pctChange, todayStr);
    if (!okToSend) continue;

    const newsItems = await fetchLatestNews(item.symbol, item.name);
    let badge = "⚪ NO NEWS";
    let newsLine = "No recent headlines found.";

    if (newsItems.length > 0) {
      const top = newsItems[0];
      const sentiment = classifyNewsSentiment(top.title);
      badge = sentiment === "GOOD" ? "🟢 GOOD NEWS" : sentiment === "BAD" ? "🔴 BAD NEWS" : "🟡 NEWS";
      newsLine = `<a href="${top.link}">${top.title}</a>`;
    }

    const dropPct = (((quote.price - quote.dayHigh) / quote.dayHigh) * 100).toFixed(2);
    const message = [
      `<b>${item.symbol}</b> | ${badge}`,
      `Price: ₹${quote.price.toFixed(2)} (+${quote.pctChange.toFixed(2)}%)`,
      `Day High: ₹${quote.dayHigh.toFixed(2)} (${dropPct}% from high)`,
      `News: ${newsLine}`
    ].join("\n");

    await sendTelegramMessage(env, message);
    alertsSent++;
  }

  return { status: "ok", scanned: batch.length, nextCursor, alertsSent };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScannerCycle(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        marketOpen: isMarketOpen(),
        istTime: getISTDate().toISOString()
      });
    }

    if (url.pathname === "/scan") {
      const result = await runScannerCycle(env);
      return Response.json(result);
    }

    if (request.method === "POST" && url.pathname === "/telegram-webhook") {
      const update = await request.json();
      const text = update?.message?.text?.trim() || "";

      if (text === "/status") {
        await sendTelegramMessage(
          env,
          `Scanner Active | Market Open: <b>${isMarketOpen() ? "YES" : "NO"}</b>`
        );
      } else if (text.startsWith("/check ")) {
        const sym = text.replace("/check ", "").trim().toUpperCase();
        await sendTelegramMessage(env, `Checking symbol: <b>${sym}</b>...`);
      }

      return new Response("OK");
    }

    return new Response("Cloudflare Worker Stock Scanner Running", { status: 200 });
  }
};
