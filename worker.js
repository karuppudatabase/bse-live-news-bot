const BSE_API_URL = "https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w";
const BSE_PDF_BASE = "https://www.bseindia.com/xml-data/corpfiling/AttachLive/";
const BSE_ANN_PAGE = "https://www.bseindia.com/corporates/ann.html";

// Categories to scan (3 BSE API calls per cron run)
const TARGET_CATEGORIES = ["Board Meeting", "Result", "Company Update"];

// High-impact catalysts highlighted with a HOT badge
const HOT_KEYWORDS = [
  "financial results",
  "outcome",
  "bonus",
  "split",
  "dividend",
  "order",
  "acquisition",
  "merger",
  "buyback",
  "preferential",
  "allotment",
  "joint venture",
  "agreement",
  "approval"
];

function getIstDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

function formatDateYYYYMMDD(istDate) {
  return istDate.toISOString().slice(0, 10).replace(/-/g, "");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getTelegramTargets(env) {
  const targets = [];

  // Primary bot token supporting comma-separated Chat IDs (e.g., "123456789,-1009876543210")
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const primaryIds = env.TELEGRAM_CHAT_ID.split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    for (const chatId of primaryIds) {
      targets.push({ token: env.TELEGRAM_BOT_TOKEN.trim(), chatId });
    }
  }

  // Optional secondary bot token + comma-separated Chat IDs
  if (env.TELEGRAM_BOT_TOKEN_2 && env.TELEGRAM_CHAT_ID_2) {
    const secondaryIds = env.TELEGRAM_CHAT_ID_2.split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    for (const chatId of secondaryIds) {
      targets.push({ token: env.TELEGRAM_BOT_TOKEN_2.trim(), chatId });
    }
  }

  return targets;
}

async function fetchBseCategory(category, todayStr) {
  const params = new URLSearchParams({
    pageno: "1",
    strCat: category,
    strPrevDate: todayStr,
    strScrip: "",
    strSearch: "P",
    strToDate: todayStr,
    strType: "C",
    subcategory: "-1"
  });

  const resp = await fetch(`${BSE_API_URL}?${params.toString()}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Referer": "https://www.bseindia.com/",
      "Origin": "https://www.bseindia.com",
      "Accept": "application/json, text/plain, */*"
    }
  });

  if (!resp.ok) {
    throw new Error(`BSE HTTP ${resp.status} for ${category}`);
  }

  const data = await resp.json();
  return Array.isArray(data?.Table) ? data.Table : [];
}

async function sendTelegramToAll(targets, text) {
  if (!targets.length) {
    throw new Error("No Telegram targets configured (check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)");
  }

  let deliveredCount = 0;

  for (const { token, chatId } of targets) {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true
      })
    });

    if (resp.ok) {
      deliveredCount++;
    } else {
      const errBody = await resp.text();
      console.error(`[Telegram Error for ${chatId}] ${resp.status}: ${errBody}`);
    }
  }

  if (deliveredCount === 0) {
    throw new Error("Failed to deliver alert to any configured Telegram target");
  }
}

async function runScanner(env, options = { seedOnly: false }) {
  const istNow = getIstDate();
  const todayStr = formatDateYYYYMMDD(istNow);
  const kvKey = `seen_bse_${todayStr}`;
  const targets = getTelegramTargets(env);

  // Dynamically cap alerts per minute to stay under Cloudflare's 50 subrequest free limit
  // 3 BSE calls + (maxAlertsPerRun * targets.length) <= 45 subrequests
  const maxAlertsPerRun = Math.max(5, Math.floor(42 / Math.max(1, targets.length)));

  // 1. Single KV READ per run (781 reads/day max)
  const savedRaw = await env.NEWS_KV.get(kvKey);
  const seenIds = new Set(savedRaw ? JSON.parse(savedRaw) : []);
  const isFirstRunToday = savedRaw === null;

  let newAlertCount = 0;
  let fetchedTotal = 0;
  let stateChanged = false;

  for (const category of TARGET_CATEGORIES) {
    let items = [];
    try {
      items = await fetchBseCategory(category, todayStr);
    } catch (err) {
      console.error(`[Fetch Error] ${category}:`, err.message);
      continue;
    }

    fetchedTotal += items.length;

    // Process oldest to newest so Telegram alerts arrive chronologically
    for (const item of items.reverse()) {
      const newsId = item.NEWSID;
      if (!newsId || seenIds.has(newsId)) continue;

      seenIds.add(newsId);
      stateChanged = true;

      // Silent seed on manual /seed OR first run of the day with >15 backlog items
      if (options.seedOnly || (isFirstRunToday && items.length > 15)) {
        continue;
      }

      if (newAlertCount >= maxAlertsPerRun) {
        // Leave remaining unseen IDs out of seenIds so the next 1-minute cron picks them up
        seenIds.delete(newsId);
        continue;
      }

      const company = escapeHtml((item.SLONGNAME || "Unknown Company").trim());
      const scrip = escapeHtml(item.SCRIP_CD || "");
      const headline = escapeHtml((item.HEADLINE || "").trim());
      const newsTime = escapeHtml(item.NEWS_DT || "");
      const pdfFile = (item.ATTACHMENTNAME || "").trim();

      const isHot = HOT_KEYWORDS.some((kw) => headline.toLowerCase().includes(kw));
      const badge = isHot ? "🔥 HOT FILING" : "📢 BSE FILING";
      const pdfUrl = pdfFile ? `${BSE_PDF_BASE}${encodeURIComponent(pdfFile)}` : BSE_ANN_PAGE;

      const msg =
        `<b>${badge} | ${escapeHtml(category)}</b>\n` +
        `🏢 <b>${company}</b> (<code>${scrip}</code>)\n` +
        `🕒 ${newsTime}\n\n` +
        `📝 ${headline}\n\n` +
        `📄 <a href="${pdfUrl}">Open Official BSE PDF</a>`;

      try {
        await sendTelegramToAll(targets, msg);
        newAlertCount++;
      } catch (err) {
        console.error(`[Alert Error] ${company}:`, err.message);
        seenIds.delete(newsId);
      }
    }
  }

  // 2. Maximum ONE KV WRITE per minute (only when new filings were recorded)
  if (stateChanged || isFirstRunToday) {
    await env.NEWS_KV.put(kvKey, JSON.stringify([...seenIds]), {
      expirationTtl: 172800 // Auto-expire after 48 hours
    });
  }

  return {
    dateIST: todayStr,
    timeIST: istNow.toISOString().slice(11, 19),
    telegramDestinations: targets.length,
    seededSilently: options.seedOnly || (isFirstRunToday && fetchedTotal > 15),
    fetchedTotal,
    newAlertsSent: newAlertCount,
    totalTrackedToday: seenIds.size
  };
}

export default {
  async scheduled(event, env, ctx) {
    const istNow = getIstDate();
    const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();

    // Enforce active window: 8:00 AM (480) to 9:00 PM (1260) IST every day
    if (istMinutes < 480 || istMinutes > 1260) {
      return;
    }

    ctx.waitUntil(runScanner(env, { seedOnly: false }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/seed") {
      const result = await runScanner(env, { seedOnly: true });
      return Response.json({ status: "seeded", ...result });
    }

    if (url.pathname === "/run") {
      const result = await runScanner(env, { seedOnly: false });
      return Response.json({ status: "executed", ...result });
    }

    if (url.pathname === "/status") {
      const istNow = getIstDate();
      const todayStr = formatDateYYYYMMDD(istNow);
      const savedRaw = await env.NEWS_KV.get(`seen_bse_${todayStr}`);
      const seenIds = savedRaw ? JSON.parse(savedRaw) : [];
      const targets = getTelegramTargets(env);
      return Response.json({
        status: "ok",
        windowIST: "08:00 AM - 09:00 PM IST (Every day)",
        currentIST: istNow.toISOString().replace("T", " ").slice(0, 19),
        telegramDestinationsConfigured: targets.length,
        trackedCountToday: seenIds.length
      });
    }

    return new Response(
      "BSE Live News Telegram Worker is active.\nEndpoints: /status | /seed | /run",
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  }
};
