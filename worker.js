// Cloudflare Worker: Sequential NSE EQ Scanner for Stocks Down >= 90% from Peak + Unblocked Market News Check (Good / Bad / Catalyst)
// Bindings required:
//   KV Namespace: MARKET_KV
//   Secrets / Env Vars: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID

const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;

// Batch size per cron invocation (25 stocks/min -> ~2,500 stocks scanned sequentially in ~100 minutes)
const BATCH_SIZE = 25;
// Minimum drawdown threshold: -90% or lower (<= -90.0%)
const MIN_DRAWDOWN_PCT = -90.0;

function getIstDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

function getTelegramConfig(env) {
  const token = env.TELEGRAM_BOT_TOKEN ? String(env.TELEGRAM_BOT_TOKEN).trim() : "";
  const chatIds = env.TELEGRAM_CHAT_ID
    ? String(env.TELEGRAM_CHAT_ID)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : [];
  return { token, chatIds };
}

function normalizeCompanyName(raw) {
  return (raw || "")
    .toLowerCase()
    .replace(/\(\d{6}\)/g, " ")
    .replace(/\b(limited|ltd|private|pvt|india|the|and|&)\b/g, " ")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function parseCsvLine(line) {
  const cols = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

// Fetch & cache all active NSE EQ-series stocks once per day
async function getNseEqMasterList(env, todayStr) {
  const kvKey = `nse_eq_symbols_${todayStr}`;
  const cached = await env.MARKET_KV.get(kvKey);
  if (cached) {
    return JSON.parse(cached);
  }

  const resp = await fetch(`${NSE_EQUITY_CSV_URL}?_t=${Date.now()}`, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "text/csv,text/plain,*/*",
      Referer: "https://www.nseindia.com/",
    },
  });

  if (!resp.ok) {
    throw new Error(`Failed to fetch NSE EQUITY_L.csv: HTTP ${resp.status}`);
  }

  const csvText = await resp.text();
  const lines = csvText.split(/\r?\n/).filter(Boolean);
  const headers = parseCsvLine(lines[0]).map((h) => h.toUpperCase());

  const symIdx = headers.findIndex((h) => h === "SYMBOL");
  const nameIdx = headers.findIndex((h) => h.includes("NAME OF COMPANY"));
  const seriesIdx = headers.findIndex((h) => h === "SERIES");

  const eqStocks = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const symbol = (cols[symIdx >= 0 ? symIdx : 0] || "").trim().toUpperCase();
    const name = (cols[nameIdx >= 0 ? nameIdx : 1] || "").trim();
    const series = (cols[seriesIdx >= 0 ? seriesIdx : 2] || "").trim().toUpperCase();

    if (symbol && series === "EQ") {
      eqStocks.push({
        symbol,
        name,
        normName: normalizeCompanyName(name),
      });
    }
  }

  await env.MARKET_KV.put(kvKey, JSON.stringify(eqStocks), { expirationTtl: 172800 });
  return eqStocks;
}

// Fetch All-Time High (max range monthly/weekly peak) & Current Price via Yahoo Finance Chart API
async function fetchStockDrawdown(symbol) {
  const yahooSymbol = `${encodeURIComponent(symbol)}.NS`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${yahooSymbol}?range=max&interval=1mo`;

  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
    });

    if (!resp.ok) return null;
    const data = await resp.json();
    const result = data?.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta || {};
    const currentPrice = Number(meta.regularMarketPrice);
    if (!currentPrice || currentPrice <= 0) return null;

    const quote = result.indicators?.quote?.[0] || {};
    const highs = (quote.high || []).filter((v) => typeof v === "number" && v > 0);
    const fiftyTwoWeekHigh = Number(meta.fiftyTwoWeekHigh) || 0;

    let allTimeHigh = Math.max(currentPrice, fiftyTwoWeekHigh, ...(highs.length ? highs : [0]));
    if (!allTimeHigh || allTimeHigh <= 0) return null;

    const drawdownPct = ((currentPrice - allTimeHigh) / allTimeHigh) * 100;

    return {
      symbol,
      currentPrice: Number(currentPrice.toFixed(2)),
      allTimeHigh: Number(allTimeHigh.toFixed(2)),
      drawdownPct: Number(drawdownPct.toFixed(2)),
      dayChangePct: meta.chartPreviousClose
        ? Number((((currentPrice - meta.chartPreviousClose) / meta.chartPreviousClose) * 100).toFixed(2))
        : 0,
    };
  } catch (e) {
    return null;
  }
}

function decodeXmlEntities(str) {
  return (str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block, tagName) {
  const regex = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = block.match(regex);
  return match ? decodeXmlEntities(match[1]) : "";
}

function extractLink(block) {
  const tagLink = extractTag(block, "link");
  if (tagLink) return tagLink;
  const hrefMatch = block.match(/<link[^>]+href=["']([^"']+)["']/i);
  return hrefMatch ? decodeXmlEntities(hrefMatch[1]) : "";
}

// Classify ANY matched news without blocking anything -> returns Good News, Bad News, or Neutral/Catalyst News
function classifySentimentUnblocked(title, description = "") {
  const text = `${title} ${description}`.toLowerCase();

  const badSignals = [
    "loss",
    "net loss",
    "loss widens",
    "decline",
    "drop",
    "slump",
    "fall",
    "downgrade",
    "negative",
    "default",
    "nclt",
    "insolvency",
    "cirp",
    "liquidation",
    "fraud",
    "penalty",
    "fine",
    "sebi order",
    "show cause",
    "suspension",
    "suspended",
    "disposal",
    "sale of shares",
    "sold",
    "pledge",
    "asm",
    "gsm",
    "surveillance",
    "strike",
    "shutdown",
    "termination",
    "cancellation",
    "debt",
  ];

  const goodSignals = [
    "profit",
    "net profit",
    "surge",
    "jump",
    "rally",
    "gain",
    "upgrade",
    "positive",
    "dividend",
    "bonus",
    "split",
    "buyback",
    "order",
    "contract",
    "award",
    "loa",
    "capex",
    "capacity",
    "commissioning",
    "commercial production",
    "usfda",
    "approval",
    "launch",
    "acquisition",
    "amalgamation",
    "merger",
    "fundraising",
    "investment",
    "release of pledge",
    "purchase",
    "sanction",
  ];

  const isBad = badSignals.some((sig) => text.includes(sig));
  const isGood = goodSignals.some((sig) => text.includes(sig));

  if (isBad && !isGood) return "🔴 BAD NEWS";
  if (isGood && !isBad) return "🟢 GOOD NEWS";
  if (isBad && isGood) return "🔴 BAD NEWS (Mixed/Risk)";
  return "🟡 MARKET NEWS";
}

async function fetchXmlFeed(url, sourceLabel, referer) {
  try {
    const sep = url.includes("?") ? "&" : "?";
    const resp = await fetch(`${url}${sep}_t=${Date.now()}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/xml, text/xml, application/rss+xml, */*",
        ...(referer ? { Referer: referer } : {}),
      },
    });
    if (!resp.ok) return [];
    const rawText = await resp.text();
    const blocks =
      rawText.match(/<item\b[\s\S]*?<\/item>/gi) ||
      rawText.match(/<entry\b[\s\S]*?<\/entry>/gi) ||
      [];

    return blocks.map((block) => ({
      source: sourceLabel,
      title: extractTag(block, "title"),
      link: extractLink(block),
      description: extractTag(block, "description") || extractTag(block, "summary"),
      pubDate: extractTag(block, "pubDate") || extractTag(block, "updated"),
    }));
  } catch (e) {
    return [];
  }
}

// Fetch live BSE + NSE corporate feeds AND Google News RSS for the specific stock (NO news blocked)
async function checkStockMarketNews(stock, exchangeFeedItems) {
  const matches = [];
  const seenTitles = new Set();

  // 1. Check live BSE & NSE official corporate announcements first
  for (const item of exchangeFeedItems) {
    const titleUpper = item.title.toUpperCase();
    const normTitle = normalizeCompanyName(item.title);
    const symbolRegex = new RegExp(`\\b${stock.symbol}\\b`, "i");

    if (
      symbolRegex.test(titleUpper) ||
      (stock.normName.length >= 5 && normTitle.includes(stock.normName))
    ) {
      if (!seenTitles.has(item.title)) {
        seenTitles.add(item.title);
        matches.push({
          source: item.source,
          sentiment: classifySentimentUnblocked(item.title, item.description),
          title: item.title,
          pubDate: item.pubDate,
          link: item.link,
        });
      }
    }
  }

  // 2. Also check Google News India RSS for latest market news on this stock (unblocked)
  try {
    const query = encodeURIComponent(`"${stock.name}" OR "${stock.symbol}" share price news`);
    const gnewsUrl = `https://news.google.com/rss/search?q=${query}&hl=en-IN&gl=IN&ceid=IN:en`;
    const gnewsItems = await fetchXmlFeed(gnewsUrl, "MARKET-NEWS", null);

    for (const item of gnewsItems.slice(0, 3)) {
      if (!seenTitles.has(item.title)) {
        seenTitles.add(item.title);
        matches.push({
          source: "MARKET-NEWS",
          sentiment: classifySentimentUnblocked(item.title, item.description),
          title: item.title,
          pubDate: item.pubDate,
          link: item.link,
        });
      }
    }
  } catch (e) {
    // Ignore secondary news fetch errors
  }

  return matches.slice(0, 4);
}

async function sendTelegramAlert(token, chatIds, text) {
  let sentCount = 0;
  const tgUrl = new URL(`/bot${token}/sendMessage`, "https://api.telegram.org").href;

  for (const chatId of chatIds) {
    const resp = await fetch(tgUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    if (resp.ok) sentCount++;
  }
  return sentCount;
}

async function runSequentialScan(env, { customBatchSize = BATCH_SIZE } = {}) {
  const istNow = getIstDate();
  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);

  const { token, chatIds } = getTelegramConfig(env);
  const eqStocks = await getNseEqMasterList(env, todayStr);

  // Read sequential cursor
  const cursorKey = "drawdown90_cursor_idx";
  const rawCursor = await env.MARKET_KV.get(cursorKey);
  let startIdx = rawCursor ? parseInt(rawCursor, 10) : 0;
  if (isNaN(startIdx) || startIdx >= eqStocks.length) {
    startIdx = 0;
  }

  const endIdx = Math.min(startIdx + customBatchSize, eqStocks.length);
  const batch = eqStocks.slice(startIdx, endIdx);
  const nextIdx = endIdx >= eqStocks.length ? 0 : endIdx;

  // Save updated cursor immediately
  await env.MARKET_KV.put(cursorKey, String(nextIdx));

  // Load today's already-alerted hits so we don't spam duplicates on every cycle
  const hitsKey = `drawdown90_hits_${todayStr}`;
  const savedHitsRaw = await env.MARKET_KV.get(hitsKey);
  const savedHits = savedHitsRaw ? JSON.parse(savedHitsRaw) : [];
  const alertedSymbols = new Set(savedHits.map((h) => h.symbol));

  // Fetch price data for the current batch in parallel
  const priceResults = await Promise.all(batch.map((s) => fetchStockDrawdown(s.symbol)));

  const matchedStocks = [];
  for (let i = 0; i < batch.length; i++) {
    const quote = priceResults[i];
    if (quote && quote.drawdownPct <= MIN_DRAWDOWN_PCT) {
      matchedStocks.push({ ...batch[i], ...quote });
    }
  }

  let exchangeFeeds = [];
  if (matchedStocks.length > 0) {
    const [bseItems, nseItems] = await Promise.all([
      fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/"),
      fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/"),
    ]);
    exchangeFeeds = [...bseItems, ...nseItems];
  }

  let alertsSent = 0;
  let hitsUpdated = false;

  for (const hit of matchedStocks) {
    const newsList = await checkStockMarketNews(hit, exchangeFeeds);
    const primarySentiment = newsList.length > 0 ? newsList[0].sentiment : "⚪ NO RECENT NEWS";

    const record = {
      symbol: hit.symbol,
      name: hit.name,
      currentPrice: hit.currentPrice,
      allTimeHigh: hit.allTimeHigh,
      drawdownPct: hit.drawdownPct,
      dayChangePct: hit.dayChangePct,
      primarySentiment,
      news: newsList,
      timeIST: timeStrIST,
    };

    if (!alertedSymbols.has(hit.symbol)) {
      alertedSymbols.add(hit.symbol);
      savedHits.push(record);
      hitsUpdated = true;

      if (token && chatIds.length > 0) {
        let newsSection = "📰 <b>Latest News:</b> No fresh headlines found today.
";
        if (newsList.length > 0) {
          newsSection =
            "📰 <b>Latest Market & Exchange News (Unblocked):</b>
" +
            newsList
              .map(
                (n) =>
                  `• <b>${n.sentiment}</b> [${n.source}]: ${n.title}` +
                  (n.link ? ` (<a href="${n.link}">Link</a>)` : "")
              )
              .join("
") +
            "
";
        }

        const msg =
          `📉 <b>NSE -90%+ DRAWDOWN HIT | ${primarySentiment}</b>
` +
          `🏢 <b>${hit.name} (${hit.symbol})</b>
` +
          `💰 <b>CMP:</b> ₹${hit.currentPrice} (${hit.dayChangePct >= 0 ? "+" : ""}${hit.dayChangePct}%)
` +
          `🏔 <b>All-Time High:</b> ₹${hit.allTimeHigh}
` +
          `🔻 <b>Fall from Peak:</b> <b>${hit.drawdownPct}%</b>

` +
          newsSection;

        const delivered = await sendTelegramAlert(token, chatIds, msg);
        if (delivered > 0) alertsSent++;
      }
    }
  }

  if (hitsUpdated) {
    await env.MARKET_KV.put(hitsKey, JSON.stringify(savedHits), { expirationTtl: 172800 });
  }

  return {
    status: "ok",
    dateIST: todayStr,
    timeIST: timeStrIST,
    totalNseEqStocks: eqStocks.length,
    scannedRange: `${startIdx} to ${endIdx - 1}`,
    nextCursorIndex: nextIdx,
    batchMatchesBelowMinus90Pct: matchedStocks.map((m) => ({
      symbol: m.symbol,
      currentPrice: m.currentPrice,
      allTimeHigh: m.allTimeHigh,
      drawdownPct: m.drawdownPct,
    })),
    newAlertsSent: alertsSent,
    totalHitsRecordedToday: savedHits.length,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSequentialScan(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const istNow = getIstDate();
    const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");

    if (url.pathname === "/run") {
      const batchParam = parseInt(url.searchParams.get("batch") || String(BATCH_SIZE), 10);
      const result = await runSequentialScan(env, {
        customBatchSize: Math.min(Math.max(batchParam, 1), 40),
      });
      return Response.json(result);
    }

    if (url.pathname === "/hits") {
      const savedHitsRaw = await env.MARKET_KV.get(`drawdown90_hits_${todayStr}`);
      const hits = savedHitsRaw ? JSON.parse(savedHitsRaw) : [];
      return Response.json({
        dateIST: todayStr,
        totalHitsBelowMinus90Pct: hits.length,
        hits,
      });
    }

    if (url.pathname === "/check") {
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (!symbol) {
        return Response.json({ error: "Provide ?symbol=YESBANK" }, { status: 400 });
      }
      const [quote, bseItems, nseItems] = await Promise.all([
        fetchStockDrawdown(symbol),
        fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/"),
        fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/"),
      ]);
      if (!quote) {
        return Response.json({ error: `Could not fetch price data for ${symbol}` }, { status: 404 });
      }
      const news = await checkStockMarketNews(
        { symbol, name: symbol, normName: normalizeCompanyName(symbol) },
        [...bseItems, ...nseItems]
      );
      return Response.json({
        ...quote,
        isBelowMinus90Pct: quote.drawdownPct <= MIN_DRAWDOWN_PCT,
        newsCount: news.length,
        news,
      });
    }

    if (url.pathname === "/reset") {
      await env.MARKET_KV.put("drawdown90_cursor_idx", "0");
      return Response.json({ status: "cursor_reset_to_0" });
    }

    return new Response(
      `NSE -90%+ Drawdown & Unblocked Market News Worker
Endpoints:
  /run?batch=25  -> Scan next batch sequentially
  /hits          -> View all stocks found <= -90% today with Good/Bad news
  /check?symbol=YESBANK -> Check single stock drawdown + unblocked news
  /reset         -> Reset sequential scan cursor to 0`,
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
