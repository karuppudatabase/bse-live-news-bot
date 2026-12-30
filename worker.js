const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;
const NSE_GNEWS_RSS_URL = new URL(
  "/rss/search?q=site:nseindia.com+corporate+announcements+OR+financial+results+OR+dividend&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com"
).href;

// Strict whitelist: ALL selected corporate catalyst keywords
const ALLOWED_KEYWORDS = [
  "result",
  "financial",
  "dividend",
  "devident",
  "bonus",
  "event",
  "security",
  "order",
  "contract",
  "award",
  "split",
  "sub-division",
  "buyback",
  "acquisition",
  "merger",
];

// Specific suspended or blacklisted scrips/symbols to always ignore
const BLOCKED_SCRIPS = [
  "533400",
  "FCONSUMER",
  "FUTURE CONSUMER",
];

// Restricted / Surveillance / SME / Z-group suffixes to block (NSE & BSE)
const BLOCKED_SERIES_REGEX = /-(BE|BZ|BL|BT|SM|ST|SZ|IT|Z)\b/i;

// Noise & insolvency phrases blocked even if they contain an allowed word
const BLOCKED_PHRASES = [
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
];

function getIstDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

function getTelegramTargets(env) {
  const targets = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const ids = String(env.TELEGRAM_CHAT_ID)
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    for (const chatId of ids) {
      targets.push({ token: String(env.TELEGRAM_BOT_TOKEN).trim(), chatId });
    }
  }
  if (env.TELEGRAM_BOT_TOKEN_2 && env.TELEGRAM_CHAT_ID_2) {
    const ids2 = String(env.TELEGRAM_CHAT_ID_2)
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    for (const chatId of ids2) {
      targets.push({ token: String(env.TELEGRAM_BOT_TOKEN_2).trim(), chatId });
    }
  }
  return targets;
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

function isTradableEquity(title, description) {
  const upperTitle = title.toUpperCase();
  const upperCombined = `${title} ${description}`.toUpperCase();

  if (BLOCKED_SCRIPS.some((s) => upperTitle.includes(s))) {
    return { valid: false, reason: "blocked_scrip" };
  }

  if (BLOCKED_SERIES_REGEX.test(upperCombined)) {
    return { valid: false, reason: "blocked_series_BE_SM_BZ" };
  }

  const scripMatch = title.match(/\((\d{6})\)/);
  if (scripMatch && scripMatch[1].startsWith("9")) {
    return { valid: false, reason: "debt_scrip" };
  }

  return { valid: true };
}

function classifyFiling(title, description) {
  const equityCheck = isTradableEquity(title, description);
  if (!equityCheck.valid) {
    return { allowed: false, reason: equityCheck.reason };
  }

  const text = `${title} ${description}`.toLowerCase();

  if (BLOCKED_PHRASES.some((phrase) => text.includes(phrase))) {
    return { allowed: false, reason: "blocked_noise_or_insolvency" };
  }

  const matchedKeywords = ALLOWED_KEYWORDS.filter((kw) => text.includes(kw));
  if (matchedKeywords.length === 0) {
    return { allowed: false, reason: "no_allowed_keyword" };
  }

  let badge = "📅 CORPORATE EVENT";
  if (text.includes("result") || text.includes("financial")) {
    badge = "📊 FINANCIAL RESULTS";
  } else if (text.includes("dividend") || text.includes("devident")) {
    badge = "💰 DIVIDEND UPDATE";
  } else if (text.includes("bonus") || text.includes("split") || text.includes("sub-division")) {
    badge = "🎁 BONUS / STOCK SPLIT";
  } else if (text.includes("buyback")) {
    badge = "🔄 SHARE BUYBACK";
  } else if (text.includes("order") || text.includes("contract") || text.includes("award")) {
    badge = "🏆 ORDER / CONTRACT WIN";
  } else if (text.includes("acquisition") || text.includes("merger")) {
    badge = "🤝 ACQUISITION / MERGER";
  } else if (text.includes("security")) {
    badge = "🔐 SECURITY / CAPITAL UPDATE";
  }

  return { allowed: true, badge, matchedKeywords };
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
  // Fetch BSE and NSE in parallel
  const [bse, nse] = await Promise.all([
    fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/"),
    fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/"),
  ]);

  let nseFallback = null;
  let nseItems = nse.items;

  // If direct NSE RSS is blocked (e.g., HTTP 403 WAF on Cloudflare IP), use Google News NSE RSS fallback
  if (nseItems.length === 0) {
    nseFallback = await fetchXmlFeed(NSE_GNEWS_RSS_URL, "NSE-WEB", null);
    nseItems = nseFallback.items;
  }

  // Deduplicate cross-listed filings by normalized company/title prefix so the same news isn't sent twice
  const combinedItems = [];
  const seenTitleKeys = new Set();

  for (const item of [...bse.items, ...nseItems]) {
    const normKey = item.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 45);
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
    nseDebug: { status: nse.status, count: nse.items.length, snippet: nse.snippet },
    nseFallbackDebug: nseFallback ? { status: nseFallback.status, count: nseFallback.items.length } : null,
  };
}

async function sendTelegramToAll(targets, text) {
  let sentCount = 0;
  for (const { token, chatId } of targets) {
    const tgUrl = new URL(`/bot${token}/sendMessage`, "https://api.telegram.org").href;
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

  const targets = getTelegramTargets(env);
  if (targets.length === 0 && !seedOnly) {
    return {
      skipped: true,
      reason: "No Telegram targets configured",
      hasToken: Boolean(env.TELEGRAM_BOT_TOKEN),
      hasChatId: Boolean(env.TELEGRAM_CHAT_ID),
    };
  }

  const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
  const kvKey = `seen_filings_${todayStr}`;

  const savedRaw = await env.NEWS_KV.get(kvKey);
  const seenIds = new Set(savedRaw ? JSON.parse(savedRaw) : []);
  let hasNewItems = false;
  let alertsSent = 0;
  let filteredOut = 0;

  const feed = await fetchAllFeeds();
  const maxAlertsPerRun = Math.max(1, Math.floor(40 / Math.max(1, targets.length)));

  for (const item of feed.items.reverse()) {
    if (!item.guid || seenIds.has(item.guid)) continue;

    seenIds.add(item.guid);
    hasNewItems = true;

    const check = classifyFiling(item.title, item.description);
    if (!check.allowed) {
      filteredOut++;
      continue;
    }

    if (seedOnly || alertsSent >= maxAlertsPerRun) continue;

    const msg =
      `<b>${check.badge} (${item.source})</b>\n` +
      `🏢 <b>${item.title}</b>\n` +
      (item.pubDate ? `🕒 ${item.pubDate}\n\n` : "\n") +
      (item.description ? `📝 ${item.description.slice(0, 500)}\n\n` : "") +
      (item.link ? `📄 <a href="${item.link}">Open Official ${item.source} Filing</a>` : "");

    const delivered = await sendTelegramToAll(targets, msg);
    if (delivered > 0) alertsSent++;
  }

  if (hasNewItems) {
    await env.NEWS_KV.put(kvKey, JSON.stringify([...seenIds]), {
      expirationTtl: 172800,
    });
  }

  return {
    status: "executed",
    activeSource: feed.activeSource,
    httpStatus: feed.status,
    dateIST: todayStr,
    timeIST: istNow.toISOString().slice(11, 19),
    telegramDestinations: targets.length,
    seededSilently: seedOnly,
    fetchedTotal: feed.items.length,
    filteredOutNoise: filteredOut,
    newAlertsSent: alertsSent,
    totalTrackedToday: seenIds.size,
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processAnnouncements(env, { seedOnly: false, bypassTimeGuard: false }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const targets = getTelegramTargets(env);

    if (url.pathname === "/debug") {
      const feed = await fetchAllFeeds();
      const sampleClassified = feed.items.slice(0, 6).map((item) => ({
        source: item.source,
        title: item.title,
        ...classifyFiling(item.title, item.description),
      }));
      return Response.json({
        activeSource: feed.activeSource,
        itemsParsed: feed.items.length,
        bseDebug: feed.bseDebug,
        nseDebug: feed.nseDebug,
        nseFallbackDebug: feed.nseFallbackDebug,
        sampleClassified,
        hasToken: Boolean(env.TELEGRAM_BOT_TOKEN),
        hasChatId: Boolean(env.TELEGRAM_CHAT_ID),
        telegramDestinationsConfigured: targets.length,
      });
    }

    if (url.pathname === "/status") {
      const istNow = getIstDate();
      const todayStr = istNow.toISOString().slice(0, 10).replace(/-/g, "");
      const savedRaw = await env.NEWS_KV.get(`seen_filings_${todayStr}`);
      const seenCount = savedRaw ? JSON.parse(savedRaw).length : 0;

      return Response.json({
        status: "ok",
        windowIST: "08:00 AM - 09:00 PM IST (Every day)",
        currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
        allowedKeywords: ALLOWED_KEYWORDS,
        blockedScrips: BLOCKED_SCRIPS,
        blockedSeriesPattern: BLOCKED_SERIES_REGEX.toString(),
        hasToken: Boolean(env.TELEGRAM_BOT_TOKEN),
        hasChatId: Boolean(env.TELEGRAM_CHAT_ID),
        telegramDestinationsConfigured: targets.length,
        trackedCountToday: seenCount,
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
      `BSE/NSE Filtered News Telegram Worker is active.\nAllowed: ${ALLOWED_KEYWORDS.join(", ")}\nBlocked Series: -BE, -BZ, -BL, -BT, -SM, -ST, -SZ, -IT, -Z\nEndpoints: /status | /seed | /run | /debug`,
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
