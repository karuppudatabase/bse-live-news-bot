const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;

// Strict Filter Rules (Based on Handwritten Chart Diagram):
// 1) First Setup (Deep Crash):
//    IPO Start -> ATH Peak -> Current Price drops below -90% from ATH (ATH Drawdown <= -90.0%, CMP > ₹1)
const MIN_DRAWDOWN_PCT = -90.0;
const MIN_TYPE1_PRICE = 1.0;

// 2) Second Setup (IPO Start -> ATH Peak -> Crash into -70% to -90% zone near/below IPO Start):
//    - ATH Drawdown between -70.0% and -90.0%
//    - Current Price vs IPO Start Price difference between -₹100 and +₹10
//    - No minimum price blockage
const MAX_START_TO_CMP_PRICE_DIFF = 10.0;    // Current Price - IPO Start Price <= +₹10
const MIN_START_TO_CMP_PRICE_DIFF = -100.0;  // Current Price - IPO Start Price >= -₹100
const REBOUND_ATH_DRAWDOWN_MAX = -70.0;      // ATH Drawdown <= -70.0%
const REBOUND_ATH_DRAWDOWN_MIN = -90.0;      // ATH Drawdown >= -90.0%

// Batch 30: Strict sequential order across ALL NSE EQ stocks
const BATCH_SIZE = 30;
const MAX_MATCHES_PER_RUN = 30;
const DEFAULT_ORIGIN = "https://bse-live-news-bot.karuppasamyvadivelsvbt1234.workers.dev";
const STATE_KEY = "nse_strict_cycle_state_v29";
const LOCK_KEY = "nse_strict_run_lock_v29";
const STATE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 Days persistent deduplication

const MEM_STORE = new Map();
let IN_FLIGHT_PROMISE = null;

function getIstDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

function getKv(env) {
  return env?.MARKET_KV || env?.NEWS_KV || null;
}

// Time Window Helpers (IST)
function getIstMinutes(istNow) {
  return istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
}

// Unique YYYYMMDD_HHMM key per IST minute
function getIstMinuteBucket(istNow) {
  return istNow.toISOString().slice(0, 16).replace(/[-T:]/g, "");
}

// Active 16-Hour Window: 09:00 AM IST (540 mins) to 01:00 AM IST next day (60 mins)
function isWithin16HourActiveWindowIst(istNow) {
  const mins = getIstMinutes(istNow);
  return mins >= 540 || mins < 60;
}

// 9:15 AM IST (555 mins) to 3:25 PM IST (925 mins): Duplicate stocks ALLOWED
function isDuplicateAllowedWindowIst(istNow) {
  const mins = getIstMinutes(istNow);
  return mins >= 555 && mins <= 925;
}

// Remaining Active Time (09:00–09:14 AM IST & 03:26 PM–01:00 AM IST):
// ONLY stocks that ALREADY HIT during 09:15 AM – 03:25 PM IST are BLOCKED; brand-new stocks still send!
function isDuplicateBlockedWindowIst(istNow) {
  return !isDuplicateAllowedWindowIst(istNow);
}

// Trading Day Key (resets every day at 9:00 AM IST = 540 mins)
function getSessionResetDateStr(istNow) {
  const mins = getIstMinutes(istNow);
  const shifted = mins < 540 ? new Date(istNow.getTime() - 24 * 60 * 60 * 1000) : istNow;
  return shifted.toISOString().slice(0, 10).replace(/-/g, "");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Single-key state reader (KV-first with Memory/Cache fallback)
async function getStateValue(key, kv = null, baseOrigin = DEFAULT_ORIGIN, preferKv = true) {
  if (preferKv && kv) {
    try {
      const kvVal = await kv.get(key);
      if (kvVal !== null && kvVal !== undefined) {
        MEM_STORE.set(key, { value: kvVal, expiresAt: Date.now() + 3600 * 1000 });
        return kvVal;
      }
    } catch (e) {}
  }

  if (MEM_STORE.has(key)) {
    const entry = MEM_STORE.get(key);
    if (entry.expiresAt > Date.now()) return entry.value;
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

  if (!preferKv && kv) {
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

async function setStateValue(key, value, ttlSeconds = STATE_TTL_SECONDS, kv = null, baseOrigin = DEFAULT_ORIGIN, writeToKv = true) {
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
  const kvKey = `nse_eq_master_${todayStr}`;

  const cachedRaw = await getStateValue(kvKey, kv, baseOrigin, false);
  if (cachedRaw) return JSON.parse(cachedRaw);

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
      await setStateValue(kvKey, JSON.stringify(orderedStocks), 172800, kv, baseOrigin, true);
      return orderedStocks;
    }
  }

  throw new Error("Failed to load NSE EQUITY_L.csv");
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
          return Number(((issuedSize * livePrice) / 10000000).toFixed(2));
        }
      }
    }
  } catch (e) {}

  return null;
}

// Evaluates both setups from your diagram:
// 1) First Setup: IPO Start -> Peak ATH -> Current Price drops below -90% from ATH (ATH Drawdown <= -90.0%, CMP > ₹1)
// 2) Second Setup: IPO Start -> Peak ATH -> Current Price drops -70% to -90% from ATH AND (CMP - IPO Start) is between -₹100 and +₹10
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

    const quoteObj = result.indicators?.quote?.[0] || {};
    const highs = quoteObj.high || [];
    const opens = quoteObj.open || [];
    const closes = quoteObj.close || [];
    const timestamps = result.timestamp || [];

    // Find earliest available IPO open / starting price & year
    let startPrice = null;
    let startYear = null;
    for (let i = 0; i < Math.max(opens.length, closes.length); i++) {
      const candidate =
        typeof opens[i] === "number" && opens[i] > 0
          ? opens[i]
          : typeof closes[i] === "number" && closes[i] > 0
          ? closes[i]
          : null;
      if (candidate !== null) {
        startPrice = candidate;
        if (timestamps[i]) {
          startYear = new Date(timestamps[i] * 1000).getUTCFullYear();
        }
        break;
      }
    }

    let allTimeHigh = Number(meta.fiftyTwoWeekHigh) || currentPrice;
    for (const h of highs) {
      if (typeof h === "number" && h > allTimeHigh) {
        allTimeHigh = h;
      }
    }

    if (!allTimeHigh || allTimeHigh <= 0) return null;
    const drawdownPct = ((currentPrice - allTimeHigh) / allTimeHigh) * 100;

    // Rupee difference between Current Price and IPO Open/Starting Price
    let startToCmpPriceDiff = null;
    if (startPrice !== null && startPrice > 0) {
      startToCmpPriceDiff = Number((currentPrice - startPrice).toFixed(2));
    }

    // Check Setup 1 (First): ATH Drawdown <= -90% AND CMP > ₹1
    const matchType1DeepCrash =
      drawdownPct <= MIN_DRAWDOWN_PCT && currentPrice > MIN_TYPE1_PRICE;

    // Check Setup 2 (Second): IPO Open/Start -> CMP Price Diff between -₹100 and +₹10 (inclusive) AND ATH Drawdown between -70% and -90%
    const matchType2StartPriceDiffAndMidDrop =
      startToCmpPriceDiff !== null &&
      startToCmpPriceDiff >= MIN_START_TO_CMP_PRICE_DIFF &&
      startToCmpPriceDiff <= MAX_START_TO_CMP_PRICE_DIFF &&
      drawdownPct <= REBOUND_ATH_DRAWDOWN_MAX &&
      drawdownPct >= REBOUND_ATH_DRAWDOWN_MIN;

    let matchTypeLabel = null;
    if (matchType1DeepCrash && matchType2StartPriceDiffAndMidDrop) {
      matchTypeLabel = "TYPE 1 (ATH ≤ -90%) & TYPE 2 (IPO Start Diff -₹100 to +₹10 & ATH -70% to -90%)";
    } else if (matchType1DeepCrash) {
      matchTypeLabel = "TYPE 1: ATH Drawdown ≤ -90%";
    } else if (matchType2StartPriceDiffAndMidDrop) {
      matchTypeLabel = "TYPE 2: IPO Start → CMP Diff (-₹100 to +₹10) & ATH Drop -70% to -90%";
    }

    return {
      symbol,
      currentPrice: Number(currentPrice.toFixed(2)),
      allTimeHigh: Number(allTimeHigh.toFixed(2)),
      drawdownPct: Number(drawdownPct.toFixed(2)),
      startPrice: startPrice !== null ? Number(startPrice.toFixed(2)) : null,
      startYear: startYear || null,
      startToCmpPriceDiff,
      matchType1DeepCrash,
      matchType2StartPriceDiffAndMidDrop,
      matchTypeLabel,
    };
  } catch (e) {
    return null;
  }
}

function formatRupeeDiff(diff) {
  if (diff === null || diff === undefined || isNaN(diff)) return "N/A";
  const sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
  return `${sign}₹${Math.abs(diff).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function getMarketCapCategory(mcapCr) {
  if (mcapCr === null || mcapCr === undefined || isNaN(mcapCr) || mcapCr <= 0) return "SMALL CAP";
  if (mcapCr >= 85000) return "LARGE CAP";
  if (mcapCr >= 28000) return "MID CAP";
  return "SMALL CAP";
}

function formatMarketCap(mcapCr) {
  if (mcapCr === null || mcapCr === undefined || isNaN(mcapCr) || mcapCr <= 0) return "Unavailable";
  return `₹${mcapCr.toLocaleString("en-IN", { maximumFractionDigits: 2 })} Cr`;
}

function computePrevTopMarketCap(currentMcapCr, currentPrice, allTimeHigh) {
  if (!currentMcapCr || currentMcapCr <= 0 || !currentPrice || currentPrice <= 0 || !allTimeHigh || allTimeHigh <= 0) {
    return { prevTopMcapCr: null, prevTopMcapFormatted: "Unavailable", prevTopCategory: "SMALL CAP" };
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
    "order passed", "tax demand", "gst", "adjudicating authority", "reversal of itc", "demand of rs",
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

async function checkStockMarketNews(stock, exchangeItems, allowGnewsFetch = true) {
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

  if (allowGnewsFetch) {
    const gnewsQuery = encodeURIComponent(`("${stock.name}" OR "${stock.symbol}") share price news when:2d`);
    const gnewsUrl = `https://news.google.com/rss/search?q=${gnewsQuery}&hl=en-IN&gl=IN&ceid=IN:en`;
    const gnewsItems = await fetchXmlFeed(gnewsUrl, "MARKET-NEWS", null);

    const seenTitles = new Set(matchedNews.map((n) => normalizeText(n.title).slice(0, 40)));
    for (const item of gnewsItems.slice(0, 3)) {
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
  }

  matchedNews.sort((a, b) => {
    const rank = (s) => (s === "🔴 BAD NEWS" || s === "🟢 GOOD NEWS" ? 0 : 1);
    return rank(a.sentiment) - rank(b.sentiment);
  });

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
    headlines: matchedNews.slice(0, 2),
  };
}

async function sendTelegramDigestChunks(token, chatIds, headerText, blocks, footerText = "") {
  let sentCount = 0;
  const errors = [];
  const tgUrl = new URL(`/bot${token}/sendMessage`, "https://api.telegram.org").href;

  const messages = [];
  let currentMsg = headerText;

  for (const block of blocks) {
    if (currentMsg.length + block.length + 4 > 3750) {
      messages.push(currentMsg);
      currentMsg = block;
    } else {
      currentMsg += `\n\n${block}`;
    }
  }
  if (footerText) {
    if (currentMsg.length + footerText.length + 4 > 3950) {
      messages.push(currentMsg);
      currentMsg = footerText;
    } else {
      currentMsg += `\n\n${footerText}`;
    }
  }
  if (currentMsg) messages.push(currentMsg);

  for (const chatId of chatIds) {
    for (const msg of messages) {
      try {
        const resp = await fetch(tgUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: msg,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          }),
        });
        if (resp.ok) {
          sentCount++;
        } else {
          const errText = await resp.text();
          errors.push(`Chat ${chatId}: ${resp.status} ${errText}`);
        }
      } catch (e) {
        errors.push(`Chat ${chatId}: ${e?.message || String(e)}`);
      }
    }
  }
  return { sentCount, errors };
}

async function sendOverallCycleMatchesToTelegram(token, chatIds, cycleNum, totalBatches, totalStocks, allCycleHits, timeStrIST, nextCycle) {
  if (!token || chatIds.length === 0) return { sentCount: 0, errors: ["Missing Telegram token or chat ID"] };

  const uniqueMap = new Map();
  for (const h of allCycleHits) {
    uniqueMap.set(h.symbol, h);
  }
  // Only include Large Cap -> Small Cap (Prev Top LARGE CAP & Now SMALL CAP)
  const sortedHits = Array.from(uniqueMap.values())
    .filter((h) => h.prevTopCapCategory === "LARGE CAP" && h.currentCapCategory === "SMALL CAP")
    .sort((a, b) => a.drawdownPct - b.drawdownPct);

  const summaryHeader =
    `🏁 <b>CYCLE #${cycleNum} COMPLETE (${totalBatches}/${totalBatches} Batches | ${totalStocks} Stocks Scanned)</b>\n` +
    `📋 <b>LARGE CAP → SMALL CAP MATCHES: ${sortedHits.length}</b> (${timeStrIST} IST)\n` +
    `Filter: Prev Top <b>LARGE CAP</b> → Now <b>SMALL CAP</b>`;

  const summaryBlocks =
    sortedHits.length > 0
      ? sortedHits.map((h, idx) => {
          const newsBadge =
            h.headlines && h.headlines.length > 0
              ? `${h.headlines[0].sentiment} (${escapeHtml(h.headlines[0].source)})`
              : "⚪ NO NEWS";
          const startLine =
            h.startPrice !== null && h.startToCmpPriceDiff !== null
              ? ` | IPO Start${h.startYear ? ` (${h.startYear})` : ""}: ₹${h.startPrice} → ₹${h.currentPrice} (<b>${formatRupeeDiff(h.startToCmpPriceDiff)} diff</b>)`
              : "";
          return (
            `<b>${idx + 1}. ${escapeHtml(h.name)}</b> (<code>${escapeHtml(h.symbol)}</code>) — <b>${h.drawdownPct}%</b> [Batch ${h.batchNumber}]\n` +
            `🏷 <b>${h.matchTypeLabel}</b>\n` +
            `💰 CMP: <b>₹${h.currentPrice}</b> | ATH: ₹${h.allTimeHigh}${startLine}\n` +
            `Now MCap: ${h.currentMarketCapFormatted} [<b>${h.currentCapCategory}</b>] | Prev Top: ${h.prevTopMarketCapFormatted} [<b>${h.prevTopCapCategory}</b>] | ${newsBadge}`
          );
        })
      : ["⚪ No Large Cap → Small Cap stocks matched in this cycle."];

  const summaryFooter =
    `🔄 <b>CYCLE KV AUTO-RESET COMPLETE!</b>\n` +
    `Starting fresh <b>Cycle #${nextCycle} — Batch 1/${totalBatches}</b> (Stocks 0–${BATCH_SIZE - 1}) on next run.`;

  return await sendTelegramDigestChunks(token, chatIds, summaryHeader, summaryBlocks, summaryFooter);
}

// Single-Key State Storage (1 KV read + 1 KV write per run)
// alertedSessionSymbols tracks every stock that hit today (09:15 AM - 03:25 PM & any new hits after 03:25 PM)
// Resets every morning at 09:00 AM IST so the new day's 09:15 AM - 03:25 PM session starts fresh
async function loadCycleState(kv, baseOrigin, sessionDateStr) {
  const raw = await getStateValue(STATE_KEY, kv, baseOrigin, true);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const isSameSession = parsed.sessionDate === sessionDateStr;
      return {
        cursor: Number(parsed.cursor) || 0,
        cycle: Number(parsed.cycle) >= 1 ? Number(parsed.cycle) : 1,
        hits: Array.isArray(parsed.hits) ? parsed.hits : [],
        alertedSessionSymbols:
          isSameSession && Array.isArray(parsed.alertedSessionSymbols)
            ? parsed.alertedSessionSymbols
            : [],
        sessionDate: parsed.sessionDate || sessionDateStr,
        lastDailyResetDate: parsed.lastDailyResetDate || "",
        lastExecutedMinuteKey: parsed.lastExecutedMinuteKey || "",
      };
    } catch (e) {}
  }
  return {
    cursor: 0,
    cycle: 1,
    hits: [],
    alertedSessionSymbols: [],
    sessionDate: sessionDateStr,
    lastDailyResetDate: "",
    lastExecutedMinuteKey: "",
  };
}

async function saveCycleState(stateObj, kv, baseOrigin, sessionDateStr) {
  const compactHits = stateObj.hits.slice(-200).map((h) => ({
    cycle: h.cycle,
    hitNumber: h.hitNumber,
    batchNumber: h.batchNumber,
    matchTypeLabel: h.matchTypeLabel,
    symbol: h.symbol,
    name: h.name,
    currentPrice: h.currentPrice,
    allTimeHigh: h.allTimeHigh,
    drawdownPct: h.drawdownPct,
    startPrice: h.startPrice,
    startYear: h.startYear,
    startToCmpPriceDiff: h.startToCmpPriceDiff,
    currentMarketCapFormatted: h.currentMarketCapFormatted,
    currentCapCategory: h.currentCapCategory,
    prevTopMarketCapFormatted: h.prevTopMarketCapFormatted,
    prevTopCapCategory: h.prevTopCapCategory,
    overallNewsStatus: h.overallNewsStatus,
    headlines: h.headlines ? h.headlines.slice(0, 1) : [],
    timeIST: h.timeIST,
  }));

  const payload = JSON.stringify({
    cursor: stateObj.cursor,
    cycle: stateObj.cycle,
    hits: compactHits,
    alertedSessionSymbols: Array.from(new Set(stateObj.alertedSessionSymbols || [])).slice(-2000),
    sessionDate: sessionDateStr,
    lastDailyResetDate: stateObj.lastDailyResetDate || "",
    lastExecutedMinuteKey: stateObj.lastExecutedMinuteKey || "",
  });

  return await setStateValue(STATE_KEY, payload, STATE_TTL_SECONDS, kv, baseOrigin, true);
}

async function executeScanInternal(env, baseOrigin = DEFAULT_ORIGIN, forceManualRun = false) {
  const kv = getKv(env);
  const istNow = getIstDate();
  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);
  const minuteBucket = getIstMinuteBucket(istNow);
  const istMins = getIstMinutes(istNow);
  const sessionDateStr = getSessionResetDateStr(istNow);

  // Guard: Only run during the 16-hour window (9:00 AM IST to 1:00 AM IST next day) unless manually triggered via /run
  if (!forceManualRun && !isWithin16HourActiveWindowIst(istNow)) {
    return {
      status: "skipped_outside_16h_window",
      timeIST: timeStrIST,
      activeWindowIST: "09:00 AM IST to 01:00 AM IST (16 Hours)",
      pausedWindowIST: "01:00 AM IST to 09:00 AM IST (8 Hours — 0 KV writes)",
    };
  }

  // Layer 1 Lock: Check Cache/Memory lock for this exact IST minute (0 KV writes)
  const activeLock = await getStateValue(LOCK_KEY, null, baseOrigin, false);
  if (activeLock === minuteBucket) {
    return {
      status: "skipped_duplicate_minute_lock",
      reason: "Already running or executed in this exact IST minute (prevents double Telegram alerts)",
      timeIST: timeStrIST,
      minuteBucket,
    };
  }
  await setStateValue(LOCK_KEY, minuteBucket, 65, null, baseOrigin, false);

  // 1 KV Read for entire state
  let state = await loadCycleState(kv, baseOrigin, sessionDateStr);

  // Layer 2 Lock: Check persisted lastExecutedMinuteKey in KV state
  if (state.lastExecutedMinuteKey === minuteBucket) {
    return {
      status: "skipped_already_executed_this_minute",
      reason: "Batch already completed in this IST minute",
      timeIST: timeStrIST,
      minuteBucket,
      nextBatch: `${Math.floor(state.cursor / BATCH_SIZE) + 1} of 83`,
    };
  }

  let autoResetTriggeredAt9Am = false;

  // Automatic Daily Reset every day at 9:00 AM IST (540 mins)
  if (!forceManualRun && istMins >= 540 && state.lastDailyResetDate !== todayStr) {
    state = {
      cursor: 0,
      cycle: 1,
      hits: [],
      alertedSessionSymbols: [],
      sessionDate: todayStr,
      lastDailyResetDate: todayStr,
      lastExecutedMinuteKey: "",
    };
    autoResetTriggeredAt9Am = true;
  }

  const duplicatesAllowedNow = isDuplicateAllowedWindowIst(istNow);
  const duplicatesBlockedNow = isDuplicateBlockedWindowIst(istNow);
  const alertedSet = new Set(state.alertedSessionSymbols || []);

  const stocks = await getNseEqMasterList(kv, todayStr, baseOrigin);
  const totalStocks = stocks.length;
  const totalBatches = Math.ceil(totalStocks / BATCH_SIZE);

  let startIdx = state.cursor;
  if (isNaN(startIdx) || startIdx < 0 || startIdx >= totalStocks) startIdx = 0;
  const currentCycle = state.cycle;
  const existingHits = state.hits;

  const currentBatchNum = Math.floor(startIdx / BATCH_SIZE) + 1;
  const endIdx = Math.min(startIdx + BATCH_SIZE, totalStocks);
  const batch = stocks.slice(startIdx, endIdx);

  const isCycleEnd = endIdx >= totalStocks;
  const nextCursor = isCycleEnd ? 0 : endIdx;
  const nextBatchNum = isCycleEnd ? 1 : Math.floor(nextCursor / BATCH_SIZE) + 1;
  const nextCycle = isCycleEnd ? currentCycle + 1 : currentCycle;

  const quotes = await Promise.all(
    batch.map((stock, i) => fetchStockDrawdown(stock.symbol, startIdx + i))
  );

  let gate1FailedBothTypes = 0;
  let duplicateSkippedCount = 0;
  let nonLargeToSmallSkippedCount = 0;
  let type1MatchedCount = 0;
  let type2MatchedCount = 0;
  const passedGate1And2 = [];

  for (let i = 0; i < batch.length; i++) {
    const q = quotes[i];
    if (!q) continue;

    if (!q.matchType1DeepCrash && !q.matchType2StartPriceDiffAndMidDrop) {
      gate1FailedBothTypes++;
      continue;
    }

    // Outside 09:15 AM - 03:25 PM IST (i.e., 09:00-09:14 AM & after 03:25 PM until 01:00 AM):
    // - If stock ALREADY HIT during 09:15 AM - 03:25 PM (or earlier today): BLOCK IT (do not send to Telegram)
    // - If stock is a BRAND-NEW hit that did NOT hit earlier today: ALLOW IT (send to Telegram & record it)
    if (duplicatesBlockedNow && alertedSet.has(batch[i].symbol)) {
      duplicateSkippedCount++;
      continue;
    }

    if (q.matchType1DeepCrash) type1MatchedCount++;
    if (q.matchType2StartPriceDiffAndMidDrop) type2MatchedCount++;

    passedGate1And2.push({ stock: batch[i], quote: q });
  }

  const newHits = [];
  let newAlertsSent = 0;
  let telegramErrors = [];
  const { token, chatIds } = getTelegramConfig(env);

  if (passedGate1And2.length > 0) {
    // Fetch Market Cap for ALL Gate 1 & 2 candidates in this batch (up to 30) so we can strictly filter Large Cap -> Small Cap
    const mcapList = await Promise.all(
      passedGate1And2.map((m) => fetchCurrentMarketCapCrores(m.stock.symbol, m.quote.currentPrice))
    );

    const largeToSmallTargets = [];
    for (let i = 0; i < passedGate1And2.length; i++) {
      const { stock, quote } = passedGate1And2[i];
      const currentMcapCr = mcapList[i];
      const currentCapCategory = getMarketCapCategory(currentMcapCr);
      const currentMcapFormatted = formatMarketCap(currentMcapCr);
      const prevTop = computePrevTopMarketCap(currentMcapCr, quote.currentPrice, quote.allTimeHigh);

      // STRICT FILTER: Only stocks whose Prev Top was LARGE CAP (>= ₹85,000 Cr) and Now MCap is SMALL CAP (< ₹28,000 Cr)
      if (
        currentMcapCr !== null &&
        currentMcapCr > 0 &&
        prevTop.prevTopCategory === "LARGE CAP" &&
        currentCapCategory === "SMALL CAP"
      ) {
        largeToSmallTargets.push({
          stock,
          quote,
          currentMcapCr,
          currentMcapFormatted,
          currentCapCategory,
          prevTop,
        });
      } else {
        nonLargeToSmallSkippedCount++;
      }
    }

    if (largeToSmallTargets.length > 0) {
      const exchangeItems = await fetchExchangeFeeds();
      const targets = largeToSmallTargets.slice(0, MAX_MATCHES_PER_RUN);
      const newsReports = await Promise.all(
        targets.map((m, idx) => checkStockMarketNews(m.stock, exchangeItems, idx < 10))
      );

      const telegramBlocks = [];

      for (let i = 0; i < targets.length; i++) {
        const { stock, quote, currentMcapCr, currentMcapFormatted, currentCapCategory, prevTop } = targets[i];
        const newsReport = newsReports[i];

        const hitNumber = existingHits.length + 1;
        const hitRecord = {
          cycle: currentCycle,
          hitNumber,
          batchNumber: `${currentBatchNum}/${totalBatches}`,
          matchTypeLabel: quote.matchTypeLabel,
          symbol: stock.symbol,
          name: stock.name,
          currentPrice: quote.currentPrice,
          allTimeHigh: quote.allTimeHigh,
          drawdownPct: quote.drawdownPct,
          startPrice: quote.startPrice,
          startYear: quote.startYear,
          startToCmpPriceDiff: quote.startToCmpPriceDiff,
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
        alertedSet.add(stock.symbol);

        const safeTitle = newsReport.headlines.length > 0 ? escapeHtml(newsReport.headlines[0].title) : "";
        const safeSource = newsReport.headlines.length > 0 ? escapeHtml(newsReport.headlines[0].source) : "";
        const topHeadline =
          newsReport.headlines.length > 0
            ? `${newsReport.headlines[0].sentiment} (${safeSource}): ${safeTitle}${
                newsReport.headlines[0].link ? ` (<a href="${newsReport.headlines[0].link}">Link</a>)` : ""
              }`
            : "⚪ NO NEWS (Past 48h)";

        const startDiffText =
          quote.startPrice !== null && quote.startToCmpPriceDiff !== null
            ? `📈 IPO Start${quote.startYear ? ` (${quote.startYear})` : ""}: ₹${quote.startPrice} → ₹${quote.currentPrice} (<b>${formatRupeeDiff(quote.startToCmpPriceDiff)} diff</b>)\n`
            : "";

        telegramBlocks.push(
          `<b>#${hitNumber}. ${escapeHtml(stock.name)}</b> (<code>${escapeHtml(stock.symbol)}</code>) — <b>${quote.drawdownPct}%</b>\n` +
            `🏷 <b>${quote.matchTypeLabel}</b>\n` +
            `💰 CMP: <b>₹${quote.currentPrice}</b> | ATH: ₹${quote.allTimeHigh} (<b>${quote.drawdownPct}%</b>)\n` +
            startDiffText +
            `Now MCap: ${currentMcapFormatted} [<b>${currentCapCategory}</b>] | Prev Top: ${prevTop.prevTopMcapFormatted} [<b>${prevTop.prevTopCategory}</b>]\n` +
            `📰 ${topHeadline}`
        );
      }

      if (telegramBlocks.length > 0 && token && chatIds.length > 0) {
        const dupModeLabel = duplicatesAllowedNow
          ? "Duplicates ALLOWED (9:15 AM–3:25 PM)"
          : "NEW Hits Only (9:15 AM–3:25 PM Hits BLOCKED)";
        const resetNote = autoResetTriggeredAt9Am ? " | 🔄 Auto-Reset at 9:00 AM" : "";
        const header =
          `🚨 <b>CYCLE #${currentCycle} | NSE BATCH ${currentBatchNum}/${totalBatches} — LARGE CAP → SMALL CAP (${telegramBlocks.length} Matched | ${timeStrIST} IST)</b>\n` +
          `Scanned Stocks: ${startIdx}–${endIdx - 1} | ${dupModeLabel}${resetNote}`;
        const footer = `✅ <b>Batch ${currentBatchNum}/${totalBatches} Complete</b> — Next: <b>Batch ${nextBatchNum}/${totalBatches}</b> (${nextCursor}–${Math.min(nextCursor + BATCH_SIZE - 1, totalStocks - 1)})`;
        const tgResult = await sendTelegramDigestChunks(token, chatIds, header, telegramBlocks, footer);
        newAlertsSent = tgResult.sentCount;
        telegramErrors = tgResult.errors;
      } else if (telegramBlocks.length > 0) {
        telegramErrors.push("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured");
      }
    }
  }

  let overallSummarySent = false;
  let kvSaved = false;
  const updatedAlertedList = Array.from(alertedSet);

  if (isCycleEnd) {
    const summaryRes = await sendOverallCycleMatchesToTelegram(
      token,
      chatIds,
      currentCycle,
      totalBatches,
      totalStocks,
      existingHits,
      timeStrIST,
      nextCycle
    );
    overallSummarySent = summaryRes.sentCount > 0;
    if (summaryRes.errors.length > 0) telegramErrors.push(...summaryRes.errors);

    kvSaved = await saveCycleState(
      {
        cursor: 0,
        cycle: nextCycle,
        hits: [],
        alertedSessionSymbols: updatedAlertedList,
        sessionDate: sessionDateStr,
        lastDailyResetDate: state.lastDailyResetDate || todayStr,
        lastExecutedMinuteKey: minuteBucket,
      },
      kv,
      baseOrigin,
      sessionDateStr
    );
  } else {
    kvSaved = await saveCycleState(
      {
        cursor: nextCursor,
        cycle: currentCycle,
        hits: existingHits,
        alertedSessionSymbols: updatedAlertedList,
        sessionDate: sessionDateStr,
        lastDailyResetDate: state.lastDailyResetDate || todayStr,
        lastExecutedMinuteKey: minuteBucket,
      },
      kv,
      baseOrigin,
      sessionDateStr
    );
  }

  return {
    status: "executed",
    mode: "STRICT_LARGE_TO_SMALL_CAP_ONLY_V29",
    marketCapFilter: "ONLY Prev Top LARGE CAP (>= ₹85,000 Cr) -> Now SMALL CAP (< ₹28,000 Cr)",
    dateIST: todayStr,
    timeIST: timeStrIST,
    minuteBucket,
    activeScheduleWindowIST: "09:00 AM IST to 01:00 AM IST (16 Hours/Day)",
    pausedWindowIST: "01:00 AM IST to 09:00 AM IST (8 Hours — 0 KV writes)",
    autoResetTriggeredAt9Am,
    duplicateMode: duplicatesAllowedNow
      ? "ALLOWED (9:15 AM - 3:25 PM IST)"
      : "NEW HITS ONLY (9:15 AM - 3:25 PM HITS BLOCKED)",
    duplicateStocksSkippedNow: duplicateSkippedCount,
    nonLargeToSmallCapSkippedNow: nonLargeToSmallSkippedCount,
    totalUniqueSymbolsHitToday: updatedAlertedList.length,
    cycleNumber: currentCycle,
    completedBatch: `${currentBatchNum} of ${totalBatches}`,
    cycleCompletedAndAutoReset: isCycleEnd,
    overallMatchesSummarySentToTelegram: overallSummarySent,
    telegramErrors,
    kvWriteSucceeded: kvSaved,
    nextCycleNumber: nextCycle,
    nextBatch: `${nextBatchNum} of ${totalBatches}`,
    activeEqStocksCount: totalStocks,
    scannedRange: `${startIdx}-${endIdx - 1} of ${totalStocks}`,
    symbolsInBatch: batch.map((s) => s.symbol),
    cursorNext: nextCursor,
    type1DeepCrashMatchedCount: type1MatchedCount,
    type2StartPriceDiffAndMidDropMatchedCount: type2MatchedCount,
    gate1FailedBothTypes,
    passedGate1And2Count: passedGate1And2.length,
    newStocksSentToTelegramNow: newAlertsSent,
    totalHitsInThisCycle: existingHits.length,
    newHitsInThisBatch: newHits,
  };
}

// Layer 3 Lock: Single-flight promise per Worker isolate so overlapping requests share one scan
async function runStrictOrderConditionalDupScan(env, baseOrigin = DEFAULT_ORIGIN, forceManualRun = false) {
  if (IN_FLIGHT_PROMISE) {
    return await IN_FLIGHT_PROMISE;
  }
  IN_FLIGHT_PROMISE = executeScanInternal(env, baseOrigin, forceManualRun).finally(() => {
    IN_FLIGHT_PROMISE = null;
  });
  return await IN_FLIGHT_PROMISE;
}

export default {
  async scheduled(event, env, ctx) {
    const istNow = getIstDate();
    if (!isWithin16HourActiveWindowIst(istNow)) {
      return; // Skip 01:00 AM – 08:59 AM IST without using any KV reads or writes
    }
    ctx.waitUntil(
      runStrictOrderConditionalDupScan(env, DEFAULT_ORIGIN, false).catch((err) =>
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
      const sessionDateStr = getSessionResetDateStr(istNow);

      if (url.pathname === "/run") {
        const res = await runStrictOrderConditionalDupScan(env, baseOrigin, true);
        return Response.json(res);
      }

      if (url.pathname === "/reset") {
        MEM_STORE.delete(LOCK_KEY);
        const clearBlocked = url.searchParams.get("clear_blocked") === "1";
        const existingState = clearBlocked ? null : await loadCycleState(kv, baseOrigin, sessionDateStr);
        const preservedBlocked = clearBlocked ? [] : (existingState?.alertedSessionSymbols || []);
        const saved = await saveCycleState(
          {
            cursor: 0,
            cycle: 1,
            hits: [],
            alertedSessionSymbols: preservedBlocked,
            sessionDate: sessionDateStr,
            lastDailyResetDate: todayStr,
            lastExecutedMinuteKey: "",
          },
          kv,
          baseOrigin,
          sessionDateStr
        );
        return Response.json({
          status: "reset_complete",
          kvWriteSucceeded: saved,
          cycleNumber: 1,
          nextBatch: "1 of 83",
          cursorNext: 0,
          preservedBlockedSymbolsCount: preservedBlocked.length,
        });
      }

      if (url.pathname === "/hits") {
        const state = await loadCycleState(kv, baseOrigin, sessionDateStr);
        return Response.json({
          dateIST: todayStr,
          currentCycle: state.cycle,
          marketCapFilter: "ONLY Prev Top LARGE CAP -> Now SMALL CAP",
          duplicateModeNow: isDuplicateAllowedWindowIst(istNow)
            ? "ALLOWED (9:15 AM - 3:25 PM IST)"
            : "NEW HITS ONLY (9:15 AM - 3:25 PM HITS BLOCKED)",
          totalUniqueSymbolsHitToday: state.alertedSessionSymbols.length,
          alreadyHitSymbolsList: state.alertedSessionSymbols,
          totalHitsInCurrentCycle: state.hits.length,
          hits: state.hits,
        });
      }

      if (url.pathname === "/stocks") {
        const stocks = await getNseEqMasterList(kv, todayStr, baseOrigin);
        const totalBatches = Math.ceil(stocks.length / BATCH_SIZE);
        const q = (url.searchParams.get("q") || "").trim().toUpperCase();
        const mapped = stocks.map((st, idx) => ({
          index: idx,
          batch: `${Math.floor(idx / BATCH_SIZE) + 1}/${totalBatches}`,
          symbol: st.symbol,
          name: st.name,
        }));
        const filtered = q
          ? mapped.filter((s) => s.symbol.includes(q) || s.name.toUpperCase().includes(q))
          : mapped;
        return Response.json({
          dateIST: todayStr,
          totalActiveEqStocks: stocks.length,
          totalBatches,
          batchSize: BATCH_SIZE,
          filterQuery: q || "ALL",
          returnedCount: filtered.length,
          stocks: filtered,
        });
      }

      if (url.pathname === "/check") {
        const sym = (url.searchParams.get("symbol") || "").trim().toUpperCase();
        if (!sym) {
          return Response.json({ error: "Provide ?symbol=SAMMAANCAP" }, { status: 400 });
        }
        const state = await loadCycleState(kv, baseOrigin, sessionDateStr);
        const alreadyHitToday = (state.alertedSessionSymbols || []).includes(sym);
        const quote = await fetchStockDrawdown(sym, 0);
        if (!quote) {
          return Response.json({ symbol: sym, error: "Quote unavailable on Yahoo Finance (.NS)" }, { status: 404 });
        }

        const passGate1 = quote.matchType1DeepCrash || quote.matchType2StartPriceDiffAndMidDrop;
        const currentMcapCr = await fetchCurrentMarketCapCrores(sym, quote.currentPrice);
        const currentCapCategory = getMarketCapCategory(currentMcapCr);
        const currentMcapFormatted = formatMarketCap(currentMcapCr);
        const prevTop = computePrevTopMarketCap(currentMcapCr, quote.currentPrice, quote.allTimeHigh);
        const isLargeToSmallCap =
          currentMcapCr !== null &&
          currentMcapCr > 0 &&
          prevTop.prevTopCategory === "LARGE CAP" &&
          currentCapCategory === "SMALL CAP";

        let newsReport = null;
        if (passGate1 && isLargeToSmallCap) {
          const exchangeItems = await fetchExchangeFeeds();
          newsReport = await checkStockMarketNews(
            { symbol: sym, name: sym, normName: normalizeText(sym) },
            exchangeItems,
            true
          );
        }

        return Response.json({
          symbol: sym,
          alreadyHitToday,
          willSendAfter325Pm: passGate1 && isLargeToSmallCap && !alreadyHitToday,
          quote,
          mcapLine: `Now MCap: ${currentMcapFormatted} [${currentCapCategory}] | Prev Top: ${prevTop.prevTopMcapFormatted} [${prevTop.prevTopCategory}]`,
          currentMarketCapCr: currentMcapCr,
          currentMarketCapFormatted,
          currentCapCategory,
          prevTopMarketCapCr: prevTop.prevTopMcapCr,
          prevTopMarketCapFormatted: prevTop.prevTopMcapFormatted,
          prevTopCapCategory: prevTop.prevTopCategory,
          isLargeToSmallCap,
          passedAllGates: passGate1 && isLargeToSmallCap,
          newsReport: newsReport || "Skipped Gate 3 because setup or Large Cap -> Small Cap rule did not match",
        });
      }

      if (url.pathname === "/status") {
        const state = await loadCycleState(kv, baseOrigin, sessionDateStr);
        const nextBatchNum = Math.floor(state.cursor / BATCH_SIZE) + 1;
        return Response.json({
          status: "ok",
          mode: "STRICT_LARGE_TO_SMALL_CAP_ONLY_V29",
          marketCapFilter: "ONLY Prev Top LARGE CAP (>= ₹85,000 Cr) -> Now SMALL CAP (< ₹28,000 Cr)",
          currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
          activeScanScheduleIST: "09:00 AM IST to 01:00 AM IST (16 Hours/Day — 960 mins)",
          pausedHoursIST: "01:00 AM IST to 09:00 AM IST (8 Hours — 0 KV writes)",
          isWithinActiveWindowNow: isWithin16HourActiveWindowIst(istNow),
          dailyAutoResetTimeIST: "09:00 AM IST (Resets daily session & cycle at 9:00 AM IST)",
          duplicateAllowedWindowIST: "09:15 AM to 03:25 PM IST (All matching stocks sent & recorded)",
          duplicateBlockedWindowIST: "09:00–09:14 AM IST & 03:26 PM–01:00 AM IST (9:15–3:25 hits BLOCKED; only brand-new hits sent)",
          duplicatesAllowedNow: isDuplicateAllowedWindowIst(istNow),
          rules: {
            type1: "IPO Start -> Peak ATH -> Current Price drops <= -90.0% from ATH (& CMP > ₹1)",
            type2: "IPO Start -> Peak ATH -> Current Price drops -70.0% to -90.0% from ATH AND (CMP - IPO Start) between -₹100 and +₹10 (no min price limit)",
            marketCapTransition: "Prev Top LARGE CAP (>= ₹85,000 Cr) -> Now SMALL CAP (< ₹28,000 Cr)",
          },
          lastDailyResetDate: state.lastDailyResetDate || "Not yet today",
          lastExecutedMinuteKey: state.lastExecutedMinuteKey || "None",
          totalUniqueSymbolsHitToday: state.alertedSessionSymbols.length,
          currentCycle: state.cycle,
          batchSizePerRun: BATCH_SIZE,
          nextScheduledBatch: `${nextBatchNum} of 83`,
          currentCursor: state.cursor,
          kvBindingAttached: Boolean(kv),
          kvWritesPerRun: 1,
          totalHitsInCurrentCycle: state.hits.length,
        });
      }

      return new Response(
        `NSE Strict Sequential Large-Cap to Small-Cap Scanner V29 Active.\n` +
        `Filter: Type 1 (ATH <= -90%, CMP > ₹1) OR Type 2 (IPO Start Diff -₹100 to +₹10 & ATH -70% to -90%, no min price limit) + ONLY Prev Top LARGE CAP -> Now SMALL CAP.\n` +
        `Endpoints: /run | /reset | /hits | /stocks | /check?symbol=SAMMAANCAP | /status`,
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
