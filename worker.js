const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;
const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const NSE_GNEWS_RSS_URL = new URL(
  "/rss/search?q=site:nseindia.com+corporate+announcements+OR+financial+results+OR+dividend&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com"
).href;

// Strict 3-Gate Sequential Scanner Configuration
// Gate 1: Drawdown <= -90.0% from All-Time High
// Gate 2: Current Market Price (CMP) > ₹50.0
// Gate 3: Unblocked Market & Exchange News Check (🟢 GOOD NEWS / 🔴 BAD NEWS / 🟡 MARKET NEWS / ⚪ NO NEWS)
const MIN_DRAWDOWN_PCT = -90.0;
const MIN_CURRENT_PRICE = 50.0;
const BATCH_SIZE = 25;
const MAX_MATCHES_PER_RUN = 8;

const BLOCKED_SCRIPS = [
  "533400",
  "FCONSUMER",
  "FUTURE CONSUMER",
  "DYNAMIC",
  "DYNAMIC SERVICES",
  "544846",
  "534673",
];

function getKv(env) {
  return env.NEWS_KV || env.MARKET_KV;
}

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

function escapeHtml(str) {
  return (str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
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

// Fetch & cache NSE EQUITY_L.csv once per day with permanent KV backup fallback
async function getActiveEqMasterList(kv, todayStr) {
  const kvKey = `nse_eq_master_full_${todayStr}`;
  const backupKey = "nse_eq_master_full_latest";

  const cachedRaw = await kv.get(kvKey);
  if (cachedRaw) {
    const parsed = JSON.parse(cachedRaw);
    return {
      loaded: true,
      fromCache: true,
      eqCount: parsed.eqStocks.length,
      eqStocks: parsed.eqStocks,
    };
  }

  try {
    const resp = await fetch(`${NSE_EQUITY_CSV_URL}?_t=${Date.now()}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/csv,text/plain,*/*",
        Referer: "https://www.nseindia.com/",
      },
    });

    if (resp.ok) {
      const csvText = await resp.text();
      const lines = csvText.split(/\r?\n/).filter(Boolean);
      if (lines.length >= 10) {
        const headers = parseCsvLine(lines[0]).map((h) => h.toUpperCase());
        const symIdx = headers.findIndex((h) => h === "SYMBOL");
        const nameIdx = headers.findIndex((h) => h.includes("NAME OF COMPANY"));
        const seriesIdx = headers.findIndex((h) => h === "SERIES");

        const eqStocks = [];

        for (let i = 1; i < lines.length; i++) {
          const cols = parseCsvLine(lines[i]);
          const symbol = (cols[symIdx >= 0 ? symIdx : 0] || "").trim().toUpperCase();
          const compName = (cols[nameIdx >= 0 ? nameIdx : 1] || "").trim();
          const series = (cols[seriesIdx >= 0 ? seriesIdx : 2] || "").trim().toUpperCase();
          const norm = normalizeCompanyName(compName);
          if (!symbol || !norm) continue;

          if (series === "EQ" && !BLOCKED_SCRIPS.includes(symbol)) {
            eqStocks.push({ symbol, name: compName, normName: norm });
          }
        }

        const payload = JSON.stringify({ eqStocks });
        await Promise.all([
          kv.put(kvKey, payload, { expirationTtl: 172800 }),
          kv.put(backupKey, payload),
        ]);

        return {
          loaded: true,
          fromCache: false,
          eqCount: eqStocks.length,
          eqStocks,
        };
      }
    }
  } catch (e) {
    // Fall back to backupKey below
  }

  const backupRaw = await kv.get(backupKey);
  if (backupRaw) {
    const parsed = JSON.parse(backupRaw);
    return {
      loaded: true,
      fromCache: true,
      fromBackup: true,
      eqCount: parsed.eqStocks.length,
      eqStocks: parsed.eqStocks,
    };
  }

  return {
    loaded: false,
    fromCache: false,
    eqCount: 0,
    eqStocks: [],
  };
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

// Unblocked sentiment classifier for stocks that passed Gate 1 & Gate 2
function classifyUnblockedMarketNews(title, description) {
  const text = `${title} ${description}`.toLowerCase();

  const badSignals = [
    "loss",
    "net loss",
    "decline",
    "fall",
    "falls",
    "slump",
    "plunge",
    "crash",
    "downgrade",
    "default",
    "insolvency",
    "nclt",
    "cirp",
    "fraud",
    "penalty",
    "fine",
    "sebi",
    "show cause",
    "suspension",
    "suspended",
    "asm",
    "gsm",
    "surveillance",
    "lower circuit",
    "debt",
    "pledge",
    "sale of shares",
    "sold",
    "resign",
    "resignation",
    "shutdown",
    "termination",
    "cancel",
    "investigation",
  ];

  const goodSignals = [
    "profit",
    "net profit",
    "surge",
    "rally",
    "jump",
    "gain",
    "upper circuit",
    "upgrade",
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
    "usfda",
    "approval",
    "launch",
    "acquisition",
    "stake",
    "fundraise",
    "funding",
    "investment",
    "partnership",
    "turnaround",
    "debt free",
    "debt reduction",
  ];

  const isBad = badSignals.some((sig) => text.includes(sig));
  const isGood = goodSignals.some((sig) => text.includes(sig));

  if (isBad && !isGood) return "🔴 BAD NEWS";
  if (isGood && !isBad) return "🟢 GOOD NEWS";
  if (isBad && isGood) return "🔴 BAD NEWS";
  return "🟡 MARKET NEWS";
}

async function fetchXmlFeed(url, sourceLabel, referer) {
  try {
    const separator = url.includes("?") ? "&" : "?";
    const resp = await fetch(`${url}${separator}_t=${Date.now()}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/xml, text/xml, application/rss+xml, */*",
        "Accept-Language": "en-US,en;q=0.9",
        ...(referer ? { Referer: referer } : {}),
      },
    });

    const rawText = await resp.text();
    if (!resp.ok) {
      return { source: sourceLabel, ok: false, status: resp.status, items: [] };
    }

    const blocks =
      rawText.match(/<item\b[\s\S]*?<\/item>/gi) ||
      rawText.match(/<entry\b[\s\S]*?<\/entry>/gi) ||
      [];

    const items = blocks.map((block) => {
      const title = extractTag(block, "title");
      const link = extractLink(block);
      const description = extractTag(block, "description") || extractTag(block, "summary");
      const pubDate = extractTag(block, "pubDate") || extractTag(block, "updated");
      return { source: sourceLabel, title, link, description, pubDate };
    });

    return { source: sourceLabel, ok: true, status: resp.status, items };
  } catch (err) {
    return { source: sourceLabel, ok: false, status: 0, items: [] };
  }
}

async function fetchExchangeFeeds() {
  const [bse, nse] = await Promise.all([
    fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/"),
    fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/"),
  ]);

  let nseItems = nse.items;
  if (nseItems.length === 0) {
    const nseFallback = await fetchXmlFeed(NSE_GNEWS_RSS_URL, "NSE-WEB", null);
    nseItems = nseFallback.items;
  }

  const combinedItems = [];
  const seenTitleKeys = new Set();

  for (const item of [...bse.items, ...nseItems]) {
    const normKey = normalizeCompanyName(item.title).slice(0, 35);
    if (normKey && seenTitleKeys.has(normKey)) continue;
    if (normKey) seenTitleKeys.add(normKey);
    combinedItems.push(item);
  }

  return combinedItems;
}

// Fetch historical max + live price from Yahoo Finance for NSE symbol
async function fetchStockDrawdown(symbol, hostIdx = 0) {
  const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
  const host = hosts[hostIdx % hosts.length];
  const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}.NS?range=max&interval=1mo`;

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
    if (!result || !result.meta) return null;

    const currentPrice = Number(result.meta.regularMarketPrice);
    if (!currentPrice || currentPrice <= 0) return null;

    const highs = result.indicators?.quote?.[0]?.high || [];
    let allTimeHigh = Number(result.meta.fiftyTwoWeekHigh) || currentPrice;

    for (const h of highs) {
      if (typeof h === "number" && h > allTimeHigh) {
        allTimeHigh = h;
      }
    }

    if (!allTimeHigh || allTimeHigh <= 0) return null;

    const drawdownPct = Number((((currentPrice - allTimeHigh) / allTimeHigh) * 100).toFixed(2));
    return {
      symbol,
      currentPrice: Number(currentPrice.toFixed(2)),
      allTimeHigh: Number(allTimeHigh.toFixed(2)),
      drawdownPct,
    };
  } catch (e) {
    return null;
  }
}

// Gate 3: Check exchange feeds + Google News RSS without blocking any news
async function checkStockMarketNews(stock, exchangeItems) {
  const matchedNews = [];
  const symRegex = new RegExp(`\\b${stock.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");

  for (const item of exchangeItems) {
    const combined = `${item.title} ${item.description}`;
    const normTitle = normalizeCompanyName(item.title);
    if (symRegex.test(combined) || (stock.normName.length >= 5 && normTitle.includes(stock.normName))) {
      matchedNews.push({
        source: item.source,
        sentiment: classifyUnblockedMarketNews(item.title, item.description),
        title: item.title,
        link: item.link,
        pubDate: item.pubDate,
      });
    }
  }

  if (matchedNews.length < 3) {
    const query = encodeURIComponent(`"${stock.name}" OR "${stock.symbol}" NSE share news`);
    const gnewsUrl = `https://news.google.com/rss/search?q=${query}&hl=en-IN&gl=IN&ceid=IN:en`;
    const gFeed = await fetchXmlFeed(gnewsUrl, "MARKET-NEWS", null);

    for (const item of gFeed.items.slice(0, 4)) {
      const normKey = normalizeCompanyName(item.title).slice(0, 35);
      if (matchedNews.some((m) => normalizeCompanyName(m.title).slice(0, 35) === normKey)) continue;

      matchedNews.push({
        source: "Google News",
        sentiment: classifyUnblockedMarketNews(item.title, item.description),
        title: item.title,
        link: item.link,
        pubDate: item.pubDate,
      });
      if (matchedNews.length >= 3) break;
    }
  }

  if (matchedNews.length === 0) {
    return {
      hasNews: false,
      overallStatus: "⚪ NO NEWS",
      items: [],
    };
  }

  let overallStatus = "🟡 MARKET NEWS";
  if (matchedNews.some((n) => n.sentiment.startsWith("🔴"))) {
    overallStatus = "🔴 BAD NEWS";
  } else if (matchedNews.some((n) => n.sentiment.startsWith("🟢"))) {
    overallStatus = "🟢 GOOD NEWS";
  }

  return {
    hasNews: true,
    overallStatus,
    items: matchedNews.slice(0, 3),
  };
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

// Strict 3-Gate Sequential Scan Pipeline
async function runStrict3GateScan(env, customBatchSize = null) {
  const kv = getKv(env);
  if (!kv) {
    return { status: "error", reason: "Missing KV binding (configure NEWS_KV or MARKET_KV)" };
  }

  const istNow = getIstDate();
  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);
  const { token, chatIds } = getTelegramConfig(env);

  const eqMaster = await getActiveEqMasterList(kv, todayStr);
  if (!eqMaster.loaded || eqMaster.eqStocks.length === 0) {
    return { status: "error", reason: "NSE EQUITY_L.csv not loaded" };
  }

  const cursorKey = "strict3gate_cursor_idx";
  const hitsKey = `strict3gate_hits_${todayStr}`;

  const [cursorRaw, hitsRaw] = await Promise.all([
    kv.get(cursorKey),
    kv.get(hitsKey),
  ]);

  const totalStocks = eqMaster.eqStocks.length;
  let startIdx = Number(cursorRaw) || 0;
  if (startIdx >= totalStocks) startIdx = 0;

  const size = Math.min(35, Math.max(1, Number(customBatchSize) || BATCH_SIZE));
  const endIdx = Math.min(startIdx + size, totalStocks);
  const batch = eqMaster.eqStocks.slice(startIdx, endIdx);

  const savedHits = hitsRaw ? JSON.parse(hitsRaw) : [];
  const alertedSymbolsToday = new Set(savedHits.map((h) => h.symbol));

  // Fetch prices for the batch
  const quotes = await Promise.all(
    batch.map((stock, idx) => fetchStockDrawdown(stock.symbol, idx))
  );

  let failedGate1Count = 0;
  let failedGate2Count = 0;
  const passedGate1And2 = [];

  for (let i = 0; i < batch.length; i++) {
    const q = quotes[i];
    if (!q) continue;

    // Gate 1: Drawdown <= -90.0%
    if (q.drawdownPct > MIN_DRAWDOWN_PCT) {
      failedGate1Count++;
      continue;
    }

    // Gate 2: Current Price > ₹50.0
    if (q.currentPrice <= MIN_CURRENT_PRICE) {
      failedGate2Count++;
      continue;
    }

    passedGate1And2.push({ stock: batch[i], quote: q });
  }

  // Only fetch BSE/NSE feeds if at least 1 new stock passed Gate 1 & Gate 2
  const unalertedMatches = passedGate1And2.filter((m) => !alertedSymbolsToday.has(m.stock.symbol));
  const exchangeItems = unalertedMatches.length > 0 ? await fetchExchangeFeeds() : [];

  let processedCount = 0;
  let alertsSent = 0;
  let hitsUpdated = false;
  let deferredRemaining = false;

  for (const match of unalertedMatches) {
    if (processedCount >= MAX_MATCHES_PER_RUN) {
      deferredRemaining = true;
      break;
    }

    processedCount++;

    // Gate 3: Check unblocked exchange & market news
    const newsResult = await checkStockMarketNews(match.stock, exchangeItems);

    let newsSection = `📰 <b>Gate 3 (News):</b> ⚪ NO NEWS — No recent exchange or market news found.`;
    if (newsResult.hasNews) {
      const lines = newsResult.items.map((n) => {
        const cleanTitle = escapeHtml(n.title);
        const linkPart = n.link ? ` (<a href="${n.link}">Source</a>)` : "";
        return `• ${n.sentiment}: ${cleanTitle}${linkPart}`;
      });
      newsSection = `📰 <b>Gate 3 (News):</b> ${newsResult.overallStatus}\n` + lines.join("\n");
    }

    const msg =
      `📉 <b>NSE 3-GATE MATCH (${match.quote.drawdownPct}%)</b>\n` +
      `🏢 <b>${escapeHtml(match.stock.name)}</b> (<code>${match.stock.symbol}</code>)\n` +
      `✅ <b>Gate 1:</b> ${match.quote.drawdownPct}% (&le; ${MIN_DRAWDOWN_PCT}%)\n` +
      `✅ <b>Gate 2:</b> CMP ₹${match.quote.currentPrice} (&gt; ₹${MIN_CURRENT_PRICE}) | ATH ₹${match.quote.allTimeHigh}\n` +
      `🕒 ${timeStrIST} IST\n\n` +
      newsSection;

    let sent = 0;
    if (token && chatIds.length > 0) {
      sent = await sendTelegramAlert(token, chatIds, msg);
    }

    if (sent > 0 || !token || chatIds.length === 0) {
      alertedSymbolsToday.add(match.stock.symbol);
      savedHits.push({
        symbol: match.stock.symbol,
        name: match.stock.name,
        currentPrice: match.quote.currentPrice,
        allTimeHigh: match.quote.allTimeHigh,
        drawdownPct: match.quote.drawdownPct,
        newsStatus: newsResult.overallStatus,
        news: newsResult.items,
        timeIST: timeStrIST,
      });
      if (sent > 0) alertsSent++;
      hitsUpdated = true;
    }
  }

  const nextIdx = deferredRemaining ? startIdx : (endIdx >= totalStocks ? 0 : endIdx);

  const kvWrites = [kv.put(cursorKey, String(nextIdx))];
  if (hitsUpdated) {
    kvWrites.push(kv.put(hitsKey, JSON.stringify(savedHits), { expirationTtl: 172800 }));
  }
  await Promise.all(kvWrites);

  return {
    status: "executed",
    mode: "STRICT_3_GATE_ONLY",
    dateIST: todayStr,
    timeIST: timeStrIST,
    activeEqStocksCount: totalStocks,
    scannedRange: `${startIdx}-${endIdx - 1} of ${totalStocks}`,
    cursorNext: nextIdx,
    deferredForSubrequestSafety: deferredRemaining,
    gate1FailedAboveMinus90: failedGate1Count,
    gate2FailedBelowOrEqual50: failedGate2Count,
    passedGate1And2Count: passedGate1And2.length,
    newTelegramAlertsSent: alertsSent,
    totalHitsToday: savedHits.length,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runStrict3GateScan(env, null));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const kv = getKv(env);
    const { token, chatIds } = getTelegramConfig(env);
    const istNow = getIstDate();
    const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");

    if (!kv) {
      return Response.json(
        { status: "error", reason: "Bind a KV namespace as NEWS_KV or MARKET_KV in Cloudflare Settings." },
        { status: 500 }
      );
    }

    if (url.pathname === "/hits") {
      const hitsRaw = await kv.get(`strict3gate_hits_${todayStr}`);
      const hits = hitsRaw ? JSON.parse(hitsRaw) : [];
      const cursor = Number(await kv.get("strict3gate_cursor_idx")) || 0;

      return Response.json({
        dateIST: todayStr,
        gate1Rule: `Drawdown <= ${MIN_DRAWDOWN_PCT}%`,
        gate2Rule: `CMP > ₹${MIN_CURRENT_PRICE}`,
        currentCursorIndex: cursor,
        totalHitsToday: hits.length,
        hits,
      });
    }

    if (url.pathname === "/check") {
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (!symbol) {
        return Response.json({ error: "Provide ?symbol=HUBTOWN" }, { status: 400 });
      }
      const [eqMaster, quote] = await Promise.all([
        getActiveEqMasterList(kv, todayStr),
        fetchStockDrawdown(symbol, 0),
      ]);
      const found = eqMaster.eqStocks.find((s) => s.symbol === symbol) || {
        symbol,
        name: symbol,
        normName: normalizeCompanyName(symbol),
      };

      const gate1Pass = Boolean(quote && quote.drawdownPct <= MIN_DRAWDOWN_PCT);
      const gate2Pass = Boolean(gate1Pass && quote.currentPrice > MIN_CURRENT_PRICE);

      let gate3News = { skipped: true, reason: "Did not pass Gate 1 & Gate 2" };
      if (gate2Pass) {
        const exchangeItems = await fetchExchangeFeeds();
        gate3News = await checkStockMarketNews(found, exchangeItems);
      }

      return Response.json({
        symbol,
        name: found.name,
        quote,
        gate1PassDrawdown90: gate1Pass,
        gate2PassPriceAbove50: gate2Pass,
        gate3News,
      });
    }

    if (url.pathname === "/reset") {
      await kv.put("strict3gate_cursor_idx", "0");
      return Response.json({ status: "ok", message: "3-Gate cursor reset to 0" });
    }

    if (url.pathname === "/status") {
      const [hitsRaw, cursorRaw] = await Promise.all([
        kv.get(`strict3gate_hits_${todayStr}`),
        kv.get("strict3gate_cursor_idx"),
      ]);
      const hitsCount = hitsRaw ? JSON.parse(hitsRaw).length : 0;

      return Response.json({
        status: "ok",
        mode: "STRICT_3_GATE_ONLY",
        currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
        gate1Rule: `Drawdown <= ${MIN_DRAWDOWN_PCT}%`,
        gate2Rule: `CMP > ₹${MIN_CURRENT_PRICE}`,
        gate3Rule: "Unblocked News (🟢 GOOD NEWS / 🔴 BAD NEWS / 🟡 MARKET NEWS / ⚪ NO NEWS)",
        cursorIndex: Number(cursorRaw) || 0,
        totalHitsToday: hitsCount,
        hasToken: Boolean(token),
        chatIdsConfigured: chatIds.length,
      });
    }

    if (url.pathname === "/run") {
      const batchParam = url.searchParams.get("batch");
      const result = await runStrict3GateScan(env, batchParam ? Number(batchParam) : null);
      return Response.json(result);
    }

    return new Response(
      `Strict 3-Gate NSE Scanner Active\n` +
        `Gate 1: Drawdown <= ${MIN_DRAWDOWN_PCT}% from ATH\n` +
        `Gate 2: CMP > ₹${MIN_CURRENT_PRICE}\n` +
        `Gate 3: Check Market & Exchange News (🟢 GOOD NEWS | 🔴 BAD NEWS | 🟡 MARKET NEWS | ⚪ NO NEWS)\n` +
        `Endpoints: /run | /hits | /check?symbol=HUBTOWN | /status | /reset`,
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
