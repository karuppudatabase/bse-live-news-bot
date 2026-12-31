const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;
const NSE_EQUITY_CSV_URL = new URL("/content/equities/EQUITY_L.csv", "https://nsearchives.nseindia.com").href;
const NSE_GNEWS_RSS_URL = new URL(
  "/rss/search?q=site:nseindia.com+corporate+announcements+OR+financial+results+OR+dividend&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com"
).href;

// Corporate catalyst keywords whitelist
// (Excluded: M&A, Demergers, Joint Ventures, Fundraising, QIP, Rights Issue, Preferential, Allotment, Security)
const ALLOWED_KEYWORDS = [
  "result",
  "results",
  "financial",
  "revenue",
  "profit",
  "loss",
  "rating",
  "credit rating",
  "dividend",
  "devident",
  "bonus",
  "split",
  "sub-division",
  "buyback",
  "order",
  "contract",
  "award",
  "letter of award",
  "loa",
  "capex",
  "capacity",
  "commissioning",
  "commercial production",
  "usfda",
  "approval",
  "launch",
  "7(2)",
  "29(2)",
  "insider",
  "promoter",
  "pit regulation",
  "pit regulations",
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
];

// Restricted / Surveillance / SME / Z-group suffixes to block if present in text
const BLOCKED_SERIES_REGEX = /-(BE|BZ|BL|BT|SM|ST|SZ|IT|Z)\b/i;

// ETF / Mutual Fund / Fixed Term Plan / Index Fund / REIT / InvIT / Scheme patterns to block
const BLOCKED_INSTRUMENT_REGEX = /\b(ETF|ETFS|MUTUAL FUND|FIXED TERM PLAN|FIXED MATURITY PLAN|FMP|INDEX FUND|FOF|FUND OF FUNDS|LIQUIDBEES|GOLD BEES|SILVER BEES|NIFTY BEES|BANK BEES|REIT|INVIT|AMC|SCHEME|DIRECT PLAN|REGULAR PLAN|GROWTH OPTION|DIVIDEND PAYOUT|DIVIDEND REINVESTMENT|IDCW)\b/i;

// Routine compliance noise, ETF/MF NAV, & insolvency phrases blocked even if they contain an allowed word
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

function getIstDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

// Single bot token supporting one or multiple comma-separated Chat IDs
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

// Fetch & cache NSE EQUITY_L.csv once per day (only 1 KV write/day)
async function getActiveEqSeriesMap(env, todayStr) {
  const kvKey = `nse_eq_master_${todayStr}`;
  const cachedRaw = await env.NEWS_KV.get(kvKey);
  if (cachedRaw) {
    const parsed = JSON.parse(cachedRaw);
    return {
      loaded: true,
      fromCache: true,
      eqCount: parsed.eq.length,
      nonEqCount: parsed.nonEq.length,
      eqSet: new Set(parsed.eq),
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

    if (!resp.ok) {
      return { loaded: false, fromCache: false, eqCount: 0, nonEqCount: 0, eqSet: new Set(), nonEqSet: new Set() };
    }

    const csvText = await resp.text();
    const lines = csvText.split(/\r?\n/).filter(Boolean);
    if (lines.length < 10) {
      return { loaded: false, fromCache: false, eqCount: 0, nonEqCount: 0, eqSet: new Set(), nonEqSet: new Set() };
    }

    const headers = parseCsvLine(lines[0]).map((h) => h.toUpperCase());
    const nameIdx = headers.findIndex((h) => h.includes("NAME OF COMPANY"));
    const seriesIdx = headers.findIndex((h) => h === "SERIES");

    const eqList = [];
    const nonEqList = [];

    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const compName = cols[nameIdx >= 0 ? nameIdx : 1] || "";
      const series = (cols[seriesIdx >= 0 ? seriesIdx : 2] || "").toUpperCase();
      const norm = normalizeCompanyName(compName);
      if (!norm) continue;

      if (series === "EQ") {
        eqList.push(norm);
      } else {
        nonEqList.push(norm);
      }
    }

    await env.NEWS_KV.put(kvKey, JSON.stringify({ eq: eqList, nonEq: nonEqList }), {
      expirationTtl: 172800,
    });

    return {
      loaded: true,
      fromCache: false,
      eqCount: eqList.length,
      nonEqCount: nonEqList.length,
      eqSet: new Set(eqList),
      nonEqSet: new Set(nonEqList),
    };
  } catch (e) {
    return { loaded: false, fromCache: false, eqCount: 0, nonEqCount: 0, eqSet: new Set(), nonEqSet: new Set() };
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
    const cleanCompanyPart = title.split(" - ")[0].split(" | ")[0];
    const normCompany = normalizeCompanyName(cleanCompanyPart);

    if (normCompany) {
      if (eqMaster.nonEqSet.has(normCompany) && !eqMaster.eqSet.has(normCompany)) {
        return { valid: false, reason: "nse_non_eq_series_BE_BZ_SM" };
      }

      if ((source === "NSE" || source === "NSE-WEB") && !eqMaster.eqSet.has(normCompany)) {
        return { valid: false, reason: "not_active_nse_EQ_series" };
      }
    }
  }

  return { valid: true };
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

  // Determine Good News vs Bad News vs Neutral Catalyst right in front
  const badSignals = [
    "net loss",
    "loss widens",
    "incurred loss",
    "loss of",
    "decline",
    "downgrade",
    "downgraded",
    "negative outlook",
    "default",
    "fraud",
    "penalty",
    "fine imposed",
    "sebi order",
    "show cause",
    "suspension",
    "disposal",
    "sale of shares",
    "sold shares",
    "pledge creation",
    "creation of pledge",
    "invocation of pledge",
    "asm",
    "gsm",
    "additional surveillance",
    "graded surveillance",
    "strike",
    "shutdown",
    "termination of contract",
    "cancellation of order",
  ];

  const goodSignals = [
    "profit",
    "net profit",
    "upgrade",
    "upgraded",
    "positive outlook",
    "dividend",
    "devident",
    "bonus",
    "split",
    "sub-division",
    "buyback",
    "order",
    "contract",
    "award",
    "letter of award",
    "loa",
    "capex",
    "capacity",
    "commissioning",
    "commercial production",
    "usfda",
    "approval",
    "launch",
    "release of pledge",
    "purchase",
    "acquisition of shares",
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

  // Categorize specific news type
  let categoryLabel = "CORPORATE EVENT";
  if (text.includes("7(2)") || text.includes("29(2)") || text.includes("insider") || text.includes("promoter") || text.includes("pit regulation")) {
    if (text.includes("disposal") || text.includes("sale") || text.includes("sold") || text.includes("pledge creation")) {
      sentimentPrefix = "🔴 BAD NEWS";
      categoryLabel = "INSIDER / PROMOTER SELLING";
    } else if (text.includes("release of pledge") || text.includes("acquisition") || text.includes("purchase") || text.includes("bought")) {
      sentimentPrefix = "🟢 GOOD NEWS";
      categoryLabel = "PROMOTER / INSIDER BUYING";
    } else {
      categoryLabel = "PROMOTER / SHAREHOLDING DISCLOSURE";
    }
  } else if (text.includes("bulk deal") || text.includes("block deal")) {
    categoryLabel = "BULK / BLOCK DEAL";
  } else if (text.includes("surveillance") || text.includes("circuit") || text.includes("asm") || text.includes("gsm")) {
    sentimentPrefix = "🔴 BAD NEWS";
    categoryLabel = "EXCHANGE SURVEILLANCE / CIRCUIT";
  } else if (text.includes("rating") || text.includes("credit rating")) {
    categoryLabel = "CREDIT RATING UPDATE";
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
  } else if (text.includes("order") || text.includes("contract") || text.includes("award") || text.includes("letter of award") || text.includes("loa")) {
    sentimentPrefix = "🟢 GOOD NEWS";
    categoryLabel = "ORDER / CONTRACT WIN";
  } else if (text.includes("capex") || text.includes("capacity") || text.includes("commissioning") || text.includes("commercial production") || text.includes("usfda") || text.includes("approval") || text.includes("launch")) {
    sentimentPrefix = "🟢 GOOD NEWS";
    categoryLabel = "EXPANSION / REGULATORY APPROVAL";
  }

  const badge = `${sentimentPrefix} | ${categoryLabel}`;
  return { allowed: true, sentiment: sentimentPrefix, badge, matchedKeywords };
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

async function processAnnouncements(env, { seedOnly = false, bypassTimeGuard = false } = {}) {
  const istNow = getIstDate();
  const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();

  // 08:00 AM (480) to 09:00 PM (1260) IST
  if (!bypassTimeGuard && (istMinutes < 480 || istMinutes > 1260)) {
    return { skipped: true, reason: "Outside 08:00 AM - 09:00 PM IST window" };
  }

  const { token, chatIds } = getTelegramConfig(env);
  if ((!token || chatIds.length === 0) && !seedOnly) {
    return {
      skipped: true,
      reason: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID",
      hasToken: Boolean(token),
      chatIdsCount: chatIds.length,
    };
  }

  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStrIST = istNow.toISOString().slice(11, 19);
  const kvKey = `seen_sent_${todayStr}`;

  const [savedRaw, eqMaster, feed] = await Promise.all([
    env.NEWS_KV.get(kvKey),
    getActiveEqSeriesMap(env, todayStr),
    fetchAllFeeds(),
  ]);

  const savedEntries = savedRaw ? JSON.parse(savedRaw) : [];
  const seenSentIds = new Set(
    savedEntries.map((entry) => (typeof entry === "string" ? entry : entry.id))
  );

  let needsKvWrite = false;
  let alertsSent = 0;
  let filteredOut = 0;

  const maxAlertsPerRun = Math.max(1, Math.floor(40 / Math.max(1, chatIds.length)));

  // Process BSE + NSE Corporate Filings across all active categories (prefixed with 🟢 GOOD NEWS / 🔴 BAD NEWS / 🟡 CATALYST NEWS)
  for (const item of feed.items.reverse()) {
    if (!item.guid || seenSentIds.has(item.guid)) continue;

    const check = classifyFiling(item.title, item.description, item.source, eqMaster);
    if (!check.allowed) {
      filteredOut++;
      continue;
    }

    if (seedOnly) {
      seenSentIds.add(item.guid);
      savedEntries.push({
        id: item.guid,
        source: item.source,
        badge: "SEEDED",
        title: item.title,
        link: item.link,
        timeIST: timeStrIST,
      });
      needsKvWrite = true;
      continue;
    }

    if (alertsSent >= maxAlertsPerRun) continue;

    const msg =
      `<b>${check.badge} (${item.source})</b>\n` +
      `🏢 <b>${item.title}</b>\n` +
      (item.pubDate ? `🕒 ${item.pubDate}\n\n` : "\n") +
      (item.description ? `📝 ${item.description.slice(0, 500)}\n\n` : "") +
      (item.link ? `📄 <a href="${item.link}">Open Official ${item.source} Filing</a>` : "");

    const delivered = await sendTelegramAlert(token, chatIds, msg);
    if (delivered > 0) {
      seenSentIds.add(item.guid);
      savedEntries.push({
        id: item.guid,
        source: item.source,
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
    await env.NEWS_KV.put(kvKey, JSON.stringify(savedEntries), {
      expirationTtl: 172800,
    });
  }

  return {
    status: "executed",
    activeSource: feed.activeSource,
    eqMasterLoaded: eqMaster.loaded,
    activeEqStocksCount: eqMaster.eqCount,
    dateIST: todayStr,
    timeIST: timeStrIST,
    telegramChatIdsCount: chatIds.length,
    seededSilently: seedOnly,
    fetchedTotal: feed.items.length,
    filteredOutNoise: filteredOut,
    newAlertsSent: alertsSent,
    kvWritePerformed: needsKvWrite,
    totalSentTrackedToday: savedEntries.length,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processAnnouncements(env, { seedOnly: false, bypassTimeGuard: false }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { token, chatIds } = getTelegramConfig(env);
    const istNow = getIstDate();
    const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");

    if (url.pathname === "/history") {
      const savedRaw = await env.NEWS_KV.get(`seen_sent_${todayStr}`);
      const entries = savedRaw ? JSON.parse(savedRaw) : [];

      return Response.json({
        dateIST: todayStr,
        totalSentToday: entries.length,
        sentFilings: entries,
      });
    }

    if (url.pathname === "/debug") {
      const [eqMaster, feed] = await Promise.all([
        getActiveEqSeriesMap(env, todayStr),
        fetchAllFeeds(),
      ]);
      const sampleClassified = feed.items.slice(0, 8).map((item) => ({
        source: item.source,
        title: item.title,
        ...classifyFiling(item.title, item.description, item.source, eqMaster),
      }));
      return Response.json({
        activeSource: feed.activeSource,
        itemsParsed: feed.items.length,
        eqMasterLoaded: eqMaster.loaded,
        activeEqStocksCount: eqMaster.eqCount,
        bseDebug: feed.bseDebug,
        nseDebug: feed.nseDebug,
        sampleClassified,
        hasToken: Boolean(token),
        chatIdsConfigured: chatIds.length,
      });
    }

    if (url.pathname === "/status") {
      const savedRaw = await env.NEWS_KV.get(`seen_sent_${todayStr}`);
      const seenCount = savedRaw ? JSON.parse(savedRaw).length : 0;

      return Response.json({
        status: "ok",
        windowIST: "08:00 AM - 09:00 PM IST (Every day)",
        currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
        allowedKeywordsCount: ALLOWED_KEYWORDS.length,
        allowedKeywords: ALLOWED_KEYWORDS,
        blockedScrips: BLOCKED_SCRIPS,
        hasToken: Boolean(token),
        chatIdsConfigured: chatIds.length,
        totalSentTrackedToday: seenCount,
      });
    }

    if (url.pathname === "/seed") {
      const result = await processAnnouncements(env, { seedOnly: true, bypassTimeGuard: true });
      return Response.json(result);
    }

    if (url.pathname === "/run") {
      const result = await processAnnouncements(env, { seedOnly: false, bypassTimeGuard: true });
      return Response.json(result);
    }

    return new Response(
      `BSE/NSE Corporate News Telegram Worker is active.\nPrefixes: 🟢 GOOD NEWS | 🔴 BAD NEWS | 🟡 CATALYST NEWS\nCategories: Results, Credit Ratings, Dividends, Bonus/Split, Buybacks, Orders, Capex/USFDA, Promoter/Insider 7(2)/29(2), Bulk/Block Deals, Surveillance\nEndpoints: /status | /history | /seed | /run | /debug`,
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
