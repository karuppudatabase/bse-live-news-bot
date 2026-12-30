const BSE_XML_URL = new URL("/data/xml/announcements.xml", "https://www.bseindia.com").href;
const NSE_RSS_URL = new URL("/content/RSS/Online_announcements.xml", "https://nsearchives.nseindia.com").href;

const HOT_KEYWORDS = [
  "financial results",
  "board meeting",
  "outcome",
  "bonus",
  "split",
  "dividend",
  "order",
  "acquisition",
  "merger",
  "buyback",
  "allotment",
  "ujin",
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

async function fetchXmlFeed(url, sourceLabel, referer) {
  try {
    const resp = await fetch(`${url}?t=${Date.now()}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/xml, text/xml, application/rss+xml, */*",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: referer,
      },
    });

    const rawText = await resp.text();
    if (!resp.ok) {
      return { source: sourceLabel, ok: false, status: resp.status, snippet: rawText.slice(0, 200), items: [] };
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

    return { source: sourceLabel, ok: true, status: resp.status, snippet: rawText.slice(0, 200), items };
  } catch (err) {
    return { source: sourceLabel, ok: false, status: 0, snippet: String(err), items: [] };
  }
}

async function fetchAllFeeds() {
  const bse = await fetchXmlFeed(BSE_XML_URL, "BSE", "https://www.bseindia.com/");
  if (bse.items.length > 0) {
    return { activeSource: "BSE", status: bse.status, items: bse.items, bseDebug: bse };
  }

  const nse = await fetchXmlFeed(NSE_RSS_URL, "NSE", "https://www.nseindia.com/");
  return {
    activeSource: nse.items.length > 0 ? "NSE" : "NONE",
    status: nse.status || bse.status,
    items: nse.items,
    bseDebug: { status: bse.status, snippet: bse.snippet },
    nseDebug: { status: nse.status, snippet: nse.snippet },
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

  const feed = await fetchAllFeeds();
  const maxAlertsPerRun = Math.max(1, Math.floor(42 / Math.max(1, targets.length)));

  for (const item of feed.items.reverse()) {
    if (!item.guid || seenIds.has(item.guid)) continue;

    seenIds.add(item.guid);
    hasNewItems = true;

    if (seedOnly || alertsSent >= maxAlertsPerRun) continue;

    const combinedText = `${item.title} ${item.description}`.toLowerCase();
    const isHot = HOT_KEYWORDS.some((kw) => combinedText.includes(kw));
    const badge = isHot ? `🔥 HOT ${item.source} FILING` : `📢 ${item.source} FILING`;

    const msg =
      `<b>${badge}</b>\n` +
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
      return Response.json({
        activeSource: feed.activeSource,
        itemsParsed: feed.items.length,
        sampleItem: feed.items[0] || null,
        hasToken: Boolean(env.TELEGRAM_BOT_TOKEN),
        hasChatId: Boolean(env.TELEGRAM_CHAT_ID),
        telegramDestinationsConfigured: targets.length,
        bseDebug: feed.bseDebug,
        nseDebug: feed.nseDebug || null,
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
      "BSE/NSE Live News Telegram Worker is active.\nEndpoints: /status | /seed | /run | /debug",
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
