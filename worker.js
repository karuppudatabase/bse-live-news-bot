const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;

// Strict 3-Gate Thresholds (All NSE EQ Stocks across A-Z, Continuous One-by-One Alerts)
const MIN_DRAWDOWN_PCT = -90.0; // Gate 1: Drawdown <= -90.0% from ATH
const MIN_CURRENT_PRICE = 20.0; // Gate 2: Current price strictly above ₹20 (CMP > ₹20)

// Safe batch size on Cloudflare Free Plan (38 Yahoo calls + up to 8 mcap/news/telegram calls < 50 subrequest cap)
const BATCH_SIZE = 38;
const MAX_MATCHES_PER_RUN = 1; // Sends 1 passed stock per minute continuously until every match is sent

// In-isolate memory cache
const MEM_STORE = new Map();

function getIstDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

function getKv(env) {
  return env?.MARKET_KV || env?.NEWS_KV || null;
}

async function getStateValue(key, kv = null, baseOrigin = "https://bse-live-news-bot.karuppasamyvadivelsvbt1234.workers.dev") {
  if (MEM_STORE.has(key)) {
    const entry = MEM_STORE.get(key);
    if (entry.expiresAt > Date.now()) {
      return entry.value;
    }
    MEM_STORE.delete(key);
  }

  try {
    const cache = caches.default;
    const cacheUrl = new URL(`/__state/${encodeURIComponent(key)}`, baseOrigin).href;
    const cached = await cache.match(cacheUrl);
    if (cached) {
      const txt = await cached.text();
      MEM_STORE.set(key, { value: txt, expiresAt: Date.now() + 3600 * 1000 });
      return txt;
    }
  } catch (e) {}

  if (kv) {
    try {
      const kvVal = await kv.get(key);
      if (kvVal !== null && kvVal !== undefined) {
        MEM_STORE.set(key, { value: kvVal, expiresAt: Date.now() + 3600 * 1000 });
        return kvVal;
      }
    } catch (e) {}
  }

  return null;
}

async function setStateValue(key, value, ttlSeconds = 172800, kv = null, baseOrigin = "https://bse-live-news-bot.karuppasamyvadivelsvbt1234.workers.dev", writeToKv = true) {
  const strVal = String(value);
  MEM_STORE.set(key, { value: strVal, expiresAt: Date.now() + ttlSeconds * 1000 });

  try {
    const cache = caches.default;
    const cacheUrl = new URL(`/__state/${encodeURIComponent(key)}`, baseOrigin).href;
    await cache.put(
      cacheUrl,
      new Response(strVal, {
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": `public, max-age=${ttlSeconds}`,
        },
      })
    );
  } catch (e) {}

  if (kv && writeToKv) {
    try {
      await kv.put(key, strVal, { expirationTtl: ttlSeconds });
      return true;
    } catch (e) {
      return false;
    }
  }
  return false;
}

function getTelegramConfig(env) {
  const token = env?.TELEGRAM_BOT_TOKEN ? String(env.TELEGRAM_BOT_TOKEN).trim() : "";
  const chatIds = env?.TELEGRAM_CHAT_ID
    ? String(env.TELEGRAM_CHAT_ID)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : [];
  return { token, chatIds };
}

function normalizeText(raw) {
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

// Weave ALL ~2,473 NSE EQ stocks across A-Z round-robin so every batch hits all letters
function interleaveAllLetters(stocks) {
  const buckets = new Map();
  for (const st of stocks) {
    const firstChar = (st.symbol[0] || "#").toUpperCase();
    const key = /^[A-Z]$/.test(firstChar) ? firstChar : "#";
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(st);
  }

  const letters = Array.from(buckets.keys()).sort();
  const interleaved = [];
  let idx = 0;
  let added = true;

  while (added) {
    added = false;
    for (const letter of letters) {
      const list = buckets.get(letter);
      if (idx < list.length) {
        interleaved.push(list[idx]);
        added = true;
      }
    }
    idx++;
  }

  return interleaved;
}

async function getNseEqMasterList(kv, todayStr, baseOrigin) {
  const kvKey = `nse_eq_continuous_az_${todayStr}`;
  const fallbackKey = "nse_eq_continuous_az_latest";

  const cachedRaw = await getStateValue(kvKey, kv, baseOrigin);
  if (cachedRaw) {
    return JSON.parse(cachedRaw);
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
      const headers = parseCsvLine(lines[0]).map((h) => h.toUpperCase());
      const symIdx = headers.findIndex((h) => h === "SYMBOL");
      const nameIdx = headers.findIndex((h) => h.includes("NAME OF COMPANY"));
      const seriesIdx = headers.findIndex((h) => h === "SERIES");

      const rawStocks = [];
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        const symbol = (cols[symIdx >= 0 ? symIdx : 0] || "").trim().toUpperCase();
        const name = (cols[nameIdx >= 0 ? nameIdx : 1] || "").trim();
        const series = (cols[seriesIdx >= 0 ? seriesIdx : 2] || "").trim().toUpperCase();

        if (!symbol || series !== "EQ") continue;
        rawStocks.push({ symbol, name, normName: normalizeText(name) });
      }

      if (rawStocks.length > 100) {
        const orderedStocks = interleaveAllLetters(rawStocks);
        const payload = JSON.stringify(orderedStocks);
        await Promise.all([
          setStateValue(kvKey, payload, 172800, kv, baseOrigin, true),
          setStateValue(fallbackKey, payload, 604800, kv, baseOrigin, true),
        ]);
        return orderedStocks;
      }
    }
  } catch (e) {}

  const fallbackRaw = await getStateValue(fallbackKey, kv, baseOrigin);
  if (fallbackRaw) {
    return JSON.parse(fallbackRaw);
  }

  throw new Error("Failed to load NSE EQUITY_L.csv and no fallback cache available");
}

async function fetchStockDrawdown(symbol, hostIdx = 0) {
  const host = hostIdx % 2 === 0 ? "query1.finance.yahoo.com" : "query2.finance.yahoo.com";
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
    if (!result) return null;

    const meta = result.meta || {};
    const currentPrice = Number(meta.regularMarketPrice);
    if (!currentPrice || currentPrice <= 0) return null;

    const highs = result.indicators?.quote?.[0]?.high || [];
    let allTimeHigh = Number(meta.fiftyTwoWeekHigh) || currentPrice;

    for (const h of highs) {
      if (typeof h === "number" && h > allTimeHigh) {
        allTimeHigh = h;
      }
    }

    if (!allTimeHigh || allTimeHigh <= 0) return null;

    const drawdownPct = ((currentPrice - allTimeHigh) / allTimeHigh) * 100;

    return {
      symbol,
      currentPrice: Number(currentPrice.toFixed(2)),
      allTimeHigh: Number(allTimeHigh.toFixed(2)),
      drawdownPct: Number(drawdownPct.toFixed(2)),
    };
  } catch (e) {
    return null;
  }
}

async function fetchCurrentMarketCapCrores(symbol, currentPrice) {
  try {
    const screenerUrl = `https://www.screener.in/company/${encodeURIComponent(symbol)}/`;
    const resp = await fetch(screenerUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,*/*",
      },
    });
    if (resp.ok) {
      const html = await resp.text();
      const mcapMatch =
        html.match(/Market Cap[\s\S]{0,180}?₹\s*<span class="number">([\d,.]+)<\/span>\s*Cr/i) ||
        html.match(/Market Cap[\s\S]{0,120}?([\d,]+(?:\.\d+)?)\s*Cr/i);
      if (mcapMatch && mcapMatch[1]) {
        const val = parseFloat(mcapMatch[1].replace(/,/g, ""));
        if (val > 0) return Number(val.toFixed(2));
      }
    }
  } catch (e) {}

  try {
    const homeResp = await fetch("https://www.nseindia.com/", {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,*/*",
      },
    });
    const rawCookie = homeResp.headers.get("set-cookie") || "";
    const cookieHeader = rawCookie
      .split(",")
      .map((c) => c.split(";")[0].trim())
      .filter(Boolean)
      .join("; ");

    if (cookieHeader) {
      const nseUrl = `https://www.nseindia.com/api/quote-equity?symbol=${encodeURIComponent(symbol)}`;
      const resp = await fetch(nseUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "application/json,text/plain,*/*",
          Referer: `https://www.nseindia.com/get-quotes/equity?symbol=${encodeURIComponent(symbol)}`,
          Cookie: cookieHeader,
        },
      });
      if (resp.ok) {
        const data = await resp.json();
        const issuedSize = Number(data?.securityInfo?.issuedSize);
        const livePrice = Number(data?.priceInfo?.lastPrice) || currentPrice;
        if (issuedSize > 0 && livePrice > 0) {
          const mcapCr = (issuedSize * livePrice) / 10000000;
          return Number(mcapCr.toFixed(2));
        }
      }
    }
  } catch (e) {}

  try {
    const yhUrl = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}.NS?modules=price`;
    const resp = await fetch(yhUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
    });
    if (resp.ok) {
      const data = await resp.json();
      const rawMcap = Number(data?.quoteSummary?.result?.[0]?.price?.marketCap?.raw);
      if (rawMcap > 0) {
        const mcapCr = rawMcap / 10000000;
        return Number(mcapCr.toFixed(2));
      }
    }
  } catch (e) {}

  try {
    const yhQuoteUrl = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}.NS`;
    const resp = await fetch(yhQuoteUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
    });
    if (resp.ok) {
      const data = await resp.json();
      const rawMcap = Number(data?.quoteResponse?.result?.[0]?.marketCap);
      if (rawMcap > 0) {
        const mcapCr = rawMcap / 10000000;
        return Number(mcapCr.toFixed(2));
      }
    }
  } catch (e) {}

  return null;
}

function getMarketCapCategory(mcapCr) {
  if (mcapCr === null || mcapCr === undefined || isNaN(mcapCr) || mcapCr <= 0) {
    return "SMALL CAP";
  }
  if (mcapCr >= 85000) return "LARGE CAP";
  if (mcapCr >= 28000) return "MID CAP";
  return "SMALL CAP";
}

function formatMarketCap(mcapCr) {
  if (mcapCr === null || mcapCr === undefined || isNaN(mcapCr) || mcapCr <= 0) {
    return "Unavailable";
  }
  return `₹${mcapCr.toLocaleString("en-IN", { maximumFractionDigits: 2 })} Cr`;
}

function computePrevTopMarketCap(currentMcapCr, currentPrice, allTimeHigh) {
  if (!currentMcapCr || currentMcapCr <= 0 || !currentPrice || currentPrice <= 0 || !allTimeHigh || allTimeHigh <= 0) {
    return {
      prevTopMcapCr: null,
      prevTopMcapFormatted: "Unavailable",
      prevTopCategory: "SMALL CAP",
    };
  }
  const prevTopMcapCr = Number((currentMcapCr * (allTimeHigh / currentPrice)).toFixed(2));
  return {
    prevTopMcapCr,
    prevTopMcapFormatted: formatMarketCap(prevTopMcapCr),
    prevTopCategory: getMarketCapCategory(prevTopMcapCr),
  };
}

function classifySentimentUnblocked(title, description = "") {
  const text = `${title} ${description}`.toLowerCase();

  const badWords = [
    "loss", "net loss", "decline", "falls", "fell", "plunge", "plunges", "slump",
    "crash", "crashes", "downgrade", "downgraded", "default", "fraud", "penalty",
    "fine", "sebi", "investigation", "insolvency", "nclt", "cirp", "liquidation",
    "pledge", "invocation", "disposal", "sold", "sale of shares", "asm", "gsm",
    "surveillance", "lower circuit", "52-week low", "52 week low", "all-time low",
    "shutdown", "strike", "termination", "cancellation", "show cause", "suspension",
  ];

  const goodWords = [
    "profit", "net profit", "surge", "surges", "jump", "jumps", "rally", "rallies",
    "gain", "gains", "upgrade", "upgraded", "dividend", "bonus", "split", "buyback",
    "order", "contract", "award", "loa", "capex", "capacity", "commissioning",
    "approval", "usfda", "launch", "acquisition", "purchase", "bought", "release of pledge",
    "upper circuit", "52-week high", "52 week high", "turnaround", "debt free", "qip",
  ];

  const isBad = badWords.some((w) => text.includes(w));
  const isGood = goodWords.some((w) => text.includes(w));

  if (isBad && !isGood) return "🔴 BAD NEWS";
  if (isGood && !isBad) return "🟢 GOOD NEWS";
  if (isBad && isGood) return "🔴 BAD NEWS";
  return "🟡 MARKET NEWS";
}

function isWithinLastTwoDays(pubDateStr) {
  if (!pubDateStr) return true;
  const ts = Date.parse(pubDateStr);
  if (isNaN(ts)) return true;
  return Date.now() - ts <= 48 * 60 * 60 * 1000;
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

async function fetchExchangeFeeds() {
  const [bseItems, nseItems] = await Promise.all([
    fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/"),
    fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/"),
  ]);
  return [...bseItems, ...nseItems];
}

async function checkStockMarketNews(stock, exchangeItems) {
  const matchedNews = [];
  const symRegex = new RegExp(`\\b${stock.symbol}\\b`, "i");

  for (const item of exchangeItems) {
    if (!isWithinLastTwoDays(item.pubDate)) continue;
    const combined = `${item.title} ${item.description}`;
    const normTitle = normalizeText(item.title);
    const isMatch =
      symRegex.test(combined) ||
      (stock.normName.length >= 5 && normTitle.includes(stock.normName));

    if (isMatch) {
      matchedNews.push({
        source: item.source,
        sentiment: classifySentimentUnblocked(item.title, item.description),
        title: item.title,
        link: item.link,
        pubDate: item.pubDate,
      });
    }
  }

  const gnewsQuery = encodeURIComponent(`("${stock.name}" OR "${stock.symbol}") share price news when:2d`);
  const gnewsUrl = `https://news.google.com/rss/search?q=${gnewsQuery}&hl=en-IN&gl=IN&ceid=IN:en`;
  const gnewsItems = await fetchXmlFeed(gnewsUrl, "MARKET-NEWS", null);

  const seenTitles = new Set(matchedNews.map((n) => normalizeText(n.title).slice(0, 40)));
  for (const item of gnewsItems.slice(0, 5)) {
    if (!isWithinLastTwoDays(item.pubDate)) continue;
    const key = normalizeText(item.title).slice(0, 40);
    if (key && seenTitles.has(key)) continue;
    if (key) seenTitles.add(key);

    matchedNews.push({
      source: item.source,
      sentiment: classifySentimentUnblocked(item.title, item.description),
      title: item.title,
      link: item.link,
      pubDate: item.pubDate,
    });
  }

  let overallNewsStatus = "⚪ NO NEWS";
  if (matchedNews.length > 0) {
    const hasBad = matchedNews.some((n) => n.sentiment === "🔴 BAD NEWS");
    const hasGood = matchedNews.some((n) => n.sentiment === "🟢 GOOD NEWS");
    if (hasBad && hasGood) overallNewsStatus = "🔴 BAD NEWS & 🟢 GOOD NEWS";
    else if (hasBad) overallNewsStatus = "🔴 BAD NEWS";
    else if (hasGood) overallNewsStatus = "🟢 GOOD NEWS";
    else overallNewsStatus = "🟡 MARKET NEWS";
  }

  return {
    overallNewsStatus,
    newsCount: matchedNews.length,
    headlines: matchedNews.slice(0, 4),
  };
}

async function sendTelegramAlert(token, chatIds, text) {
  let sent = 0;
  const tgUrl = new URL(`/bot${token}/sendMessage`, "https://api.telegram.org").href;
  for (const chatId of chatIds) {
    try {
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
      if (resp.ok) sent++;
    } catch (e) {}
  }
  return sent;
}

// Continuous One-by-One Scanner across ALL 2,473 NSE EQ Stocks (A-Z)
// Sends 1 passed stock per minute continuously until every qualifying stock is delivered
async function runContinuousOneByOneScan(env, customBatchSize = null, baseOrigin = "https://bse-live-news-bot.karuppasamyvadivelsvbt1234.workers.dev", isManualRun = false) {
  const kv = getKv(env);
  const istNow = getIstDate();
  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);

  const stocks = await getNseEqMasterList(kv, todayStr, baseOrigin);
  const totalStocks = stocks.length;

  const cursorKey = "nse_continuous_1by1_cursor_idx";
  const kvExhaustedKey = `nse_continuous_1by1_kvfull_${todayStr}`;
  const hitsKey = `nse_continuous_1by1_hits_${todayStr}`;

  const [cursorRaw, kvFullRaw, hitsRaw] = await Promise.all([
    getStateValue(cursorKey, kv, baseOrigin),
    getStateValue(kvExhaustedKey, kv, baseOrigin),
    getStateValue(hitsKey, kv, baseOrigin),
  ]);

  const batchSize = customBatchSize || BATCH_SIZE;
  let startIdx = 0;

  if (kvFullRaw) {
    const slot = isManualRun ? Math.floor(Date.now() / 4000) : Math.floor(Date.now() / 60000);
    startIdx = (slot * batchSize) % totalStocks;
  } else {
    startIdx = cursorRaw ? parseInt(cursorRaw, 10) : 0;
    if (isNaN(startIdx) || startIdx < 0 || startIdx >= totalStocks) startIdx = 0;
  }

  const endIdx = Math.min(startIdx + batchSize, totalStocks);
  const batch = stocks.slice(startIdx, endIdx);
  const nextCursor = endIdx >= totalStocks ? 0 : endIdx;

  const quotes = await Promise.all(
    batch.map((stock, i) => fetchStockDrawdown(stock.symbol, startIdx + i))
  );

  let gate1Failed = 0;
  let gate2Failed = 0;
  const passedGate1And2 = [];

  for (let i = 0; i < batch.length; i++) {
    const q = quotes[i];
    if (!q) continue;

    if (q.drawdownPct > MIN_DRAWDOWN_PCT) {
      gate1Failed++;
      continue;
    }

    if (q.currentPrice <= MIN_CURRENT_PRICE) {
      gate2Failed++;
      continue;
    }

    passedGate1And2.push({ stock: batch[i], quote: q });
  }

  const existingHits = hitsRaw ? JSON.parse(hitsRaw) : [];
  const alertedSymbols = new Set(existingHits.map((h) => h.symbol));
  const newHits = [];
  let newAlertsSent = 0;
  let hitsUpdated = false;

  const unalertedMatches = passedGate1And2.filter((m) => !alertedSymbols.has(m.stock.symbol));
  // If >1 match in this batch, hold cursor so the next minute immediately sends the next passed stock one by one
  const deferredMoreMatches = unalertedMatches.length > MAX_MATCHES_PER_RUN;

  if (unalertedMatches.length > 0) {
    const exchangeItems = await fetchExchangeFeeds();
    const { token, chatIds } = getTelegramConfig(env);

    for (const match of unalertedMatches.slice(0, MAX_MATCHES_PER_RUN)) {
      const { stock, quote } = match;

      const symbolLockKey = `nse_continuous_1by1_sent_${todayStr}_${stock.symbol}`;
      const alreadySentGlobal = await getStateValue(symbolLockKey, kv, baseOrigin);
      if (alreadySentGlobal) {
        alertedSymbols.add(stock.symbol);
        continue;
      }

      await setStateValue(symbolLockKey, timeStrIST, 172800, kv, baseOrigin, true);

      const currentMcapCr = await fetchCurrentMarketCapCrores(stock.symbol, quote.currentPrice);
      const currentCapCategory = getMarketCapCategory(currentMcapCr);
      const currentMcapFormatted = formatMarketCap(currentMcapCr);
      const prevTop = computePrevTopMarketCap(currentMcapCr, quote.currentPrice, quote.allTimeHigh);

      const newsReport = await checkStockMarketNews(stock, exchangeItems);

      const hitNumber = existingHits.length + 1;
      const hitRecord = {
        hitNumber,
        symbol: stock.symbol,
        name: stock.name,
        currentPrice: quote.currentPrice,
        allTimeHigh: quote.allTimeHigh,
        drawdownPct: quote.drawdownPct,
        currentMarketCapCr: currentMcapCr,
        currentMarketCapFormatted: currentMcapFormatted,
        currentCapCategory,
        prevTopMarketCapCr: prevTop.prevTopMcapCr,
        prevTopMarketCapFormatted: prevTop.prevTopMcapFormatted,
        prevTopCapCategory: prevTop.prevTopCategory,
        overallNewsStatus: newsReport.overallNewsStatus,
        newsCount: newsReport.newsCount,
        headlines: newsReport.headlines,
        timeIST: timeStrIST,
      };

      existingHits.push(hitRecord);
      newHits.push(hitRecord);
      alertedSymbols.add(stock.symbol);
      hitsUpdated = true;

      if (token && chatIds.length > 0) {
        const newsLines =
          newsReport.headlines.length > 0
            ? newsReport.headlines
                .map(
                  (h) =>
                    `• <b>${h.sentiment}</b> (${h.source}): ${h.title}${
                      h.link ? ` (<a href="${h.link}">Link</a>)` : ""
                    }`
                )
                .join("\n")
            : "• <b>⚪ NO NEWS</b> — No news in the past 2 days.";

        const msg =
          `📉 <b>#${hitNumber} NSE -90%+ & ₹20+ ALERT (${quote.drawdownPct}%)</b>\n` +
          `🏢 <b>${stock.name}</b> (<code>${stock.symbol}</code>)\n` +
          `🏦 <b>Now MCap:</b> ${currentMcapFormatted} [<b>${currentCapCategory}</b>]\n` +
          `🏔️ <b>Prev Top MCap (ATH):</b> ${prevTop.prevTopMcapFormatted} [<b>${prevTop.prevTopCategory}</b>]\n` +
          `💰 <b>CMP:</b> ₹${quote.currentPrice} | <b>ATH:</b> ₹${quote.allTimeHigh}\n` +
          `🕒 ${timeStrIST} IST\n\n` +
          `📰 <b>News Status (48h):</b> ${newsReport.overallNewsStatus}\n` +
          `${newsLines}`;

        const sent = await sendTelegramAlert(token, chatIds, msg);
        if (sent > 0) newAlertsSent++;
      }
    }
  }

  const finalCursor = deferredMoreMatches ? startIdx : nextCursor;
  const kvSaved = await setStateValue(cursorKey, String(finalCursor), 172800, kv, baseOrigin, true);
  if (kv && !kvSaved && !kvFullRaw) {
    await setStateValue(kvExhaustedKey, "1", 86400, null, baseOrigin, false);
  }

  if (hitsUpdated) {
    await setStateValue(hitsKey, JSON.stringify(existingHits), 172800, kv, baseOrigin, true);
  }

  return {
    status: "executed",
    mode: "CONTINUOUS_1BY1_ALL_NSE_AZ_SCANNER",
    dateIST: todayStr,
    timeIST: timeStrIST,
    activeEqStocksCount: totalStocks,
    scannedRange: `${startIdx}-${endIdx - 1} of ${totalStocks}`,
    symbolsInBatch: batch.map((s) => s.symbol),
    cursorNext: finalCursor,
    queuedRemainingInBatch: Math.max(0, unalertedMatches.length - newAlertsSent),
    gate1FailedAboveMinus90: gate1Failed,
    gate2FailedBelowOrEqual20: gate2Failed,
    passedGate1And2Count: passedGate1And2.length,
    newTelegramAlertsSent: newAlertsSent,
    totalHitsToday: existingHits.length,
    newHitsInThisBatch: newHits,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runContinuousOneByOneScan(env, null, "https://bse-live-news-bot.karuppasamyvadivelsvbt1234.workers.dev", false).catch((err) =>
        console.error("Scheduled scan error:", err)
      )
    );
  },

  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const baseOrigin = url.origin;
      const kv = getKv(env);
      const istNow = getIstDate();
      const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");

      if (url.pathname === "/run") {
        const customBatch = parseInt(url.searchParams.get("batch") || "0", 10);
        const res = await runContinuousOneByOneScan(
          env,
          customBatch > 0 && customBatch <= 40 ? customBatch : null,
          baseOrigin,
          true
        );
        return Response.json(res);
      }

      if (url.pathname === "/hits") {
        const hitsRaw = await getStateValue(`nse_continuous_1by1_hits_${todayStr}`, kv, baseOrigin);
        const hits = hitsRaw ? JSON.parse(hitsRaw) : [];
        return Response.json({
          dateIST: todayStr,
          rule: "Continuous One-by-One All NSE EQ Stocks (A-Z) | Drawdown <= -90% | CMP > ₹20 | Current & Prev Top MCap + Large/Mid/Small Cap | 48h Unblocked News",
          totalHitsToday: hits.length,
          hits,
        });
      }

      if (url.pathname === "/check") {
        const sym = (url.searchParams.get("symbol") || "").trim().toUpperCase();
        if (!sym) {
          return Response.json({ error: "Provide ?symbol=SAMMAANCAP" }, { status: 400 });
        }
        const quote = await fetchStockDrawdown(sym, 0);
        if (!quote) {
          return Response.json({ symbol: sym, error: "Quote unavailable on Yahoo Finance (.NS)" }, { status: 404 });
        }

        const passGate1 = quote.drawdownPct <= MIN_DRAWDOWN_PCT;
        const passGate2 = quote.currentPrice > MIN_CURRENT_PRICE;
        const currentMcapCr = await fetchCurrentMarketCapCrores(sym, quote.currentPrice);
        const currentCapCategory = getMarketCapCategory(currentMcapCr);
        const currentMcapFormatted = formatMarketCap(currentMcapCr);
        const prevTop = computePrevTopMarketCap(currentMcapCr, quote.currentPrice, quote.allTimeHigh);

        let newsReport = null;
        if (passGate1 && passGate2) {
          const exchangeItems = await fetchExchangeFeeds();
          newsReport = await checkStockMarketNews(
            { symbol: sym, name: sym, normName: normalizeText(sym) },
            exchangeItems
          );
        }

        return Response.json({
          symbol: sym,
          quote,
          currentMarketCapCr: currentMcapCr,
          currentMarketCapFormatted,
          currentCapCategory,
          prevTopMarketCapCr: prevTop.prevTopMcapCr,
          prevTopMarketCapFormatted: prevTop.prevTopMcapFormatted,
          prevTopCapCategory: prevTop.prevTopCategory,
          gate1PassMinus90OrLower: passGate1,
          gate2PassAbove20: passGate2,
          passedAllGates: passGate1 && passGate2,
          newsReport: newsReport || "Skipped Gate 3 because Gate 1 or Gate 2 did not pass",
        });
      }

      if (url.pathname === "/reset") {
        await setStateValue("nse_continuous_1by1_cursor_idx", "0", 172800, kv, baseOrigin, true);
        return Response.json({ status: "cursor_reset_to_0" });
      }

      if (url.pathname === "/status") {
        const cursor = (await getStateValue("nse_continuous_1by1_cursor_idx", kv, baseOrigin)) || "0";
        const hitsRaw = await getStateValue(`nse_continuous_1by1_hits_${todayStr}`, kv, baseOrigin);
        const hitsCount = hitsRaw ? JSON.parse(hitsRaw).length : 0;
        return Response.json({
          status: "ok",
          mode: "CONTINUOUS_1BY1_ALL_NSE_AZ_SCANNER",
          currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
          batchSizePerMinute: BATCH_SIZE,
          deliveryMode: "Continuous one-by-one Telegram alerts (#1, #2, #3...) as each stock passes",
          gate1Rule: `Drawdown <= ${MIN_DRAWDOWN_PCT}%`,
          gate2Rule: `Current Price > ₹${MIN_CURRENT_PRICE}`,
          marketCapDisplay: "Current MCap + Prev Top MCap (ATH) with LARGE CAP / MID CAP / SMALL CAP",
          gate3Rule: "48h Unblocked Exchange + Market News (🟢 GOOD / 🔴 BAD / 🟡 MARKET / ⚪ NO NEWS)",
          currentCursor: Number(cursor),
          totalHitsToday: hitsCount,
        });
      }

      return new Response(
        `NSE Continuous One-by-One (A-Z) Scanner Active (38/min | Drawdown <= -90% | CMP > ₹20 | Current & Prev Top MCap + LARGE/MID/SMALL CAP).
Endpoints: /run | /hits | /check?symbol=SAMMAANCAP | /status | /reset`,
        { status: 200, headers: { "Content-Type": "text/plain" } }
      );
    } catch (err) {
      return Response.json(
        {
          status: "error",
          message: err?.message || String(err),
          stack: err?.stack ? String(err.stack).slice(0, 400) : null,
        },
        { status: 200 }
      );
    }
  },
};
