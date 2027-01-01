const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;

// Strict Filter Rules
const MIN_DRAWDOWN_PCT = -90.0; // Gate 1: Drawdown <= -90.0% from All-Time High
const MIN_CURRENT_PRICE = 20.0; // Gate 2: Current price strictly above ₹20 (CMP > ₹20)

// Batch 30: Strict sequential order (Batch 1/83 -> Batch 2/83 -> ... -> Batch 83/83 -> Overall Match Summary -> Auto-Reset KV)
const BATCH_SIZE = 30;
const MAX_MATCHES_PER_RUN = 30;
const DEFAULT_ORIGIN = "https://bse-live-news-bot.karuppasamyvadivelsvbt1234.workers.dev";
const STATE_KEY = "nse_strict_cycle_state_v12";

const MEM_STORE = new Map();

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

// 5:30 AM IST (330 mins) to 9:15 AM IST (555 mins): Auto-Reset Window
function isAutoResetWindowIst(istNow) {
  const mins = getIstMinutes(istNow);
  return mins >= 330 && mins < 555;
}

// 9:15 AM IST (555 mins) to 3:25 PM IST (925 mins): Duplicate stocks ALLOWED
// Remaining time (3:25 PM IST onwards): Duplicate stocks NOT ALLOWED
function isDuplicateAllowedWindowIst(istNow) {
  const mins = getIstMinutes(istNow);
  return mins >= 555 && mins <= 925;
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

async function setStateValue(key, value, ttlSeconds = 172800, kv = null, baseOrigin = DEFAULT_ORIGIN, writeToKv = true) {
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
        if (resp.ok) sentCount++;
      } catch (e) {}
    }
  }
  return sentCount;
}

async function sendOverallCycleMatchesToTelegram(token, chatIds, cycleNum, totalBatches, totalStocks, allCycleHits, timeStrIST, nextCycle) {
  if (!token || chatIds.length === 0) return 0;

  const uniqueMap = new Map();
  for (const h of allCycleHits) {
    uniqueMap.set(h.symbol, h);
  }
  const sortedHits = Array.from(uniqueMap.values()).sort((a, b) => a.drawdownPct - b.drawdownPct);

  const summaryHeader =
    `🏁 <b>CYCLE #${cycleNum} COMPLETE (${totalBatches}/${totalBatches} Batches | ${totalStocks} Stocks Scanned)</b>\n` +
    `📋 <b>OVERALL MATCHED STOCKS IN THIS CYCLE: ${sortedHits.length}</b> (${timeStrIST} IST)\n` +
    `Rule: Drawdown &lt;= -90% | CMP &gt; ₹20`;

  const summaryBlocks =
    sortedHits.length > 0
      ? sortedHits.map((h, idx) => {
          const newsBadge =
            h.headlines && h.headlines.length > 0
              ? `${h.headlines[0].sentiment} (${h.headlines[0].source})`
              : "⚪ NO NEWS";
          return (
            `<b>${idx + 1}. ${h.name}</b> (<code>${h.symbol}</code>) — <b>${h.drawdownPct}%</b> [Batch ${h.batchNumber}]\n` +
            `💰 CMP: <b>₹${h.currentPrice}</b> | ATH: ₹${h.allTimeHigh} | 🏦 MCap: ${h.currentMarketCapFormatted} [<b>${h.currentCapCategory}</b>] | ${newsBadge}`
          );
        })
      : ["⚪ No stocks matched Drawdown &lt;= -90% and CMP &gt; ₹20 in this cycle."];

  const summaryFooter =
    `🔄 <b>CYCLE KV AUTO-RESET COMPLETE!</b>\n` +
    `Starting fresh <b>Cycle #${nextCycle} — Batch 1/${totalBatches}</b> (Stocks 0–${BATCH_SIZE - 1}) on next run.`;

  return await sendTelegramDigestChunks(token, chatIds, summaryHeader, summaryBlocks, summaryFooter);
}

// Single-Key State Storage (1 KV read + 1 KV write per run)
async function loadCycleState(kv, baseOrigin, todayStr) {
  const raw = await getStateValue(STATE_KEY, kv, baseOrigin, true);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      return {
        cursor: Number(parsed.cursor) || 0,
        cycle: Number(parsed.cycle) >= 1 ? Number(parsed.cycle) : 1,
        hits: Array.isArray(parsed.hits) ? parsed.hits : [],
        alertedToday: Array.isArray(parsed.alertedToday) && parsed.alertedDate === todayStr ? parsed.alertedToday : [],
        alertedDate: parsed.alertedDate || todayStr,
        lastDailyResetDate: parsed.lastDailyResetDate || "",
      };
    } catch (e) {}
  }
  return { cursor: 0, cycle: 1, hits: [], alertedToday: [], alertedDate: todayStr, lastDailyResetDate: "" };
}

async function saveCycleState(stateObj, kv, baseOrigin, todayStr) {
  const compactHits = stateObj.hits.slice(-200).map((h) => ({
    cycle: h.cycle,
    hitNumber: h.hitNumber,
    batchNumber: h.batchNumber,
    symbol: h.symbol,
    name: h.name,
    currentPrice: h.currentPrice,
    allTimeHigh: h.allTimeHigh,
    drawdownPct: h.drawdownPct,
    currentMarketCapFormatted: h.currentMarketCapFormatted,
    currentCapCategory: h.currentCapCategory,
    overallNewsStatus: h.overallNewsStatus,
    headlines: h.headlines ? h.headlines.slice(0, 1) : [],
    timeIST: h.timeIST,
  }));

  const payload = JSON.stringify({
    cursor: stateObj.cursor,
    cycle: stateObj.cycle,
    hits: compactHits,
    alertedToday: Array.from(new Set(stateObj.alertedToday || [])).slice(-500),
    alertedDate: todayStr,
    lastDailyResetDate: stateObj.lastDailyResetDate || "",
  });

  return await setStateValue(STATE_KEY, payload, 172800, kv, baseOrigin, true);
}

async function runStrictOrderConditionalDupScan(env, baseOrigin = DEFAULT_ORIGIN, forceManualRun = false) {
  const kv = getKv(env);
  const istNow = getIstDate();
  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);

  // 1 KV Read for entire state
  const state = await loadCycleState(kv, baseOrigin, todayStr);

  // Rule 1: Auto-reset between 5:30 AM IST and 9:15 AM IST (once per day)
  if (!forceManualRun && isAutoResetWindowIst(istNow)) {
    if (state.lastDailyResetDate !== todayStr) {
      const kvSaved = await saveCycleState(
        {
          cursor: 0,
          cycle: 1,
          hits: [],
          alertedToday: [],
          alertedDate: todayStr,
          lastDailyResetDate: todayStr,
        },
        kv,
        baseOrigin,
        todayStr
      );
      return {
        status: "auto_reset_executed",
        mode: "DAILY_MORNING_AUTO_RESET_530AM_TO_915AM",
        dateIST: todayStr,
        timeIST: timeStrIST,
        kvWriteSucceeded: kvSaved,
        nextBatch: "1 of 83",
        message: "Daily KV auto-reset completed during 5:30 AM – 9:15 AM IST window.",
      };
    }
    return {
      status: "skipped_already_reset_today",
      mode: "DAILY_MORNING_AUTO_RESET_530AM_TO_915AM",
      dateIST: todayStr,
      timeIST: timeStrIST,
      nextBatch: "1 of 83",
      message: "Already auto-reset today; waiting for 9:15 AM IST scan start.",
    };
  }

  // Rule 2: Duplicate stocks allowed 9:15 AM – 3:25 PM IST; blocked remaining time
  const duplicatesAllowedNow = isDuplicateAllowedWindowIst(istNow);
  const alertedSet = new Set(state.alertedToday || []);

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

  let gate1Failed = 0;
  let gate2Failed = 0;
  let duplicateSkippedCount = 0;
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

    // Outside 9:15 AM – 3:25 PM IST, block stocks already alerted earlier today
    if (!duplicatesAllowedNow && alertedSet.has(batch[i].symbol)) {
      duplicateSkippedCount++;
      continue;
    }

    passedGate1And2.push({ stock: batch[i], quote: q });
  }

  const newHits = [];
  let newAlertsSent = 0;
  const { token, chatIds } = getTelegramConfig(env);

  if (passedGate1And2.length > 0) {
    const exchangeItems = await fetchExchangeFeeds();

    const targets = passedGate1And2.slice(0, MAX_MATCHES_PER_RUN);
    const [mcapList, newsReports] = await Promise.all([
      Promise.all(
        targets.map((m, idx) =>
          idx < 8 ? fetchCurrentMarketCapCrores(m.stock.symbol, m.quote.currentPrice) : Promise.resolve(null)
        )
      ),
      Promise.all(
        targets.map((m, idx) =>
          checkStockMarketNews(m.stock, exchangeItems, idx < 7)
        )
      ),
    ]);

    const telegramBlocks = [];

    for (let i = 0; i < targets.length; i++) {
      const { stock, quote } = targets[i];
      const currentMcapCr = mcapList[i];
      const newsReport = newsReports[i];

      const currentCapCategory = getMarketCapCategory(currentMcapCr);
      const currentMcapFormatted = formatMarketCap(currentMcapCr);
      const prevTop = computePrevTopMarketCap(currentMcapCr, quote.currentPrice, quote.allTimeHigh);

      const hitNumber = existingHits.length + 1;
      const hitRecord = {
        cycle: currentCycle,
        hitNumber,
        batchNumber: `${currentBatchNum}/${totalBatches}`,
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
      alertedSet.add(stock.symbol);

      const topHeadline =
        newsReport.headlines.length > 0
          ? `${newsReport.headlines[0].sentiment} (${newsReport.headlines[0].source}): ${newsReport.headlines[0].title}${
              newsReport.headlines[0].link ? ` (<a href="${newsReport.headlines[0].link}">Link</a>)` : ""
            }`
          : "⚪ NO NEWS (Past 48h)";

      telegramBlocks.push(
        `<b>#${hitNumber}. ${stock.name}</b> (<code>${stock.symbol}</code>) — <b>${quote.drawdownPct}%</b>\n` +
          `💰 CMP: <b>₹${quote.currentPrice}</b> | ATH: ₹${quote.allTimeHigh}\n` +
          `🏦 Now MCap: ${currentMcapFormatted} [<b>${currentCapCategory}</b>] | Prev Top: ${prevTop.prevTopMcapFormatted} [<b>${prevTop.prevTopCategory}</b>]\n` +
          `📰 ${topHeadline}`
      );
    }

    if (telegramBlocks.length > 0 && token && chatIds.length > 0) {
      const dupModeLabel = duplicatesAllowedNow ? "Duplicates ALLOWED (9:15 AM–3:25 PM)" : "Duplicates BLOCKED (Unique Only)";
      const header =
        `🚨 <b>CYCLE #${currentCycle} | NSE BATCH ${currentBatchNum}/${totalBatches} COMPLETE (${telegramBlocks.length} Matched | ${timeStrIST} IST)</b>\n` +
        `Scanned Stocks: ${startIdx}–${endIdx - 1} | ${dupModeLabel}`;
      const footer = `✅ <b>Batch ${currentBatchNum}/${totalBatches} Complete</b> — Next: <b>Batch ${nextBatchNum}/${totalBatches}</b> (${nextCursor}–${Math.min(nextCursor + BATCH_SIZE - 1, totalStocks - 1)})`;
      await sendTelegramDigestChunks(token, chatIds, header, telegramBlocks, footer);
      newAlertsSent = telegramBlocks.length;
    }
  }

  let overallSummarySent = false;
  let kvSaved = false;
  const updatedAlertedList = Array.from(alertedSet);

  if (isCycleEnd) {
    await sendOverallCycleMatchesToTelegram(
      token,
      chatIds,
      currentCycle,
      totalBatches,
      totalStocks,
      existingHits,
      timeStrIST,
      nextCycle
    );
    overallSummarySent = true;
    kvSaved = await saveCycleState(
      {
        cursor: 0,
        cycle: nextCycle,
        hits: [],
        alertedToday: updatedAlertedList,
        alertedDate: todayStr,
        lastDailyResetDate: state.lastDailyResetDate,
      },
      kv,
      baseOrigin,
      todayStr
    );
  } else {
    kvSaved = await saveCycleState(
      {
        cursor: nextCursor,
        cycle: currentCycle,
        hits: existingHits,
        alertedToday: updatedAlertedList,
        alertedDate: todayStr,
        lastDailyResetDate: state.lastDailyResetDate,
      },
      kv,
      baseOrigin,
      todayStr
    );
  }

  return {
    status: "executed",
    mode: "STRICT_SEQUENTIAL_SINGLE_KV_V12",
    dateIST: todayStr,
    timeIST: timeStrIST,
    duplicateMode: duplicatesAllowedNow ? "ALLOWED (9:15 AM - 3:25 PM IST)" : "BLOCKED (Outside 9:15 AM - 3:25 PM IST)",
    duplicateStocksSkippedNow: duplicateSkippedCount,
    totalUniqueSymbolsAlertedToday: updatedAlertedList.length,
    cycleNumber: currentCycle,
    completedBatch: `${currentBatchNum} of ${totalBatches}`,
    cycleCompletedAndAutoReset: isCycleEnd,
    overallMatchesSummarySentToTelegram: overallSummarySent,
    kvWriteSucceeded: kvSaved,
    nextCycleNumber: nextCycle,
    nextBatch: `${nextBatchNum} of ${totalBatches}`,
    activeEqStocksCount: totalStocks,
    scannedRange: `${startIdx}-${endIdx - 1} of ${totalStocks}`,
    symbolsInBatch: batch.map((s) => s.symbol),
    cursorNext: nextCursor,
    gate1FailedAboveMinus90: gate1Failed,
    gate2FailedBelowOrEqual20: gate2Failed,
    passedGate1And2Count: passedGate1And2.length,
    newStocksSentToTelegramNow: newAlertsSent,
    totalHitsInThisCycle: existingHits.length,
    newHitsInThisBatch: newHits,
  };
}

export default {
  async scheduled(event, env, ctx) {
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

      if (url.pathname === "/run") {
        const res = await runStrictOrderConditionalDupScan(env, baseOrigin, true);
        return Response.json(res);
      }

      if (url.pathname === "/reset") {
        const saved = await saveCycleState(
          {
            cursor: 0,
            cycle: 1,
            hits: [],
            alertedToday: [],
            alertedDate: todayStr,
            lastDailyResetDate: todayStr,
          },
          kv,
          baseOrigin,
          todayStr
        );
        return Response.json({
          status: "reset_complete",
          kvWriteSucceeded: saved,
          cycleNumber: 1,
          nextBatch: "1 of 83",
          cursorNext: 0,
        });
      }

      if (url.pathname === "/hits") {
        const state = await loadCycleState(kv, baseOrigin, todayStr);
        return Response.json({
          dateIST: todayStr,
          currentCycle: state.cycle,
          duplicateModeNow: isDuplicateAllowedWindowIst(istNow)
            ? "ALLOWED (9:15 AM - 3:25 PM IST)"
            : "BLOCKED (Remaining Time)",
          totalUniqueAlertedToday: state.alertedToday.length,
          totalHitsInCurrentCycle: state.hits.length,
          hits: state.hits,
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
            exchangeItems,
            true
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

      if (url.pathname === "/status") {
        const state = await loadCycleState(kv, baseOrigin, todayStr);
        const nextBatchNum = Math.floor(state.cursor / BATCH_SIZE) + 1;
        return Response.json({
          status: "ok",
          mode: "STRICT_SEQUENTIAL_SINGLE_KV_V12",
          currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
          autoResetWindowIST: "05:30 AM to 09:15 AM IST",
          isAutoResetWindowNow: isAutoResetWindowIst(istNow),
          duplicateAllowedWindowIST: "09:15 AM to 03:25 PM IST",
          duplicatesAllowedNow: isDuplicateAllowedWindowIst(istNow),
          lastDailyResetDate: state.lastDailyResetDate || "Not yet today",
          totalUniqueAlertedToday: state.alertedToday.length,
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
        `NSE Strict Sequential Single-KV Scanner V12 Active (Auto-Reset 5:30–9:15 AM IST | Duplicates Allowed 9:15 AM–3:25 PM IST, Blocked Remaining Time).
Endpoints: /run | /reset | /hits | /check?symbol=SAMMAANCAP | /status`,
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
