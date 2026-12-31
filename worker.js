const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;
const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const NSE_GNEWS_RSS_URL = new URL(
  "/rss/search?q=site:nseindia.com+corporate+announcements+OR+financial+results+OR+dividend&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com"
).href;

// Drawdown scanner & global price threshold configuration
const MIN_DRAWDOWN_PCT = -90.0;
const MIN_CURRENT_PRICE = 50.0;
const BATCH_SIZE = 20;
const MAX_MATCHES_PER_RUN = 6;

// Corporate catalyst keywords whitelist for general news stream
// (Excluded: M&A, Demergers, Joint Ventures, Fundraising, QIP, Rights Issue, Preferential, Allotment, Security, Promoter/Insider, Orders/Contracts, Credit Ratings)
const ALLOWED_KEYWORDS = [
  "result",
  "results",
  "financial",
  "revenue",
  "profit",
  "loss",
  "dividend",
  "devident",
  "bonus",
  "split",
  "sub-division",
  "buyback",
  "capex",
  "capacity",
  "commissioning",
  "commercial production",
  "usfda",
  "approval",
  "launch",
  "bulk deal",
  "block deal",
  "surveillance",
  "circuit",
  "event",
  "events",
  "announcement",
  "report",
];

// Specific suspended, SME, or ETF/MF scrips/symbols to always ignore
const BLOCKED_SCRIPS = [
  "533400",
  "FCONSUMER",
  "FUTURE CONSUMER",
  "DYNAMIC",
  "DYNAMIC SERVICES",
  "544846",
  "534673",
  "530907",
  "545045",
];

// Restricted / Surveillance / SME / Z-group suffixes to block if present in text
const BLOCKED_SERIES_REGEX = /-(BE|BZ|BL|BT|SM|ST|SZ|IT|Z)\b/i;

// ETF / Mutual Fund / Fixed Term Plan / Index Fund / REIT / InvIT / Scheme patterns to block
const BLOCKED_INSTRUMENT_REGEX = /\b(ETF|ETFS|MUTUAL FUND|FIXED TERM PLAN|FIXED MATURITY PLAN|FMP|INDEX FUND|FOF|FUND OF FUNDS|LIQUIDBEES|GOLD BEES|SILVER BEES|NIFTY BEES|BANK BEES|REIT|INVIT|AMC|SCHEME|DIRECT PLAN|REGULAR PLAN|GROWTH OPTION|DIVIDEND PAYOUT|DIVIDEND REINVESTMENT|IDCW)\b/i;

// Routine compliance noise, ETF/MF NAV, & insolvency phrases blocked for general corporate news
const BLOCKED_PHRASES = [
  "nav as on",
  "nav as of",
  "daily nav",
  "net asset value",
  "fixed term plan",
  "fixed maturity plan",
  "dividend payout",
  "dividend reinvestment",
  "scheme information document",
  "statement of additional information",
  "key information memorandum",
  "idcw",
  "closure of trading window",
  "trading window",
  "newspaper publication",
  "newspaper advertisement",
  "loss of share certificate",
  "duplicate share",
  "re-lodgement",
  "regulation 57",
  "regulation 60(2)",
  "non-convertible debenture",
  "interest payment",
  "principal payment",
  "order passed",
  "clarification regarding disclosure of order",
  "clarification on price movement",
  // Suspended / NCLT insolvency (CIRP) filings
  "corporate insolvency",
  "cirp",
  "resolution professional",
  "committee of creditors",
  "insolvency and bankruptcy",
  "ibbi",
  "liquidation",
  "debt",
  "price",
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

// Fetch & cache NSE EQUITY_L.csv once per day with permanent backup fallback
async function getActiveEqMasterList(kv, todayStr) {
  const kvKey = `nse_eq_master_full_${todayStr}`;
  const backupKey = "nse_eq_master_full_latest";

  const cachedRaw = await kv.get(kvKey);
  if (cachedRaw) {
    const parsed = JSON.parse(cachedRaw);
    const eqByNorm = new Map();
    for (const s of parsed.eqStocks) {
      eqByNorm.set(s.normName, s);
    }
    return {
      loaded: true,
      fromCache: true,
      eqCount: parsed.eqStocks.length,
      nonEqCount: parsed.nonEq.length,
      eqStocks: parsed.eqStocks,
      eqByNorm,
      eqSet: new Set(parsed.eqStocks.map((s) => s.normName)),
      nonEqSet: new Set(parsed.nonEq),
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
        const nonEqList = [];

        for (let i = 1; i < lines.length; i++) {
          const cols = parseCsvLine(lines[i]);
          const symbol = (cols[symIdx >= 0 ? symIdx : 0] || "").trim().toUpperCase();
          const compName = (cols[nameIdx >= 0 ? nameIdx : 1] || "").trim();
          const series = (cols[seriesIdx >= 0 ? seriesIdx : 2] || "").trim().toUpperCase();
          const norm = normalizeCompanyName(compName);
          if (!symbol || !norm) continue;

          if (series === "EQ") {
            if (!BLOCKED_SCRIPS.includes(symbol)) {
              eqStocks.push({ symbol, name: compName, normName: norm });
            }
          } else {
            nonEqList.push(norm);
          }
        }

        const payload = JSON.stringify({ eqStocks, nonEq: nonEqList });
        await Promise.all([
          kv.put(kvKey, payload, { expirationTtl: 172800 }),
          kv.put(backupKey, payload),
        ]);

        const eqByNorm = new Map();
        for (const s of eqStocks) {
          eqByNorm.set(s.normName, s);
        }

        return {
          loaded: true,
          fromCache: false,
          eqCount: eqStocks.length,
          nonEqCount: nonEqList.length,
          eqStocks,
          eqByNorm,
          eqSet: new Set(eqStocks.map((s) => s.normName)),
          nonEqSet: new Set(nonEqList),
        };
      }
    }
  } catch (e) {
    // Fall back to backupKey below
  }

  const backupRaw = await kv.get(backupKey);
  if (backupRaw) {
    const parsed = JSON.parse(backupRaw);
    const eqByNorm = new Map();
    for (const s of parsed.eqStocks) {
      eqByNorm.set(s.normName, s);
    }
    return {
      loaded: true,
      fromCache: true,
      fromBackup: true,
      eqCount: parsed.eqStocks.length,
      nonEqCount: parsed.nonEq.length,
      eqStocks: parsed.eqStocks,
      eqByNorm,
      eqSet: new Set(parsed.eqStocks.map((s) => s.normName)),
      nonEqSet: new Set(parsed.nonEq),
    };
  }

  return {
    loaded: false,
    fromCache: false,
    eqCount: 0,
    nonEqCount: 0,
    eqStocks: [],
    eqByNorm: new Map(),
    eqSet: new Set(),
    nonEqSet: new Set(),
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

function matchActiveNseEqStock(title, eqMaster) {
  if (!eqMaster || !eqMaster.loaded) return null;
  const cleanCompanyPart = title.split(" - ")[0].split(" | ")[0];
  const normCompany = normalizeCompanyName(cleanCompanyPart);
  if (!normCompany) return null;
  if (eqMaster.nonEqSet.has(normCompany) && !eqMaster.eqSet.has(normCompany)) {
    return null;
  }
  return eqMaster.eqByNorm.get(normCompany) || null;
}

function isTradableEquity(title, description, source, eqMaster) {
  const upperTitle = title.toUpperCase();
  const upperCombined = `${title} ${description}`.toUpperCase();

  if (BLOCKED_SCRIPS.some((s) => upperTitle.includes(s))) {
    return { valid: false, reason: "blocked_scrip" };
  }

  if (BLOCKED_INSTRUMENT_REGEX.test(upperCombined)) {
    return { valid: false, reason: "blocked_etf_or_mutual_fund" };
  }

  if (BLOCKED_SERIES_REGEX.test(upperCombined)) {
    return { valid: false, reason: "blocked_series_suffix" };
  }

  const scripMatch = title.match(/\((\d{6})\)/);
  if (scripMatch && scripMatch[1].startsWith("9")) {
    return { valid: false, reason: "debt_scrip" };
  }

  if (eqMaster && eqMaster.loaded) {
    const matchedEq = matchActiveNseEqStock(title, eqMaster);
    if (!matchedEq) {
      return { valid: false, reason: "not_active_nse_EQ_series" };
    }
    return { valid: true, nseStock: matchedEq };
  }

  return { valid: true, nseStock: null };
}

function classifyFiling(title, description, source = "BSE", eqMaster = null) {
  const equityCheck = isTradableEquity(title, description, source, eqMaster);
  if (!equityCheck.valid) {
    return { allowed: false, reason: equityCheck.reason };
  }

  const text = `${title} ${description}`.toLowerCase();

  if (BLOCKED_PHRASES.some((phrase) => text.includes(phrase))) {
    return { allowed: false, reason: "blocked_noise_or_nav" };
  }

  const matchedKeywords = ALLOWED_KEYWORDS.filter((kw) => text.includes(kw));
  if (matchedKeywords.length === 0) {
    return { allowed: false, reason: "no_allowed_keyword" };
  }

  const badSignals = [
    "net loss",
    "loss widens",
    "incurred loss",
    "loss of",
    "decline",
    "negative outlook",
    "default",
    "fraud",
    "penalty",
    "fine imposed",
    "sebi order",
    "show cause",
    "suspension",
    "asm",
    "gsm",
    "additional surveillance",
    "graded surveillance",
    "strike",
    "shutdown",
  ];

  const goodSignals = [
    "profit",
    "net profit",
    "positive outlook",
    "dividend",
    "devident",
    "bonus",
    "split",
    "sub-division",
    "buyback",
    "capex",
    "capacity",
    "commissioning",
    "commercial production",
    "usfda",
    "approval",
    "launch",
  ];

  const isBad = badSignals.some((sig) => text.includes(sig));
  const isGood = goodSignals.some((sig) => text.includes(sig));

  let sentimentPrefix = "🟡 CATALYST NEWS";
  if (isBad && !isGood) {
    sentimentPrefix = "🔴 BAD NEWS";
  } else if (isGood && !isBad) {
    sentimentPrefix = "🟢 GOOD NEWS";
  } else if (isBad && isGood) {
    sentimentPrefix = "🔴 BAD NEWS";
  }

  let categoryLabel = "CORPORATE EVENT";
  if (text.includes("bulk deal") || text.includes("block deal")) {
    categoryLabel = "BULK / BLOCK DEAL";
  } else if (text.includes("surveillance") || text.includes("circuit") || text.includes("asm") || text.includes("gsm")) {
    sentimentPrefix = "🔴 BAD NEWS";
    categoryLabel = "EXCHANGE SURVEILLANCE / CIRCUIT";
  } else if (text.includes("result") || text.includes("financial") || text.includes("revenue") || text.includes("profit") || text.includes("loss")) {
    categoryLabel = "FINANCIAL RESULTS";
  } else if (text.includes("dividend") || text.includes("devident")) {
    sentimentPrefix = "🟢 GOOD NEWS";
    categoryLabel = "DIVIDEND UPDATE";
  } else if (text.includes("bonus") || text.includes("split") || text.includes("sub-division")) {
    sentimentPrefix = "🟢 GOOD NEWS";
    categoryLabel = "BONUS / STOCK SPLIT";
  } else if (text.includes("buyback")) {
    sentimentPrefix = "🟢 GOOD NEWS";
    categoryLabel = "SHARE BUYBACK";
  } else if (text.includes("capex") || text.includes("capacity") || text.includes("commissioning") || text.includes("commercial production") || text.includes("usfda") || text.includes("approval") || text.includes("launch")) {
    sentimentPrefix = "🟢 GOOD NEWS";
    categoryLabel = "EXPANSION / REGULATORY APPROVAL";
  }

  const badge = `${sentimentPrefix} | ${categoryLabel}`;
  return {
    allowed: true,
    sentiment: sentimentPrefix,
    badge,
    matchedKeywords,
    nseStock: equityCheck.nseStock,
  };
}

// Unblocked sentiment classifier for -90% drawdown stock news (never drops news)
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
      return { source: sourceLabel, ok: false, status: resp.status, snippet: rawText.slice(0, 180), items: [] };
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
      const guid = extractTag(block, "guid") || extractTag(block, "id") || link || `${sourceLabel}_${title}_${pubDate}`;

      return { source: sourceLabel, guid, title, link, description, pubDate };
    });

    return { source: sourceLabel, ok: true, status: resp.status, snippet: rawText.slice(0, 180), items };
  } catch (err) {
    return { source: sourceLabel, ok: false, status: 0, snippet: String(err), items: [] };
  }
}

async function fetchAllFeeds() {
  const [bse, nse] = await Promise.all([
    fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/"),
    fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/"),
  ]);

  let nseFallback = null;
  let nseItems = nse.items;

  if (nseItems.length === 0) {
    nseFallback = await fetchXmlFeed(NSE_GNEWS_RSS_URL, "NSE-WEB", null);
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

  const activeSources = [];
  if (bse.items.length > 0) activeSources.push("BSE");
  if (nse.items.length > 0) activeSources.push("NSE");
  else if (nseFallback && nseFallback.items.length > 0) activeSources.push("NSE-WEB");

  return {
    activeSource: activeSources.length > 0 ? activeSources.join("+") : "NONE",
    status: bse.status || nse.status,
    items: combinedItems,
    bseDebug: { status: bse.status, count: bse.items.length },
    nseDebug: { status: nse.status, count: nse.items.length },
    nseFallbackDebug: nseFallback ? { status: nseFallback.status, count: nseFallback.items.length } : null,
  };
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

// Check exchange feeds + Google News RSS for a specific stock without blocking any news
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

// 1. Sequential NSE -90% Drawdown Scanner (CMP > ₹50, runs 24/7 across all ~2,473 EQ stocks)
async function processDrawdown90Scan(env, kv, eqMaster, exchangeItems, todayStr, timeStrIST, customBatchSize = null) {
  const { token, chatIds } = getTelegramConfig(env);
  if (!eqMaster.loaded || eqMaster.eqStocks.length === 0) {
    return { status: "error", reason: "NSE EQUITY_L.csv not loaded" };
  }

  const cursorKey = "drawdown90_cursor_idx";
  const hitsKey = `drawdown90_hits_${todayStr}`;

  const [cursorRaw, hitsRaw] = await Promise.all([
    kv.get(cursorKey),
    kv.get(hitsKey),
  ]);

  const totalStocks = eqMaster.eqStocks.length;
  let startIdx = Number(cursorRaw) || 0;
  if (startIdx >= totalStocks) startIdx = 0;

  const size = Math.min(30, Math.max(1, Number(customBatchSize) || BATCH_SIZE));
  const endIdx = Math.min(startIdx + size, totalStocks);
  const batch = eqMaster.eqStocks.slice(startIdx, endIdx);

  const savedHits = hitsRaw ? JSON.parse(hitsRaw) : [];
  const alertedSymbolsToday = new Set(savedHits.map((h) => h.symbol));

  const quotes = await Promise.all(
    batch.map((stock, idx) => fetchStockDrawdown(stock.symbol, idx))
  );

  const batchMatches = [];
  for (let i = 0; i < batch.length; i++) {
    const q = quotes[i];
    if (q && q.drawdownPct <= MIN_DRAWDOWN_PCT && q.currentPrice > MIN_CURRENT_PRICE) {
      batchMatches.push({ stock: batch[i], quote: q });
    }
  }

  let processedCount = 0;
  let alertsSent = 0;
  let hitsUpdated = false;
  let deferredRemaining = false;

  for (const match of batchMatches) {
    if (alertedSymbolsToday.has(match.stock.symbol)) {
      continue;
    }

    if (processedCount >= MAX_MATCHES_PER_RUN) {
      deferredRemaining = true;
      break;
    }

    processedCount++;
    const newsResult = await checkStockMarketNews(match.stock, exchangeItems);

    let newsSection = `📰 <b>News Status:</b> ⚪ NO NEWS — No recent exchange or market news found.`;
    if (newsResult.hasNews) {
      const lines = newsResult.items.map((n) => {
        const cleanTitle = escapeHtml(n.title);
        const linkPart = n.link ? ` (<a href="${n.link}">Source</a>)` : "";
        return `• ${n.sentiment}: ${cleanTitle}${linkPart}`;
      });
      newsSection = `📰 <b>News Status:</b> ${newsResult.overallStatus}\n` + lines.join("\n");
    }

    const msg =
      `📉 <b>NSE -90%+ DRAWDOWN ALERT (${match.quote.drawdownPct}%)</b>\n` +
      `🏢 <b>${escapeHtml(match.stock.name)}</b> (<code>${match.stock.symbol}</code>)\n` +
      `💰 <b>CMP:</b> ₹${match.quote.currentPrice} (&gt; ₹${MIN_CURRENT_PRICE}) | <b>ATH:</b> ₹${match.quote.allTimeHigh}\n` +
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
    scannedRange: `${startIdx}-${endIdx - 1} of ${totalStocks}`,
    cursorNext: nextIdx,
    deferredForSubrequestSafety: deferredRemaining,
    matchesInBatch: batchMatches.length,
    newDrawdownAlertsSent: alertsSent,
    totalDrawdownHitsToday: savedHits.length,
  };
}

// 2. BSE/NSE Corporate Filings Stream (strictly active NSE EQ & CMP > ₹50, 08:00 AM - 09:00 PM IST)
async function processCorporateAnnouncements(env, kv, eqMaster, feed, todayStr, timeStrIST, { seedOnly = false, bypassTimeGuard = false } = {}) {
  const istNow = getIstDate();
  const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();

  if (!bypassTimeGuard && (istMinutes < 480 || istMinutes > 1260)) {
    return { skipped: true, reason: "Outside 08:00 AM - 09:00 PM IST window" };
  }

  const { token, chatIds } = getTelegramConfig(env);
  if ((!token || chatIds.length === 0) && !seedOnly) {
    return { skipped: true, reason: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID" };
  }

  const kvKey = `seen_sent_${todayStr}`;
  const savedRaw = await kv.get(kvKey);
  const savedEntries = savedRaw ? JSON.parse(savedRaw) : [];
  const seenSentIds = new Set(savedEntries.map((entry) => (typeof entry === "string" ? entry : entry.id)));

  let needsKvWrite = false;
  let alertsSent = 0;
  let filteredOut = 0;
  let filteredBelow50 = 0;

  const maxAlertsPerRun = Math.max(1, Math.floor(8 / Math.max(1, chatIds.length)));

  for (const item of [...feed.items].reverse()) {
    if (!item.guid || seenSentIds.has(item.guid)) continue;

    const check = classifyFiling(item.title, item.description, item.source, eqMaster);
    if (!check.allowed || !check.nseStock) {
      filteredOut++;
      continue;
    }

    if (seedOnly) {
      seenSentIds.add(item.guid);
      savedEntries.push({
        id: item.guid,
        source: item.source,
        symbol: check.nseStock.symbol,
        badge: "SEEDED",
        title: item.title,
        link: item.link,
        timeIST: timeStrIST,
      });
      needsKvWrite = true;
      continue;
    }

    if (alertsSent >= maxAlertsPerRun) continue;

    const quote = await fetchStockDrawdown(check.nseStock.symbol, alertsSent);
    if (!quote || quote.currentPrice <= MIN_CURRENT_PRICE) {
      filteredBelow50++;
      seenSentIds.add(item.guid);
      savedEntries.push({
        id: item.guid,
        source: item.source,
        symbol: check.nseStock.symbol,
        badge: "SKIPPED_PRICE_BELOW_50",
        price: quote ? quote.currentPrice : null,
        title: item.title,
        timeIST: timeStrIST,
      });
      needsKvWrite = true;
      continue;
    }

    const msg =
      `<b>${check.badge} (${item.source})</b>\n` +
      `🏢 <b>${escapeHtml(item.title)}</b> (<code>${check.nseStock.symbol}</code>)\n` +
      `💰 <b>CMP:</b> ₹${quote.currentPrice} | <b>ATH:</b> ₹${quote.allTimeHigh} (${quote.drawdownPct}%)\n` +
      (item.pubDate ? `🕒 ${escapeHtml(item.pubDate)}\n\n` : "\n") +
      (item.description ? `📝 ${escapeHtml(item.description.slice(0, 500))}\n\n` : "") +
      (item.link ? `📄 <a href="${item.link}">Open Official ${item.source} Filing</a>` : "");

    const delivered = await sendTelegramAlert(token, chatIds, msg);
    if (delivered > 0) {
      seenSentIds.add(item.guid);
      savedEntries.push({
        id: item.guid,
        source: item.source,
        symbol: check.nseStock.symbol,
        price: quote.currentPrice,
        badge: check.badge,
        title: item.title,
        link: item.link,
        timeIST: timeStrIST,
      });
      alertsSent++;
      needsKvWrite = true;
    }
  }

  if (needsKvWrite) {
    await kv.put(kvKey, JSON.stringify(savedEntries), { expirationTtl: 172800 });
  }

  return {
    activeSource: feed.activeSource,
    fetchedTotal: feed.items.length,
    filteredOutNoiseOrNonEq: filteredOut,
    filteredOutBelowPrice50: filteredBelow50,
    newCorporateAlertsSent: alertsSent,
    totalCorporateTrackedToday: savedEntries.length,
  };
}

async function runCombinedCycle(env, options = {}) {
  const kv = getKv(env);
  if (!kv) {
    return { status: "error", reason: "Missing KV binding (configure NEWS_KV or MARKET_KV)" };
  }

  const istNow = getIstDate();
  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);

  const [eqMaster, feed] = await Promise.all([
    getActiveEqMasterList(kv, todayStr),
    fetchAllFeeds(),
  ]);

  const drawdownResult = await processDrawdown90Scan(
    env,
    kv,
    eqMaster,
    feed.items,
    todayStr,
    timeStrIST,
    options.batchSize
  );

  const newsResult = options.drawdownOnly
    ? { skipped: true, reason: "drawdownOnly mode" }
    : await processCorporateAnnouncements(env, kv, eqMaster, feed, todayStr, timeStrIST, options);

  return {
    status: "executed",
    dateIST: todayStr,
    timeIST: timeStrIST,
    eqMasterLoaded: eqMaster.loaded,
    activeEqStocksCount: eqMaster.eqCount,
    drawdown90Scan: drawdownResult,
    corporateNewsScan: newsResult,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCombinedCycle(env, { seedOnly: false, bypassTimeGuard: false }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const kv = getKv(env);
    const { token, chatIds } = getTelegramConfig(env);
    const istNow = getIstDate();
    const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");

    if (!kv) {
      return Response.json(
        { status: "error", reason: "Bind a KV namespace as NEWS_KV (or MARKET_KV) in Cloudflare Settings." },
        { status: 500 }
      );
    }

    if (url.pathname === "/hits") {
      const hitsRaw = await kv.get(`drawdown90_hits_${todayStr}`);
      const hits = hitsRaw ? JSON.parse(hitsRaw) : [];
      const cursor = Number(await kv.get("drawdown90_cursor_idx")) || 0;

      return Response.json({
        dateIST: todayStr,
        minDrawdownThreshold: `${MIN_DRAWDOWN_PCT}%`,
        minCurrentPrice: MIN_CURRENT_PRICE,
        currentCursorIndex: cursor,
        totalDrawdownHitsToday: hits.length,
        hits,
      });
    }

    if (url.pathname === "/check") {
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (!symbol) {
        return Response.json({ error: "Provide ?symbol=HUBTOWN" }, { status: 400 });
      }
      const [eqMaster, feed, quote] = await Promise.all([
        getActiveEqMasterList(kv, todayStr),
        fetchAllFeeds(),
        fetchStockDrawdown(symbol, 0),
      ]);
      const found = eqMaster.eqStocks.find((s) => s.symbol === symbol) || {
        symbol,
        name: symbol,
        normName: normalizeCompanyName(symbol),
      };
      const news = await checkStockMarketNews(found, feed.items);

      return Response.json({
        symbol,
        name: found.name,
        quote,
        meetsCriteria: quote ? (quote.drawdownPct <= MIN_DRAWDOWN_PCT && quote.currentPrice > MIN_CURRENT_PRICE) : false,
        newsStatus: news.overallStatus,
        news,
      });
    }

    if (url.pathname === "/reset") {
      await kv.put("drawdown90_cursor_idx", "0");
      return Response.json({ status: "ok", message: "Drawdown cursor reset to 0" });
    }

    if (url.pathname === "/history") {
      const savedRaw = await kv.get(`seen_sent_${todayStr}`);
      const entries = savedRaw ? JSON.parse(savedRaw) : [];
      return Response.json({
        dateIST: todayStr,
        totalTrackedToday: entries.length,
        sentFilings: entries,
      });
    }

    if (url.pathname === "/status") {
      const [savedRaw, hitsRaw, cursorRaw] = await Promise.all([
        kv.get(`seen_sent_${todayStr}`),
        kv.get(`drawdown90_hits_${todayStr}`),
        kv.get("drawdown90_cursor_idx"),
      ]);
      const seenCount = savedRaw ? JSON.parse(savedRaw).length : 0;
      const hitsCount = hitsRaw ? JSON.parse(hitsRaw).length : 0;

      return Response.json({
        status: "ok",
        currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
        minDrawdownThreshold: `${MIN_DRAWDOWN_PCT}%`,
        minCurrentPrice: MIN_CURRENT_PRICE,
        drawdownCursorIndex: Number(cursorRaw) || 0,
        totalDrawdownHitsToday: hitsCount,
        totalCorporateTrackedToday: seenCount,
        hasToken: Boolean(token),
        chatIdsConfigured: chatIds.length,
      });
    }

    if (url.pathname === "/seed") {
      const result = await runCombinedCycle(env, { seedOnly: true, bypassTimeGuard: true });
      return Response.json(result);
    }

    if (url.pathname === "/run") {
      const batchParam = url.searchParams.get("batch");
      const drawdownOnly = url.searchParams.get("drawdownOnly") === "1";
      const result = await runCombinedCycle(env, {
        seedOnly: false,
        bypassTimeGuard: true,
        batchSize: batchParam ? Number(batchParam) : null,
        drawdownOnly,
      });
      return Response.json(result);
    }

    return new Response(
      `Combined NSE -90%+ Drawdown (CMP > ₹${MIN_CURRENT_PRICE}) & BSE/NSE Corporate News Telegram Worker is active.\n` +
        `Global Filter: Active NSE EQ Series Only + CMP > ₹${MIN_CURRENT_PRICE}\n` +
        `Drawdown Scanner: <= ${MIN_DRAWDOWN_PCT}% from ATH (Reports 🟢 GOOD NEWS, 🔴 BAD NEWS, 🟡 MARKET NEWS, or ⚪ NO NEWS)\n` +
        `Endpoints: /run | /hits | /check?symbol=HUBTOWN | /reset | /history | /status | /seed`,
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
